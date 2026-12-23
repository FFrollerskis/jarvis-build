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
import { KnowledgeSourceRegistry } from "../src/registry.ts";
import { KnowledgeRetentionService } from "../src/retention.ts";
import { parseKnowledgeSources, type ConfiguredKnowledgeSource } from "../src/source-config.ts";
import { HELD_PURGE_EVERY_MS, KnowledgeSyncRunner, type KnowledgeSyncRunnerDeps } from "../src/sync-runner.ts";

/**
 * WP-SECFIX4b: oppbevaring (`retention_days`) mens porten `shouldRun` er stengt (i drift: nødbremsen på eller ulesbar). Sletting av utløpt innhold er ikke en utadrettet effekt, så den kjører likevel - KUN mot databasen: ingen kildebygging,
 * ingen `preflight`, ingen synk, ingen embeddinger og ingen modellpass. Med porten åpen er alt som før (én sletting per synk, aldri to). Ekte Postgres som app-rolle, ekte synk og ekte oppbevaringstjeneste.
 */
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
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
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sfx4b_ret", password: "pw2" });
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
  const runner = new KnowledgeSyncRunner({
    pool: appPool, embeddings: embedding, sources, identityFor,
    buildSource: (source, identity) => { calls.build += 1; return registry.build(source.config.tenant_id, source.memory_space, source.id, { identity }); },
    preflight: async () => { calls.preflight += 1; return null; },
    shouldRun: () => gate.fn(),
    now: () => clock.now,
    log: (entry) => logs.push(entry),
    tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0,
    ...overrides
  });
  runner.start(); // seeder tidsplanen; tidtakeren stoppes, testen kaller tick() selv
  runner.stop();
  return { runner, clock, gate, logs, calls };
}

const run = async (r: Rig): Promise<void> => { await r.runner.tick(); await r.runner.idle(); };
const countRows = async (table: "knowledge_documents" | "knowledge_embeddings", sourceId: string): Promise<number> => {
  const sql = table === "knowledge_documents"
    ? "SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2"
    : "SELECT count(*)::int AS n FROM knowledge_embeddings e JOIN knowledge_documents d ON d.knowledge_document_id = e.knowledge_document_id AND d.tenant_id = e.tenant_id WHERE e.tenant_id = $1 AND d.source_instance_id = $2";
  return ((await adminPool.query(sql, [TENANT, sourceId])).rows[0] as { n: number }).n;
};
const ticks = (r: Rig): void => { r.clock.now = new Date(r.clock.now.getTime() + 40 * DAY); };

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

describe("SECFIX4b oppbevaring og åpen port: som før, ingen dobbel sletting og ingen kappløp", () => {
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

  it("«kjør nå» venter også på en pågående sletting før den synker", async () => {
    const r = await rig([{ id: "ret-race-now", retention_days: 30 }]);
    await run(r);
    ticks(r);
    r.gate.fn = async () => false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired").mockImplementationOnce(async () => {
      await held;
      return { documents: 0, embeddings: 0, links: 0, entities: 0, evidence: 0, batches: 0 };
    });
    await r.runner.tick();
    r.gate.fn = async () => true;
    const builtBefore = r.calls.build;
    const manual = r.runner.runNow("ret-race-now");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.calls.build, "«kjør nå» har ikke startet synken mens slettingen pågår").toBe(builtBefore);
    release();
    expect((await manual).status).toBe("synced");
    expect(r.calls.build).toBe(builtBefore + 1);
    await r.runner.idle();
  }, 30_000);

  it("åpner porten mens en sletting pågår, venter synken til slettingen er ferdig", async () => {
    const r = await rig([{ id: "ret-race", retention_days: 30 }]);
    await run(r);
    ticks(r);
    r.gate.fn = async () => false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const purge = vi.spyOn(KnowledgeRetentionService.prototype, "purgeExpired").mockImplementationOnce(async () => {
      await held;
      return { documents: 0, embeddings: 0, links: 0, entities: 0, evidence: 0, batches: 0 };
    });
    await r.runner.tick(); // stengt: slettingen starter og blir stående
    expect(purge).toHaveBeenCalledTimes(1);
    r.gate.fn = async () => true;
    const builtBefore = r.calls.build;
    const next = r.runner.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.calls.build, "synken er ikke startet mens slettingen pågår").toBe(builtBefore);
    release();
    await next;
    await r.runner.idle();
    expect(r.calls.build, "og starter så i samme tikk").toBe(builtBefore + 1);
  }, 30_000);
});
