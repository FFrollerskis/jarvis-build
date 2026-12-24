import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-UA2a FLYTTEST (BUILDER_COMMON §7b): den EKTE sammensetningen. `worker-main.ts` startes som egne prosesser (samme `node --experimental-transform-types`-kommando som i docker-compose) mot ekte Postgres med en NOSUPERUSER-runtimerolle og
 * en ekte filsystemkilde. Kun de EKSTERNE grensene er utenfor (ingen modelleverandør, ingen skytjeneste, ingen leverandør-transport): filsystemet er ekte, embedding er lokal hash, og kunnskapssynken kjøres av workerens EGEN `KnowledgeSyncRunner`.
 *
 *  W1  flagget PÅ (`JARVIS_KNOWLEDGE_SYNC_STATE=on`): første synk er en full lesing (`full_read`), dokumentene får versjonsmarkør og tilstandsraden finnes, og loggen bærer verken filnavn eller markør;
 *  W2  flagget AV (ikke satt) i en ANNEN worker mot samme database: ingen tilstandsrad, ingen versjonsmarkør, og loggraden har nøyaktig de gamle feltene (ingen sporbar forskjell);
 *  W3  en NY workerprosess (omstart etter at synkintervallet er gått) med flagget PÅ hopper over de uendrede filene på versjonsmarkøren (`unchanged_by_version`, ingen full lesing): tilstanden overlevde prosessen, og ingen duplikater oppstår;
 *  W4  autoritetsgrensen: tilstanden tilhører eier-tenanten og er usynlig for en annen tenant, selv med runtime-rollen.
 * `Testet hermetisk` er ikke `VERIFIED i drift`: ekte leverandørkilder (Drive/e-post) og NAS-kjøring gjenstår (se docs/runbooks/WPUA2_KNOWLEDGE_INTAKE.md).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const T = "tenant-ua2a-wflow";
const OTHER = "tenant-ua2a-wflow-other";
const OWNER = "person-ua2a-wflow-owner";
const RT_USER = "jarvis_ua2a_wflow_rt";
const RT_PASSWORD = "wflow-runtime-pw-123456";
const OLD = 1_700_000_000;
/** Feltene en loggrad for en vellykket synk har uten tilstanden (nøyaktig det `SyncReport` + løperen alltid har). */
const OLD_LOG_KEYS = ["created", "failed", "kind", "memory_space", "msg", "purged", "reactivated", "scanned", "skipped", "source_id", "suppressed", "tombstoned", "unchanged", "updated"];

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let appPool: pg.Pool;
let dbPort = 0;
let base = "";
const procs: Proc[] = [];

class Proc {
  log = "";
  constructor(readonly name: string, readonly child: ChildProcess) {}
  get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
  async stop(signal: NodeJS.Signals): Promise<void> {
    if (this.exited) return;
    await new Promise<void>((done) => {
      this.child.once("exit", () => done());
      this.child.kill(signal);
      setTimeout(() => this.child.kill("SIGKILL"), 8_000).unref();
    });
  }
  /** Loggradene (JSON) for `msg` og kilde. */
  lines(msg: string, sourceId: string): Array<Record<string, unknown>> {
    const found: Array<Record<string, unknown>> = [];
    for (const line of this.log.split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry["msg"] === msg && entry["source_id"] === sourceId) found.push(entry);
      } catch {
        // Ikke en JSON-rad.
      }
    }
    return found;
  }
}

function envFor(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: "jarvis_ua2a_wflow",
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: T, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow",
    ...extra
  };
}

/** Starter `worker-main.ts` som egen prosess og venter til den logger at den er oppe. */
async function startWorker(name: string, sourceId: string, dir: string, flagOn: boolean): Promise<Proc> {
  const cwd = await mkdtemp(join(tmpdir(), `jarvis-ua2a-wflow-${name}-`));
  const env = envFor({
    ...(flagOn ? { JARVIS_KNOWLEDGE_SYNC_STATE: "on" } : {}),
    JARVIS_KNOWLEDGE_FS_ROOTS: base,
    JARVIS_KNOWLEDGE_SOURCES: JSON.stringify([{ id: sourceId, kind: "filesystem", memory_space: "personal", path: dir, sync_interval_minutes: 240 }])
  });
  return new Promise<Proc>((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "worker-main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const proc = new Proc(name, child);
    procs.push(proc);
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`${name}: timeout uten oppstart:\n${proc.log.slice(-2500)}`)); }, 150_000);
    let isReady = false;
    const onData = (buf: Buffer): void => {
      proc.log = (proc.log + buf.toString()).slice(-400_000);
      if (!isReady && proc.log.includes("jarvis-worker started")) {
        isReady = true;
        clearTimeout(timer);
        ok(proc);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      if (!isReady) { clearTimeout(timer); fail(new Error(`${name} avsluttet (exit ${code}) før oppstart:\n${proc.log.slice(-2500)}`)); }
    });
  });
}

async function until<T2>(what: string, probe: () => Promise<T2 | undefined | false> | T2 | undefined | false, timeoutMs = 120_000, everyMs = 1_000): Promise<T2> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (err) { last = err; }
    await sleep(everyMs);
  }
  throw new Error(`timeout: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

async function putFile(dir: string, name: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, text);
  await utimes(path, OLD, OLD);
}
interface DocRow { external_id: string; deleted: boolean; source_version: string | null }
const docs = async (instance: string): Promise<DocRow[]> =>
  (await admin.query("SELECT external_id, deleted, source_version FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY external_id", [T, instance])).rows as DocRow[];
const stateRows = async (instance: string): Promise<string[]> =>
  (await admin.query("SELECT state_kind FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY state_kind", [T, instance])).rows.map((r: { state_kind: string }) => r.state_kind);

let dirOn = "";
let dirOff = "";
let workerOn1: Proc;
let workerOff: Proc;
let workerOn2: Proc;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "jarvis-ua2a-wflow-"));
  dirOn = join(base, "pa");
  dirOff = join(base, "av");
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-wflow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase("jarvis_ua2a_wflow");
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: "jarvis_ua2a_wflow", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  for (const t of [T, OTHER]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Owner')", [OWNER]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, T]);
  appPool = createPool({ host: "127.0.0.1", port: dbPort, database: "jarvis_ua2a_wflow", user: RT_USER, password: RT_PASSWORD });
  for (const target of [dirOn, dirOff]) {
    await putFile(target, "alfa.md", "alfa notat om kaffe og bønner");
    await putFile(target, "bravo.md", "bravo notat om te og urter");
  }
  [workerOn1, workerOff] = await Promise.all([
    startWorker("on-1", "flyt-pa", dirOn, true),
    startWorker("off-1", "flyt-av", dirOff, false)
  ]);
}, 420_000);

afterAll(async () => {
  for (const p of procs) await p.stop("SIGKILL");
  await appPool?.end();
  await admin?.end();
  await stopDb?.();
  await rm(base, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

describe("W1: flagget PÅ i den ekte workeren: første synk er en full lesing med versjonsmarkør og tilstandsrad", () => {
  it("runneren synker kilden uten oppstartsfeil, dokumentene får markør, og loggen bærer verken filnavn eller markør", async () => {
    for (const p of [workerOn1, workerOff]) {
      expect(p.log, p.name).not.toContain("startup_failed");
      expect(p.log, p.name).not.toContain("knowledge_sources_config_rejected");
      expect(p.exited, p.name).toBe(false);
    }
    await until("to dokumenter og en synk-logg for flyt-pa", async () => ((await docs("flyt-pa")).length === 2 && workerOn1.lines("knowledge_source_synced", "flyt-pa").length >= 1 ? true : undefined));
    const rows = await docs("flyt-pa");
    expect(rows.map((d) => d.external_id)).toEqual(["alfa.md", "bravo.md"]);
    expect(rows.every((d) => !d.deleted && d.source_version?.startsWith("fs-v1:") === true)).toBe(true);
    expect(await stateRows("flyt-pa")).toEqual(["listing_watermark"]);
    const first = workerOn1.lines("knowledge_source_synced", "flyt-pa")[0];
    expect(first).toMatchObject({ created: 2, failed: 0, full_read: true });
    expect(first?.["unchanged_by_version"]).toBeUndefined();
    // Personvern i logg: ingen filnavn, ingen versjonsmarkør, ingen innhold.
    for (const needle of ["alfa.md", "bravo.md", "fs-v1:", "kaffe"]) expect(workerOn1.log).not.toContain(needle);
  }, 240_000);
});

describe("W2: flagget AV (standard) i en annen worker mot samme database: ingen sporbar forskjell", () => {
  it("ingen tilstandsrad, ingen versjonsmarkør og en loggrad med nøyaktig de gamle feltene", async () => {
    await until("to dokumenter og en synk-logg for flyt-av", async () => ((await docs("flyt-av")).length === 2 && workerOff.lines("knowledge_source_synced", "flyt-av").length >= 1 ? true : undefined));
    expect((await docs("flyt-av")).map((d) => d.source_version)).toEqual([null, null]);
    expect(await stateRows("flyt-av")).toEqual([]);
    const entry = workerOff.lines("knowledge_source_synced", "flyt-av")[0];
    expect(Object.keys(entry ?? {}).sort()).toEqual(OLD_LOG_KEYS);
    expect(entry).toMatchObject({ created: 2, failed: 0 });
    for (const needle of ["alfa.md", "bravo.md", "fs-v1:", "kaffe"]) expect(workerOff.log).not.toContain(needle);
  }, 240_000);
});

describe("W3: omstart av workeren med flagget PÅ: uendrede filer hoppes over på versjonsmarkøren", () => {
  it("en NY prosess leser ikke filene på nytt (unchanged_by_version), og ingen duplikater oppstår", async () => {
    await workerOn1.stop("SIGTERM");
    // Løperen utsetter første synk etter en omstart til `sync_interval_minutes` er gått siden siste lagrede synk (eksisterende oppførsel, WP-D1: ikke synke på nytt rett etter en omstart). Verten var «nede» lenger enn intervallet: eldre `last_synced_at`
    // (fortsatt før målepunktet, så versjonsgenveien gjelder) gjør kilden forfalt ved første tikk i den nye prosessen.
    await admin.query("UPDATE knowledge_documents SET last_synced_at = now() - interval '5 hours' WHERE tenant_id = $1 AND source_instance_id = 'flyt-pa'", [T]);
    const before = await docs("flyt-pa");
    workerOn2 = await startWorker("on-2", "flyt-pa", dirOn, true);
    let second: Record<string, unknown>;
    try {
      second = await until("synk-logg fra den nye prosessen", () => workerOn2.lines("knowledge_source_synced", "flyt-pa")[0]);
    } catch (err) {
      // Loggen bærer kun tall og faste koder (aldri filnavn eller markør), så den kan vises ved feil.
      throw new Error(`${(err as Error).message}\n--- siste del av loggen fra den nye prosessen:\n${workerOn2.log.slice(-3000)}`);
    }
    expect(second).toMatchObject({ created: 0, updated: 0, unchanged: 2, unchanged_by_version: 2, tombstoned: 0, failed: 0 });
    expect(second["full_read"]).toBeUndefined();
    expect(await docs("flyt-pa")).toEqual(before);
    expect(await stateRows("flyt-pa")).toEqual(["listing_watermark"]);
    for (const needle of ["alfa.md", "bravo.md", "fs-v1:", "kaffe"]) expect(workerOn2.log).not.toContain(needle);
  }, 300_000);
});

describe("W4: autoritetsgrensen i den ekte kjeden", () => {
  it("tilstanden tilhører eier-tenanten: en annen tenant ser ingenting (runtime-rollen, RLS), og det finnes ingen rad for andre tenanter", async () => {
    expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1", [T])).rows[0].n).toBeGreaterThanOrEqual(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id <> $1", [T])).rows[0].n).toBe(0);
    const seenAsOther = await withMemoryTransaction(appPool, OTHER, ["personal"], async (client) => (await client.query("SELECT count(*)::int AS n FROM knowledge_sync_state")).rows[0].n as number);
    expect(seenAsOther).toBe(0);
    const seenAsOwner = await withMemoryTransaction(appPool, T, ["personal"], async (client) => (await client.query("SELECT count(*)::int AS n FROM knowledge_sync_state")).rows[0].n as number);
    expect(seenAsOwner).toBe(1);
  }, 60_000);
});
