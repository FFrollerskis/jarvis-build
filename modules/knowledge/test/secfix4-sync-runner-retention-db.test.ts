import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { KnowledgeEntityIndexer } from "../src/entity-indexer.ts";
import { KnowledgeSourceRegistry } from "../src/registry.ts";
import { KnowledgeRetentionService } from "../src/retention.ts";
import { parseKnowledgeSources, type ConfiguredKnowledgeSource } from "../src/source-config.ts";
import { HELD_PURGE_EVERY_MS, KnowledgeSyncRunner, type KnowledgeSyncRunnerDeps } from "../src/sync-runner.ts";

/**
 * WP-SECFIX4b: oppbevaring (`retention_days`) mens porten `shouldRun` er stengt (i drift: nødbremsen på eller ulesbar). Sletting av utløpt innhold er ikke en utadrettet effekt, så den kjører likevel - KUN mot databasen: ingen kildebygging,
 * ingen `preflight`, ingen synk, ingen embeddinger og ingen modellpass. Med porten åpen er alt som før (én sletting per synk, aldri to). Hver kildes sletting går for seg: en som henger stanser ingen andre kilder, og bare den kilden hoppes over av
 * synken til den er ferdig. Ekte Postgres som app-rolle, ekte synk og ekte oppbevaringstjeneste.
 */
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let appConfig: { host: string; port: number; database: string; user: string; password: string };
const embedding = new LocalHashEmbedding();
let base: string;

const TENANT = "tenant-sfx4b-ret";
const PERSON = "person-sfx4b-ret";
const identityFor = (source: ConfiguredKnowledgeSource): IdentityContext => ({
  person_id: PERSON, tenant_id: TENANT, memory_space_id: source.memory_space, session_id: `sess-ret-${source.id}`, device_id: "dev-ret", channel: "api", auth_strength: "active"
});
const DAY = 86_400_000;
const START = Date.parse("2026-11-01T12:00:00Z");

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "jarvis-sfx4b-ret-"));
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sfx4b-ret-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopEmbeddedPostgres = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sfx4b_ret LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_sfx4b_ret");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','T','person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','P');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${PERSON}','${TENANT}');
  `);
  appConfig = { host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sfx4b_ret", password: "pw2" };
  appPool = createPool(appConfig);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stopEmbeddedPostgres?.();
  await rm(base, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

afterEach(() => { vi.restoreAllMocks(); });

/** Gjør en kildemappe med to filer (endret for én dag siden etter testklokken) og konfigurerer kilden. */
async function sourceDir(name: string): Promise<string> {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  const stamp = new Date(START - DAY);
  for (const [file, text] of [["a.md", "Testnotat om hagen og fremdriften."], ["b.md", "Testnotat om båten og vedlikeholdet."]] as const) {
    await writeFile(join(root, file), text);
    await utimes(join(root, file), stamp, stamp);
  }
  return root;
}

interface Rig {
  runner: KnowledgeSyncRunner;
  clock: { now: Date };
  gate: { fn: () => Promise<boolean> };
  logs: Array<Record<string, unknown>>;
  calls: { build: number; preflight: number };
  /** Id-ene til kildene som faktisk ble bygget for synk, i rekkefølge. */
  built: string[];
}

/** En løper med en port testen styrer, og tellere for alt som kan nå utenfor databasen. */
async function rig(entries: Array<{ id: string; retention_days?: number; sync_interval_minutes?: number }>, overrides: Partial<KnowledgeSyncRunnerDeps> = {}): Promise<Rig> {
  const configured = [] as unknown[];
  for (const entry of entries) {
    configured.push({ ...entry, kind: "filesystem", memory_space: "personal", path: await sourceDir(entry.id) });
  }
  const sources = parseKnowledgeSources(JSON.stringify(configured), { tenant_id: TENANT, fs_roots: [base], google_account: "konto@example.invalid", github_repo: "eier/repo", github_unlocked: false });
  const registry = new KnowledgeSourceRegistry(sources.map((s) => s.config));
  const clock = { now: new Date(START) };
  const gate = { fn: async (): Promise<boolean> => true };
  const logs: Array<Record<string, unknown>> = [];
  const calls = { build: 0, preflight: 0 };
  const built: string[] = [];
  const runner = new KnowledgeSyncRunner({
    pool: appPool, embeddings: embedding, sources, identityFor,
    buildSource: (source, identity) => { calls.build += 1; built.push(source.id); return registry.build(source.config.tenant_id, source.memory_space, source.id, { identity }); },
    preflight: async () => { calls.preflight += 1; return null; },
    shouldRun: () => gate.fn(),
    now: () => clock.now,
    log: (entry) => logs.push(entry),
    tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0,
    ...overrides
  });
  runner.start(); // seeder tidsplanen; tidtakeren stoppes, testen kaller tick() selv
  runner.stop();
  return { runner, clock, gate, logs, calls, built };
}

const run = async (r: Rig): Promise<void> => { await r.runner.tick(); await r.runner.idle(); };
const countRows = async (table: "knowledge_documents" | "knowledge_embeddings", sourceId: string): Promise<number> => {
  const sql = table === "knowledge_documents"
    ? "SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2"
    : "SELECT count(*)::int AS n FROM knowledge_embeddings e JOIN knowledge_documents d ON d.knowledge_document_id = e.knowledge_document_id AND d.tenant_id = e.tenant_id WHERE e.tenant_id = $1 AND d.source_instance_id = $2";
  return ((await adminPool.query(sql, [TENANT, sourceId])).rows[0] as { n: number }).n;
};
const ticks = (r: Rig): void => { r.clock.now = new Date(r.clock.now.getTime() + 40 * DAY); };

/** Løftet er ferdig innen `ms`? (`false` = det henger fortsatt.) */
const settles = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

async function until(condition: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition_not_met");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** De første `count` kallene til oppbevaringstjenesten blir stående til `release(nr)` (standard det første); senere kall går til den ekte. */
function hungPurge(count = 1) {
  const releases: Array<() => void> = [];
  const spy = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
  for (let i = 0; i < count; i += 1) {
    const held = new Promise<void>((resolve) => { releases.push(resolve); });
    spy.mockImplementationOnce(async () => {
      await held;
      return { documents: 0, embeddings: 0, links: 0, entities: 0, evidence: 0, batches: 0 };
    });
  }
  return { spy, release: (nr = 0): void => releases[nr]?.() };
}

/** Bytter ut låsegrensen slettingen under stengt port ber om (testen styrer hvor lenge en radlås holder den); `asked` er grensen som faktisk ble bedt om, per kall. `before` kan holde et kall tilbake. */
function overrideLockTimeout(ms: number, before?: (sourceId: string) => Promise<void> | undefined) {
  const asked: Array<number | undefined> = [];
  const real = KnowledgeRetentionService.prototype.purgeExpired;
  const spy = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired").mockImplementation(async function (this: KnowledgeRetentionService, identity, space, source, days, options) {
    asked.push(options?.lockTimeoutMs);
    await before?.(source.source_instance_id);
    return real.call(this, identity, space, source, days, options?.lockTimeoutMs === undefined ? options : { ...options, lockTimeoutMs: ms });
  });
  return { spy, asked };
}

/** Antall av testrollens tilkoblinger som venter på en databaselås. */
const lockWaiters = async (): Promise<number> =>
  ((await adminPool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'jarvis_sfx4b_ret' AND wait_event_type = 'Lock'")).rows[0] as { n: number }).n;

const statusOf = (r: Rig, id: string) => r.runner.status().find((s) => s.id === id)!;

describe("SECFIX4b oppbevaring med stengt port: utløpt innhold slettes, ingenting annet skjer", () => {
  it.each([
    ["porten sier nei (bremsen PÅ)", async (): Promise<boolean> => false],
    ["porten kaster (bremsen ULESBAR)", async (): Promise<boolean> => { throw new Error("pg down (test)"); }]
  ])("%s: utløpte dokumenter og deres embeddinger slettes; kilden bygges ikke, preflight og embedding kalles ikke; kilder uten frist rører den ikke", async (_label, closed) => {
    const id = `ret-closed-${_label.includes("PÅ") ? "on" : "unreadable"}`;
    const r = await rig([{ id, retention_days: 30 }, { id: `${id}-uten` }]);
    await run(r);
    expect([await countRows("knowledge_documents", id), await countRows("knowledge_documents", `${id}-uten`)]).toEqual([2, 2]);
    expect(await countRows("knowledge_embeddings", id)).toBeGreaterThanOrEqual(2);

    ticks(r); // 41 dager: innholdet er utløpt, og begge kildene er forfalt for synk
    r.gate.fn = closed;
    const embed = vi.spyOn(embedding, "embed");
    const before = { ...r.calls };
    const due = r.runner.status().map((s) => s.next_due_at);
    await run(r);

    expect(await countRows("knowledge_documents", id), "utløpt innhold er fysisk slettet").toBe(0);
    expect(await countRows("knowledge_embeddings", id), "og embeddingene").toBe(0);
    expect(await countRows("knowledge_documents", `${id}-uten`), "en kilde uten retention_days røres ikke").toBe(2);
    expect(r.calls, "ingen kildebygging og ingen preflight").toEqual(before);
    expect(embed).not.toHaveBeenCalled();
    expect(r.runner.status().map((s) => s.next_due_at), "tidsplanen er urørt: synken tar igjen når porten åpner").toEqual(due);
    expect(r.logs.filter((l) => l["msg"] === "knowledge_source_purged_while_held_back")).toEqual([
      { msg: "knowledge_source_purged_while_held_back", source_id: id, kind: "filesystem", memory_space: "personal", purged: 2 }
    ]);
  }, 30_000);

  it("høyst hvert 30. minutt mens porten er stengt: straks første gang, ikke på neste tikk, igjen etter intervallet", async () => {
    const id = "ret-cadence";
    const r = await rig([{ id, retention_days: 30 }]);
    await run(r);
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
    r.gate.fn = async () => false;
    ticks(r);
    await run(r);
    expect(purge).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i += 1) {
      r.clock.now = new Date(r.clock.now.getTime() + 30_000);
      await run(r);
    }
    expect(purge, "ikke på hvert tikk").toHaveBeenCalledTimes(1);
    r.clock.now = new Date(r.clock.now.getTime() + HELD_PURGE_EVERY_MS);
    await run(r);
    expect(purge, "igjen etter intervallet").toHaveBeenCalledTimes(2);
    expect(HELD_PURGE_EVERY_MS).toBe(30 * 60_000);
  }, 30_000);

  it("hver kilde har sin egen frist: 10 dager gamle dokumenter overlever en stengt runde mot frist 30 og slettes mot frist 7", async () => {
    const r = await rig([{ id: "ret-30", retention_days: 30 }, { id: "ret-7", retention_days: 7 }]);
    await run(r); // filene er én dag gamle: begge kildene indekseres
    r.clock.now = new Date(START + 9 * DAY); // og er nå 10 dager gamle
    r.gate.fn = async () => false;
    await run(r);
    expect([await countRows("knowledge_documents", "ret-30"), await countRows("knowledge_documents", "ret-7")]).toEqual([2, 0]);
    expect(await countRows("knowledge_embeddings", "ret-30")).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("«kjør nå» med stengt port gir fortsatt held_back, og sletter ikke noe", async () => {
    const r = await rig([{ id: "ret-runnow", retention_days: 30 }]);
    await run(r);
    ticks(r);
    r.gate.fn = async () => false;
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
    expect(await r.runner.runNow("ret-runnow")).toEqual({ status: "skipped", reason: "held_back" });
    expect(purge).not.toHaveBeenCalled();
    expect(await countRows("knowledge_documents", "ret-runnow")).toBe(2);
  }, 30_000);

  it("en feil for én kilde (identiteten kaster) stopper ikke de andre og logges uten innhold", async () => {
    const r = await rig([{ id: "ret-fail-a", retention_days: 30 }, { id: "ret-fail-b", retention_days: 30 }]);
    await run(r);
    ticks(r);
    r.gate.fn = async () => false;
    const real = KnowledgeRetentionService.prototype.purgeExpired;
    vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired").mockImplementation(function (this: KnowledgeRetentionService, identity, space, source, days, options) {
      return source.source_instance_id === "ret-fail-a" ? Promise.reject(new Error("pg down (test) hemmelig innhold")) : real.call(this, identity, space, source, days, options);
    });
    await run(r);
    expect([await countRows("knowledge_documents", "ret-fail-a"), await countRows("knowledge_documents", "ret-fail-b")]).toEqual([2, 0]);
    expect(r.logs.filter((l) => l["msg"] === "knowledge_source_purge_failed")).toEqual([{ msg: "knowledge_source_purge_failed", source_id: "ret-fail-a", kind: "filesystem", memory_space: "personal" }]);
  }, 30_000);
});

describe("SECFIX4b oppbevaring og åpen port: som før, ingen dobbel sletting, ingen kappløp, og en hengende sletting stanser bare sin egen kilde", () => {
  it("med porten åpen kalles slettingen nøyaktig ÉN gang per synk (den i synken); tikk uten forfalt kilde sletter ikke", async () => {
    const r = await rig([{ id: "ret-open", retention_days: 30, sync_interval_minutes: 60 }]);
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
    await run(r);
    expect(purge).toHaveBeenCalledTimes(1);
    await run(r); // ikke forfalt
    expect(purge).toHaveBeenCalledTimes(1);
    r.clock.now = new Date(r.clock.now.getTime() + 61 * 60_000);
    await run(r); // forfalt igjen
    expect(purge).toHaveBeenCalledTimes(2);
    expect(purge.mock.calls.map((c) => c[4]?.lockTimeoutMs), "den ordinære synkens sletting har ingen låsegrense").toEqual([undefined, undefined]);
    expect(r.logs.filter((l) => String(l["msg"]).includes("held_back"))).toEqual([]);
  }, 30_000);

  it("en kilde med en synk i gang slettes ikke av den stengte runden (synken sletter selv)", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const r = await rig([{ id: "ret-inflight", retention_days: 30 }], { preflight: async () => { await held; return null; } });
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
    await r.runner.tick(); // synken er i gang (står i preflight)
    r.gate.fn = async () => false;
    await r.runner.tick();
    expect(purge).not.toHaveBeenCalled();
    release();
    await r.runner.idle();
    expect(purge, "synken sletter selv etterpå").toHaveBeenCalledTimes(1);
  }, 30_000);

  it("en kilde hoppet over på grunn av en synk bruker ikke opp runden: første stengte tikk etter at synken er ferdig sletter", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const r = await rig([{ id: "ret-skipped-round", retention_days: 30 }], { preflight: async () => { await held; return "unavailable"; } }); // synken hoppes over og sletter ikke selv
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
    await r.runner.tick(); // synken er i gang
    r.gate.fn = async () => false;
    await r.runner.tick();
    release();
    await r.runner.idle();
    expect(purge).not.toHaveBeenCalled();
    await run(r); // samme klokkeslett
    expect(purge).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("en sletting som henger på en radlås stanser bare SIN kilde: de andre slettes og synkes, «kjør nå» svarer straks, og kilden synkes når låsen slippes", async () => {
    const r = await rig([{ id: "hang-a", retention_days: 30 }, { id: "hang-b", sync_interval_minutes: 60 }, { id: "hang-c", retention_days: 30 }], { maxConcurrent: 3 });
    await run(r);
    expect([await countRows("knowledge_documents", "hang-a"), await countRows("knowledge_documents", "hang-b"), await countRows("knowledge_documents", "hang-c")]).toEqual([2, 2, 2]);
    const lastRunA = statusOf(r, "hang-a").last_run_at;
    ticks(r);
    const { spy: purge } = overrideLockTimeout(60_000); // radlåsen skal holde slettingen gjennom hele testen
    const synced = (id: string): boolean => statusOf(r, id).last_run_at === r.clock.now.toISOString();
    const locker = await adminPool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT 1 FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = 'hang-a' FOR UPDATE", [TENANT]);
      r.gate.fn = async () => false;
      await r.runner.tick(); // stengt: hver kildes sletting startes for seg; A blir stående på låsen
      await until(async () => (await countRows("knowledge_documents", "hang-c")) === 0);
      expect(await countRows("knowledge_documents", "hang-a"), "A henger fortsatt på låsen").toBe(2);

      r.gate.fn = async () => true; // bremsen av
      r.built.length = 0;
      expect(await settles(r.runner.tick(), 5_000), "tikket venter ikke på slettingen av A").toBe(true);
      await until(() => synced("hang-b") && synced("hang-c"));
      expect([...r.built].sort()).toEqual(["hang-b", "hang-c"]);

      r.built.length = 0;
      r.clock.now = new Date(r.clock.now.getTime() + 70 * 60_000); // B er forfalt igjen, A er fortsatt under sletting
      expect(await settles(r.runner.tick(), 5_000)).toBe(true);
      await until(() => synced("hang-b"));
      expect(r.built).not.toContain("hang-a");
      expect(statusOf(r, "hang-a").last_run_at, "A er ikke kjørt mens den slettes").toBe(lastRunA);

      r.gate.fn = () => new Promise<boolean>(() => undefined); // porten svarer aldri: «kjør nå» skal likevel svare straks
      const manual = r.runner.runNow("hang-a");
      expect(await settles(manual, 2_000)).toBe(true);
      expect(await manual).toEqual({ status: "skipped", reason: "purge_in_progress" });
      r.gate.fn = async () => true;
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    await until(async () => (await countRows("knowledge_documents", "hang-a")) === 0); // slettingen fullfører
    await r.runner.idle();
    r.built.length = 0;
    await run(r);
    expect(r.built).toContain("hang-a");
    expect(purge.mock.calls.filter((c) => c[2].source_instance_id === "hang-a"), "slettingen under låsen og synkens egen etterpå").toHaveLength(2);
  }, 60_000);

  it("starter en sletting mens «kjør nå» spør porten, synkes ikke kilden (purge_in_progress)", async () => {
    const r = await rig([{ id: "ret-gate-race", retention_days: 30 }]);
    const hung = hungPurge();
    let answer: (allowed: boolean) => void = () => undefined;
    const slow = new Promise<boolean>((resolve) => { answer = resolve; });
    let asked = 0;
    r.gate.fn = () => { asked += 1; return asked === 1 ? slow : Promise.resolve(false); };
    const manual = r.runner.runNow("ret-gate-race"); // porten er spurt, svaret kommer ikke ennå
    await r.runner.tick(); // en stengt runde imellom starter slettingen
    expect(hung.spy).toHaveBeenCalledTimes(1);
    answer(true);
    expect(await manual).toEqual({ status: "skipped", reason: "purge_in_progress" });
    expect(r.built).toEqual([]);
    hung.release();
    await r.runner.idle();
  }, 30_000);

  it("en stengt runde mens løkka venter på databasen gjør at kilden som nå slettes ikke startes, men neste kilde i samme tikk startes", async () => {
    const r = await rig([{ id: "ret-mid-tick", retention_days: 30 }, { id: "ret-mid-tick-next" }]);
    let releaseDb: () => void = () => undefined;
    const heldDb = new Promise<void>((resolve) => { releaseDb = resolve; });
    const lastSynced = vi.spyOn(KnowledgeSyncRunner.prototype as unknown as { lastSyncedAt: (source: ConfiguredKnowledgeSource) => Promise<Date | null> }, "lastSyncedAt").mockImplementationOnce(async () => { await heldDb; return null; });
    const hung = hungPurge();
    const first = r.runner.tick(); // porten åpen: kilden er forfalt, løkka venter på databasen
    await until(() => lastSynced.mock.calls.length === 1);
    r.gate.fn = async () => false;
    await r.runner.tick(); // stengt: slettingen av SAMME kilde starter
    expect(hung.spy).toHaveBeenCalledTimes(1);
    releaseDb();
    await first;
    await until(() => r.built.includes("ret-mid-tick-next")); // hopper over kun kilden som slettes, ikke resten av runden
    expect(r.built).toEqual(["ret-mid-tick-next"]);
    hung.release();
    await r.runner.idle();
    r.gate.fn = async () => true;
    await run(r);
    expect(r.built).toEqual(["ret-mid-tick-next", "ret-mid-tick"]);
  }, 30_000);

  it("en sletting som varer lenger enn sourceTimeoutMs logges én gang (lukket kode), idle() venter ikke lenger, og kilden synkes ikke før slettingen er ferdig", async () => {
    const r = await rig([{ id: "ret-slow", retention_days: 30 }], { sourceTimeoutMs: 1_000 });
    const hung = hungPurge();
    r.gate.fn = async () => false;
    await r.runner.tick();
    const idle = r.runner.idle();
    expect(await settles(idle, 200), "idle() venter så lenge slettingen er innenfor fristen").toBe(false);
    expect(await settles(idle, 10_000), "og ikke lenger etter den").toBe(true);
    expect(r.logs.filter((l) => l["msg"] === "knowledge_source_purge_overdue")).toEqual([
      { msg: "knowledge_source_purge_overdue", source_id: "ret-slow", kind: "filesystem", memory_space: "personal", after_ms: 1_000 }
    ]);
    r.gate.fn = async () => true;
    await run(r);
    expect(r.built, "kilden slettes fortsatt: ingen synk").toEqual([]);
    r.gate.fn = async () => false;
    r.clock.now = new Date(r.clock.now.getTime() + HELD_PURGE_EVERY_MS);
    await run(r);
    expect(hung.spy, "ingen ny sletting oppå den hengende").toHaveBeenCalledTimes(1);
    hung.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    r.gate.fn = async () => true;
    await run(r);
    expect(r.built).toEqual(["ret-slow"]);
  }, 30_000);

  it("høyst to slettinger går samtidig: radlåser på alle kildene holder to tilkoblinger, en urelatert spørring går gjennom, og alle slettes når låsen slippes", async () => {
    const ids = ["cap-1", "cap-2", "cap-3", "cap-4", "cap-5", "cap-6"];
    const r = await rig(ids.map((id) => ({ id, retention_days: 30 })));
    for (let i = 0; i < 3; i += 1) await run(r); // to kilder per runde
    expect(await Promise.all(ids.map((id) => countRows("knowledge_documents", id)))).toEqual([2, 2, 2, 2, 2, 2]);
    ticks(r);
    const { spy: purge } = overrideLockTimeout(60_000); // radlåsene skal holde slettingene til testen slipper dem
    const locker = await adminPool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT 1 FROM knowledge_documents WHERE tenant_id = $1 FOR UPDATE", [TENANT]);
      r.gate.fn = async () => false;
      expect(await settles(r.runner.tick(), 5_000), "tikket venter ikke på køen").toBe(true);
      await until(async () => (await lockWaiters()) >= 2);
      await new Promise((resolve) => setTimeout(resolve, 500)); // en tredje sletting ville nådd låsen innen da
      expect(await lockWaiters()).toBe(2);
      expect(purge).toHaveBeenCalledTimes(2);
      expect([appPool.totalCount - appPool.idleCount, appPool.waitingCount]).toEqual([2, 0]);
      expect(await settles(appPool.query("SELECT 1"), 2_000), "en urelatert spørring får en tilkobling").toBe(true);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    await r.runner.idle(); // venter også på dem køen starter underveis
    expect(await Promise.all(ids.map((id) => countRows("knowledge_documents", id)))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(purge).toHaveBeenCalledTimes(6);
  }, 60_000);

  it("en kilde i kø regnes ikke som under sletting: «kjør nå» og løkka synker den når porten åpner, og slettingen hoppes over når turen kommer mens synken går", async () => {
    let releaseSync: () => void = () => undefined;
    const syncHeld = new Promise<void>((resolve) => { releaseSync = resolve; });
    let holding = "";
    const preflighted: string[] = [];
    const r = await rig(["ko-1", "ko-2", "ko-3", "ko-4"].map((id) => ({ id, retention_days: 30 })), {
      preflight: async (source) => { preflighted.push(source.id); if (source.id === holding) await syncHeld; return null; }
    });
    for (let i = 0; i < 2; i += 1) await run(r);
    ticks(r);
    const hung = hungPurge(2);
    const callsFor = (id: string): number => hung.spy.mock.calls.filter((c) => c[2].source_instance_id === id).length;
    r.gate.fn = async () => false;
    await r.runner.tick(); // ko-1 og ko-2 slettes (og henger), ko-3 og ko-4 står i kø
    expect(hung.spy).toHaveBeenCalledTimes(2);

    r.gate.fn = async () => true;
    const manual = r.runner.runNow("ko-3");
    expect(await settles(manual, 10_000)).toBe(true);
    expect((await manual).status, "en kilde i kø synkes").toBe("synced");
    preflighted.length = 0;
    holding = "ko-4";
    expect(await settles(r.runner.tick(), 5_000)).toBe(true);
    await until(() => preflighted.includes("ko-4"));
    expect(preflighted, "løkka starter kilden i kø, men ikke de to som slettes").toEqual(["ko-4"]);

    hung.release(0);
    hung.release(1);
    await until(() => callsFor("ko-3") === 2); // synkens egen og den fra køen
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(callsFor("ko-4"), "slettingen hoppes over mens ko-4 synkes").toBe(0);
    releaseSync();
    await r.runner.idle();
    expect(callsFor("ko-4"), "kun synkens egen sletting").toBe(1);
  }, 60_000);

  it("en hengende sletting beholder plassen sin etter fristen: ingen flere startes, idle() venter ikke på køen, og resten slettes når de slipper", async () => {
    const ids = ["plass-1", "plass-2", "plass-3", "plass-4"];
    const r = await rig(ids.map((id) => ({ id, retention_days: 30 })), { sourceTimeoutMs: 500 });
    const hung = hungPurge(2);
    r.gate.fn = async () => false;
    await r.runner.tick();
    expect(await settles(r.runner.idle(), 10_000), "idle() går ikke i runddans mens to henger og to står i kø").toBe(true);
    expect(r.logs.filter((l) => l["msg"] === "knowledge_source_purge_overdue").map((l) => l["source_id"])).toEqual(["plass-1", "plass-2"]);
    r.clock.now = new Date(r.clock.now.getTime() + HELD_PURGE_EVERY_MS);
    await r.runner.tick(); // en ny runde
    expect(hung.spy, "plassene frigjøres ikke ved fristen").toHaveBeenCalledTimes(2);
    hung.release(0);
    hung.release(1);
    await until(() => hung.spy.mock.calls.length === 4);
    await r.runner.idle();
    expect(hung.spy.mock.calls.map((c) => c[2].source_instance_id)).toEqual(ids);
  }, 30_000);

  it("en sletting som er ferdig i tide gir ingen forsinkelseslogg (tidtakeren ryddes)", async () => {
    const r = await rig([{ id: "ret-quick", retention_days: 30 }], { sourceTimeoutMs: 300 });
    vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired").mockResolvedValue({ documents: 0, embeddings: 0, links: 0, entities: 0, evidence: 0, batches: 0 });
    r.gate.fn = async () => false;
    await run(r);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(r.logs).toEqual([]);
  }, 30_000);

  it("bare kilder med retention_days stilles i kø: en kilde uten frist gir hverken slettekall eller feillogg", async () => {
    const r = await rig([{ id: "filter-med", retention_days: 30 }, { id: "filter-uten" }]);
    await run(r);
    ticks(r);
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired");
    r.gate.fn = async () => false;
    await run(r);
    expect(purge.mock.calls.map((c) => c[2].source_instance_id)).toEqual(["filter-med"]);
    expect(r.logs.filter((l) => l["msg"] === "knowledge_source_purge_failed")).toEqual([]);
  }, 30_000);

  it("en kilde som alt står i kø beholder plassen sin når neste runde kommer", async () => {
    const r = await rig(["tur-a", "tur-b", "tur-c", "tur-d"].map((id) => ({ id, retention_days: 30 })));
    const hung = hungPurge(3);
    const order = (): string[] => hung.spy.mock.calls.map((c) => c[2].source_instance_id);
    r.gate.fn = async () => false;
    await r.runner.tick(); // a og b går, c og d står i kø
    hung.release(0);
    await until(() => order().length === 3); // c har fått plassen til a
    r.clock.now = new Date(r.clock.now.getTime() + HELD_PURGE_EVERY_MS);
    await r.runner.tick(); // ny runde: a er klar igjen, d står fortsatt i kø
    hung.release(1);
    await until(() => order().length >= 4);
    expect(order()[3], "d har ventet lengst").toBe("tur-d");
    hung.release(2);
    await r.runner.idle();
    expect(order()).toEqual(["tur-a", "tur-b", "tur-c", "tur-d", "tur-a"]);
  }, 30_000);

  it("stop() tømmer slettekøen: slettingene som går får gå ferdig og regnes fortsatt som pågående, ingen fra køen starter", async () => {
    const r = await rig(["stopp-a", "stopp-b", "stopp-c"].map((id) => ({ id, retention_days: 30 })));
    const hung = hungPurge(2);
    r.gate.fn = async () => false;
    await r.runner.tick(); // to går, én står i kø
    r.runner.stop();
    await expect(r.runner.runNow("stopp-a")).resolves.toEqual({ status: "skipped", reason: "purge_in_progress" });
    const idle = r.runner.idle();
    expect(await settles(idle, 50), "idle venter på slettingene som går").toBe(false);
    hung.release(0);
    hung.release(1);
    await idle;
    await new Promise((resolve) => setImmediate(resolve)); // en neste sletting fra køen ville vært startet nå
    expect(hung.spy).toHaveBeenCalledTimes(2);
  }, 30_000);
});

describe("SECFIX4b låsegrense: slettingen under stengt port venter kort på hver lås, så delte entiteter ikke stanser andre kilder", () => {
  /** Et dokument som nevner en prosjektnøkkel: samme entitet i alle kildene som skriver det. */
  const writeMention = async (id: string, file: string, stampMs: number): Promise<void> => {
    const path = join(base, id, file);
    await writeFile(path, "Notat. Sak HAGE-12.");
    await utimes(path, new Date(stampMs), new Date(stampMs));
  };

  it("en radlås på A stanser ikke synken av B og C selv om de deler entitet (produksjonsindekseren), heller ikke ved gjentatte forsøk, og tilkoblingene hoper seg ikke opp", async () => {
    let skipA = false; // As egen synk (uten låsegrense) holdes utenfor mens radlåsen står
    const r = await rig([{ id: "delt-a", retention_days: 30 }, { id: "delt-b", retention_days: 30, sync_interval_minutes: 15 }, { id: "delt-c", sync_interval_minutes: 15 }], {
      entityIndexer: new KnowledgeEntityIndexer(), maxConcurrent: 3, preflight: async (source) => (skipA && source.id === "delt-a" ? "unavailable" : null)
    });
    for (const id of ["delt-a", "delt-b", "delt-c"]) await writeMention(id, "a.md", START - DAY);
    await run(r);
    const shared = await adminPool.query(
      "SELECT count(DISTINCT d.source_instance_id)::int AS n FROM knowledge_links l JOIN knowledge_documents d ON d.tenant_id = l.tenant_id AND d.knowledge_document_id = l.knowledge_document_id WHERE l.tenant_id = $1 AND d.source_instance_id LIKE 'delt-%' GROUP BY l.entity_id ORDER BY n DESC LIMIT 1", [TENANT]);
    expect((shared.rows[0] as { n: number }).n, "forutsetning: en entitet er felles for alle tre").toBe(3);

    ticks(r);
    skipA = true;
    let letB: () => void = () => undefined;
    const bHeld = new Promise<void>((resolve) => { letB = resolve; });
    const { asked } = overrideLockTimeout(2_000, (id) => (id === "delt-b" ? bHeld : undefined)); // Bs sletting venter til As har låst entiteten
    const synced = (id: string): boolean => statusOf(r, id).last_run_at === r.clock.now.toISOString() && statusOf(r, id).last_outcome === "synced";
    const failedA = (): number => r.logs.filter((l) => l["msg"] === "knowledge_source_purge_failed" && l["source_id"] === "delt-a").length;
    const locker = await adminPool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT 1 FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = 'delt-a' FOR UPDATE", [TENANT]);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        r.gate.fn = async () => false;
        await r.runner.tick(); // ny runde: slettingen av A starter på nytt og blir stående på radlåsen med entitetslåsen
        await until(async () => (await lockWaiters()) === 1);
        if (attempt === 1) {
          letB();
          await until(async () => (await lockWaiters()) === 2); // Bs sletting venter på As entitetslås
        }
        await writeMention("delt-c", `ny-${attempt}.md`, r.clock.now.getTime() - DAY);
        r.gate.fn = async () => true;
        await until(async () => { await r.runner.tick(); return synced("delt-b") && synced("delt-c"); });
        expect(failedA(), `forsøk ${attempt}: As sletting feilet på låsegrensen`).toBe(attempt);
        expect(await countRows("knowledge_documents", "delt-a"), "og ble rullet tilbake").toBe(2);
        await r.runner.idle();
        expect([appPool.totalCount - appPool.idleCount, appPool.waitingCount], "ingen tilkoblinger hoper seg opp").toEqual([0, 0]);
        r.clock.now = new Date(r.clock.now.getTime() + 31 * 60_000);
      }
    } finally {
      letB();
      await locker.query("ROLLBACK");
      locker.release();
      await r.runner.idle();
    }
    expect([...new Set(asked)], "slettingen under stengt port ber om 10 s, synkens egen ingen grense").toEqual(expect.arrayContaining([10_000, undefined]));
    expect(new Set(asked).size).toBe(2);
  }, 90_000);

  it("grensen gjelder kun slettingens egne transaksjoner: en radlås gir feil etter grensen og ruller tilbake, tilkoblingen får ikke grensen med seg, og en ugyldig grense kastes", async () => {
    const r = await rig([{ id: "grense", retention_days: 30 }]);
    await run(r);
    const single = new pg.Pool({ ...appConfig, max: 1 });
    single.on("error", () => undefined);
    const retention = new KnowledgeRetentionService(single);
    const purge = (lockTimeoutMs: number, batchSize = 200) =>
      retention.purgeExpired(identityFor({ id: "grense", memory_space: "personal" } as ConfiguredKnowledgeSource), "personal", { source_type: "filesystem", source_instance_id: "grense" }, 30, { now: new Date(START + 40 * DAY), lockTimeoutMs, batchSize });
    try {
      const locker = await adminPool.connect();
      try {
        await locker.query("BEGIN");
        // låser kun det SISTE dokumentet: med én per batch går første batch gjennom og den andre blokkeres
        await locker.query("SELECT 1 FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = 'grense' ORDER BY knowledge_document_id DESC LIMIT 1 FOR UPDATE", [TENANT]);
        const blocked = purge(300, 1);
        blocked.catch(() => undefined);
        expect(await settles(blocked, 10_000), "også batch nummer to venter ikke lenger enn grensen").toBe(true);
        await expect(blocked).rejects.toMatchObject({ code: "55P03" });
        expect(await countRows("knowledge_documents", "grense"), "første batch er lagret, den blokkerte er rullet tilbake").toBe(1);
        expect(await countRows("knowledge_embeddings", "grense"), "også embeddingen som ble slettet før blokkeringen").toBe(1);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
      expect((await purge(5_000)).documents).toBe(1);
      expect((await single.query("SHOW lock_timeout")).rows[0], "grensen følger ikke med tilkoblingen").toEqual({ lock_timeout: "0" });
      for (const invalid of [0, -1, 1.5, Number.NaN]) await expect(purge(invalid), String(invalid)).rejects.toThrow("invalid_lock_timeout");
    } finally {
      await single.end();
    }
  }, 60_000);
});
