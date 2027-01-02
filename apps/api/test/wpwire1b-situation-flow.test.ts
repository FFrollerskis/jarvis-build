import { randomBytes, randomInt } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-WIRE1b FLYTTEST (eiertenant og avvik): den EKTE sammensetningen. `main.ts` startes som egen prosess mot ekte Postgres (NOSUPERUSER-runtimerolle) med det ekte daglige situasjonssveipet; kun Telegrams HTTP og
 * tikk-intervallet til sveipet byttes utenfra (`support/wire1b-situation-preload.ts`). Syntetiske data; `testet hermetisk` er ikke `VERIFIED i drift`.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = join(API_DIR, "test", "support", "wire1b-situation-preload.ts");
const OWNER = "person-w1bsit-owner";
const OWN = "tenant-w1bsit-own";
const ORG = "tenant-w1bsit-org";
const DB_NAME = "jarvis_w1bsit";
const RT_USER = "jarvis_w1bsit_rt";
const DAY_MS = 86_400_000;
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
let work = "";
let outbox = "";
const procs: ChildProcess[] = [];
let log = "";

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

async function startApi(extra: Record<string, string>): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PW, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: OWN, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(await freePort()),
    JARVIS_OWNER_EXTRA_TENANTS: ORG, JARVIS_TOOL_TURN_MODEL: "off",
    JARVIS_TELEGRAM_TOKEN: `${randomInt(100_000_000, 999_999_999)}:${randomBytes(24).toString("base64url")}`,
    JARVIS_TELEGRAM_CHAT_ID: String(randomInt(100_000_000, 999_999_999)),
    JARVIS_SITUATION_SWEEP_HOUR: "0", W1B_FAST_JOBS: "situation-sweep", W1B_OUTBOX: outbox, ...extra
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", pathToFileURL(PRELOAD).href, join(API_DIR, "src", "main.ts")], { env, cwd: work, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(child);
  const onData = (buf: Buffer): void => { log = (log + buf.toString()).slice(-200_000); };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  await until("api lytter", async () => log.includes("jarvis-api listening") && child.exitCode === null, 150_000);
  return child;
}

async function stopApi(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGKILL");
    setTimeout(done, 8_000).unref();
  });
  log = "";
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until(what: string, probe: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await sleep(250);
  }
  throw new Error(`timeout: ${what}\nlogg:\n${log.slice(-3000)}`);
}

const sent = async (): Promise<string[]> => (await readFile(outbox, "utf8").catch(() => "")).split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { text: string }).text);
const sweepCompleted = async (): Promise<boolean> => (await admin.query("SELECT 1 FROM scheduler_state WHERE job_name = 'situation-sweep' AND completed_at IS NOT NULL")).rowCount === 1;
/** Fjern dagens rad, så samme eller neste prosess kjører sveipet en gang til. */
const rerun = async (): Promise<void> => {
  await admin.query("DELETE FROM scheduler_state WHERE job_name = 'situation-sweep'");
};
const situations = async (tenant: string): Promise<Array<{ domain: string; detection_key: string; delivered: boolean }>> =>
  (await admin.query("SELECT domain, detection_key, inform_delivered_at IS NOT NULL AS delivered FROM situations WHERE tenant_id = $1 ORDER BY detection_key", [tenant])).rows as Array<{ domain: string; detection_key: string; delivered: boolean }>;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-w1bsit-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const [tenant, kind] of [[OWN, "person"], [ORG, "business"]] as const) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, kind]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, tenant]);
    for (const space of ["personal", "business"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
    if (tenant === OWN) continue;
    await admin.query(
      `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, priority, status)
       VALUES ($1, $2, 'business', 'overdue_followup', $3, $4, 'normal', 'open')`,
      [`ol-${tenant}`, tenant, `followup:${tenant}`, `Oppfølging merke-${kind} er forfalt`]
    );
  }
  // Eierens løkke utledes av sveipets deteksjon fra en ekte forfalt oppfølging (en løkke uten grunnlag ville blitt lukket før varsling).
  await admin.query("INSERT INTO business_followups (followup_id, tenant_id, title, due_at) VALUES ('fu-w1bsit', $1, 'merke-person', now() - interval '3 days')", [OWN]);
  await admin.query("INSERT INTO incidents (incident_id, tenant_id, memory_space_id, title, severity) VALUES ('inc-w1bsit', $1, 'business', 'Tjeneste merke-hendelse svikter', 'normal')", [OWN]);
  work = await mkdtemp(join(tmpdir(), "jarvis-w1bsit-"));
  outbox = join(work, "sendt.jsonl");
}, 420_000);

afterAll(async () => {
  for (const child of procs) await stopApi(child);
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("det daglige situasjonssveipet og eierens egen tenant (ekte main.ts)", () => {
  it("AV: kun business-tenanten varsles; PÅ: også eierens løkke og hendelse, én gang hver, og en ny kjøring gir ingen duplikat", { timeout: 400_000 }, async () => {
    const off = await startApi({});
    await until("sveipet (flagg av)", sweepCompleted);
    expect(await situations(OWN)).toEqual([]);
    expect((await situations(ORG)).map((s) => s.delivered)).toEqual([true]);
    const afterOff = await sent();
    expect(afterOff.filter((m) => m.includes("merke-business"))).toHaveLength(1);
    expect(afterOff.filter((m) => m.includes("merke-person") || m.includes("merke-hendelse"))).toEqual([]);
    await stopApi(off);

    await rerun();
    const on = await startApi({ JARVIS_SITUATION_OWNER_TENANT: "on" });
    await until("sveipet (flagg på)", sweepCompleted);
    await until("eierens varsler", async () => (await situations(OWN)).filter((s) => s.delivered).length === 2);
    const afterOn = await sent();
    expect(afterOn.filter((m) => m.includes("merke-person"))).toHaveLength(1);
    expect(afterOn.filter((m) => m.includes("merke-hendelse"))).toHaveLength(1);
    expect(afterOn.filter((m) => m.includes("merke-business"))).toHaveLength(1);
    expect((await situations(OWN)).map((s) => s.domain).sort()).toEqual(["infra", "pipeline"]);

    await rerun();
    await until("sveipet en gang til", sweepCompleted);
    expect(await sent()).toHaveLength(afterOn.length);
    await stopApi(on);

    // Feilstavet verdi slår ingenting på.
    await admin.query("DELETE FROM situations");
    await rerun();
    const odd = await startApi({ JARVIS_SITUATION_OWNER_TENANT: "true" });
    await until("sveipet (verdi «true»)", sweepCompleted);
    expect(await situations(OWN)).toEqual([]);
    await stopApi(odd);
  });

  it("avvik: AV gir ingenting; PÅ (uten eiertenant-flagget) gir ett varsel for kostnadshopp og ett for den stilnede jobben, andre tenanters kostnader teller aldri, og en ny kjøring gir ingen duplikat", { timeout: 400_000 }, async () => {
    await admin.query("DELETE FROM situations");
    await admin.query("DELETE FROM scheduler_state");
    const noon = (daysAgo: number): string => `${new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10)}T12:00:00Z`;
    const cost = (tenant: string, daysAgo: number, ore: number) => admin.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, at) VALUES ($1, 'model:test', $2, $3)", [tenant, ore, noon(daysAgo)]);
    for (let day = 2; day <= 26; day += 1) await cost(OWN, day, 1_000);
    await cost(OWN, 1, 50_000);
    // Organisasjonens kostnader er mye større: teller de med i eierens serie, blir det verken en vanlig dag eller et hopp.
    for (let day = 1; day <= 26; day += 1) await cost(ORG, day, 10_000_000);
    const oslo = (daysAgo: number): string => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date(Date.now() - daysAgo * DAY_MS));
    const job = (name: string, daysAgo: number) =>
      admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, completed_at) VALUES ($1, $2, 'seed', now() - make_interval(days => $3::int))", [name, oslo(daysAgo), daysAgo]);
    const failedRun = (name: string, daysAgo: number) =>
      admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, attempts) VALUES ($1, $2, 'seed', 4)", [name, oslo(daysAgo)]);
    await job("business-open-loop-sweep", 3); // stilnet: sist fullført for tre døgn siden ...
    await failedRun("business-open-loop-sweep", 1); // ... og forsøkt uten å fullføre i går (prosessen gikk)
    await job("memory-retention-sweep", 1); // en frisk jobb
    await job("wire1b-ukjent-jobb", 9); // aldri registrert av prosessen, ellers i samme tilstand
    await failedRun("wire1b-ukjent-jobb", 1);
    // Den stilnede jobben får ikke kjøre i dag (forsøkene er brukt opp), så den forblir stilnet gjennom hele testen.
    await failedRun("business-open-loop-sweep", 0);

    const anomalies = (messages: string[]): string[] => messages.filter((m) => m.includes("AI-bruken") || m.includes("har ikke fullført"));
    const startCount = (await sent()).length;
    const off = await startApi({});
    await until("sveipet (avvik av)", sweepCompleted);
    expect((await situations(OWN)).filter((s) => s.detection_key.startsWith("spend_anomaly:") || s.detection_key.startsWith("job_stale:"))).toEqual([]);
    expect(anomalies((await sent()).slice(startCount))).toEqual([]);
    await stopApi(off);

    await rerun();
    const on = await startApi({ JARVIS_SITUATION_ANOMALY: "on" });
    await until("sveipet (avvik på)", sweepCompleted);
    const messages = anomalies((await sent()).slice(startCount));
    expect(messages).toHaveLength(2);
    expect(messages.filter((m) => m.includes("AI-bruken") && m.includes("ganger høyere"))).toHaveLength(1);
    expect(messages.filter((m) => m.includes("«business-open-loop-sweep»") && m.includes("72 timer"))).toHaveLength(1);
    for (const m of messages) expect(m, "ingen beløp i teksten").not.toMatch(/50\s?000|500[,.]00| øre| kr\b|NOK/i);
    const own = await situations(OWN);
    expect(own.map((s) => [s.domain, s.delivered])).toEqual([["operations", true], ["spend", true]]);
    expect(own.map((s) => s.detection_key.split(":")[0]).sort()).toEqual(["job_stale", "spend_anomaly"]);
    // Uten eiertenant-flagget: eierens åpne løkke og hendelse røres ikke (kun avvikssteget).
    expect((await sent()).slice(startCount).filter((m) => m.includes("merke-person") || m.includes("merke-hendelse"))).toEqual([]);

    const before = (await sent()).length;
    await rerun();
    await until("sveipet en gang til", sweepCompleted);
    expect((await sent()).length).toBe(before);
    await stopApi(on);
  });
});
