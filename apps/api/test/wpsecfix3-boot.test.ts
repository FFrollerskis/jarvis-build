import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type JobContract } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue } from "@jarvis/tasks";

/**
 * WP-SECFIX3: EKTE oppstart av `main.ts` (api) og `worker-main.ts` (worker) som egne prosesser, samme kommando som i docker-compose, mot ekte Postgres. Koblingen i komposisjonsrotene hadde før kun kildetekstpinner og en
 * flytest som gjenskaper koblingen med de samme fabrikkene; her feiler testene når koblingen fjernes. Eieren (enrollert enhet, signert grant) frys/tilbakekaller via den EKTE ruten `POST /executive/mutate` (executive -> nøstet
 * owner_controls -> `createOwnerControlsService(..., ownerControlTargetResolvers(...))` slik `main.ts` kobler det).
 *   1. api: målvurderingene (register-id oversettes, alias, ukjent mål og eierverktøyet avvises uten skriving, ukjent ref avvises), og tilbakekall av en SEKUNDÆR ref stopper et ekte verktøykall (`/infra/cloud/read`).
 *   2. direkte leser: en webhook-hemmelighet leses rått av en rute (`/webhooks/stripe`), ikke av gatewayen. Finans-webhookenes avslag er ensartet utad (WP-SECFIX6: samme svar for alle årsaker), så beviset er årsakskoden i api-loggen, bundet til
 *      forespørsels-id: `credential_rejected` før tilbakekallet (hemmeligheten leses, signaturen avvises), `not_configured` etter (leses som fraværende) og `credential_rejected` igjen etter gjenoppretting.
 *   3. worker: en ekte kodejobb i den KJØRENDE worker-prosessen stoppes av et tilbakekall eller en frys som api-prosessen skrev, uten omstart: modellnøkkelen, en SEKUNDÆR ref i GitHub-connectoren og frossen `github`. Sandboxen
 *      finnes ikke (ingen jobbrunner er konfigurert), så en jobb som slipper gjennom alle sjekkene ender i den lukkede feilen fra runneren: det er den positive kontrollen.
 * IKKE dekket her (ærlig): workerens egen ToolGateway og lesere har ingen HTTP-flate (omslaget der er kun festet av kildepinner), gatewayens egen leser i api (den egne gruppesjekken stopper først), bekreftelsesveien i gatewayen, en ekte
 * container og ekte leverandører. Alle verdier bygges ved kjøring.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-boot";
const PERSON = "person-boot";
const DEVICE = "device-boot";
const REPO = "example-org/secfix3-boot";
const MODEL_KEY = `mk-${randomBytes(12).toString("hex")}`;
const GIT_TOKEN = `gt-${randomBytes(12).toString("hex")}`;
const STRIPE_WEBHOOK_SECRET = `ws-${randomBytes(12).toString("hex")}`;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let rtPool: pg.Pool;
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

interface Proc { child: ChildProcess; getLog: () => string }

function spawnEntry(file: string, env: NodeJS.ProcessEnv, cwd: string): Proc {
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

/** Starter prosessen og venter på en loggfrase; feiler med slutten av loggen hvis den dør før frasen. */
async function startAndWait(file: string, env: NodeJS.ProcessEnv, readyPhrase: string, timeoutMs = 180_000): Promise<Proc> {
  const p = spawnEntry(file, env, await mkdtemp(join(tmpdir(), "jarvis-boot-")));
  let exited: number | null | undefined;
  p.child.on("exit", (code) => {
    exited = code;
  });
  await waitFor(() => p.getLog().includes(readyPhrase) || exited !== undefined, timeoutMs, `${file} ventet på «${readyPhrase}»`, p.getLog);
  if (exited !== undefined) throw new Error(`${file} avsluttet (exit ${String(exited)}) før «${readyPhrase}»:\n${p.getLog().slice(-2500)}`);
  return p;
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

interface Reply { status: number; body: Record<string, unknown> }

async function post(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body: parsed };
}

/** Eierens enhet beviser besittelse (utfordring signert med den private nøkkelen) og får et grant: samme vei som en ekte klient. */
async function mintGrant(baseUrl: string): Promise<string> {
  // WP-SECFIX2 (F1-5): beviset er bundet til formålet (`session` for `/session/authorize`) via det delte, domeneseparerte formatet.
  const issued = await post(baseUrl, "/devices/challenge", { device_id: DEVICE, purpose: "session" });
  const challenge = issued.body["challenge"];
  if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}:${JSON.stringify(issued.body)}`);
  const signature = signDeviceProof(deviceKey.privateKey, { purpose: "session", challenge });
  const authorized = await post(baseUrl, "/session/authorize", { channel: "web", person_id: PERSON, tenant_id: TENANT, device_id: DEVICE, memory_space: "personal", device_proof: { challenge, signature } });
  const grant = authorized.body["grant"] as { grant_token?: string } | undefined;
  if (typeof grant?.grant_token !== "string") throw new Error(`authorize_failed:${authorized.status}:${JSON.stringify(authorized.body)}`);
  return grant.grant_token;
}

async function mutate(baseUrl: string, action: string, parameters: Record<string, unknown>): Promise<Reply> {
  return post(baseUrl, "/executive/mutate", { grant_token: await mintGrant(baseUrl), action, parameters });
}

/** Et ekte verktøykall gjennom den ekte api-prosessen: `cloudflare.check_token` (klasse A) uten nøkkel i prosessen, så utfallet er kun et fast avslag og aldri et nettverkskall. */
async function cloudRead(baseUrl: string): Promise<Reply> {
  return post(baseUrl, "/infra/cloud/read", { grant_token: await mintGrant(baseUrl), provider: "cloudflare", action: "check_token" });
}

/** Den ekte webhook-ruten. Hemmeligheten leses rått av ruten (ikke av gatewayen); en avvist forespørsel gir ALLTID 400 `invalid_signature` utad, og årsaken (avvist signatur eller hemmelighet som leses som fraværende) står kun i loggen. */
async function stripeWebhook(baseUrl: string): Promise<Reply> {
  return post(baseUrl, "/webhooks/stripe", { id: "evt_boot", object: "event", type: "ping" }, { "stripe-signature": "t=1,v1=00" });
}

/** Årsakskoden api-prosessen logget for akkurat denne avviste forespørselen (`finance_webhook_refused`, funnet på forespørsels-id-en i svaret). Loggen kommer asynkront, så linjen ventes inn. */
async function refusalReason(api: Proc, reply: Reply): Promise<string> {
  const requestId = String(reply.body["request_id"]);
  const find = (): string | undefined => api.getLog().split("\n").find((l) => l.includes('"msg":"finance_webhook_refused"') && l.includes(`"request_id":"${requestId}"`));
  await waitFor(() => find() !== undefined, 15_000, `loggen for den avviste forespørselen ${requestId}`, api.getLog);
  const entry = JSON.parse(find() ?? "{}") as { provider?: string; reason?: string };
  return `${String(entry.provider)}:${String(entry.reason)}`;
}

async function stateRows(): Promise<string[]> {
  const rows = (await admin.query("SELECT control_kind, control_target FROM owner_control_state WHERE control_kind IN ('connector_freeze','credential_revocation') ORDER BY 1, 2")).rows as Array<{ control_kind: string; control_target: string }>;
  return rows.map((r) => `${r.control_kind}/${r.control_target}`);
}

let queue: PgTaskQueue;
let worker: Proc;

/** En ekte kodejobb i den kjørende worker-prosessen (polling hvert 2. sekund). Returnerer sluttstatus og feilkoden. */
async function runCodingJob(): Promise<{ status: string; error: string }> {
  const taskId = `task-boot-${randomBytes(4).toString("hex")}`;
  const contract = {
    task_id: taskId, owner_person_id: PERSON, tenant_id: TENANT, goal: "boot sjekk", acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: `https://github.com/${REPO}.git` }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
  await queue.enqueue(TENANT, contract);
  const t0 = Date.now();
  for (;;) {
    const view = await queue.get(TENANT, taskId);
    if (view !== null && ["failed", "completed", "cancelled"].includes(view.status)) return { status: view.status, error: view.last_error ?? "" };
    if (Date.now() - t0 > 120_000) throw new Error(`timeout: kodejobben ble ikke ferdig (status ${view?.status ?? "mangler"})\n${worker.getLog().slice(-1500)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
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
  rtPool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_boot", user: RT_USER, password: RT_PW });
  rtPool.on("error", () => undefined);
  queue = new PgTaskQueue(rtPool);
}, 240_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  await rtPool?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(async () => {
  // sikkerhetsnett: en test som feiler midtveis skal ikke etterlate en frys eller et tilbakekall som påvirker den neste
  await admin.query("DELETE FROM owner_control_state WHERE control_kind IN ('connector_freeze', 'credential_revocation')");
});

describe("WP-SECFIX3 boot: ekte main.ts og worker-main.ts som egne prosesser mot ekte Postgres", () => {
  let api: Proc;
  let baseUrl = "";

  beforeAll(async () => {
    const apiPort = await freePort();
    baseUrl = `http://127.0.0.1:${apiPort}`;
    [api, worker] = await Promise.all([
      startAndWait("main.ts", envFor({ JARVIS_API_PORT: apiPort, JARVIS_STRIPE_WEBHOOK_SECRET: STRIPE_WEBHOOK_SECRET }), "jarvis-api listening"),
      startAndWait("worker-main.ts", envFor({ ANTHROPIC_API_KEY: MODEL_KEY, JARVIS_GITHUB_TOKEN: GIT_TOKEN, JARVIS_GIT_ALLOWED_REPOS: REPO }), "jarvis-worker started")
    ]);
  }, 360_000);

  it("api: frys og tilbakekall via den ekte ruten bruker målvurderingene, og tilbakekall av en SEKUNDÆR ref stopper et ekte verktøykall", async () => {
    // 0) utgangspunkt: ingen nøkkel i prosessen gir et fast avslag som ikke er «credential_revoked»
    const baseline = await cloudRead(baseUrl);
    expect(baseline.body["ok"]).toBe(false);
    expect(baseline.body["reason"]).not.toBe("credential_revoked");

    // 1a) frys av en REGISTRERT verktøy-id direkte (verktøylisten kommer fra gatewayen, slik main.ts kobler den inn i målvurderingene)
    expect((await mutate(baseUrl, "freeze_connector", { connector_id: "email", reason: "boot" })).status).toBe(200);
    expect(await stateRows()).toContain("connector_freeze/email");
    expect((await mutate(baseUrl, "unfreeze_connector", { connector_id: "email" })).status).toBe(200);
    expect(await stateRows()).not.toContain("connector_freeze/email");

    // 1b) frys av en connector-REGISTER-id (gmail) oversettes til verktøyet `email`
    const freezeGmail = await mutate(baseUrl, "freeze_connector", { connector_id: "gmail", reason: "boot" });
    expect(freezeGmail.status).toBe(200);
    const rowsAfterFreeze = await stateRows();
    expect(rowsAfterFreeze).toContain("connector_freeze/email");
    expect(rowsAfterFreeze).not.toContain("connector_freeze/gmail");

    // 2) frys av et ukjent mål avvises og skriver ingenting
    const before = await stateRows();
    const freezeUnknown = await mutate(baseUrl, "freeze_connector", { connector_id: "finnes_ikke", reason: "boot" });
    expect(freezeUnknown.status).not.toBe(200);
    expect(await stateRows()).toEqual(before);

    // 3) aliaset git oversettes til github, og eierverktøyet kan aldri fryses
    const freezeGit = await mutate(baseUrl, "freeze_connector", { connector_id: "git", reason: "boot" });
    expect(freezeGit.status).toBe(200);
    expect(await stateRows()).toContain("connector_freeze/github");
    const freezeOwner = await mutate(baseUrl, "freeze_connector", { connector_id: "owner_controls", reason: "boot" });
    expect(freezeOwner.status).not.toBe(200);
    expect(await stateRows()).not.toContain("connector_freeze/owner_controls");

    // 4) en ukjent ref avvises; en kjent SEKUNDÆR ref (Cloudflare konto-id) godtas
    const revokeUnknown = await mutate(baseUrl, "revoke_credential", { credential_ref: "JARVIS_FINNES_IKKE", reason: "boot" });
    expect(revokeUnknown.status).not.toBe(200);
    expect(await stateRows()).not.toContain("credential_revocation/JARVIS_FINNES_IKKE");
    const revokeSecondary = await mutate(baseUrl, "revoke_credential", { credential_ref: "JARVIS_CLOUDFLARE_ACCOUNT_ID", reason: "boot" });
    expect(revokeSecondary.status).toBe(200);
    expect(await stateRows()).toContain("credential_revocation/JARVIS_CLOUDFLARE_ACCOUNT_ID");

    // 5) det ekte verktøykallet (cloudflare.check_token bruker API-token-refen) stoppes av den sekundære refen
    const stopped = await cloudRead(baseUrl);
    expect(stopped.body).toMatchObject({ ok: false, reason: "credential_revoked" });

    // 6) gjenoppretting og opphevelse er alltid tillatt og åpner igjen
    expect((await mutate(baseUrl, "restore_credential", { credential_ref: "JARVIS_CLOUDFLARE_ACCOUNT_ID" })).status).toBe(200);
    expect((await cloudRead(baseUrl)).body["reason"]).not.toBe("credential_revoked");
    expect((await mutate(baseUrl, "unfreeze_connector", { connector_id: "gmail" })).status).toBe(200);
    expect((await mutate(baseUrl, "unfreeze_connector", { connector_id: "git" })).status).toBe(200);
    expect(await stateRows()).toEqual([]);
  }, 400_000);

  it("direkte leser: en webhook-hemmelighet som ruten leser rått leses som fraværende etter tilbakekall (loggens årsakskode, samme svar utad), og gjenoppretting åpner igjen", async () => {
    // positiv kontroll: hemmeligheten finnes og leses, så den ugyldige signaturen er årsaken til avslaget
    const open = await stripeWebhook(baseUrl);
    expect(open.status).toBe(400);
    expect(open.body["error"]).toBe("invalid_signature");
    expect(await refusalReason(api, open)).toBe("stripe:credential_rejected");

    const revoked = await mutate(baseUrl, "revoke_credential", { credential_ref: "JARVIS_STRIPE_WEBHOOK_SECRET", reason: "boot" });
    expect(revoked.status).toBe(200);
    expect(await stateRows()).toContain("credential_revocation/JARVIS_STRIPE_WEBHOOK_SECRET");

    // samme forespørsel etter tilbakekallet: samme svar utad, men ruten leser hemmeligheten som fraværende (tilbakekallet virker)
    const closed = await stripeWebhook(baseUrl);
    expect(closed.status).toBe(open.status);
    expect(closed.body["error"]).toBe(open.body["error"]);
    expect(await refusalReason(api, closed)).toBe("stripe:not_configured");

    expect((await mutate(baseUrl, "restore_credential", { credential_ref: "JARVIS_STRIPE_WEBHOOK_SECRET" })).status).toBe(200);
    const reopened = await stripeWebhook(baseUrl);
    expect(reopened.status).toBe(400);
    expect(reopened.body["error"]).toBe("invalid_signature");
    expect(await refusalReason(api, reopened)).toBe("stripe:credential_rejected");
    expect(await stateRows()).toEqual([]);
  }, 400_000);

  it("worker: en kodejobb i den kjørende worker-prosessen stoppes av modellnøkkel, en sekundær GitHub-ref og frossen github, skrevet av api-prosessen uten omstart", async () => {
    // positiv kontroll: uten kontroller passerer jobben alle sjekkene og når sandboxen (ingen runner er konfigurert, så den lukkede feilen derfra er utfallet)
    const open = await runCodingJob();
    expect(open.status).toBe("failed");
    expect(open.error).toContain("job_container_runner_not_configured");

    // modellnøkkelen tilbakekalt: nektet FØR sandboxen
    expect((await mutate(baseUrl, "revoke_credential", { credential_ref: "ANTHROPIC_API_KEY", reason: "boot" })).status).toBe(200);
    const modelKey = await runCodingJob();
    expect(modelKey.status).toBe("failed");
    expect(modelKey.error).toContain("claude_code_credential_revoked");
    expect(modelKey.error).not.toContain("job_container_runner_not_configured");
    expect((await mutate(baseUrl, "restore_credential", { credential_ref: "ANTHROPIC_API_KEY" })).status).toBe(200);

    // en SEKUNDÆR ref i GitHub-connectoren (App-nøkkelen) tilbakekalt: git-credentialen nektes FØR sandboxen
    expect((await mutate(baseUrl, "revoke_credential", { credential_ref: "JARVIS_GITHUB_APP_PRIVATE_KEY", reason: "boot" })).status).toBe(200);
    const gitRef = await runCodingJob();
    expect(gitRef.status).toBe("failed");
    expect(gitRef.error).toContain("git_auth_revoked");
    expect(gitRef.error).not.toContain("job_container_runner_not_configured");
    expect((await mutate(baseUrl, "restore_credential", { credential_ref: "JARVIS_GITHUB_APP_PRIVATE_KEY" })).status).toBe(200);

    // frossen github (via aliaset git): policyen nekter jobben
    expect((await mutate(baseUrl, "freeze_connector", { connector_id: "git", reason: "boot" })).status).toBe(200);
    const frozen = await runCodingJob();
    expect(frozen.status).toBe("failed");
    expect(frozen.error).toContain("connector_frozen");
    expect(frozen.error).not.toContain("job_container_runner_not_configured");
    expect((await mutate(baseUrl, "unfreeze_connector", { connector_id: "git" })).status).toBe(200);

    // opphevet: jobben når sandboxen igjen
    const reopened = await runCodingJob();
    expect(reopened.error).toContain("job_container_runner_not_configured");
    expect(await stateRows()).toEqual([]);
  }, 600_000);

  it("begge prosessene lever uten oppstartsfeil, og verken passord, nøkler eller webhook-hemmelighet står i loggene", () => {
    for (const [name, proc] of [["api", api], ["worker", worker]] as const) {
      const log = proc.getLog();
      expect(log, name).not.toContain("startup_failed");
      for (const secret of [RT_PW, MODEL_KEY, GIT_TOKEN, STRIPE_WEBHOOK_SECRET]) expect(log, name).not.toContain(secret);
      expect(proc.child.exitCode, name).toBeNull();
    }
  });
});
