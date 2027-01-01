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
import { experienceIdFor } from "@jarvis/learning";
import { seedOwner } from "../src/seed.ts";
import { CANARY, dumpCiRows, insertSignal, insertSituation, insertTask, insertToolExecution, rearmToolExecution } from "../../../modules/learning/test/support/ci-db.ts";

/**
 * WP-CI1b, DoD-FLYT (DOD-01, DOD-02, DOD-03) gjennom den EKTE `main.ts` (egen prosess, ekte Postgres med alle migrasjoner, app-rolle, ekte enhetsbevis) med `JARVIS_CI_EXPERIENCE=true`:
 *   DOD-01 erfaringsintegritet: minst tre oppgavefamilier fra ekte kilder; utfall kun med bevis (UNKNOWN uten); omstart og en re-armert utførelse gir fortsatt ÉN erfaring; ingen rå nyttelast.
 *   DOD-02 unnlatelse med kjent tidsgrense: beslutningen fryses ved det som var kjent da; senere data står i egne felt og skrives aldri inn i fortiden.
 *   DOD-03 rettelse i samme økt: eieren sier «dette stemmer ikke» -> hendelse -> delta -> vist -> glem. (Samtale-rettelse og effekt på gjenbruk bygges IKKE her.)
 * Til slutt flagget AV: ingen rute, ingen flate og ingen ny hendelse. Alt er syntetisk; ingen leverandør, ingen modell, ingen nettverk utenfor loopback.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE = "jarvis_ci1b_flow";
const RT_USER = "jarvis_ci1b_flow_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-ci1bflow";
const OWNER = "person-ci1bflow-owner";
const DEVICE = "dev-ci1bflow-owner";
const keys = generateKeyPairSync("ed25519");
const ON: Readonly<Record<string, string>> = Object.freeze({ JARVIS_CI_EXPERIENCE: "true", JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "experience" });
const OFF: Readonly<Record<string, string>> = Object.freeze({ JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "experience" });

let stopPg: (() => Promise<void>) | undefined;
let pgPort = 0;
let admin: pg.Pool;
const children: ChildProcess[] = [];
const sources = { research: "", coding: "", resolved: "", write: "", retried: "", ignored: "", escalated: "", situation: "" };

interface Running { child: ChildProcess; log: () => string; exit: () => number | null | undefined; baseUrl: string }
interface Reply { status: number; body: Record<string, any>; text: string } // eslint-disable-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet

const freePort = (): Promise<string> => new Promise((done, fail) => {
  const server = createServer();
  server.once("error", fail);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const chosen = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => done(String(chosen)));
  });
});

async function boot(extra: Readonly<Record<string, string>>): Promise<Running> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(pgPort), JARVIS_DB_NAME: DATABASE,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PW, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Owner",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_API_PORT: port, ...extra
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-ci1b-flow-")), stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let text = "";
  let exited: number | null | undefined;
  child.on("exit", (code) => { exited = code; });
  const onData = (buf: Buffer): void => { text += buf.toString(); };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const running: Running = { child, log: () => text, exit: () => exited, baseUrl: `http://127.0.0.1:${port}` };
  await waitFor(running, () => running.log().includes("jarvis-api listening") || running.exit() !== undefined, 200_000, "api listening");
  if (running.exit() !== undefined) throw new Error(`api avsluttet (exit ${String(running.exit())}):\n${running.log().slice(-2500)}`);
  return running;
}

async function waitFor(api: Running, cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${what}\n${api.log().slice(-2500)}`);
}

async function stop(api: Running): Promise<void> {
  const { child } = api;
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 8_000).unref();
  });
}

async function post(api: Running, path: string, body: unknown): Promise<Reply> {
  const res = await fetch(`${api.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {}, text };
}

/** Signert eierøkt fra en innrullert enhet (samme vei som eierskjermen). */
async function authorize(api: Running): Promise<string> {
  const issued = await post(api, "/devices/challenge", { device_id: DEVICE, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(keys.privateKey, { purpose: "session", challenge });
  const granted = await post(api, "/session/authorize", { channel: "web", person_id: OWNER, tenant_id: TENANT, device_id: DEVICE, memory_space: "personal", device_proof: { challenge, signature } });
  const token = (granted.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
  expect(token, `ingen grant (${granted.status})`).not.toBe("");
  return token;
}

const q = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await admin.query(sql, params)).rows as T[];
const experienceCount = async (): Promise<number> => Number((await q<{ n: string }>("SELECT count(*) AS n FROM ci_experiences WHERE tenant_id = $1", [TENANT]))[0]!.n);
const rowText = async (table: "ci_experiences" | "ci_missed_opportunities", experienceId: string): Promise<string | undefined> =>
  (await q<{ j: string }>(`SELECT to_jsonb(t)::text AS j FROM ${table} t WHERE tenant_id = $1 AND experience_id = $2`, [TENANT, experienceId]))[0]?.j;
const outcomeOf = async (experienceId: string): Promise<[string, string]> => {
  const row = (await q<{ outcome_status: string; outcome_basis: string }>("SELECT outcome_status, outcome_basis FROM ci_experiences WHERE tenant_id = $1 AND experience_id = $2", [TENANT, experienceId]))[0]!;
  return [row.outcome_status, row.outcome_basis];
};
const correctionEvents = async (): Promise<number> => Number((await q<{ n: string }>("SELECT count(*) AS n FROM events WHERE tenant_id = $1 AND type = 'CorrectionReceived'", [TENANT]))[0]!.n);
const ids = (): Record<"research" | "coding" | "resolved" | "write" | "retried" | "ignored" | "escalated", string> => ({
  research: experienceIdFor(TENANT, "tasks", sources.research), coding: experienceIdFor(TENANT, "tasks", sources.coding),
  resolved: experienceIdFor(TENANT, "tool_executions", sources.resolved), write: experienceIdFor(TENANT, "tool_executions", sources.write), retried: experienceIdFor(TENANT, "tool_executions", sources.retried),
  ignored: experienceIdFor(TENANT, "situation_signal_log", sources.ignored), escalated: experienceIdFor(TENANT, "situation_signal_log", sources.escalated)
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ci1b-flow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.query(`CREATE DATABASE ${DATABASE}`);
  await bootstrap.end();
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: DATABASE, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Flow','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${OWNER}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ci1b-p','${TENANT}','personal'), ('sp-ci1b-b','${TENANT}','business'), ('sp-ci1b-h','${TENANT}','home') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: TENANT, owner_person_id: OWNER, owner_display_name: "Owner" });
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning') ON CONFLICT DO NOTHING",
    [DEVICE, TENANT, OWNER, keys.publicKey.export({ type: "spki", format: "pem" }).toString()]
  );
  // Kildene fra ekte tabeller, lagt inn FØR oppstart (kanarien står i alle råfeltene): to jobber (to profiler), tre verktøyutførelser og to signaler om samme situasjon (ignorert, så eskalert).
  // Verktøyledgeren skriver kun for skrivende handlinger (klasse A journalføres ikke), så radene er klasse B slik produksjonen kan lage dem.
  const who = { tenant: TENANT, person: OWNER };
  const write = { ...who, tool: "executive", action: "resolve_situation" };
  sources.research = await insertTask(admin, who);
  sources.coding = await insertTask(admin, { ...who, contract: { agent_profile: "coding" } });
  sources.resolved = await insertToolExecution(admin, { ...write, taskId: sources.research, resolved: true });
  sources.write = await insertToolExecution(admin, { ...write, taskId: sources.research });
  sources.retried = await insertToolExecution(admin, { ...write, status: "failed", taskId: sources.research });
  sources.situation = await insertSituation(admin, { tenant: TENANT, space: "home" });
  sources.ignored = await insertSignal(admin, { ...who, space: "home", situationId: sources.situation, stage: "ignore", recordedDaysAgo: 3 });
  sources.escalated = await insertSignal(admin, { ...who, space: "home", situationId: sources.situation, stage: "escalate", priority: "high", recordedDaysAgo: 1 });
}, 420_000);

afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("WP-CI1b DoD-flyt gjennom den ekte main.ts", () => {
  it("fangst -> omstart/retry -> unnlatelse -> rett -> vist -> glem -> flagget av", async () => {
    const id = ids();
    const first = await boot(ON);
    try {
      // DOD-01: sju kilderader blir sju erfaringer, fra minst tre oppgavefamilier; utfall kun med bevis.
      await waitFor(first, async () => (await experienceCount()) >= 7, 90_000, "sju erfaringer");
      expect(await experienceCount()).toBe(7);
      const families = (await q<{ task_family: string }>("SELECT DISTINCT task_family FROM ci_experiences WHERE tenant_id = $1", [TENANT])).map((r) => r.task_family);
      expect(families).toEqual(expect.arrayContaining(["agent.readonly", "agent.mutating", "tool.write_reversible", "situation.omission"]));
      // SUCCESS finnes kun med bevis (her: eierens avklaring); «utført» uten bevis er UNKNOWN.
      expect(await outcomeOf(id.resolved)).toEqual(["SUCCESS", "owner_resolved"]);
      expect(await outcomeOf(id.write)).toEqual(["UNKNOWN", "unverified"]);
      expect(await outcomeOf(id.retried)).toEqual(["FAILED", "reported_failure"]);
      for (const unknown of [id.research, id.coding, id.ignored, id.escalated]) expect((await outcomeOf(unknown))[0], unknown).toBe("UNKNOWN");
      expect(await dumpCiRows(admin)).not.toContain(CANARY);

      // DOD-02: beslutningen står med det som var kjent DA; det senere står i egne `later_*`-felt etter tidsgrensen.
      await waitFor(first, async () => (await rowText("ci_missed_opportunities", id.ignored)) !== undefined, 90_000, "unnlatelsen");
      const missed = (await q<{ boundary: string; decided: string; decision_stage: string; later_stage: string; after: boolean }>(
        `SELECT o.hindsight_boundary::text AS boundary, e.observed_at::text AS decided, o.decision_stage, o.later_stage, (o.later_observed_at > o.hindsight_boundary) AS after
           FROM ci_missed_opportunities o JOIN ci_experiences e ON e.tenant_id = o.tenant_id AND e.experience_id = o.experience_id WHERE o.tenant_id = $1`, [TENANT]));
      expect(missed).toEqual([expect.objectContaining({ decision_stage: "ignore", later_stage: "escalate", after: true })]);
      expect(missed[0]!.boundary).toBe(missed[0]!.decided);
    } finally {
      await stop(first);
    }

    // Omstart + retry + ENDA senere data: samme rader, ingen duplikat, og fortiden er urørt.
    await rearmToolExecution(admin, TENANT, sources.retried, "succeeded");
    await insertSignal(admin, { tenant: TENANT, person: OWNER, space: "home", situationId: sources.situation, stage: "act", priority: "high" });
    const pastExperience = await rowText("ci_experiences", id.ignored);
    const pastMissed = await rowText("ci_missed_opportunities", id.ignored);
    const second = await boot(ON);
    try {
      await waitFor(second, async () => (await outcomeOf(id.retried))[1] === "unverified" && (await experienceCount()) >= 8, 90_000, "retry oppdatert og ny kilde fanget");
      await new Promise((r) => setTimeout(r, 3_000));
      expect(await experienceCount()).toBe(8);
      expect(await outcomeOf(id.retried)).toEqual(["UNKNOWN", "unverified"]);
      expect((await q<{ n: string }>("SELECT count(*) AS n FROM ci_experiences WHERE tenant_id = $1 AND source_id = 'tool_executions'", [TENANT]))[0]!.n).toBe("3");
      expect(await rowText("ci_experiences", id.ignored)).toBe(pastExperience);
      expect(await rowText("ci_missed_opportunities", id.ignored)).toBe(pastMissed);

      // DOD-03: rettelsen i samme økt, gjennom de ekte rutene og den ekte eier-flaten.
      const token = await authorize(second);
      const surfaces = await post(second, "/owner/surfaces", { grant_token: token });
      expect(surfaces.body["data"]["surfaces"].map((s: { id: string }) => s.id), surfaces.text).toContain("experience");
      const list = async (): Promise<Array<{ experience_id: string; corrected: boolean }>> => (await post(second, "/owner/experience-ledger", { grant_token: token, action: "list", limit: 100 })).body["data"]["experiences"];
      expect((await list()).every((row) => row.corrected === false)).toBe(true);
      const corrected = await post(second, "/owner/experience-ledger/correct", { grant_token: token, experience_id: id.write, confirm: true });
      expect(corrected.status, corrected.text).toBe(200);
      // Listen viser rettelsen med en gang (hendelsen selv). Ruten sparker prosjektoren, og detaljene fylles deretter; neste ordinære runde er fem minutter unna.
      expect((await list()).find((row) => row.experience_id === id.write)?.corrected).toBe(true);
      await waitFor(second, async () => (await q("SELECT 1 FROM ci_session_deltas WHERE tenant_id = $1", [TENANT])).length === 1, 60_000, "rettelsen projisert");
      const detail = await post(second, "/owner/experience-ledger", { grant_token: token, action: "get", experience_id: id.write });
      expect(detail.body["data"]["corrections"]).toEqual([expect.objectContaining({ confirmation: "confirmed", correction_scope: "memory_space", prior_ref: `experience:${id.write}`, current_outcome: true })]);
      expect(await correctionEvents()).toBe(1);
      expect((await post(second, "/owner/experience-ledger/correct", { grant_token: token, experience_id: id.write, confirm: true })).status).toBe(409);
      expect((await outcomeOf(id.write))[0]).toBe("UNKNOWN");

      const forgotten = await post(second, "/owner/experience-ledger/forget", { grant_token: token, experience_id: id.write, confirm: true });
      expect(forgotten.status, forgotten.text).toBe(200);
      expect((await post(second, "/owner/experience-ledger", { grant_token: token, action: "get", experience_id: id.write })).status).toBe(404);
      expect((await post(second, "/owner/experience-ledger/correct", { grant_token: token, experience_id: id.write, confirm: true })).status).toBe(404);
      expect(await q("SELECT 1 FROM ci_session_deltas WHERE tenant_id = $1", [TENANT])).toEqual([]);
      expect(await experienceCount()).toBe(7);

      const audit = await q<{ type: string }>("SELECT DISTINCT type FROM audit_events WHERE tenant_id = $1 AND type LIKE 'ci.%' ORDER BY type", [TENANT]);
      expect(audit.map((r) => r.type)).toEqual(["ci.experience_corrected", "ci.experience_forgotten", "ci.projection"]);
      expect(second.log()).not.toContain(CANARY);
      expect(second.log()).not.toContain("ci_experience_projection_failed");
    } finally {
      await stop(second);
    }

    // Flagget AV (eier-flaten er på med `experience` listet): ingen rute, flaten er inaktiv og ingen ny hendelse eller rad.
    const before = [await correctionEvents(), await experienceCount()];
    const off = await boot(OFF);
    try {
      const token = await authorize(off);
      for (const path of ["/owner/experience-ledger", "/owner/experience-ledger/correct", "/owner/experience-ledger/forget"]) {
        expect((await post(off, path, { grant_token: token, experience_id: id.resolved, confirm: true })).status, path).toBe(404);
      }
      const surfaces = await post(off, "/owner/surfaces", { grant_token: token });
      expect(surfaces.body["data"]["surfaces"].map((s: { id: string }) => s.id), surfaces.text).not.toContain("experience");
      expect(surfaces.body["data"]["inactive"]).toContainEqual({ id: "experience", reason: "domain_disabled" });
      await new Promise((r) => setTimeout(r, 3_000));
      expect([await correctionEvents(), await experienceCount()]).toEqual(before);
      expect(off.log()).not.toContain("ci_experience");
    } finally {
      await stop(off);
    }
  }, 900_000);
});
