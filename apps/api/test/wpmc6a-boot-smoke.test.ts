import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import { ConnectionRegistry, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { connectorCatalogFromRegistry } from "../src/connections-catalog.ts";

/**
 * WP-MC6a fiksrunde 1 (A-M4): EKTE oppstart av de EKTE prosessinngangene (`main.ts` = api og `worker-main.ts` = worker, som egne prosesser, samme kommando som i docker-compose) med `JARVIS_MC_CONNECTIONS` PÅ, mot ekte Postgres der
 * migrasjon 175/176 er kjørt. `part3-startup-smoke.test.ts` kjører kun med flagget AV; uten denne testen kunne en wiring-feil i `main.ts`/`worker-main.ts` (portvalget ikke spredd inn i ToolGateway, køen aldri startet, cachene aldri koblet til) bestå alle andre tester.
 *   B1 worker enforce: starter og logger `mc_connections_enabled` + `mc_connections_caches_attached`.   B3 ukjent verdi / B4 ukjent miljø: begge prosessene avslutter med kode 1, kun koden i loggen (aldri verdien).
 *   B5/B7 enforce, api + worker: ÉN tilbakekalling skrevet av admin (a) nektes umiddelbart av et ekte, portstyrt verktøykall gjennom den ekte api-prosessen (`connection_unavailable` + `connection.denied`), og (b) nås av pollerne i BEGGE prosessene
 *         (nøyaktig én `connection.invalidation_done` per prosess). Verktøykallet bruker den eksisterende, grant-beskyttede klasse A-ruten `POST /infra/cloud/read` (Cloudflare `check_token`, ingen produksjonskodeendring).
 *   B2 api observe: starter, `/health` 200, logger; et kall mot en tilbakekalt tilkobling går den eldre veien (uendret utfall) og revideres som `connection.would_deny`.
 *   B6 uten migrasjon 175/176 (tabellene droppet, KJØRES SIST): AV starter fortsatt i api og worker uten én eneste tilkoblingslinje; observe/enforce nekter oppstart (kode 1) med redigert tekst uten passord.
 * IKKE bevist her (ærlig PARTIAL): workerens egen ToolGateway har ingen HTTP-rute, så en portstyrt verktøykall gjennom WORKER-prosessen er kun dekket av tekstvakten i `wpmc6a-connections-wiring.test.ts` og av at workeren starter (B1) og når pollerne (B5).
 * Alt er sammensatt ved kjøring; ingen verdier som ligner hemmeligheter.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-boot";
const PERSON = "person-boot";
const DEVICE = "device-boot";
const ACTOR = "person:owner-1";
const FLAG = "JARVIS_MC_CONNECTIONS";
const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let port = 0;
const children: ChildProcess[] = [];
const deviceKey = generateKeyPairSync("ed25519");

function envFor(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(port),
    JARVIS_DB_NAME: "jarvis_boot",
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT,
    JARVIS_OWNER_PERSON_ID: PERSON,
    JARVIS_OWNER_NAME: "Boot",
    ...extra
  };
}

/** En ledig port (bind til 0 og slipp): unngår kollisjon mellom api-prosessene i testen. */
async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

function spawnEntry(file: string, env: NodeJS.ProcessEnv, cwd: string): { child: ChildProcess; getLog: () => string } {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", file)], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return { child, getLog: () => log };
}

async function waitFor(cond: () => boolean, timeoutMs: number, what: string, getLog: () => string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${what}\n${getLog().slice(-2500)}`);
}

/** Starter prosessen og venter på en loggfrase; feiler med hele loggen hvis den dør før frasen. */
async function startAndWait(file: string, env: NodeJS.ProcessEnv, readyPhrase: string, timeoutMs = 120_000): Promise<{ child: ChildProcess; getLog: () => string }> {
  const p = spawnEntry(file, env, await mkdtemp(join(tmpdir(), "jarvis-boot-")));
  let exited: number | null | undefined;
  p.child.on("exit", (code) => {
    exited = code;
  });
  await waitFor(() => p.getLog().includes(readyPhrase) || exited !== undefined, timeoutMs, `${file} ventet på «${readyPhrase}»`, p.getLog);
  if (exited !== undefined) throw new Error(`${file} avsluttet (exit ${String(exited)}) før «${readyPhrase}»:\n${p.getLog().slice(-2500)}`);
  return p;
}

async function runToExit(file: string, env: NodeJS.ProcessEnv, timeoutMs = 120_000): Promise<{ code: number | null; log: string }> {
  const p = spawnEntry(file, env, await mkdtemp(join(tmpdir(), "jarvis-boot-")));
  let exited: number | null | undefined;
  p.child.on("exit", (code) => {
    exited = code;
  });
  await waitFor(() => exited !== undefined, timeoutMs, `${file} skulle avslutte`, p.getLog);
  return { code: exited ?? null, log: p.getLog() };
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

const linesWith = (log: string, needle: string): string[] => log.split("\n").filter((l) => l.includes(needle));

async function post(baseUrl: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Eierens enhet beviser besittelse (utfordring signert med den private nøkkelen) og får et grant: samme vei som en ekte klient. */
async function mintGrant(baseUrl: string): Promise<string> {
  const issued = await post(baseUrl, "/devices/challenge", { device_id: DEVICE, purpose: "session" });
  const challenge = issued.body["challenge"];
  if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}:${JSON.stringify(issued.body)}`);
  const signature = signDeviceProof(deviceKey.privateKey, { purpose: "session", challenge });
  const authorized = await post(baseUrl, "/session/authorize", { channel: "web", person_id: PERSON, tenant_id: TENANT, device_id: DEVICE, memory_space: "personal", device_proof: { challenge, signature } });
  const grant = authorized.body["grant"] as { grant_token?: string } | undefined;
  if (typeof grant?.grant_token !== "string") throw new Error(`authorize_failed:${authorized.status}:${JSON.stringify(authorized.body)}`);
  return grant.grant_token;
}

/** Ett ekte, portstyrt verktøykall gjennom den ekte api-prosessen: klasse A-lesingen `cloudflare.check_token` (kontrollert skymål; ingen nøkkel finnes i prosessen, så den eldre veien svarer alltid med et fast avslag). */
async function cloudRead(baseUrl: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(baseUrl, "/infra/cloud/read", { grant_token: await mintGrant(baseUrl), provider: "cloudflare", action: "check_token" });
}

let refSeq = 0;
/** Et levende secret_ref (peker; aldri en verdi) for connectoren i tenanten, med sin registreringshendelse (samme rader som MC5b-registeret skriver). */
async function secretRef(connector: string, environment: string): Promise<string> {
  refSeq += 1;
  const n = refSeq;
  const id = `sref_${"b".repeat(21)}${ALPHA[Math.floor(n / 1024) % 32]}${ALPHA[Math.floor(n / 32) % 32]}${ALPHA[n % 32]}${"b".repeat(2)}`;
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
       VALUES ($1,$2,$3,'payments',$4,NULL,$5,'B',180,ARRAY['interactive'],'system:test', now())`,
      [id, TENANT, environment, connector, `orgs/${TENANT}/${environment}/K_${id.slice(-5).toUpperCase()}`]
    );
    await client.query("INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'registered',NULL,'active','registered','system:test')", [`se-boot-${n}`, TENANT, id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return id;
}

async function auditRows(type: string, toolId?: string): Promise<Array<{ decision: string | null; reason: string | null; tool_id: string | null; payload: Record<string, unknown> }>> {
  return (await admin.query("SELECT decision, reason, tool_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND ($3::text IS NULL OR tool_id = $3) ORDER BY audit_id", [TENANT, type, toolId ?? null])).rows;
}

async function waitForAudit(type: string, toolId: string, atLeast: number, timeoutMs = 15_000): Promise<Awaited<ReturnType<typeof auditRows>>> {
  const t0 = Date.now();
  let rows = await auditRows(type, toolId);
  while (rows.length < atLeast && Date.now() - t0 < timeoutMs) {
    await new Promise((r) => setTimeout(r, 250));
    rows = await auditRows(type, toolId);
  }
  return rows;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-boot-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_boot");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_boot", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Boot','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Boot') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-boot','${TENANT}','personal') ON CONFLICT DO NOTHING;
  `);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')", [
    DEVICE, TENANT, PERSON, deviceKey.publicKey.export({ type: "spki", format: "pem" }).toString()
  ]);
}, 240_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  await admin?.end();
  await stop?.();
}, 120_000);

describe("M4: ekte oppstart med JARVIS_MC_CONNECTIONS PÅ (api og worker som egne prosesser)", () => {
  it("B1 worker-main.ts starter med enforce og logger oppstarten (mc_connections_enabled, mc_connections_caches_attached)", async () => {
    const { child, getLog } = await startAndWait("worker-main.ts", envFor({ [FLAG]: "enforce" }), "jarvis-worker started");
    const log = getLog();
    const enabled = linesWith(log, "mc_connections_enabled");
    const attached = linesWith(log, "mc_connections_caches_attached");
    expect(enabled).toHaveLength(1);
    expect(enabled[0]).toContain('"process":"worker"');
    expect(enabled[0]).toContain('"mode":"enforce"');
    expect(attached).toHaveLength(1);
    expect(log).not.toContain("startup_failed");
    expect(log).not.toContain(RT_PW);
    expect(child.exitCode).toBeNull();
    await killAndWait(child);
  }, 180_000);

  it("B3 en ukjent verdi (Enforce, true, vilkårlig tekst) stopper BÅDE api og worker med kode 1 og logger kun koden, aldri verdien", async () => {
    for (const value of ["Enforce", "true", "bogus-value-4711"]) {
      for (const file of ["main.ts", "worker-main.ts"]) {
        const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: value }));
        const refusing = linesWith(log, "mc_connections_config_invalid_refusing_to_start");
        expect(code, `${file}:${value}`).toBe(1);
        expect(refusing, `${file}:${value}`).toHaveLength(1);
        expect(refusing[0]).toContain("connections_mode_invalid");
        if (value === "bogus-value-4711") expect(log).not.toContain(value);
        expect(log).not.toContain("mc_connections_enabled");
      }
    }
  }, 480_000);

  it("B4 PÅ med et ukjent JARVIS_ENV stopper oppstarten (kode 1) i api og worker", async () => {
    for (const file of ["main.ts", "worker-main.ts"]) {
      const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: "observe", JARVIS_ENV: "banana" }));
      expect(code, file).toBe(1);
      expect(log, file).not.toContain("mc_connections_enabled");
    }
  }, 300_000);

  it("B5/B7 enforce: ÉN tilbakekalling nektes umiddelbart av et ekte portstyrt verktøykall gjennom api-prosessen, og nås av pollerne i BEGGE prosessene (nøyaktig én invalidation_done per prosess)", async () => {
    const apiPort = await freePort();
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    const [api, worker] = await Promise.all([
      startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, [FLAG]: "enforce" }), "jarvis-api listening"),
      startAndWait("worker-main.ts", envFor({ [FLAG]: "enforce" }), "jarvis-worker started")
    ]);
    const registry = new ConnectionRegistry(admin, { catalog: connectorCatalogFromRegistry() });

    // (1) uten registrert tilkobling: den eldre veien (ingen nøkkel i prosessen -> et fast avslag, aldri `connection_unavailable`)
    const baseline = await cloudRead(baseUrl);
    expect(baseline.status).toBe(200);
    expect(baseline.body["ok"]).toBe(false);
    expect(baseline.body["reason"]).not.toBe("connection_unavailable");
    expect(await auditRows("connection.denied")).toHaveLength(0);

    // (2) registrert, verifisert og aktivert: porten slipper kallet gjennom, og utfallet er NØYAKTIG det samme som uten registrering
    const ref = await secretRef("cloudflare", "dev");
    const row = await registry.register({ tenant_id: TENANT, environment: "dev", mode: "organization_owned", connector_id: "cloudflare", account_label: "acct_boot", data_class: "BUSINESS_CONFIDENTIAL", secret_ref_id: ref }, ACTOR);
    await registry.recordVerification(TENANT, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await registry.activate(TENANT, row.connection_id, ACTOR);
    const allowed = await cloudRead(baseUrl);
    expect(allowed.body).toMatchObject({ ok: false, reason: baseline.body["reason"] });
    expect(await auditRows("connection.denied")).toHaveLength(0);

    // (3) tilbakekalt av admin (en annen prosess, ingen cache-sink): nektet UMIDDELBART, med fast klientkode og en revisjonsrad
    await registry.revoke(TENANT, row.connection_id, "owner_decision", ACTOR);
    const denied = await cloudRead(baseUrl);
    expect(denied.status).toBe(200);
    expect(denied.body).toMatchObject({ ok: false, reason: "connection_unavailable" });
    const denials = await waitForAudit("connection.denied", "cloudflare", 1);
    expect(denials.length).toBeGreaterThanOrEqual(1);
    expect(denials[0]).toMatchObject({ decision: "DENY", reason: "connection_revoked", tool_id: "cloudflare" });
    expect(JSON.stringify(denials[0]!.payload)).not.toContain(ref);

    // (4) pollerne i api OG worker leser den nye hendelsen og kjører sine cache-sinker (revisjon fra hver prosess)
    const seen = async (): Promise<Array<{ payload: { process?: string; sinks?: Array<{ sink: string; outcome: string }>; connection_id?: string; to_status?: string } }>> =>
      (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'connection.invalidation_done' ORDER BY audit_id", [TENANT])).rows;
    const t0 = Date.now();
    let rows = await seen();
    while (Date.now() - t0 < 90_000 && new Set(rows.map((r) => r.payload.process)).size < 2) {
      await new Promise((r) => setTimeout(r, 1000));
      rows = await seen();
    }
    expect(new Set(rows.map((r) => r.payload.process))).toEqual(new Set(["api", "worker"]));
    for (const r of rows) {
      expect(r.payload.connection_id).toBe(row.connection_id);
      expect(r.payload.to_status).toBe("revoked");
      expect((r.payload.sinks ?? []).length).toBeGreaterThan(0);
      expect((r.payload.sinks ?? []).every((s) => s.outcome === "ok")).toBe(true);
    }
    expect(rows).toHaveLength(2);
    expect(api.getLog()).not.toContain(RT_PW);
    expect(worker.getLog()).not.toContain(RT_PW);
    await killAndWait(api.child);
    await killAndWait(worker.child);
  }, 400_000);

  it("B2 main.ts (api) starter med observe, svarer 200 på /health og logger oppstarten; et kall mot den tilbakekalte tilkoblingen går den eldre veien (uendret utfall) og revideres som would_deny", async () => {
    const apiPort = await freePort();
    const { child, getLog } = await startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, [FLAG]: "observe" }), "jarvis-api listening");
    const res = await fetch(`http://127.0.0.1:${apiPort}/health`);
    const log = getLog();
    const enabled = linesWith(log, "mc_connections_enabled");
    expect(res.status).toBe(200);
    expect(enabled).toHaveLength(1);
    expect(enabled[0]).toContain('"process":"api"');
    expect(enabled[0]).toContain('"mode":"observe"');
    expect(linesWith(log, "mc_connections_caches_attached")).toHaveLength(1);
    const before = (await auditRows("connection.would_deny", "cloudflare")).length;
    const result = await cloudRead(`http://127.0.0.1:${apiPort}`);
    expect(result.body["ok"]).toBe(false);
    expect(result.body["reason"]).not.toBe("connection_unavailable");
    const wouldDeny = await waitForAudit("connection.would_deny", "cloudflare", before + 1);
    expect(wouldDeny.length).toBeGreaterThan(before);
    expect(wouldDeny[wouldDeny.length - 1]).toMatchObject({ reason: "connection_revoked", tool_id: "cloudflare" });
    expect(log).not.toContain(RT_PW);
    await killAndWait(child);
  }, 240_000);

  it("B6 uten migrasjon 175/176 (tabellene droppet): AV (usatt, tom, off) starter fortsatt i api OG worker uten tilkoblingslinjer; observe/enforce nekter oppstart (kode 1) med redigert tekst uten passord", async () => {
    await admin.query("DROP TABLE provider_verification_events, provider_verifications, service_connection_events, service_connections CASCADE");
    for (const off of [undefined, "", "off"]) {
      const flag = off === undefined ? {} : { [FLAG]: off };
      const w = await startAndWait("worker-main.ts", envFor(flag), "jarvis-worker started");
      const apiPort = await freePort();
      const a = await startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, ...flag }), "jarvis-api listening");
      const res = await fetch(`http://127.0.0.1:${apiPort}/health`);
      expect(linesWith(w.getLog(), "mc_connections"), `worker ${String(off)}`).toHaveLength(0);
      expect(linesWith(a.getLog(), "mc_connections"), `api ${String(off)}`).toHaveLength(0);
      expect(res.status).toBe(200);
      await killAndWait(w.child);
      await killAndWait(a.child);
    }
    for (const mode of ["observe", "enforce"]) {
      for (const file of ["main.ts", "worker-main.ts"]) {
        const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: mode }));
        const refusing = linesWith(log, "mc_connections_startup_failed_refusing_to_start");
        expect(code, `${mode}:${file}`).toBe(1);
        expect(refusing, `${mode}:${file}`).toHaveLength(1);
        expect(log, `${mode}:${file}`).not.toContain(RT_PW);
      }
    }
  }, 480_000);
});
