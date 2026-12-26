import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpsServer, type Server } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type JobContract } from "@jarvis/contracts";
import { ConfirmationStore, ProviderVerificationService, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue } from "@jarvis/tasks";

/**
 * WP-MC6b FLYTTESTEN med EKTE prosesser: `main.ts` (api), `worker-main.ts` og eier-CLI-en `ai-egress-main.ts` startes som i drift, mot ekte Postgres (runtime-rollen er et NOSUPERUSER-medlem av `jarvis_app`), med `JARVIS_MC_AI_EGRESS`.
 * Den eneste forfalskningen er leverandøren: en HTTPS-server på loopback som `JARVIS_KIMI_URL` peker på (selvsignert sertifikat generert ved kjøring, betrodd via `NODE_EXTRA_CA_CERTS`). Den teller nøyaktig hva som faktisk forlater prosessen.
 *  A. ukjent flaggverdi: api og worker nekter å starte (kode 1), verdien logges aldri.          B. worker starter med enforce og logger porten.
 *  C. enforce: chat til en ikke-registrert vert nektes FØR noe sendes (0 kall hos leverandøren); eieren godkjenner gjennom den ekte CLI-en + provider-verifisering -> samme chat går ut; `policy-set deny` stenger den igjen - uten omstart.
 *     Et bildekall (api-prosessens ToolGateway) nektes. C2. workerens modellkall og kodejobb nektes. Workerens ToolGateway har ingen produktvei til et medieverktøy og dekkes av strukturvakten (`wpmc6b-ai-callsites`).
 *  D. observe: kallet går ut, «ville nektet» revideres.                                             E. AV: identisk atferd som uten porten (kallet går ut, ingen revisjon, ingen linje).
 * Talesesjonen (`/voice/session/authorize` + `/validate`) bærer Core sin avgjørelse (`egress`) i de samme fasene. IKKE bevist her: tale-gatewayens håndheving (egen test), ekte leverandører (BLOCKED_EXTERNAL), NAS.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_egress_boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-egress-boot";
const PERSON = "person-egress-boot";
const DEVICE = "device-egress-boot";
const DB = "jarvis_egress_boot";
const FLAG = "JARVIS_MC_AI_EGRESS";
/** Bygges ved kjøring: ligner aldri en ekte nøkkel. */
const FAKE_KEY = ["fake", "vendor", randomBytes(6).toString("hex")].join("-");
const REPLY = "svar fra den falske leverandoren";
const MESSAGE = "Fortell meg noe hyggelig om fjellturer."; // (unngå «kort»: finansutvalget låser turen til lokal modell, D-381)

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let pgPort = 0;
let vendor: Server;
let vendorPort = 0;
let certPath = "";
const received: string[] = [];
const children: ChildProcess[] = [];
const deviceKey = generateKeyPairSync("ed25519");

function envFor(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: DB,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_DB_ADMIN_PASSWORD: PG_PW,
    JARVIS_TENANT_ID: TENANT,
    JARVIS_OWNER_PERSON_ID: PERSON,
    JARVIS_OWNER_NAME: "Boot",
    KIMI_API_KEY: FAKE_KEY,
    JARVIS_KIMI_URL: `https://127.0.0.1:${vendorPort}`,
    NODE_EXTRA_CA_CERTS: certPath,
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

function spawnEntry(file: string, env: NodeJS.ProcessEnv, cwd: string, args: string[] = []): { child: ChildProcess; getLog: () => string } {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", file), ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return { child, getLog: () => log };
}

async function startAndWait(file: string, env: NodeJS.ProcessEnv, readyPhrase: string, timeoutMs = 120_000): Promise<{ child: ChildProcess; getLog: () => string }> {
  const p = spawnEntry(file, env, await mkdtemp(join(tmpdir(), "jarvis-egress-")));
  let exited: number | null | undefined;
  p.child.on("exit", (code) => {
    exited = code;
  });
  const t0 = Date.now();
  while (!p.getLog().includes(readyPhrase) && exited === undefined && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 250));
  if (!p.getLog().includes(readyPhrase)) throw new Error(`${file} ble aldri klar («${readyPhrase}», exit ${String(exited)}):\n${p.getLog().slice(-2500)}`);
  return p;
}

async function runToExit(file: string, env: NodeJS.ProcessEnv, args: string[] = [], timeoutMs = 120_000): Promise<{ code: number | null; log: string }> {
  const p = spawnEntry(file, env, await mkdtemp(join(tmpdir(), "jarvis-egress-")), args);
  const code = await new Promise<number | null>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`${file} avsluttet aldri:\n${p.getLog().slice(-2500)}`)), timeoutMs);
    p.child.on("exit", (c) => {
      clearTimeout(timer);
      done(c);
    });
  });
  return { code, log: p.getLog() };
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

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

/** En ekte talesesjon gjennom api-prosessen: enhetsbevis (formål `voice_session`) -> grant + Core sin AI-grense-blokk. */
async function voiceAuthorize(baseUrl: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const issued = await post(baseUrl, "/devices/challenge", { device_id: DEVICE, purpose: "voice_session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(deviceKey.privateKey, { purpose: "voice_session", challenge });
  return post(baseUrl, "/voice/session/authorize", { person_id: PERSON, tenant_id: TENANT, device_id: DEVICE, memory_space: "personal", device_proof: { challenge, signature } });
}

async function voiceValidate(baseUrl: string, grant: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(baseUrl, "/voice/session/validate", { grant_token: (grant["grant"] as { grant_token: string }).grant_token });
}

const voiceRows = async (): Promise<Array<{ type: string; reason: string | null; provider: unknown }>> =>
  (await egressAudit()).filter((r) => r.action === "voice_authorize").map((r) => ({ type: r.type, reason: r.reason, provider: `${String(r.payload["provider_id"])}:${String(r.payload["service"])}` }));

/** Ett ekte chatkall til `kimi` (eierens eksplisitte leverandørvalg) gjennom den ekte api-prosessen. */
async function chat(baseUrl: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(baseUrl, "/chat", { grant_token: await mintGrant(baseUrl), message: MESSAGE, provider: "kimi" });
}

async function egressAudit(): Promise<Array<{ type: string; reason: string | null; action: string | null; payload: Record<string, unknown> }>> {
  return (await admin.query("SELECT type, reason, action, payload FROM audit_events WHERE type IN ('ai_egress.denied', 'ai_egress.would_deny') ORDER BY audit_id")).rows;
}

/** Eierens CLI som EGEN prosess (samme kommando som `ops/nas/ai-egress.sh` kjører i migrate-tjenesten). */
async function cli(...args: string[]): Promise<string> {
  const { code, log } = await runToExit("ai-egress-main.ts", envFor({ [FLAG]: "enforce" }), args);
  if (code !== 0) throw new Error(`cli ${args.join(" ")} ga kode ${String(code)}:\n${log.slice(-2000)}`);
  return log;
}

beforeAll(async () => {
  const certDir = await mkdtemp(join(tmpdir(), "jarvis-egress-cert-"));
  certPath = join(certDir, "cert.pem");
  const keyPath = join(certDir, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  vendor = createHttpsServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, (req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      received.push(raw);
      const body = JSON.parse(raw === "" ? "{}" : raw) as { stream?: boolean };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: REPLY }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>((done) => vendor.listen(0, "127.0.0.1", () => done()));
  const address = vendor.address();
  vendorPort = typeof address === "object" && address !== null ? address.port : 0;

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-egress-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  await leased.postgres.createDatabase(DB);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: DB, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Boot','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Boot') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-egress-boot','${TENANT}','personal') ON CONFLICT DO NOTHING;
  `);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')", [
    DEVICE, TENANT, PERSON, deviceKey.publicKey.export({ type: "spki", format: "pem" }).toString()
  ]);
}, 300_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  vendor?.close();
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("WP-MC6b: ekte prosesser", () => {
  it("A. en ukjent flaggverdi stopper BÅDE api og worker (kode 1); kun koden logges, aldri verdien", async () => {
    for (const file of ["main.ts", "worker-main.ts"]) {
      const { code, log } = await runToExit(file, envFor({ JARVIS_API_PORT: await freePort(), [FLAG]: "Enforce-4711" }));
      expect(code, file).toBe(1);
      expect(log, file).toContain("mc_ai_egress_config_invalid_refusing_to_start");
      expect(log, file).not.toContain("Enforce-4711");
      expect(log, file).not.toContain("mc_ai_egress_enabled");
    }
  }, 300_000);

  it("B. worker-main.ts starter med enforce og kobler inn porten", async () => {
    const { child, getLog } = await startAndWait("worker-main.ts", envFor({ [FLAG]: "enforce" }), "jarvis-worker started");
    const enabled = getLog().split("\n").filter((l) => l.includes("mc_ai_egress_enabled"));
    expect(enabled).toHaveLength(1);
    expect(enabled[0]).toContain('"process":"worker"');
    expect(enabled[0]).toContain('"mode":"enforce"');
    expect(getLog()).not.toContain(RT_PW);
    await killAndWait(child);
  }, 180_000);

  it("C. enforce: nektet før noe sendes -> eieren godkjenner (CLI + provider-verifisering) -> samme kall går ut -> policy deny stenger igjen, uten omstart", async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const api = await startAndWait("main.ts", envFor({ JARVIS_API_PORT: port, [FLAG]: "enforce" }), "jarvis-api listening");
    expect(api.getLog()).toContain("mc_ai_egress_enabled");

    // (1) verten i JARVIS_KIMI_URL er ikke registrert: ingenting forlater prosessen
    const denied = await chat(base);
    expect(denied.status).toBe(200);
    expect(denied.body["routed"]).toBe("blocked");
    expect(String(denied.body["reply"])).toContain("Reglene for AI-grensen");
    expect(received).toHaveLength(0);
    const first = await egressAudit();
    expect(first.at(-1)).toMatchObject({ type: "ai_egress.denied", reason: "endpoint_not_registered", action: "model_gateway" });
    expect(first.at(-1)!.payload).toMatchObject({ provider_id: "kimi", service: "llm", data_class: "S2", locality: "external" });

    // (2) eieren registrerer verten og vilkårene (CLI: dry-run endrer ingenting, --confirm skriver)
    const dry = await cli("registry-set", "--provider", "kimi", "--service", "llm", "--endpoint-hosts", "127.0.0.1", "--reason", "owner_decision");
    expect(dry).toContain("DRY-RUN");
    expect((await chat(base)).body["routed"]).toBe("blocked");
    expect(received).toHaveLength(0);
    await cli("registry-set", "--provider", "kimi", "--service", "llm", "--endpoint-hosts", "127.0.0.1", "--verification", "VERIFIED", "--evidence", "doc-egress-1", "--owner", "platform_operator", "--reason", "owner_decision", "--confirm", "kimi/llm");
    // S2 krever i tillegg organisasjonens egen provider-verifisering
    expect((await chat(base)).body["routed"]).toBe("blocked");
    expect((await egressAudit()).at(-1)).toMatchObject({ reason: "org_verification_missing" });
    expect(received).toHaveLength(0);
    // taleøkten: registeret sier openai tale er verifisert, men S2 krever organisasjonens egen verifisering -> ingen ekstern taletjeneste, og nektingen revideres ved autorisasjon
    const voiceBefore = await voiceAuthorize(base);
    expect(voiceBefore.status).toBe(200);
    expect(voiceBefore.body["egress"]).toEqual({ mode: "enforce", allowed: [] });
    expect((await voiceRows()).map((r) => r.provider).sort()).toEqual(["openai:stt", "openai:tts"]);
    expect((await voiceRows()).every((r) => r.type === "ai_egress.denied" && r.reason === "org_verification_missing")).toBe(true);

    const verifications = new ProviderVerificationService(admin);
    await verifications.seedForOrganization(TENANT, ["kimi", "openai"], "person:owner-1");
    for (const provider of ["kimi", "openai"]) {
      for (const row of await verifications.list(TENANT, { provider })) {
        await verifications.start(TENANT, row.verification_id, "person:owner-1", null);
        await verifications.pass(TENANT, row.verification_id, "person:owner-1", `doc:${row.kind}`, null);
      }
    }
    const voiceAfter = await voiceAuthorize(base);
    expect(voiceAfter.body["egress"]).toEqual({ mode: "enforce", allowed: ["openai:stt", "openai:tts"] });
    const rowsBeforeValidate = (await egressAudit()).length;
    const validated = await voiceValidate(base, voiceAfter.body);
    expect(validated.status).toBe(200);
    expect(validated.body).toMatchObject({ ok: true, egress: { mode: "enforce", allowed: ["openai:stt", "openai:tts"] } });
    const status = await cli("status", "--tenant", TENANT);
    expect(status).toContain("kimi/llm: S1: tillatt; S2: tillatt");

    // (3) samme kall går nå ut (registeret leses av runtime-rollen under RLS; ingen omstart)
    const allowed = await chat(base);
    expect(allowed.body["routed"]).not.toBe("blocked");
    expect(String(allowed.body["reply"])).toContain(REPLY);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("fjellturer");

    // (4) eierens rute (signert web-sesjon = step-up): status viser at det er åpent, og `deny` stenger igjen
    const ownerStatus = await post(base, "/owner/ai-egress", { grant_token: await mintGrant(base), action: "status" });
    expect(ownerStatus.status).toBe(200);
    const providers = (ownerStatus.body["data"] as { providers: Array<Record<string, unknown>> }).providers;
    expect(providers.find((r) => r["provider_id"] === "kimi")).toMatchObject({ s1: "allowed", s2: "allowed", verification_status: "VERIFIED" });
    const closed = await post(base, "/owner/ai-egress", { grant_token: await mintGrant(base), action: "deny", provider: "kimi" });
    expect(closed.status).toBe(200);
    expect(closed.body["data"]).toMatchObject({ provider_id: "kimi", decision: "deny", policy_version: 1 });
    expect((await chat(base)).body["routed"]).toBe("blocked");
    expect((await egressAudit()).at(-1)).toMatchObject({ reason: "org_policy_deny" });
    expect(received).toHaveLength(1);
    // nekting av openai slår inn ved neste revalidering av den LØPENDE taleøkten (ren lesing: ingen nye revisjonsrader)
    await post(base, "/owner/ai-egress", { grant_token: await mintGrant(base), action: "deny", provider: "openai" });
    const rowsAfterDeny = (await egressAudit()).length;
    expect((await voiceValidate(base, voiceAfter.body)).body).toMatchObject({ ok: true, egress: { mode: "enforce", allowed: [] } });
    expect((await egressAudit()).length).toBe(rowsAfterDeny);
    expect(rowsBeforeValidate).toBeGreaterThan(0);

    // (5) et bildekall (eierens bekreftelse, utført i api-prosessens ToolGateway) nektes FØR hemmeligheten hentes: nekt av `openai` gjelder også underproduktet. Uten porten ville kallet stoppet på manglende nøkkel i stedet.
    const call = { tool_id: "openai_images", action: "generate_image", parameters: { prompt: "et rolig fjellvann" } };
    const card = await new ConfirmationStore(admin).requestPending(call, { tenant_id: TENANT, person_id: PERSON }, ["owner_request"]);
    const image = await post(base, "/confirmations", { grant_token: await mintGrant(base), action: "decide", parameters: { confirmation_id: card.confirmation_id, decision: "approve" } });
    expect(image.status).toBe(409);
    expect(image.body["data"]).toMatchObject({ result: { ok: false, reason: "ai_egress_denied" } });
    expect((await egressAudit()).at(-1)).toMatchObject({ type: "ai_egress.denied", reason: "org_policy_deny", action: "tool_gateway", payload: { provider_id: "openai_images", service: "image" } });
    expect(received).toHaveLength(1);
    expect(api.getLog()).not.toContain(FAKE_KEY);
    await killAndWait(api.child);
  }, 600_000);

  it("C2. enforce: modellkallet og kodejobbens direkte nøkkelvei nektes i den EKTE worker-prosessen; ingenting forlater den", async () => {
    const contract = (task_id: string, agent_profile: "executive" | "coding", data: Record<string, string>): JobContract => ({
      task_id, owner_person_id: PERSON, tenant_id: TENANT, goal: "Flytttest", acceptance_criteria: ["utført"], input: { data, trust_level: "trusted", provenance: "boot-flow" },
      allowed_tools: [], allowed_memory_spaces: [], allowed_network_targets: [], agent_profile, model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 5
    });
    const queue = new PgTaskQueue(admin);
    const before = (await egressAudit()).length;
    const sent = received.length;
    const worker = await startAndWait("worker-main.ts", envFor({ [FLAG]: "enforce", JARVIS_GIT_ALLOWED_REPOS: "acme/widget" }), "jarvis-worker started");
    await queue.enqueue(TENANT, contract("task-egress-exec", "executive", { prompt: MESSAGE }));
    await queue.enqueue(TENANT, contract("task-egress-code", "coding", { repo_url: "https://github.com/acme/widget" }));
    const finished = async (): Promise<Array<{ task_id: string; status: string; last_error: string | null }>> => (await admin.query("SELECT task_id, status, last_error FROM tasks ORDER BY task_id")).rows;
    const deadline = Date.now() + 120_000;
    while ((await finished()).some((t) => t.status !== "failed" && t.status !== "completed") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    const tasks = await finished();
    expect(tasks.map((t) => [t.task_id, t.status]), worker.getLog().slice(-2500)).toEqual([["task-egress-code", "failed"], ["task-egress-exec", "failed"]]);
    expect(tasks[0]?.last_error).toContain("ai_egress_denied");
    const rows = (await egressAudit()).slice(before);
    expect(rows.every((r) => r.type === "ai_egress.denied")).toBe(true);
    expect(rows).toContainEqual(expect.objectContaining({ action: "model_gateway", reason: "org_policy_deny", payload: expect.objectContaining({ provider_id: "kimi", service: "llm" }) }));
    expect(rows).toContainEqual(expect.objectContaining({ action: "coding_agent", payload: expect.objectContaining({ provider_id: "anthropic", service: "llm" }) }));
    expect(received).toHaveLength(sent);
    expect(worker.getLog()).not.toContain(FAKE_KEY);
    await killAndWait(worker.child);
  }, 300_000);

  it("D. observe: kallet går ut som før, «ville nektet» revideres", async () => {
    const port = await freePort();
    const api = await startAndWait("main.ts", envFor({ JARVIS_API_PORT: port, [FLAG]: "observe" }), "jarvis-api listening");
    const before = (await egressAudit()).length;
    const sent = received.length;
    const result = await chat(`http://127.0.0.1:${port}`);
    expect(String(result.body["reply"])).toContain(REPLY);
    expect(received.length).toBe(sent + 1);
    const rows = await egressAudit();
    expect(rows.length).toBeGreaterThan(before);
    expect(rows.at(-1)).toMatchObject({ type: "ai_egress.would_deny", reason: "org_policy_deny" });
    await killAndWait(api.child);
  }, 300_000);

  it("E. AV (usatt): samme kall går ut, ingen revisjon og ingen linje om porten", async () => {
    const port = await freePort();
    const api = await startAndWait("main.ts", envFor({ JARVIS_API_PORT: port }), "jarvis-api listening");
    const before = (await egressAudit()).length;
    const sent = received.length;
    const result = await chat(`http://127.0.0.1:${port}`);
    expect(String(result.body["reply"])).toContain(REPLY);
    expect(received.length).toBe(sent + 1);
    // taleøkten uten flagget: ingen `egress` i svaret (som før)
    const voice = await voiceAuthorize(`http://127.0.0.1:${port}`);
    expect(voice.status).toBe(200);
    expect(Object.keys(voice.body).sort()).toEqual(["grant", "ok"]);
    expect(Object.keys((await voiceValidate(`http://127.0.0.1:${port}`, voice.body)).body).sort()).toEqual(["expires_at_ms", "ok"]);
    expect(await egressAudit()).toHaveLength(before);
    expect(api.getLog()).not.toContain("ai_egress");
    // ruten finnes ikke uten flagget (identisk med main)
    expect((await post(`http://127.0.0.1:${port}`, "/owner/ai-egress", { grant_token: await mintGrant(`http://127.0.0.1:${port}`), action: "status" })).status).toBe(404);
    await killAndWait(api.child);
  }, 300_000);
});
