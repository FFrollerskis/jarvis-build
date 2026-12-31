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
import { signDeviceProof } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";
import { CANARY, dumpCiRows, insertExpiredExperience, insertSignal, insertSituation, insertTask, insertToolExecution } from "../../../modules/learning/test/support/ci-db.ts";

/**
 * WP-CI1a kobling (FLYT): den EKTE `main.ts` startes som egen prosess (samme kommando som i docker-compose) mot ekte Postgres med alle migrasjoner, som app-rolle uten RLS-omgåelse, med ekte enhetsbevis.
 *   B1  flagget PÅ: kilderader som lå der før oppstart fanges av api-prosessens egen prosjektor (tre kildefamilier), uten rå nyttelast; eierens ruter virker, medlem og annen tenant avvises; læringslaget endrer
 *       ingenting annet (ingen nye verktøyutførelser, oppgaver eller kontrolltilstander); «glem» sletter og kommer ikke tilbake
 *   B2  flagget usatt: ingen ci_-rad, ingen `ci_experience`-linje og rutene finnes ikke (404)
 *   B3  nødbremsen PÅ ved oppstart: prosjektoren hoppes over (logglinje) og skriver ingenting
 *   B4  ukjent flaggverdi: oppstarten nektes (exit 1) og verdien gjengis ikke
 *   C1  eierens CLI som egen prosess: virker med flagget AV, nekter en rolle som omgår RLS, og gjengir aldri en feilmelding
 * Alt er syntetisk; ingen leverandør, ingen modell, ingen nettverk utenfor loopback.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_ci1a_boot_rt";
/** En rolle som omgår RLS: CLI-en skal nekte å bruke den. */
const BYPASS_USER = "jarvis_ci1a_boot_bypass";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const T_MAIN = "tenant-ci1aboot-main";
const T_OTHER = "tenant-ci1aboot-other";
const P_OWNER = "person-ci1aboot-owner";
const P_MEMBER = "person-ci1aboot-member";
const P_OTHER = "person-ci1aboot-other";
const DBS = ["jarvis_ci1a_on", "jarvis_ci1a_off"] as const;

let stopPg: (() => Promise<void>) | undefined;
let pgPort = 0;
const admins = new Map<string, pg.Pool>();
const children: ChildProcess[] = [];
const sources = new Map<string, { taskId: string; toolKey: string; signalId: string; otherTask: string }>();

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
interface Principal { person: string; tenant: string; device: string; keys: KeyPair; token: string }
const principal = (person: string, tenant: string, device: string, keys: KeyPair = newKeys()): Principal => ({ person, tenant, device, keys, token: "" });
const owner = principal(P_OWNER, T_MAIN, "dev-ci1aboot-owner");
/** Samme eier og enhet, men fra talekanalen: signert, og likevel ikke god nok for sletting. */
const ownerVoice = principal(P_OWNER, T_MAIN, "dev-ci1aboot-owner", owner.keys);
const member = principal(P_MEMBER, T_MAIN, "dev-ci1aboot-member");
const other = principal(P_OTHER, T_OTHER, "dev-ci1aboot-other");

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

const processEnv = (database: string): NodeJS.ProcessEnv => ({
  PATH: process.env["PATH"] ?? "",
  HOME: process.env["HOME"] ?? tmpdir(),
  JARVIS_ENV: "dev",
  JARVIS_DB_HOST: "127.0.0.1",
  JARVIS_DB_PORT: String(pgPort),
  JARVIS_DB_NAME: database,
  JARVIS_DB_USER: RT_USER,
  JARVIS_DB_PASSWORD: RT_PW,
  JARVIS_DB_ADMIN_USER: "postgres",
  JARVIS_TENANT_ID: T_MAIN,
  JARVIS_OWNER_PERSON_ID: P_OWNER,
  JARVIS_OWNER_NAME: "Owner"
});

/** Eierens CLI slik `ops/nas/experience-ledger.sh` starter den: egen prosess, ingen flagg satt. */
async function runCli(database: string, extra: Record<string, string>, argv: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "experience-ledger-main.ts"), ...argv], {
    env: { ...processEnv(database), ...extra }, cwd: await mkdtemp(join(tmpdir(), "jarvis-ci1a-cli-")), stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout?.on("data", (buf: Buffer) => { out += buf.toString(); });
  child.stderr?.on("data", (buf: Buffer) => { err += buf.toString(); });
  const code = await new Promise<number | null>((done, fail) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`cli timeout: ${err.slice(-1500)}`)); }, 120_000);
    child.on("close", (exit) => { clearTimeout(timer); done(exit); });
  });
  return { code, out, err };
}

async function spawnApi(database: string, extra: Record<string, string>): Promise<Running> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...processEnv(database), JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_API_PORT: port, ...extra };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], {
    env, cwd: await mkdtemp(join(tmpdir(), "jarvis-ci1a-boot-")), stdio: ["ignore", "pipe", "pipe"]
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

async function authorize(api: Running, who: Principal): Promise<void> {
  const issued = await post(api, "/devices/challenge", { device_id: who.device, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(who.keys.privateKey, { purpose: "session", challenge });
  const granted = await post(api, "/session/authorize", { channel: "web", person_id: who.person, tenant_id: who.tenant, device_id: who.device, memory_space: "personal", device_proof: { challenge, signature } });
  who.token = (granted.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
  expect(who.token, `${who.person}: fikk ikke grant (${granted.status})`).not.toBe("");
}

async function authorizeVoice(api: Running, who: Principal): Promise<void> {
  const issued = await post(api, "/devices/challenge", { device_id: who.device, purpose: "voice_session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(who.keys.privateKey, { purpose: "voice_session", challenge });
  const granted = await post(api, "/voice/session/authorize", { person_id: who.person, tenant_id: who.tenant, device_id: who.device, memory_space: "personal", device_proof: { challenge, signature } });
  who.token = (granted.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
  expect(who.token, `${who.person}: fikk ikke talegrant (${granted.status})`).not.toBe("");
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
  await admin.query(`GRANT jarvis_app TO ${RT_USER}, ${BYPASS_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person'), ('${T_OTHER}','Other','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner'), ('${P_MEMBER}','Member'), ('${P_OTHER}','Other') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner'), ('${P_MEMBER}','${T_MAIN}','member'), ('${P_OTHER}','${T_OTHER}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ci1a-p','${T_MAIN}','personal'), ('sp-ci1a-b','${T_MAIN}','business'), ('sp-ci1a-h','${T_MAIN}','home'), ('sp-ci1a-o','${T_OTHER}','business'), ('sp-ci1a-op','${T_OTHER}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  for (const who of [owner, member, other]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning') ON CONFLICT DO NOTHING",
      [who.device, who.tenant, who.person, who.keys.publicKey.export({ type: "spki", format: "pem" }).toString()]
    );
  }
  // Kilderader FØR oppstart (kanarien står i alle råfeltene): jobb, verktøyutførelse på den og et situasjonssignal i eierens tenant, og en jobb i en ANNEN tenant.
  const taskId = await insertTask(admin, { tenant: T_MAIN, person: P_OWNER });
  const toolKey = await insertToolExecution(admin, { tenant: T_MAIN, person: P_OWNER, tool: "executive", action: "get_connector_status", taskId });
  const situationId = await insertSituation(admin, { tenant: T_MAIN, space: "home" });
  const signalId = await insertSignal(admin, { tenant: T_MAIN, person: P_OWNER, space: "home", situationId });
  const otherTask = await insertTask(admin, { tenant: T_OTHER, person: P_OTHER });
  sources.set(database, { taskId, toolKey, signalId, otherTask });
}

const count = async (database: string, table: string, tenant?: string): Promise<number> => {
  const where = tenant === undefined ? "" : " WHERE tenant_id = $1";
  const { rows } = await admins.get(database)!.query(`SELECT count(*)::int AS n FROM ${table}${where}`, tenant === undefined ? [] : [tenant]);
  return (rows[0] as { n: number }).n;
};
const linesWith = (log: string, needle: string): string[] => log.split("\n").filter((l) => l.includes(needle));
const CI_TABLES = ["ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks"] as const;
const ACTION_TABLES = ["tool_executions", "tasks", "owner_control_state", "situations", "situation_signal_log"] as const;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ci1a-boot-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.query(`CREATE ROLE ${BYPASS_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER BYPASSRLS`);
  await bootstrap.end();
  for (const database of DBS) await seedDatabase(database);
}, 420_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  for (const pool of admins.values()) await pool.end();
  await stopPg?.();
}, 120_000);

describe("WP-CI1a kobling: den ekte main.ts startes som egen prosess", () => {
  it("B1 flagget PÅ: fangst, eierens innsyn og glemming gjennom den ekte sammensetningen, uten rå nyttelast og uten annen virkning", async () => {
    const database = "jarvis_ci1a_on";
    const before = await Promise.all(ACTION_TABLES.map((t) => count(database, t)));
    const api = await listening(database, { JARVIS_CI_EXPERIENCE: "true" });
    try {
      expect(linesWith(api.log(), "\"ci_experience_ledger\"")).toHaveLength(1);
      await waitFor(async () => (await count(database, "ci_experiences", T_MAIN)) >= 3, 90_000, "tre erfaringer fra api-prosessens egen prosjektor", api);
      const { rows } = await admins.get(database)!.query("SELECT source_id, task_family, memory_space_id, outcome_status FROM ci_experiences WHERE tenant_id = $1 ORDER BY source_id", [T_MAIN]);
      expect(rows.map((r) => (r as { source_id: string }).source_id)).toEqual(["situation_signal_log", "tasks", "tool_executions"]);
      // Kun eierens tenant behandles, og ingen rå nyttelast er lagret.
      expect(await count(database, "ci_experiences", T_OTHER)).toBe(0);
      expect(await dumpCiRows(admins.get(database)!)).not.toContain(CANARY);
      // Læringslaget er passivt: ingen nye utførelser, oppgaver, kontrolltilstander eller situasjoner.
      expect(await Promise.all(ACTION_TABLES.map((t) => count(database, t)))).toEqual(before);

      for (const who of [owner, member, other]) await authorize(api, who);
      const listed = await post(api, "/owner/experience-ledger", { grant_token: owner.token, action: "list" });
      expect(listed.status, listed.text).toBe(200);
      expect(listed.cache).toBe("no-store");
      const experiences = (listed.body["data"] as { experiences: Array<Record<string, unknown>> }).experiences;
      expect(experiences).toHaveLength(3);
      expect(listed.text).not.toContain(CANARY);
      for (const path of ["/owner/experience-ledger", "/owner/experience-ledger/forget"]) {
        for (const who of [member, other]) {
          const body = path.endsWith("forget") ? { grant_token: who.token, experience_id: experiences[0]!["experience_id"], confirm: true } : { grant_token: who.token, action: "list" };
          const denied = await post(api, path, body);
          expect({ status: denied.status, error: denied.body["error"] }, `${who.person} ${path}`).toEqual({ status: 403, error: "owner_required" });
          expect(denied.text).not.toContain("exp_");
        }
        const noGrant = await post(api, path, path.endsWith("forget") ? { experience_id: experiences[0]!["experience_id"], confirm: true } : { action: "list" });
        expect(noGrant.status, path).toBe(401);
      }
      expect(await count(database, "ci_experiences", T_MAIN)).toBe(3);

      const stats = await post(api, "/owner/experience-ledger", { grant_token: owner.token, action: "stats" });
      expect(stats.status, stats.text).toBe(200);
      const toolRow = experiences.find((e) => e["source_id"] === "tool_executions")!;
      const id = toolRow["experience_id"] as string;
      const got = await post(api, "/owner/experience-ledger", { grant_token: owner.token, action: "get", experience_id: id });
      expect(got.status, got.text).toBe(200);
      expect(got.text).not.toContain(CANARY);
      // Ugyldig form og uautoriserte felt avvises; identitetsfelt fra klienten nektes av den felles kroppssjekken.
      expect((await post(api, "/owner/experience-ledger", { grant_token: owner.token, action: "purge" })).status).toBe(400);
      expect((await post(api, "/owner/experience-ledger", { grant_token: owner.token, action: "get", experience_id: "exp_x" })).status).toBe(400);
      expect((await post(api, "/owner/experience-ledger", { grant_token: owner.token, action: "list", tenant_id: T_OTHER })).status).toBe(400);
      // Felt som ikke hører til handlingen avvises, de ignoreres ikke.
      for (const body of [{ action: "list", experience_id: id }, { action: "stats", limit: 1 }, { action: "get", experience_id: id, outcome: "SUCCESS" }]) {
        const mixed = await post(api, "/owner/experience-ledger", { grant_token: owner.token, ...body });
        expect({ status: mixed.status, reason: mixed.body["reason"] }, mixed.text).toEqual({ status: 400, reason: "field_not_allowed_for_action" });
      }
      const unconfirmed = await post(api, "/owner/experience-ledger/forget", { grant_token: owner.token, experience_id: id });
      expect({ status: unconfirmed.status, reason: unconfirmed.body["reason"] }).toEqual({ status: 400, reason: "confirm_required" });
      // Sletting krever step-up: eieren fra talekanalen nektes, også med gyldig signert talegrant og confirm.
      await authorizeVoice(api, ownerVoice);
      const byVoice = await post(api, "/owner/experience-ledger/forget", { grant_token: ownerVoice.token, experience_id: id, confirm: true });
      expect({ status: byVoice.status, error: byVoice.body["error"] }, byVoice.text).toEqual({ status: 403, error: "step_up_required" });
      expect(await count(database, "ci_experiences", T_MAIN)).toBe(3);
      const forgotten = await post(api, "/owner/experience-ledger/forget", { grant_token: owner.token, experience_id: id, confirm: true });
      expect(forgotten.status, forgotten.text).toBe(200);
      expect([got.cache, unconfirmed.cache, byVoice.cache, forgotten.cache]).toEqual(["no-store", "no-store", "no-store", "no-store"]);
      expect((forgotten.body["data"] as Record<string, unknown>)["forgotten"]).toBe(true);
      expect(await count(database, "ci_experiences", T_MAIN)).toBe(2);
      expect((await post(api, "/owner/experience-ledger/forget", { grant_token: owner.token, experience_id: id, confirm: true })).status).toBe(404);
      const audit = await admins.get(database)!.query("SELECT type, count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type LIKE 'ci.%' GROUP BY type ORDER BY type", [T_MAIN]);
      expect(audit.rows.map((r) => (r as { type: string }).type)).toEqual(["ci.experience_forgotten", "ci.projection"]);
      expect(linesWith(api.log(), "ci_experience_projection_failed")).toEqual([]);
      expect(linesWith(api.log(), "ci_experience_retention_failed")).toEqual([]);
      expect(api.log()).not.toContain(CANARY);
    } finally {
      await killAndWait(api.child);
    }
    // En omstart fanger IKKE den glemte kilden igjen (sperremerket), og de to andre er ikke duplisert. En utløpt rad som ligger der, fjernes av oppryddingen ved oppstart.
    await insertExpiredExperience(admins.get(database)!, T_MAIN);
    expect(await count(database, "ci_experiences", T_MAIN)).toBe(3);
    const again = await listening(database, { JARVIS_CI_EXPERIENCE: "true" });
    try {
      await waitFor(async () => (await count(database, "ci_experiences", T_MAIN)) === 2, 90_000, "oppryddingen fjerner den utløpte raden", again);
      await new Promise((r) => setTimeout(r, 6_000));
      expect(await count(database, "ci_experiences", T_MAIN)).toBe(2);
      expect(linesWith(again.log(), "ci_experience_projection_failed")).toEqual([]);
      expect(linesWith(again.log(), "ci_experience_retention_failed")).toEqual([]);
    } finally {
      await killAndWait(again.child);
    }
  }, 600_000);

  it("B2 flagget usatt: ingen ci_-rad, ingen ci_experience-linje og ingen rute", async () => {
    const database = "jarvis_ci1a_off";
    const api = await listening(database, {});
    try {
      await new Promise((r) => setTimeout(r, 6_000));
      for (const table of CI_TABLES) expect(await count(database, table), table).toBe(0);
      expect(linesWith(api.log(), "ci_experience")).toEqual([]);
      expect(linesWith(api.log(), "experience-ledger")).toEqual([]);
      await authorize(api, owner);
      for (const path of ["/owner/experience-ledger", "/owner/experience-ledger/forget"]) expect((await post(api, path, { grant_token: owner.token, action: "list" })).status, path).toBe(404);
    } finally {
      await killAndWait(api.child);
    }
  }, 400_000);

  it("B3 nødbremsen PÅ ved oppstart: prosjektoren hoppes over og skriver ingenting", async () => {
    const database = "jarvis_ci1a_off";
    await admins.get(database)!.query("INSERT INTO owner_control_state (control_kind, control_target, reason) VALUES ('kill_switch', 'GLOBAL', 'ci1a-boot-test')");
    const api = await listening(database, { JARVIS_CI_EXPERIENCE: "true" });
    try {
      await waitFor(() => linesWith(api.log(), "experience-ledger-projector").length > 0, 60_000, "logglinjen om hoppet kjøring", api);
      expect(linesWith(api.log(), "experience-ledger-projector")[0]).toContain("sweep_skipped_kill_switch");
      for (const table of CI_TABLES) expect(await count(database, table), table).toBe(0);
    } finally {
      await killAndWait(api.child);
    }
  }, 400_000);

  it("B4 ukjent flaggverdi: oppstarten nektes (exit 1), og verdien gjengis ikke", async () => {
    const value = ["ja", "takk", "gjerne"].join("-");
    const api = await spawnApi("jarvis_ci1a_off", { JARVIS_CI_EXPERIENCE: value });
    try {
      await waitFor(() => api.exit() !== undefined || api.log().includes("jarvis-api listening"), 200_000, "avslutning", api);
      expect(api.exit()).toBe(1);
      expect(api.log()).not.toContain("jarvis-api listening");
      expect(linesWith(api.log(), "startup_failed")).toHaveLength(1);
      expect(linesWith(api.log(), "startup_failed")[0]).toContain("ci_experience_flag_invalid");
      expect(api.log()).not.toContain(value);
    } finally {
      await killAndWait(api.child);
    }
  }, 300_000);

  it("C1 eierens CLI: virker med flagget AV; en rolle som omgår RLS nektes; en databasefeil gjengir aldri meldingen", async () => {
    const ok = await runCli("jarvis_ci1a_off", {}, ["status", "--tenant", T_MAIN]);
    expect(ok, ok.err).toMatchObject({ code: 0 });
    expect(JSON.parse(ok.out)).toMatchObject({ flag: "off", tenant: T_MAIN, stats: {} });

    const bypass = await runCli("jarvis_ci1a_off", { JARVIS_DB_USER: BYPASS_USER }, ["status", "--tenant", T_MAIN]);
    expect({ code: bypass.code, out: bypass.out }, bypass.err).toEqual({ code: 3, out: "" });
    expect(bypass.err).toContain("runtime_db_role_unsafe:");

    const missing = ["jarvis_ci1a", "finnes", "ikke"].join("_");
    const broken = await runCli(missing, {}, ["status", "--tenant", T_MAIN]);
    expect({ code: broken.code, out: broken.out }, broken.err).toEqual({ code: 3, out: "" });
    expect(broken.err).toContain("meldingen gjengis ikke");
    expect(broken.err).not.toContain(missing);
  }, 400_000);
});
