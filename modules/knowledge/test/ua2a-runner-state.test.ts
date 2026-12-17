import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import type { LlmPassReport } from "../src/entity-llm.ts";
import { KnowledgeSourceRegistry } from "../src/registry.ts";
import { parseKnowledgeSources, verifyFilesystemRoot, type ConfiguredKnowledgeSource } from "../src/source-config.ts";
import { PgKnowledgeSyncStateStore, type KnowledgeSyncStateOptions } from "../src/sync-state.ts";
import { KnowledgeSyncRunner, type KnowledgeSyncRunnerDeps } from "../src/sync-runner.ts";

/**
 * WP-UA2a pkt 7 (løperen): `syncState` på `KnowledgeSyncRunnerDeps` er den ENESTE veien synk-tilstanden kommer inn i de periodiske synkene. Utelatt = AV: ingen tilstandsrader, ingen nye felt i loggene, kolonnen `source_version` forblir NULL.
 * PÅ: versjonsgenvei, én synk om gangen per kildeinstans, og en synk som tilstanden stoppet (`busy`/`conflict`/`unavailable`) prøves igjen innen 30 minutter - ikke etter hele intervallet - uten opprydding eller modellpass.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let base: string;

const TENANT = "tenant-ua2a-runner";
const OLD = 1_700_000_000;

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    return super.embed(text);
  }
}

/** En port som ikke kan leses (databasen for tilstanden er nede): tjenesten skal stoppe FØR kilden kalles. */
class UnreadableStore extends PgKnowledgeSyncStateStore {
  override async read(): Promise<never> {
    throw new Error("state_down");
  }
}

const identityFor = (source: ConfiguredKnowledgeSource): IdentityContext => ({
  person_id: "person-ua2a-runner", tenant_id: TENANT, memory_space_id: source.memory_space, session_id: `sess-ua2a-runner-${source.id}`, device_id: "dev-ua2a-runner", channel: "api", auth_strength: "active"
});

async function configure(entries: unknown[]): Promise<ConfiguredKnowledgeSource[]> {
  return parseKnowledgeSources(JSON.stringify(entries), { tenant_id: TENANT, fs_roots: [base], google_account: "konto@example.org", github_repo: "eier/repo", github_unlocked: false });
}

function makeRunner(sources: ConfiguredKnowledgeSource[], overrides: Partial<KnowledgeSyncRunnerDeps> = {}): { runner: KnowledgeSyncRunner; logs: Array<Record<string, unknown>>; clock: { now: Date }; embedding: CountingEmbedding } {
  const registry = new KnowledgeSourceRegistry(sources.map((s) => s.config));
  const logs: Array<Record<string, unknown>> = [];
  // Ekte klokke: tilstanden stemples med databasens `now()`, og en klokke langt bak ville gjort hver «siste fulle lesing» «fremtidig» (alder ukjent => full lesing hver gang).
  const clock = { now: new Date() };
  const embedding = new CountingEmbedding();
  const runner = new KnowledgeSyncRunner({
    pool: appPool, embeddings: embedding, sources,
    buildSource: (source, identity) => registry.build(source.config.tenant_id, source.memory_space, source.id, { identity }),
    identityFor,
    preflight: async (source) => verifyFilesystemRoot((source.config as { root_path?: string; vault_root?: string }).root_path ?? (source.config as { vault_root: string }).vault_root, [base]),
    now: () => clock.now,
    log: (entry) => logs.push(entry),
    tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0,
    ...overrides
  });
  return { runner, logs, clock, embedding };
}

const stateOn = (): KnowledgeSyncStateOptions => ({ store: new PgKnowledgeSyncStateStore(appPool) });

async function putOld(root: string, rel: string, text: string): Promise<void> {
  await mkdir(root, { recursive: true });
  const path = join(root, rel);
  await writeFile(path, text);
  await utimes(path, OLD, OLD);
}
async function rowCount(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await adminPool.query(sql, values);
  return (rows[0] as { n: number }).n;
}
async function versions(sourceInstance: string): Promise<Array<string | null>> {
  const { rows } = await adminPool.query("SELECT source_version FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2 ORDER BY external_id", [TENANT, sourceInstance]);
  return (rows as Array<{ source_version: string | null }>).map((r) => r.source_version);
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "jarvis-ua2a-runner-"));
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-runner-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_runner LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_runner");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','R','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-ua2a-runner','R');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-ua2a-runner','${TENANT}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_runner", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
  await rm(base, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

describe("løperen med synk-tilstand PÅ", () => {
  it("første kjøring leser alt, andre er «uendret» uten innholdslesing og uten embedding; loggene bærer tall, aldri filnavn eller versjonsmarkør", async () => {
    const root = join(base, "paa");
    await putOld(root, "alfa.md", "alfa notat om kaffe");
    await putOld(root, "bravo.md", "bravo notat om te");
    const sources = await configure([{ id: "paa", kind: "filesystem", memory_space: "personal", path: root }]);
    const { runner, logs, embedding } = makeRunner(sources, { syncState: stateOn() });
    const first = await runner.runNow("paa");
    expect(first.status === "synced" && first.report).toMatchObject({ created: 2, full_read: true, failed: 0 });
    const embedsAfterFirst = embedding.calls;
    expect(embedsAfterFirst).toBeGreaterThan(0);
    const second = await runner.runNow("paa");
    expect(second.status === "synced" && second.report).toMatchObject({ unchanged: 2, unchanged_by_version: 2, created: 0, updated: 0, tombstoned: 0 });
    expect(embedding.calls).toBe(embedsAfterFirst);
    expect(await versions("paa")).toEqual(expect.arrayContaining([expect.stringMatching(/^fs-v1:/)]));
    expect(await rowCount("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = 'paa' AND state_kind = 'listing_watermark'", [TENANT])).toBe(1);
    const text = JSON.stringify(logs);
    expect(text).toContain("knowledge_source_synced");
    expect(text).toContain("unchanged_by_version");
    for (const forbidden of ["alfa.md", "bravo.md", "fs-v1", "kaffe", base]) expect(text).not.toContain(forbidden);
  }, 60_000);

  it("nylig endrede filer (innenfor «racy»-vinduet) får ingen markør og leses hver gang; først når de er eldre blir de «uendret»", async () => {
    const root = join(base, "fersk");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "ny.md"), "ferskt notat");
    const sources = await configure([{ id: "fersk", kind: "filesystem", memory_space: "personal", path: root }]);
    const { runner } = makeRunner(sources, { syncState: stateOn() });
    await runner.runNow("fersk");
    expect(await versions("fersk")).toEqual([null]);
    const second = await runner.runNow("fersk");
    expect(second.status === "synced" && second.report.unchanged_by_version).toBeUndefined();
    await utimes(join(root, "ny.md"), OLD, OLD);
    await runner.runNow("fersk"); // leses i sin helhet, og markøren lagres nå som mtime er gammel
    expect((await versions("fersk"))[0]).toMatch(/^fs-v1:12:2023-11-14T22:13:20\.000Z$/);
    const fourth = await runner.runNow("fersk");
    expect(fourth.status === "synced" && fourth.report).toMatchObject({ unchanged: 1, unchanged_by_version: 1 });
  }, 60_000);
});

describe("løperen med synk-tilstand AV (standard)", () => {
  it("ingen tilstandsrader, `source_version` forblir NULL, og rapporten og loggen har ingen nye felt - også for andre kjøring av en uendret kilde", async () => {
    const root = join(base, "av");
    await putOld(root, "a.md", "notat a");
    await putOld(root, "b.md", "notat b");
    const sources = await configure([{ id: "av", kind: "filesystem", memory_space: "personal", path: root }]);
    const { runner, logs } = makeRunner(sources);
    await runner.runNow("av");
    const second = await runner.runNow("av");
    expect(second.status === "synced" && second.report).toEqual({ scanned: 2, created: 0, updated: 0, unchanged: 2, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    expect(await versions("av")).toEqual([null, null]);
    expect(await rowCount("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = 'av'", [TENANT])).toBe(0);
    const text = JSON.stringify(logs);
    for (const field of ["unchanged_by_version", "version_mismatch", "full_read", "sync_state", "version_rejected", "knowledge_source_sync_deferred"]) expect(text).not.toContain(field);
  }, 60_000);
});

describe("løperen: en synk tilstanden stoppet prøves igjen raskt, uten opprydding eller modellpass", () => {
  const llmReport: LlmPassReport = { considered: 0, indexed: 0, failed: 0, stale: 0 };

  it("tilstanden kan ikke leses (unavailable): kilden kalles aldri, neste forsøk er innen 30 minutter (ikke etter hele intervallet), og modellpasset kjøres ikke", async () => {
    const root = join(base, "nede");
    await putOld(root, "a.md", "notat a");
    const sources = await configure([{ id: "nede", kind: "filesystem", memory_space: "personal", path: root, sync_interval_minutes: 240 }]);
    let llmCalls = 0;
    const { runner, logs, clock } = makeRunner(sources, {
      syncState: { store: new UnreadableStore(appPool) },
      llmPass: { run: async () => { llmCalls += 1; return llmReport; } }
    });
    const outcome = await runner.runNow("nede");
    expect(outcome.status === "synced" && outcome.report).toMatchObject({ failed: 1, sync_state: "unavailable", created: 0, tombstoned: 0 });
    expect(llmCalls).toBe(0);
    expect(await versions("nede")).toEqual([]); // ingenting ble skrevet
    expect(runner.status()[0]?.next_due_at).toBe(new Date(clock.now.getTime() + 30 * 60_000).toISOString());
    expect(logs.some((l) => l["msg"] === "knowledge_source_sync_deferred" && l["sync_state"] === "unavailable")).toBe(true);
    expect(logs.some((l) => l["msg"] === "knowledge_source_synced")).toBe(false);
  }, 60_000);

  it("en annen synk av samme kilde pågår (busy, ekte transaksjonslås): ingenting skrives, neste forsøk innen 30 minutter; etter at låsen er sluppet kjører den; en vanlig kjøring bruker hele intervallet og modellpasset", async () => {
    const root = join(base, "opptatt");
    await putOld(root, "a.md", "notat a");
    const sources = await configure([{ id: "opptatt", kind: "filesystem", memory_space: "personal", path: root, sync_interval_minutes: 240 }]);
    const source = sources[0];
    if (source === undefined) throw new Error("test setup");
    let llmCalls = 0;
    const { runner, clock } = makeRunner(sources, { syncState: stateOn(), llmPass: { run: async () => { llmCalls += 1; return llmReport; } } });
    const holder = await adminPool.connect();
    try {
      const key = `knowledge-sync|${TENANT}|personal|${source.config.source_type}|${source.config.source_instance_id}`;
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 8300310))", [key]);
      const busy = await runner.runNow("opptatt");
      expect(busy.status === "synced" && busy.report).toMatchObject({ sync_state: "busy", created: 0 });
      expect(llmCalls).toBe(0);
      expect(await versions("opptatt")).toEqual([]);
      expect(runner.status()[0]?.next_due_at).toBe(new Date(clock.now.getTime() + 30 * 60_000).toISOString());
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 8300310))", [key]);
    } finally {
      holder.release();
    }
    const done = await runner.runNow("opptatt");
    expect(done.status === "synced" && done.report).toMatchObject({ created: 1 });
    expect(llmCalls).toBe(1);
    expect(runner.status()[0]?.next_due_at).toBe(new Date(clock.now.getTime() + 240 * 60_000).toISOString());
  }, 60_000);

  it("en synk tilstanden stoppet (busy) kjører heller ingen oppbevaringsopprydding: utløpt innhold blir liggende til en ekte synk har kjørt, og først da ryddes det (SR06)", async () => {
    const root = join(base, "frist");
    await mkdir(root, { recursive: true });
    const tenDaysAgo = Math.floor(Date.now() / 1000) - 10 * 86_400;
    const file = join(root, "a.md");
    await writeFile(file, "notat a");
    await utimes(file, tenDaysAgo, tenDaysAgo);
    const sources = await configure([{ id: "frist", kind: "filesystem", memory_space: "personal", path: root, sync_interval_minutes: 240, retention_days: 30 }]);
    const source = sources[0];
    if (source === undefined) throw new Error("test setup");
    const { runner, clock } = makeRunner(sources, { syncState: stateOn() });
    const first = await runner.runNow("frist");
    expect(first.status === "synced" && first.report).toMatchObject({ created: 1 });
    expect(first.status === "synced" && first.purged).toBe(0); // 10 dager gammelt, fristen er 30
    expect(await versions("frist")).toHaveLength(1);

    // 60 dager frem: filen er nå 70 dager gammel, altså utløpt etter fristen på 30 dager.
    clock.now = new Date(clock.now.getTime() + 60 * 86_400_000);
    const holder = await adminPool.connect();
    try {
      const key = `knowledge-sync|${TENANT}|personal|${source.config.source_type}|${source.config.source_instance_id}`;
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 8300310))", [key]);
      const busy = await runner.runNow("frist");
      expect(busy.status === "synced" && busy.report).toMatchObject({ sync_state: "busy", created: 0 });
      expect(busy.status === "synced" && busy.purged).toBe(0);
      expect(await versions("frist")).toHaveLength(1); // intet er ryddet: synken skrev ingenting, og da gjør heller ikke oppryddingen det
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 8300310))", [key]);
    } finally {
      holder.release();
    }
    const done = await runner.runNow("frist");
    expect(done.status === "synced" && done.purged).toBeGreaterThanOrEqual(1);
    expect(await versions("frist")).toEqual([]);
  }, 60_000);
});
