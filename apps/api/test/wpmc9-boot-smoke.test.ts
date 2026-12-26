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
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC9 del b: EKTE oppstart av de EKTE prosessinngangene (`main.ts` = api og `worker-main.ts` = worker, egne prosesser) med `JARVIS_MC_PER_ORG_FANOUT`, mot ekte Postgres og en NOSUPERUSER-rolle.
 *   B1 observe: api og worker starter og logger `mc_org_runtime_enabled`; et ekte portstyrt verktøykall gjennom api-prosessen mot en tenant som ble registrert EKSTERN etter oppstart får uendret utfall og revideres `org_runtime.would_deny`.
 *   B2 enforce (med medlemskap v2): begge starter; det SAMME kallet nektes `org_runtime_external_owner_tenant` (porten er spredd inn i den ekte ToolGateway; faller spredningen bort, blir testen rød).
 *   B3 ukjent verdi / B4 enforce uten medlemskap v2 / B5 enforce med en business-tenant uten org-profil: begge prosessene avslutter med kode 1, kun koden i loggen.
 *   B6 AV (usatt, tom, off) starter som før uten en eneste org-runtime-linje.   B7 observe uten service_connections (migrasjon 175): begge nekter (kjøres sist, dropper tabeller).
 * IKKE bevist her (ærlig PARTIAL): workerens egen ToolGateway har ingen HTTP-rute, så kun tekstvakten og worker-komposisjonen i `wpmc9-fanout-flow.test.ts` dekker portkallet i worker.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_mc9boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-mc9boot";
const BIZ = "tenant-mc9boot-biz";
const PERSON = "person-mc9boot";
const DEVICE = "device-mc9boot";
const FLAG = "JARVIS_MC_PER_ORG_FANOUT";
const MEMBERSHIP = "JARVIS_MC_MEMBERSHIP_V2";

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

/** Ett ekte, portstyrt verktøykall gjennom api-prosessen (klasse A `cloudflare.check_token`; ingen nøkkel finnes, så den eldre veien svarer alltid med et fast avslag). */
async function cloudRead(baseUrl: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(baseUrl, "/infra/cloud/read", { grant_token: await mintGrant(baseUrl), provider: "cloudflare", action: "check_token" });
}

async function auditRows(type: string): Promise<Array<{ decision: string | null; reason: string | null; tool_id: string | null; payload: Record<string, unknown> }>> {
  return (await admin.query("SELECT decision, reason, tool_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [TENANT, type])).rows;
}

async function waitForAudit(type: string, atLeast: number, timeoutMs = 15_000): Promise<Awaited<ReturnType<typeof auditRows>>> {
  const t0 = Date.now();
  let rows = await auditRows(type);
  while (rows.length < atLeast && Date.now() - t0 < timeoutMs) {
    await new Promise((r) => setTimeout(r, 250));
    rows = await auditRows(type);
  }
  return rows;
}

const externalRow = async (on: boolean): Promise<void> => {
  await admin.query(on
    ? "INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-boot-p', $1, 'p', 'external') ON CONFLICT DO NOTHING"
    : "DELETE FROM organizations WHERE org_id = 'o-boot-p' AND tenant_id = $1", [TENANT]);
};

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
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Boot','person'), ('${BIZ}','Boot biz','business') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Boot') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${TENANT}','owner'), ('${PERSON}','${BIZ}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-mc9boot','${TENANT}','personal'), ('sp-mc9boot-biz','${BIZ}','business') ON CONFLICT DO NOTHING;
    INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-boot-biz','${BIZ}','biz','owner_controlled') ON CONFLICT DO NOTHING;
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

describe("ekte oppstart med JARVIS_MC_PER_ORG_FANOUT", () => {
  it("B1 observe: api og worker starter og logger; et ekte verktøykall mot en tenant registrert ekstern etter oppstart har uendret utfall og revideres would_deny", async () => {
    const apiPort = await freePort();
    const [api, worker] = await Promise.all([
      startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, [FLAG]: "observe" }), "jarvis-api listening"),
      startAndWait("worker-main.ts", envFor({ [FLAG]: "observe" }), "jarvis-worker started")
    ]);
    for (const [process_, name] of [[api, "api"], [worker, "worker"]] as const) {
      const enabled = linesWith(process_.getLog(), "mc_org_runtime_enabled");
      expect(enabled, name).toHaveLength(1);
      expect(enabled[0]).toContain(`"process":"${name}"`);
      expect(enabled[0]).toContain('"mode":"observe"');
      expect(enabled[0]).toContain('"environment":"dev"');
    }
    const health = await fetch(`http://127.0.0.1:${apiPort}/health`);
    expect(health.status).toBe(200);
    const before = await cloudRead(`http://127.0.0.1:${apiPort}`);
    expect(before.body["ok"]).toBe(false);
    await externalRow(true);
    try {
      // planleggerens buffer er tom fram til første egress-sjekk; kallet over leste (false), så vent ut TTL før omregistreringen får virkning
      await new Promise((r) => setTimeout(r, 31_000));
      const after = await cloudRead(`http://127.0.0.1:${apiPort}`);
      expect(after.body["reason"]).toBe(before.body["reason"]);
      const rows = await waitForAudit("org_runtime.would_deny", 1);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "org_runtime_external_owner_tenant", tool_id: "cloudflare" });
    } finally {
      await externalRow(false);
    }
    expect(api.getLog()).not.toContain(RT_PW);
    expect(worker.getLog()).not.toContain(RT_PW);
    await killAndWait(api.child);
    await killAndWait(worker.child);
  }, 400_000);

  it("B2 enforce (med medlemskap v2): begge starter; det samme kallet nektes av porten i den ekte ToolGateway", async () => {
    const apiPort = await freePort();
    const on = { [FLAG]: "enforce", [MEMBERSHIP]: "true" };
    await externalRow(false);
    const [api, worker] = await Promise.all([
      startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, ...on }), "jarvis-api listening"),
      startAndWait("worker-main.ts", envFor(on), "jarvis-worker started")
    ]);
    for (const [process_, name] of [[api, "api"], [worker, "worker"]] as const) {
      const enabled = linesWith(process_.getLog(), "mc_org_runtime_enabled");
      expect(enabled, name).toHaveLength(1);
      expect(enabled[0]).toContain('"mode":"enforce"');
    }
    await externalRow(true);
    try {
      const denied = await cloudRead(`http://127.0.0.1:${apiPort}`);
      expect(denied.body).toMatchObject({ ok: false, reason: "org_runtime_external_owner_tenant" });
      const rows = (await auditRows("tool.denied")).filter((r) => r.reason === "org_runtime_external_owner_tenant");
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows[0]).toMatchObject({ decision: "DENY", tool_id: "cloudflare" });
    } finally {
      await externalRow(false);
    }
    await killAndWait(api.child);
    await killAndWait(worker.child);
  }, 300_000);

  it("B3 en ukjent verdi stopper BÅDE api og worker med kode 1 og logger kun koden", async () => {
    for (const value of ["Enforce", "bogus-value-4711"]) {
      for (const file of ["main.ts", "worker-main.ts"]) {
        const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: value }));
        const refusing = linesWith(log, "mc_org_runtime_config_invalid_refusing_to_start");
        expect(code, `${file}:${value}`).toBe(1);
        expect(refusing, `${file}:${value}`).toHaveLength(1);
        expect(refusing[0]).toContain("per_org_fanout_mode_invalid");
        if (value === "bogus-value-4711") expect(log).not.toContain(value);
        expect(log).not.toContain("mc_org_runtime_enabled");
      }
    }
  }, 480_000);

  it("B4 enforce uten medlemskap v2 og B5 enforce med en business-tenant uten org-profil stopper begge prosessene (kode 1) med den lukkede koden", async () => {
    for (const file of ["main.ts", "worker-main.ts"]) {
      const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: "enforce" }));
      expect(code, file).toBe(1);
      expect(linesWith(log, "mc_org_runtime_config_invalid_refusing_to_start")[0], file).toContain("per_org_fanout_membership_v2_required");
    }
    await admin.query("DELETE FROM organizations WHERE org_id = 'o-boot-biz'");
    try {
      for (const file of ["main.ts", "worker-main.ts"]) {
        const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: "enforce", [MEMBERSHIP]: "true" }));
        expect(code, file).toBe(1);
        const line = linesWith(log, "mc_org_runtime_config_invalid_refusing_to_start")[0];
        expect(line, file).toContain("per_org_fanout_org_profile_missing");
        expect(line, file).toContain('"count":1');
      }
    } finally {
      await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-boot-biz', $1, 'biz', 'owner_controlled')", [BIZ]);
    }
  }, 480_000);

  it("B6 AV (usatt, tom, off) starter som før i api og worker, uten en eneste org-runtime-linje", async () => {
    for (const off of [undefined, "", "off"]) {
      const flag = off === undefined ? {} : { [FLAG]: off };
      const apiPort = await freePort();
      const [w, a] = await Promise.all([
        startAndWait("worker-main.ts", envFor(flag), "jarvis-worker started"),
        startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, ...flag }), "jarvis-api listening")
      ]);
      expect((await fetch(`http://127.0.0.1:${apiPort}/health`)).status).toBe(200);
      for (const [p, name] of [[w, "worker"], [a, "api"]] as const) {
        expect(linesWith(p.getLog(), "mc_org_runtime"), `${name} ${String(off)}`).toHaveLength(0);
        expect(linesWith(p.getLog(), "org_runtime"), `${name} ${String(off)}`).toHaveLength(0);
      }
      await killAndWait(w.child);
      await killAndWait(a.child);
    }
  }, 480_000);

  it("B7 observe uten service_connections (migrasjon 175): begge nekter oppstart (kode 1) med redigert tekst uten passord (kjøres sist)", async () => {
    await admin.query("DROP TABLE provider_verification_events, provider_verifications, service_connection_events, service_connections CASCADE");
    for (const file of ["main.ts", "worker-main.ts"]) {
      const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: "observe" }));
      expect(code, file).toBe(1);
      expect(linesWith(log, "mc_org_runtime_startup_failed_refusing_to_start"), file).toHaveLength(1);
      expect(log, file).not.toContain(RT_PW);
    }
  }, 480_000);
});
