import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type IdentityContext } from "@jarvis/contracts";
import { createPool, PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { firstWaveTools, ToolGateway, type ToolTransport } from "@jarvis/tool-gateway";
import { seedOwner } from "../src/seed.ts";
import { insertKnowledgeNeeded, insertTask, TASK_CANARY } from "../../../modules/knowledge-gap/test/support/gap-db.ts";

/**
 * WP-JX7a kobling (FLYT): den EKTE `main.ts` startes som egen prosess (samme kommando som i docker-compose) mot ekte Postgres med alle migrasjoner, som app-rolle uten RLS-omgåelse, med ekte enhetsbevis.
 *   B1  flagget PÅ: `KnowledgeNeeded`-hendelser (testprodusent; samme spørsmål to ganger) og gjentatte feil -> ett hull hver -> eierliste -> avvis; medlem, annen tenant og tale uten step-up avvises; en omstart
 *       lager ingen nye rader
 *   B2  flagget er ikke eksakt «on»: ingen rad, ingen loggline og ingen rute (404)
 *   B3  nødbremsen PÅ ved oppstart: deteksjonen hoppes over (logglinje) og skriver ingenting
 * Kildene får tider regnet fra Node-klokken i testen (den ekte prosessen bruker veggklokken). Alt er syntetisk; ingen leverandør, ingen modell, ingen nettverk utenfor loopback.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_jx7a_boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const T_MAIN = "tenant-jx7aboot-main";
const T_OTHER = "tenant-jx7aboot-other";
const P_OWNER = "person-jx7aboot-owner";
const P_MEMBER = "person-jx7aboot-member";
const P_OTHER = "person-jx7aboot-other";
const DBS = ["jarvis_jx7a_on", "jarvis_jx7a_off"] as const;
const PATHS = ["/owner/knowledge-gaps", "/owner/knowledge-gaps/dismiss"] as const;

let stopPg: (() => Promise<void>) | undefined;
let pgPort = 0;
const admins = new Map<string, pg.Pool>();
const children: ChildProcess[] = [];

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
interface Principal { person: string; tenant: string; device: string; keys: KeyPair; token: string }
const principal = (person: string, tenant: string, device: string, keys: KeyPair = newKeys()): Principal => ({ person, tenant, device, keys, token: "" });
const owner = principal(P_OWNER, T_MAIN, "dev-jx7aboot-owner");
/** Samme eier og enhet, men fra talekanalen: signert, og likevel ikke god nok for å avvise. */
const ownerVoice = principal(P_OWNER, T_MAIN, "dev-jx7aboot-owner", owner.keys);
const member = principal(P_MEMBER, T_MAIN, "dev-jx7aboot-member");
const other = principal(P_OTHER, T_OTHER, "dev-jx7aboot-other");

interface Running { child: ChildProcess; log: () => string; exit: () => number | null | undefined; baseUrl: string }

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

async function spawnApi(database: string, extra: Record<string, string>): Promise<Running> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(pgPort), JARVIS_DB_NAME: database,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PW, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_TENANT_ID: T_MAIN, JARVIS_OWNER_PERSON_ID: P_OWNER, JARVIS_OWNER_NAME: "Owner",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_API_PORT: port, ...extra
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], {
    env, cwd: await mkdtemp(join(tmpdir(), "jarvis-jx7a-boot-")), stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  let text = "";
  let exited: number | null | undefined;
  child.on("exit", (code) => { exited = code; });
  const onData = (buf: Buffer): void => { text += buf.toString(); };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return { child, log: () => text, exit: () => exited, baseUrl: `http://127.0.0.1:${port}` };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string, api: Running): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${what}\n${api.log().slice(-2500)}`);
}

async function listening(database: string, extra: Record<string, string>): Promise<Running> {
  const api = await spawnApi(database, extra);
  await waitFor(() => api.log().includes("jarvis-api listening") || api.exit() !== undefined, 200_000, "api listening", api);
  if (api.exit() !== undefined) throw new Error(`api avsluttet (exit ${String(api.exit())}) før listening:\n${api.log().slice(-2500)}`);
  return api;
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 8_000).unref();
  });
}

async function post(api: Running, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown>; text: string; cache: string | null }> {
  const res = await fetch(`${api.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {}, text, cache: res.headers.get("cache-control") };
}

async function authorize(api: Running, who: Principal, channel: "web" | "voice" = "web"): Promise<void> {
  const purpose = channel === "voice" ? "voice_session" : "session";
  const issued = await post(api, "/devices/challenge", { device_id: who.device, purpose });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(who.keys.privateKey, { purpose, challenge });
  const request = { person_id: who.person, tenant_id: who.tenant, device_id: who.device, memory_space: "personal", device_proof: { challenge, signature } };
  const granted = channel === "voice" ? await post(api, "/voice/session/authorize", request) : await post(api, "/session/authorize", { channel: "web", ...request });
  who.token = (granted.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
  expect(who.token, `${who.person}: fikk ikke grant (${granted.status})`).not.toBe("");
}

async function seedDatabase(database: string): Promise<void> {
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE DATABASE ${database}`);
  await bootstrap.end();
  const admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  admins.set(database, admin);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person'), ('${T_OTHER}','Other','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner'), ('${P_MEMBER}','Member'), ('${P_OTHER}','Other') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner'), ('${P_MEMBER}','${T_MAIN}','member'), ('${P_OTHER}','${T_OTHER}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-jx7a-p','${T_MAIN}','personal'), ('sp-jx7a-b','${T_MAIN}','business'), ('sp-jx7a-h','${T_MAIN}','home'), ('sp-jx7a-op','${T_OTHER}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  for (const who of [owner, member, other]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning') ON CONFLICT DO NOTHING",
      [who.device, who.tenant, who.person, who.keys.publicKey.export({ type: "spki", format: "pem" }).toString()]
    );
  }
  // Kildene FØR oppstart: samme kunnskapsbehov to ganger, en ubetrodd hendelse, tre feilede skrivekall (klasse C) og tre feilede lesekall (klasse A) gjennom den EKTE verktøygatewayen, og tre feilede jobber. Pluss en feilet jobb i en ANNEN tenant.
  const now = Date.now();
  await insertKnowledgeNeeded(admin, { tenant: T_MAIN, person: P_OWNER, questionRef: "kq:boot-1", recordedAt: now - 120_000, impact: "high" });
  await insertKnowledgeNeeded(admin, { tenant: T_MAIN, person: P_OWNER, questionRef: "kq:boot-1", recordedAt: now - 60_000 });
  await insertKnowledgeNeeded(admin, { tenant: T_MAIN, person: P_OWNER, questionRef: "kq:boot-untrusted", trust: "untrusted", recordedAt: now - 60_000 });
  const homeTasks: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    homeTasks.push(await insertTask(admin, { tenant: T_MAIN, person: P_OWNER, spaces: ["home"], status: "completed", finishedAt: now - i * 60_000 }));
    await insertTask(admin, { tenant: T_MAIN, person: P_OWNER, spaces: ["business"], finishedAt: now - i * 60_000 });
    await insertTask(admin, { tenant: T_OTHER, person: P_OTHER, spaces: ["business"], finishedAt: now - i * 60_000 });
  }
  await failThroughGateway(database, homeTasks);
}

/** Feilende leverandørkall gjennom den ekte gatewayen (runtime-rollen): skriving (`create_event`, klasse C) gir ledger-rader, lesing (`read_events`, klasse A) gir ingen. */
async function failThroughGateway(database: string, taskIds: readonly string[]): Promise<void> {
  const app = createPool({ host: "127.0.0.1", port: pgPort, database, user: RT_USER, password: RT_PW });
  app.on("error", () => undefined);
  try {
    const down: ToolTransport = {
      async invoke() {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
      }
    };
    const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch: new KillSwitch(), authority: { owner_person_id: P_OWNER, owner_tenants: [T_MAIN] } });
    const gateway = new ToolGateway(app, policy, { name: "syntetisk", async get() { return "syntetisk"; } });
    for (const tool of firstWaveTools({ calendar: down })) gateway.register(tool);
    const identity: IdentityContext = { person_id: P_OWNER, tenant_id: T_MAIN, memory_space_id: "personal", session_id: "ses-jx7a-boot", device_id: owner.device, channel: "web", auth_strength: "active" };
    const from = new Date().toISOString();
    for (const [i, taskId] of taskIds.entries()) {
      const write = await gateway.execute({ identity, tool_id: "calendar", action: "create_event", parameters: { title: `syntetisk-${i}`, start: from, end: from }, task_id: taskId });
      const read = await gateway.execute({ identity, tool_id: "calendar", action: "read_events", parameters: { from, to: from }, task_id: taskId });
      // Begge skal ha nådd leverandøren og feilet DER (ikke blitt avslått av policyen), ellers beviser lesekallet ingenting.
      for (const result of [write, read]) expect(result, JSON.stringify(result)).toMatchObject({ ok: false, reason: expect.stringContaining("ECONNREFUSED") });
    }
  } finally {
    await app.end();
  }
}

const gapRows = async (database: string, tenant?: string): Promise<Array<Record<string, unknown>>> =>
  (await admins.get(database)!.query(`SELECT * FROM knowledge_gap_requests ${tenant === undefined ? "" : "WHERE tenant_id = $1"} ORDER BY source_kind`, tenant === undefined ? [] : [tenant])).rows as Array<Record<string, unknown>>;
const linesWith = (log: string, needle: string): string[] => log.split("\n").filter((l) => l.includes(needle));
const gapsOf = (response: { body: Record<string, unknown> }): Array<Record<string, unknown>> => (response.body["data"] as { gaps: Array<Record<string, unknown>> }).gaps;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx7a-boot-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();
  for (const database of DBS) await seedDatabase(database);
}, 420_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  for (const pool of admins.values()) await pool.end();
  await stopPg?.();
}, 120_000);

describe("WP-JX7a kobling: den ekte main.ts startes som egen prosess", () => {
  it("B1 flagget PÅ: hendelse og gjentatte feil -> ett hull hver -> eierliste -> avvis, uten rå nyttelast", async () => {
    const database = "jarvis_jx7a_on";
    const api = await listening(database, { JARVIS_KNOWLEDGE_GAP: "on" });
    try {
      await waitFor(async () => (await gapRows(database, T_MAIN)).length >= 3, 90_000, "tre kunnskapshull fra api-prosessens egen deteksjon", api);
      const stored = await gapRows(database, T_MAIN);
      expect(stored.map((r) => r["source_kind"])).toEqual(["knowledge_needed_event", "repeated_task_failure", "repeated_tool_failure"]);
      expect(stored[0]).toMatchObject({ question_ref: "kq:boot-1", impact: "high", status: "open", ex_ref: null, person_id: P_OWNER, memory_space_id: "personal" });
      expect(stored[2]).toMatchObject({ memory_space_id: "home", sensitivity: "PRIVATE", question: "Verktøyet «calendar» (create_event) har feilet gjentatte ganger. Hvilken kunnskap mangler for å bruke det riktig?" });
      // Klasse A (lesing) føres aldri i ledgeren, så et feilet lesekall gir aldri et hull: de tre lesefeilene over finnes ikke noe sted.
      const ledger = await admins.get(database)!.query("SELECT tool_id, action, status, task_id IS NOT NULL AS jobb, count(*)::int AS n FROM tool_executions WHERE tenant_id = $1 GROUP BY 1, 2, 3, 4", [T_MAIN]);
      expect(ledger.rows).toEqual([{ tool_id: "calendar", action: "create_event", status: "failed", jobb: true, n: 3 }]);
      expect(JSON.stringify(stored)).not.toContain("read_events");
      expect(stored[1]).toMatchObject({ memory_space_id: "business", sensitivity: "BUSINESS_CONFIDENTIAL" });
      expect(JSON.stringify(stored)).not.toContain(TASK_CANARY);
      // Kun eierens tenant behandles.
      expect(await gapRows(database, T_OTHER)).toEqual([]);

      for (const who of [owner, member, other]) await authorize(api, who);
      const listed = await post(api, "/owner/knowledge-gaps", { grant_token: owner.token });
      expect(listed.status, listed.text).toBe(200);
      expect(listed.cache).toBe("no-store");
      const gaps = gapsOf(listed);
      expect(gaps).toHaveLength(3);
      expect(listed.text).not.toContain(TASK_CANARY);
      for (const secretish of ["source_digest", "subject_digest", "dedupe_key"]) expect(listed.text, secretish).not.toContain(secretish);
      for (const path of PATHS) {
        for (const who of [member, other]) {
          const body = path.endsWith("dismiss") ? { grant_token: who.token, gap_id: gaps[0]!["gap_id"] } : { grant_token: who.token };
          const denied = await post(api, path, body);
          expect({ status: denied.status, error: denied.body["error"] }, `${who.person} ${path}`).toEqual({ status: 403, error: "owner_required" });
          expect(denied.text).not.toContain("gap_");
        }
        const noGrant = await post(api, path, path.endsWith("dismiss") ? { gap_id: gaps[0]!["gap_id"] } : {});
        expect(noGrant.status, path).toBe(401);
      }
      expect(gapsOf(await post(api, "/owner/knowledge-gaps", { grant_token: owner.token, status: "dismissed" }))).toEqual([]);
      for (const [body, reason] of [[{ status: "alle" }, "status"], [{ limit: 0 }, "limit"]] as const) {
        const bad = await post(api, "/owner/knowledge-gaps", { grant_token: owner.token, ...body });
        expect({ status: bad.status, reason: bad.body["reason"] }, bad.text).toEqual({ status: 400, reason });
      }
      // Identitetsfelt og ukjente felt fra klienten nektes av den felles kroppssjekken.
      expect((await post(api, "/owner/knowledge-gaps", { grant_token: owner.token, tenant_id: T_OTHER })).status).toBe(400);
      expect((await post(api, "/owner/knowledge-gaps/dismiss", { grant_token: owner.token, gap_id: gaps[0]!["gap_id"], person_id: P_OTHER })).status).toBe(400);
      expect((await post(api, "/owner/knowledge-gaps/dismiss", { grant_token: owner.token, gap_id: "gap_x" })).status).toBe(400);
      expect((await post(api, "/owner/knowledge-gaps/dismiss", { grant_token: owner.token, gap_id: `gap_${"0".repeat(32)}` })).status).toBe(404);

      // Å avvise krever step-up: eieren fra talekanalen nektes, også med gyldig signert talegrant.
      const target = stored[0]!["gap_id"] as string;
      await authorize(api, ownerVoice, "voice");
      const byVoice = await post(api, "/owner/knowledge-gaps/dismiss", { grant_token: ownerVoice.token, gap_id: target });
      expect({ status: byVoice.status, error: byVoice.body["error"] }, byVoice.text).toEqual({ status: 403, error: "step_up_required" });
      expect((await gapRows(database, T_MAIN)).filter((r) => r["status"] === "dismissed")).toEqual([]);
      const dismissed = await post(api, "/owner/knowledge-gaps/dismiss", { grant_token: owner.token, gap_id: target });
      expect(dismissed.status, dismissed.text).toBe(200);
      expect(dismissed.cache).toBe("no-store");
      expect(dismissed.body["data"]).toEqual({ dismissed: true });
      const again = await post(api, "/owner/knowledge-gaps/dismiss", { grant_token: owner.token, gap_id: target });
      expect({ status: again.status, error: again.body["error"] }).toEqual({ status: 409, error: "already_closed" });

      const audit = await admins.get(database)!.query("SELECT type FROM audit_events WHERE tenant_id = $1 AND type LIKE 'knowledge_gap.%' ORDER BY type", [T_MAIN]);
      expect(audit.rows.map((r) => (r as { type: string }).type)).toEqual(["knowledge_gap.detected", "knowledge_gap.dismissed"]);
      expect(linesWith(api.log(), "knowledge_gap_detection_failed")).toEqual([]);
      expect(linesWith(api.log(), "knowledge_gap_sweep_failed")).toEqual([]);
      expect(api.log()).not.toContain(TASK_CANARY);
    } finally {
      await killAndWait(api.child);
    }
    // Samme spørsmål på nytt etter avvisningen, og en omstart: det avviste hullet gjenoppstår ikke, og de andre dupliseres ikke.
    await insertKnowledgeNeeded(admins.get(database)!, { tenant: T_MAIN, person: P_OWNER, questionRef: "kq:boot-1", recordedAt: Date.now() - 1_000 });
    const restarted = await listening(database, { JARVIS_KNOWLEDGE_GAP: "on" });
    try {
      await new Promise((r) => setTimeout(r, 6_000));
      const after = await gapRows(database, T_MAIN);
      expect(after.map((r) => r["status"]).sort()).toEqual(["dismissed", "open", "open"]);
      expect(linesWith(restarted.log(), "knowledge_gap_detection_failed")).toEqual([]);
    } finally {
      await killAndWait(restarted.child);
    }
  }, 600_000);

  it("B2 flagget er ikke eksakt «on»: ingen rad, ingen loggline og ingen rute", async () => {
    const database = "jarvis_jx7a_off";
    const api = await listening(database, { JARVIS_KNOWLEDGE_GAP: "ON" });
    try {
      await new Promise((r) => setTimeout(r, 6_000));
      expect(await gapRows(database)).toEqual([]);
      expect(linesWith(api.log(), "knowledge_gap")).toEqual([]);
      expect(linesWith(api.log(), "knowledge-gap")).toEqual([]);
      await authorize(api, owner);
      for (const path of PATHS) expect((await post(api, path, { grant_token: owner.token })).status, path).toBe(404);
    } finally {
      await killAndWait(api.child);
    }
  }, 400_000);

  it("B3 nødbremsen PÅ ved oppstart: deteksjonen hoppes over, men oppryddingen utløper et forfalt hull", async () => {
    const database = "jarvis_jx7a_off";
    await admins.get(database)!.query("INSERT INTO owner_control_state (control_kind, control_target, reason) VALUES ('kill_switch', 'GLOBAL', 'jx7a-boot-test')");
    // Et åpent hull som gikk ut for ti dager siden (innenfor karenstiden: utløper, slettes ikke).
    const day = 86_400_000;
    await admins.get(database)!.query(
      `INSERT INTO knowledge_gap_requests (tenant_id, gap_id, memory_space_id, person_id, source_kind, source_digest, subject_digest, dedupe_key, session_id, trigger_kind, impact, urgency, scope, sensitivity, signal_at, created_at, updated_at, expires_at)
       VALUES ($1, $2, 'personal', $3, 'repeated_task_failure', $4, $4, $4, 'ses-jx7a-old', 'task_failure', 'low', 'routine', 'private', 'PRIVATE', $5, $5, $5, $6)`,
      [T_MAIN, `gap_${"e".repeat(32)}`, P_OWNER, "e".repeat(64), new Date(Date.now() - 40 * day), new Date(Date.now() - 10 * day)]
    );
    const api = await listening(database, { JARVIS_KNOWLEDGE_GAP: "on" });
    try {
      await waitFor(async () => (await gapRows(database))[0]?.["status"] === "expired", 60_000, "det forfalte hullet utløper ved oppstart", api);
      await waitFor(() => linesWith(api.log(), "knowledge-gap-detect").length > 0, 60_000, "logglinjen om hoppet kjøring", api);
      expect(linesWith(api.log(), "knowledge-gap-detect")[0]).toContain("sweep_skipped_kill_switch");
      expect(linesWith(api.log(), "knowledge_gap_sweep")[0]).toContain('"expired":1');
      expect((await gapRows(database)).map((r) => r["status"])).toEqual(["expired"]);
    } finally {
      await killAndWait(api.child);
    }
  }, 400_000);
});
