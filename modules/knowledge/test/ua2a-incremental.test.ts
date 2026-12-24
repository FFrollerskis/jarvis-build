import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { containsSecret, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import {
  KnowledgeSourceError,
  isRetryableSourceClass,
  type KnowledgeIncrementalResult,
  type KnowledgeIncrementalState,
  type KnowledgeListResult,
  type KnowledgeRecord,
  type KnowledgeSource,
  type SkippedRecord
} from "../src/source.ts";
import { parseKnowledgeSources } from "../src/source-config.ts";
import { KnowledgeSyncRunner } from "../src/sync-runner.ts";
import { KnowledgeSyncService, type KnowledgeSyncOptions, type SyncReport } from "../src/sync.ts";
import { PgKnowledgeSyncStateStore, findState, isStorableCursor, type KnowledgeSyncStateOptions, type SyncStateScope } from "../src/sync-state.ts";

/**
 * WP-UA2a pkt 5 (kun mekanismen): inkrementell listing. Ingen ekte kilde har `listIncremental` (leverandørenes delta-API-er er ikke verifisert), så alt bevises mot en FALSK delta-kilde bak en falsk «leverandør» med endringslogg, utløpende markører og sidetak.
 * Resten er ekte: synk-tjenesten, løperen og tilstandsporten går mot embedded Postgres som runtime-rollen (NOSUPERUSER, NOBYPASSRLS).
 * Det som bevises: et delta tombstoner ALDRI ved fravær (kun eksplisitt rapporterte slettinger og poster tjenesten selv dropper), en utløpt markør gir en feilende runde UTEN tombstone og en full listing neste runde, markøren står ved sidetak/feil/krasj
 * og flytter seg kun sammen med dokumentene, to samtidige synker kan ikke begge flytte den, og tvunget full avstemming fanger det deltaet aldri rapporterte.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let base: string;

const T = "tenant-ua2a-delta";
const TYPE = "ua2a_delta";
const identity: IdentityContext = { person_id: "person-ua2a-delta", tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a-delta", device_id: "dev-ua2a-delta", channel: "api", auth_strength: "active" };
const identityHealth: IdentityContext = { ...identity, memory_space_id: "health" };

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  delayMs = 0;
  failOn: string | null = null;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.failOn !== null && text.includes(this.failOn)) throw new Error("embedding_down");
    return super.embed(text);
  }
}

const embeddings = new CountingEmbedding();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
let counter = 0;
const uniq = (prefix: string): string => `${prefix}-${(counter += 1)}`;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "jarvis-ua2a-delta-"));
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-delta-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_delta LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_delta");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','D','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-ua2a-delta','D');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-ua2a-delta','${T}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_delta", password: "pw2" });
  service = new KnowledgeSyncService(appPool, embeddings);
  store = new PgKnowledgeSyncStateStore(appPool);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
  await rm(base, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

/** Den falske leverandøren: nåværende tilstand + en endringslogg. Markørene er `fx<løpenummer>`. */
interface Item {
  content: string;
  modified_at: string | null;
}
interface Change {
  seq: number;
  id: string;
  kind: "upsert" | "delete";
  item: Item;
}
class FakeProvider {
  readonly items = new Map<string, Item>();
  readonly log: Change[] = [];
  seq = 0;
  /** Markører under dette løpenummeret er utløpt hos leverandøren. */
  expireBelow = 0;
  put(id: string, content: string, modifiedAt: string | null = null): void {
    const item = { content, modified_at: modifiedAt };
    this.items.set(id, item);
    this.log.push({ seq: (this.seq += 1), id, kind: "upsert", item });
  }
  remove(id: string): void {
    this.items.delete(id);
    this.log.push({ seq: (this.seq += 1), id, kind: "delete", item: { content: "", modified_at: null } });
  }
  /** Leverandøren «glemmer» en post uten å rapportere en sletting (ikke alle leverandører rapporterer alle slettinger). */
  forgetSilently(id: string): void {
    this.items.delete(id);
  }
}
const cursorOf = (seq: number): string => `fx${seq}`;
const seqOf = (cursor: string): number => Number(cursor.slice(2));

interface Knobs {
  pageSize: number;
  maxPages: number;
  skipped: SkippedRecord[];
  /** `undefined` = normal markør; ellers overstyrer den `next_cursor` (null = ingen markør). */
  nextCursor: string | null | undefined;
  extraDeleted: string[];
  /** Svarer med en full listing selv om en markør ble gitt. */
  forceFull: boolean;
  fullListing: "complete" | "partial";
  /** Kontraktsbrudd: svarer `delta` selv om ingen markør ble gitt. */
  deltaWithoutCursor: boolean;
  badMode: boolean;
}
const defaultKnobs = (): Knobs => ({ pageSize: 100, maxPages: 100, skipped: [], nextCursor: undefined, extraDeleted: [], forceFull: false, fullListing: "complete", deltaWithoutCursor: false, badMode: false });

interface Call {
  cursor: string | null;
  known: number;
}
class FakeDeltaSource implements KnowledgeSource {
  readonly source_type = TYPE;
  calls: Call[] = [];
  listCalls = 0;
  knobs: Knobs = defaultKnobs();
  constructor(readonly source_instance_id: string, readonly provider: FakeProvider) {}

  private record(id: string, item: Item): KnowledgeRecord {
    return { source_type: TYPE, source_instance_id: this.source_instance_id, external_id: id, canonical_uri: `test://${id}`, title: id, content: item.content, content_type: "text/plain", content_hash: sha(item.content), modified_at: item.modified_at, metadata: {} };
  }

  async list(): Promise<KnowledgeListResult> {
    this.listCalls += 1;
    return { records: [...this.provider.items].map(([id, item]) => this.record(id, item)), skipped: [] };
  }

  private delta(from: number): KnowledgeIncrementalResult {
    const k = this.knobs;
    if (from < this.provider.expireBelow) throw new KnowledgeSourceError("CURSOR_INVALID", "expired");
    const pending = this.provider.log.filter((c) => c.seq > from);
    const window = pending.slice(0, k.pageSize * k.maxPages);
    const more = pending.length > window.length;
    const latest = new Map<string, Change>();
    for (const change of window) latest.set(change.id, change);
    const records: KnowledgeRecord[] = [];
    const deleted: string[] = [];
    for (const change of latest.values()) {
      if (change.kind === "upsert") records.push(this.record(change.id, change.item));
      else deleted.push(change.id);
    }
    const last = window[window.length - 1];
    return {
      mode: "delta",
      records,
      deleted: [...deleted, ...k.extraDeleted],
      skipped: k.skipped,
      next_cursor: k.nextCursor !== undefined ? k.nextCursor : cursorOf(last === undefined ? from : last.seq),
      ...(more ? { more: true } : {})
    };
  }

  async listIncremental(state: KnowledgeIncrementalState): Promise<KnowledgeIncrementalResult> {
    this.calls.push({ cursor: state.cursor, known: state.known?.size ?? 0 });
    const k = this.knobs;
    if (k.badMode) return { mode: "bogus" as unknown as "delta", records: [], skipped: [] };
    if (state.cursor !== null && !k.forceFull) return this.delta(seqOf(state.cursor));
    if (state.cursor === null && k.deltaWithoutCursor) return this.delta(0);
    // Startmarkøren tas FØR listingen (endringer under listingen kommer i neste delta).
    const baseline = this.provider.seq;
    return {
      mode: "full",
      records: [...this.provider.items].map(([id, item]) => this.record(id, item)),
      skipped: k.skipped,
      listing: k.fullListing,
      next_cursor: k.nextCursor !== undefined ? k.nextCursor : cursorOf(baseline)
    };
  }
}

let service: KnowledgeSyncService;
let store: PgKnowledgeSyncStateStore;
const on =(hours?: number): KnowledgeSyncStateOptions => ({ store, ...(hours !== undefined ? { full_resync_hours: hours } : {}) });
const scopeOf = (instance: string, space: MemorySpace = "personal"): SyncStateScope => ({ tenant_id: T, memory_space_id: space, source_type: TYPE, source_instance_id: instance });

async function run(source: KnowledgeSource, extra: Partial<KnowledgeSyncOptions> = {}): Promise<SyncReport> {
  return service.sync(identity, "personal", source, { sync_state: on(), ...extra });
}

interface DocRow {
  external_id: string;
  deleted: boolean;
  content: string;
  last_synced_at: Date;
}
async function docs(instance: string, space: MemorySpace = "personal"): Promise<DocRow[]> {
  const result = await adminPool.query("SELECT external_id, deleted, content, last_synced_at FROM knowledge_documents WHERE source_type = $1 AND source_instance_id = $2 AND memory_space_id = $3 ORDER BY external_id", [TYPE, instance, space]);
  return result.rows as DocRow[];
}
async function liveIds(instance: string, space: MemorySpace = "personal"): Promise<string[]> {
  return (await docs(instance, space)).filter((d) => !d.deleted).map((d) => d.external_id);
}
interface CursorRow {
  cursor_value: string | null;
  generation: number;
  invalid_reason: string | null;
}
async function cursorRow(instance: string): Promise<CursorRow | undefined> {
  const result = await adminPool.query("SELECT cursor_value, generation, invalid_reason FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2 AND state_kind = 'listing_cursor'", [T, instance]);
  return result.rows[0] as CursorRow | undefined;
}
async function stateRowCount(instance: string): Promise<number> {
  const result = await adminPool.query("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2", [T, instance]);
  return (result.rows[0] as { n: number }).n;
}

/** Tre dokumenter synket i en første full runde: returnerer kilde, leverandør og instans. */
async function seeded(prefix: string, ids: string[] = ["a", "b", "c"]): Promise<{ instance: string; provider: FakeProvider; source: FakeDeltaSource }> {
  const instance = uniq(prefix);
  const provider = new FakeProvider();
  for (const id of ids) provider.put(id, `${id} notat om kaffe og te`);
  const source = new FakeDeltaSource(instance, provider);
  const first = await run(source);
  expect(first).toMatchObject({ created: ids.length, listing_mode: "full", full_read: true, failed: 0 });
  return { instance, provider, source };
}

/** En pool der den N-te skrivende COMMIT feiler: krasj mellom skriving og commit (samme teknikk som e-postinntaket). */
function failingCommitPool(real: pg.Pool, failOnWriteCommit: number): pg.Pool {
  let writeCommits = 0;
  const wrapClient = (client: pg.PoolClient): pg.PoolClient => {
    let wrote = false;
    return new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return (...args: unknown[]) => {
            const text = String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string }).text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
            if (text === "begin") wrote = false;
            if (text.startsWith("insert into knowledge_documents") || text.startsWith("update knowledge_documents")) wrote = true;
            if (text === "commit" && wrote) {
              writeCommits += 1;
              if (writeCommits === failOnWriteCommit) return Promise.reject(new Error("simulated_crash_before_commit"));
            }
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") return async () => wrapClient(await target.connect());
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}

describe("delta: første runde er full, deretter kun endringer", () => {
  it("første runde lagrer en startmarkør; andre runde bruker den, rører ingenting og flytter ikke «siste fulle lesing»", async () => {
    const { instance, source } = await seeded("d1");
    expect(source.calls).toEqual([{ cursor: null, known: 0 }]);
    expect((await cursorRow(instance))?.cursor_value).toBe("fx3");
    const fresh1 = await store.freshness(scopeOf(instance));
    expect(fresh1.has_delta_cursor).toBe(true);
    expect(fresh1.full_listing_at).not.toBeNull();
    const embedsBefore = embeddings.calls;
    const second = await run(source);
    expect(second).toMatchObject({ scanned: 0, created: 0, updated: 0, tombstoned: 0, failed: 0, listing: "partial", listing_mode: "delta" });
    expect(second.full_read).toBeUndefined();
    expect(source.calls.map((c) => c.cursor)).toEqual([null, "fx3"]);
    expect(embeddings.calls).toBe(embedsBefore);
    const fresh2 = await store.freshness(scopeOf(instance));
    expect(fresh2.full_listing_at).toBe(fresh1.full_listing_at);
    expect(generation(await store.read(scopeOf(instance)), "listing_watermark")).toBe(2);
    expect(generation(await store.read(scopeOf(instance)), "listing_cursor")).toBe(2);
  }, 60_000);

  it("ny, endret og slettet i ett delta: kun de berørte røres (ett embedding-kall per skrevet post), og markøren flyttes til leverandørens løpenummer", async () => {
    const { instance, provider, source } = await seeded("d2");
    const before = await docs(instance);
    provider.put("d", "delta tekst ny");
    provider.put("b", "bravo tekst endret");
    provider.remove("c");
    const embedsBefore = embeddings.calls;
    const report = await run(source);
    expect(report).toMatchObject({ scanned: 2, created: 1, updated: 1, unchanged: 0, tombstoned: 1, failed: 0, listing: "partial", listing_mode: "delta" });
    expect(embeddings.calls - embedsBefore).toBe(2);
    const after = await docs(instance);
    expect(after.map((d) => [d.external_id, d.deleted])).toEqual([["a", false], ["b", false], ["c", true], ["d", false]]);
    expect(after.find((d) => d.external_id === "b")?.content).toBe("bravo tekst endret");
    // «a» ble ikke rørt av deltaet: samme tidsstempel som før.
    expect(after.find((d) => d.external_id === "a")?.last_synced_at.getTime()).toBe(before.find((d) => d.external_id === "a")?.last_synced_at.getTime());
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);
});

describe("delta tombstoner aldri ved fravær; tvunget full avstemming fanger det leverandøren aldri rapporterte", () => {
  it("en post leverandøren stille glemmer blir stående i deltaene, og tombstones først av den forfalte fulle avstemmingen (`full_resync_hours`)", async () => {
    const { instance, provider, source } = await seeded("d3");
    provider.forgetSilently("a");
    const delta = await run(source);
    expect(delta).toMatchObject({ tombstoned: 0, listing: "partial", listing_mode: "delta" });
    expect(await liveIds(instance)).toEqual(["a", "b", "c"]);
    // Forfalt full avstemming: «nå» er to timer frem og intervallet én time. Markøren holdes IKKE tilbake: kilden får `cursor: null`.
    const later = new Date(Date.now() + 2 * 3_600_000);
    const full = await run(source, { sync_state: on(1), now: later });
    expect(source.calls.at(-1)).toEqual({ cursor: null, known: 0 });
    expect(full).toMatchObject({ listing_mode: "full", full_read: true, tombstoned: 1, failed: 0 });
    expect(await liveIds(instance)).toEqual(["b", "c"]);
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
    // Neste runde med normalt intervall er et delta igjen, fra den nye startmarkøren.
    const after = await run(source);
    expect(after.listing_mode).toBe("delta");
    expect(source.calls.at(-1)?.cursor).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("kilden svarer `full` selv om en markør ble gitt: behandles som en fullstendig listing (fravær tombstones, målepunktet flyttes, ny startmarkør)", async () => {
    const { instance, provider, source } = await seeded("d4");
    const fullAt = (await store.freshness(scopeOf(instance))).full_listing_at;
    provider.forgetSilently("b");
    provider.put("e", "epsilon notat");
    source.knobs.forceFull = true;
    const report = await run(source);
    expect(report).toMatchObject({ listing_mode: "full", full_read: true, created: 1, tombstoned: 1 });
    expect(report.listing).toBeUndefined();
    expect(await liveIds(instance)).toEqual(["a", "c", "e"]);
    expect((await store.freshness(scopeOf(instance))).full_listing_at).not.toBe(fullAt);
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("kilden svarer `full` men `partial`: ingenting avstemmes (ingen tombstone, ingen startmarkør, målepunktet urørt)", async () => {
    const instance = uniq("d5");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    provider.put("b", "bravo notat");
    const source = new FakeDeltaSource(instance, provider);
    source.knobs.fullListing = "partial";
    const first = await run(source);
    expect(first).toMatchObject({ created: 2, listing: "partial", listing_mode: "full" });
    expect(first.full_read).toBe(true); // all innhold ble lest, men listingen var et vindu
    const fresh = await store.freshness(scopeOf(instance));
    expect(fresh.has_delta_cursor).toBe(false);
    expect(fresh.full_listing_at).toBeNull();
    provider.forgetSilently("a");
    const second = await run(source);
    expect(second.tombstoned).toBe(0);
    expect(await liveIds(instance)).toEqual(["a", "b"]);
    expect(source.calls.map((c) => c.cursor)).toEqual([null, null]);
  }, 60_000);
});

describe("utløpt eller ugyldig markør", () => {
  it("runden feiler UTEN tombstone (selv om en full listing ville tombstonet), markøren ugyldiggjøres, og neste runde er en full listing som avstemmer og gir ny markør", async () => {
    const { instance, provider, source } = await seeded("d6");
    provider.forgetSilently("a"); // en naiv full listing ville tombstonet «a» allerede i den feilende runden
    provider.put("n", "ny notat etter at markøren utløp");
    provider.expireBelow = provider.seq + 1;
    const embedsBefore = embeddings.calls;
    const failing = await run(source);
    expect(failing).toMatchObject({ failed: 1, error_class: "CURSOR_INVALID", created: 0, tombstoned: 0, scanned: 0 });
    expect(embeddings.calls).toBe(embedsBefore);
    expect(await liveIds(instance)).toEqual(["a", "b", "c"]);
    const fresh = await store.freshness(scopeOf(instance));
    expect(fresh.invalid).toMatchObject({ kind: "listing_cursor", reason: "cursor_invalid" });
    expect(fresh.has_delta_cursor).toBe(false);
    expect((await cursorRow(instance))?.cursor_value).toBeNull();
    // Neste runde: full listing (kilden får `cursor: null`), avstemmer fraværet og gir ny markør; ugyldig-markeringen er borte.
    provider.expireBelow = 0;
    const full = await run(source);
    expect(source.calls.at(-1)).toEqual({ cursor: null, known: 0 });
    expect(full).toMatchObject({ listing_mode: "full", full_read: true, created: 1, tombstoned: 1, failed: 0 });
    expect(await liveIds(instance)).toEqual(["b", "c", "n"]);
    const freshAfter = await store.freshness(scopeOf(instance));
    expect(freshAfter.invalid).toBeNull();
    expect(freshAfter.has_delta_cursor).toBe(true);
    const next = await run(source);
    expect(next.listing_mode).toBe("delta");
    expect(source.calls.at(-1)?.cursor).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("feilen kastes av kilden uten markør (cursor: null): ingen ugyldiggjøring (det er ikke markørens skyld), men fortsatt ingen tombstone", async () => {
    const instance = uniq("d7");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    const source = new FakeDeltaSource(instance, provider);
    await run(source);
    // Markøren fjernes, så neste runde ber om full listing; kilden kaster likevel CURSOR_INVALID.
    await adminPool.query("UPDATE knowledge_sync_state SET cursor_value = NULL WHERE tenant_id = $1 AND source_instance_id = $2 AND state_kind = 'listing_cursor'", [T, instance]);
    source.listIncremental = async () => {
      throw new KnowledgeSourceError("CURSOR_INVALID", "odd");
    };
    const report = await run(source);
    expect(report).toMatchObject({ failed: 1, error_class: "CURSOR_INVALID", tombstoned: 0 });
    expect((await store.freshness(scopeOf(instance))).invalid).toBeNull();
    expect(await liveIds(instance)).toEqual(["a"]);
  }, 60_000);

  it("for mange eksplisitte slettinger i ett delta (over taket): deltaet brukes ikke, markøren ugyldiggjøres og ingenting tombstones; neste runde er full", async () => {
    const { instance, provider, source } = await seeded("d8");
    provider.put("n", "ny notat");
    source.knobs.extraDeleted = Array.from({ length: 10_001 }, (_, i) => `gone-${i}`);
    const report = await run(source);
    expect(report).toMatchObject({ failed: 1, error_class: "CURSOR_INVALID", created: 0, tombstoned: 0 });
    expect(await liveIds(instance)).toEqual(["a", "b", "c"]);
    expect((await store.freshness(scopeOf(instance))).invalid).toMatchObject({ reason: "cursor_invalid" });
    source.knobs.extraDeleted = [];
    const full = await run(source);
    expect(full).toMatchObject({ listing_mode: "full", created: 1 });
  }, 60_000);

  it("`CURSOR_INVALID` er en egen klasse: ikke «retryable» (samme kall kan aldri lykkes), mens de forbigående klassene er det", () => {
    const err = new KnowledgeSourceError("CURSOR_INVALID", "x");
    expect(err.retryable).toBe(false);
    expect(err.errorClass).toBe("CURSOR_INVALID");
    expect(isRetryableSourceClass("CURSOR_INVALID")).toBe(false);
    for (const transient of ["RATE_LIMIT", "TRANSIENT_NETWORK", "SOURCE_UNAVAILABLE"] as const) expect(isRetryableSourceClass(transient)).toBe(true);
    for (const permanent of ["AUTH", "PERMISSION", "NOT_FOUND", "UNSUPPORTED_CONTENT", "INVALID_CONFIG"] as const) expect(isRetryableSourceClass(permanent)).toBe(false);
  });
});

describe("sidetak, feil og krasj: markøren flyttes aldri forbi det som er lagret", () => {
  it("sidetak nådd: kun de første endringene lagres, markøren står etter siste side som ble lagret (ikke ved leverandørens siste endring), og neste runde fortsetter derfra uten duplikater", async () => {
    const { instance, provider, source } = await seeded("d9");
    const baseSeq = provider.seq;
    for (const id of ["x1", "x2", "x3", "x4", "x5", "x6"]) provider.put(id, `${id} notat`);
    source.knobs.pageSize = 2;
    source.knobs.maxPages = 2;
    const first = await run(source);
    expect(first).toMatchObject({ created: 4, delta_more: true, listing_mode: "delta", failed: 0 });
    expect(await liveIds(instance)).toEqual(["a", "b", "c", "x1", "x2", "x3", "x4"]);
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(baseSeq + 4));
    expect((await cursorRow(instance))?.cursor_value).not.toBe(cursorOf(provider.seq));
    const second = await run(source);
    expect(second).toMatchObject({ created: 2, failed: 0, listing_mode: "delta" });
    expect(second.delta_more).toBeUndefined();
    expect(await liveIds(instance)).toEqual(["a", "b", "c", "x1", "x2", "x3", "x4", "x5", "x6"]);
    expect((await docs(instance)).length).toBe(9);
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("krasj mellom skriving og commit: ingen dokumenter og ingen markør; samme delta kommer igjen og gir null duplikater", async () => {
    const { instance, provider, source } = await seeded("d10");
    provider.put("n1", "ny en");
    provider.put("n2", "ny to");
    provider.put("b", "bravo endret");
    const crashing = new KnowledgeSyncService(failingCommitPool(appPool, 1), embeddings);
    await expect(crashing.sync(identity, "personal", source, { sync_state: on() })).rejects.toThrow("simulated_crash_before_commit");
    expect(await liveIds(instance)).toEqual(["a", "b", "c"]);
    expect((await docs(instance)).find((d) => d.external_id === "b")?.content).toBe("b notat om kaffe og te");
    expect((await cursorRow(instance))?.cursor_value).toBe("fx3");
    const embedsBefore = embeddings.calls;
    const retry = await run(source);
    expect(retry).toMatchObject({ created: 2, updated: 1, failed: 0, listing_mode: "delta" });
    expect(source.calls.slice(-2).map((c) => c.cursor)).toEqual(["fx3", "fx3"]);
    expect(embeddings.calls - embedsBefore).toBe(3);
    expect((await docs(instance)).length).toBe(5);
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("en post som feiler i deltaet (embedding nede): markøren står, de andre postene er lagret, og samme delta kommer igjen uten duplikater når feilen er borte", async () => {
    const { instance, provider, source } = await seeded("d11");
    provider.put("ok1", "vanlig notat");
    provider.put("bad", "dette dokumentet har merkeord kaboom");
    embeddings.failOn = "kaboom";
    try {
      const failing = await run(source);
      expect(failing).toMatchObject({ failed: 1, created: 1, listing_mode: "delta" });
      expect(await liveIds(instance)).toEqual(["a", "b", "c", "ok1"]);
      expect((await cursorRow(instance))?.cursor_value).toBe("fx3");
    } finally {
      embeddings.failOn = null;
    }
    const retry = await run(source);
    expect(retry).toMatchObject({ created: 1, unchanged: 1, failed: 0 });
    expect(await liveIds(instance)).toEqual(["a", "b", "bad", "c", "ok1"]);
    expect((await docs(instance)).length).toBe(5);
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("en post kilden ikke fikk lest av en forbigående årsak flytter ikke markøren; en permanent hoppet-over post gjør det", async () => {
    const { instance, provider, source } = await seeded("d12");
    provider.put("n1", "ny en");
    source.knobs.skipped = [{ external_id: "treg", reason: "RATE_LIMIT" }];
    const transient = await run(source);
    expect(transient).toMatchObject({ created: 1, skipped: 1, failed: 0 });
    expect((await cursorRow(instance))?.cursor_value).toBe("fx3");
    source.knobs.skipped = [];
    const caught = await run(source);
    expect(caught).toMatchObject({ unchanged: 1, created: 0 });
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
    provider.put("n2", "ny to");
    source.knobs.skipped = [{ external_id: "bin", reason: "UNSUPPORTED_CONTENT" }];
    const permanent = await run(source);
    expect(permanent).toMatchObject({ created: 1, skipped: 1 });
    expect((await cursorRow(instance))?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("to samtidige synker av samme kilde: kun én flytter markøren (transaksjonslås eller generasjonskonflikt), og ingenting dupliseres", async () => {
    const { instance, provider, source } = await seeded("d13");
    provider.put("n1", "ny en");
    provider.put("n2", "ny to");
    const generationBefore = (await cursorRow(instance))?.generation ?? 0;
    embeddings.delayMs = 250;
    let reports: SyncReport[];
    try {
      reports = await Promise.all([run(source), run(source)]);
    } finally {
      embeddings.delayMs = 0;
    }
    const winners = reports.filter((r) => r.sync_state === undefined);
    const stopped = reports.filter((r) => r.sync_state !== undefined);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({ created: 2, failed: 0 });
    expect(stopped).toHaveLength(1);
    expect(["busy", "conflict"]).toContain(stopped[0]?.sync_state);
    expect(stopped[0]).toMatchObject({ created: 0, tombstoned: 0, failed: 0 });
    expect((await docs(instance)).length).toBe(5);
    const row = await cursorRow(instance);
    expect(row?.generation).toBe(generationBefore + 1);
    expect(row?.cursor_value).toBe(cursorOf(provider.seq));
  }, 60_000);

  it("en markør som ikke kan lagres (hemmelighetslignende): dokumentene lagres, ingen markør (`cursor_rejected`), og neste runde er en full listing", async () => {
    const instance = uniq("d14");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    provider.put("b", "bravo notat");
    const source = new FakeDeltaSource(instance, provider);
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    expect(containsSecret(token), "fixturen må faktisk ligne en hemmelighet").toBe(true);
    expect(isStorableCursor(token)).toBe(false);
    expect(isStorableCursor("fx12")).toBe(true);
    expect(isStorableCursor("")).toBe(false);
    expect(isStorableCursor("x".repeat(2049))).toBe(false);
    source.knobs.nextCursor = token;
    const first = await run(source);
    expect(first).toMatchObject({ created: 2, cursor_rejected: true, listing_mode: "full", failed: 0 });
    expect(await liveIds(instance)).toEqual(["a", "b"]);
    expect((await cursorRow(instance))?.cursor_value).toBeNull();
    expect((await store.freshness(scopeOf(instance))).has_delta_cursor).toBe(false);
    source.knobs.nextCursor = undefined;
    const second = await run(source);
    expect(source.calls.at(-1)).toEqual({ cursor: null, known: 0 });
    expect(second).toMatchObject({ listing_mode: "full", unchanged: 2 });
    expect((await store.freshness(scopeOf(instance))).has_delta_cursor).toBe(true);
  }, 60_000);

  it("kilden gir ingen ny markør (`next_cursor: null`): markøren fjernes og neste runde er full", async () => {
    const { instance, source } = await seeded("d15");
    source.knobs.nextCursor = null;
    const delta = await run(source);
    expect(delta).toMatchObject({ listing_mode: "delta", failed: 0 });
    expect((await cursorRow(instance))?.cursor_value).toBeNull();
    source.knobs.nextCursor = undefined;
    await run(source);
    expect(source.calls.at(-1)?.cursor).toBeNull();
  }, 60_000);
});

describe("slettinger er skopet til kildens egen identitet, og «til stede» vinner", () => {
  it("en eksplisitt sletting rører kun denne kildeinstansen i dette rommet: samme id i en annen instans og i et annet rom står uendret", async () => {
    const { instance, provider, source } = await seeded("d16");
    // Samme `external_id` («a») i (1) en annen instans i samme rom og (2) samme instans i helse-rommet.
    const otherProvider = new FakeProvider();
    otherProvider.put("a", "annen instans notat");
    const otherInstance = uniq("d16-annen");
    await service.sync(identity, "personal", new FakeDeltaSource(otherInstance, otherProvider), {});
    const healthProvider = new FakeProvider();
    healthProvider.put("a", "helserom notat");
    await service.sync(identityHealth, "health", new FakeDeltaSource(instance, healthProvider), {});
    provider.remove("a");
    provider.remove("finnes-ikke");
    const report = await run(source);
    expect(report).toMatchObject({ tombstoned: 1, listing_mode: "delta" });
    expect(await liveIds(instance)).toEqual(["b", "c"]);
    expect(await liveIds(otherInstance)).toEqual(["a"]);
    expect(await liveIds(instance, "health")).toEqual(["a"]);
  }, 60_000);

  it("en id som både er endret og rapportert slettet i samme svar står (til stede vinner), mens en ren sletting tombstones", async () => {
    const { instance, provider, source } = await seeded("d17");
    provider.put("a", "alfa endret");
    source.knobs.extraDeleted = ["a", "c"];
    const report = await run(source);
    expect(report).toMatchObject({ updated: 1, tombstoned: 1 });
    expect(await liveIds(instance)).toEqual(["a", "b"]);
  }, 60_000);

  it("en endret post over sensitivitetstaket droppes OG det lagrede dokumentet fjernes i deltaet (samme utfall som en full runde ville gitt)", async () => {
    const instance = uniq("d18");
    const provider = new FakeProvider();
    provider.put("med", "vanlig notat om prosjektet");
    provider.put("ok", "et annet vanlig notat");
    const source = new FakeDeltaSource(instance, provider);
    const policy = { max_sensitivity: "sensitive" as const };
    await run(source, { policy });
    expect(await liveIds(instance)).toEqual(["med", "ok"]);
    provider.put("med", "Pasienten har fått en ny diagnose etter undersøkelsen");
    const report = await run(source, { policy });
    expect(report).toMatchObject({ excluded: 1, tombstoned: 1, created: 0, updated: 0, listing_mode: "delta" });
    expect(await liveIds(instance)).toEqual(["ok"]);
  }, 60_000);

  it("en endret post eldre enn oppbevaringsfristen droppes OG det lagrede dokumentet fjernes i deltaet", async () => {
    const instance = uniq("d19");
    const provider = new FakeProvider();
    const recent = new Date().toISOString();
    provider.put("gammel", "notat som var ferskt", recent);
    provider.put("ferskt", "et annet notat", recent);
    const source = new FakeDeltaSource(instance, provider);
    await run(source, { retention_days: 30 });
    expect(await liveIds(instance)).toEqual(["ferskt", "gammel"]);
    provider.put("gammel", "notat som nå er gammelt", new Date(Date.now() - 400 * 86_400_000).toISOString());
    const report = await run(source, { retention_days: 30 });
    expect(report).toMatchObject({ expired: 1, tombstoned: 1, listing_mode: "delta" });
    expect(await liveIds(instance)).toEqual(["ferskt"]);
  }, 60_000);
});

describe("ugyldige svar og tilstand AV", () => {
  it("et delta uten at en markør ble gitt, og et ukjent `mode`, feiler runden uten å skrive noe", async () => {
    const instance = uniq("d20");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    const source = new FakeDeltaSource(instance, provider);
    source.knobs.deltaWithoutCursor = true;
    const withoutCursor = await run(source);
    expect(withoutCursor).toMatchObject({ failed: 1, created: 0, tombstoned: 0 });
    expect(withoutCursor.error_class).toBeUndefined();
    source.knobs.deltaWithoutCursor = false;
    source.knobs.badMode = true;
    const bad = await run(source);
    expect(bad).toMatchObject({ failed: 1, created: 0 });
    expect(await docs(instance)).toEqual([]);
    expect(await stateRowCount(instance)).toBe(0);
  }, 60_000);

  it("tilstand AV: `listIncremental` kalles aldri, `list()` brukes som før, ingen tilstandsrader og ingen nye rapportfelt", async () => {
    const instance = uniq("d21");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    provider.put("b", "bravo notat");
    const source = new FakeDeltaSource(instance, provider);
    const first = await service.sync(identity, "personal", source);
    expect(first).toEqual({ scanned: 2, created: 2, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    provider.forgetSilently("a");
    const second = await service.sync(identity, "personal", source);
    expect(second).toEqual({ scanned: 1, created: 0, updated: 0, unchanged: 1, tombstoned: 1, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    expect(source.calls).toEqual([]);
    expect(source.listCalls).toBe(2);
    expect(await stateRowCount(instance)).toBe(0);
  }, 60_000);
});

describe("løperen med en inkrementell kilde", () => {
  async function runnerFor(source: FakeDeltaSource, options: { hours?: number } = {}): Promise<{ runner: KnowledgeSyncRunner; clock: { now: Date }; logs: Array<Record<string, unknown>> }> {
    const root = join(base, `runner-${source.source_instance_id}`);
    const sources = parseKnowledgeSources(JSON.stringify([{ id: "inkr", kind: "filesystem", memory_space: "personal", path: root, sync_interval_minutes: 240 }]), {
      tenant_id: T, fs_roots: [base], google_account: "konto@example.org", github_repo: "eier/repo", github_unlocked: false
    });
    const clock = { now: new Date() };
    const logs: Array<Record<string, unknown>> = [];
    const runner = new KnowledgeSyncRunner({
      pool: appPool, embeddings, sources, buildSource: () => source, identityFor: () => identity, now: () => clock.now, log: (entry) => logs.push(entry),
      tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0, syncState: on(options.hours)
    });
    return { runner, clock, logs };
  }

  it("sidetak nådd (`delta_more`): neste forsøk er innen 30 minutter, ikke etter hele intervallet (240 min); når køen er tom brukes hele intervallet", async () => {
    const instance = uniq("r1");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    const source = new FakeDeltaSource(instance, provider);
    const { runner, clock } = await runnerFor(source);
    await runner.runNow("inkr");
    for (const id of ["x1", "x2", "x3"]) provider.put(id, `${id} notat`);
    source.knobs.pageSize = 1;
    source.knobs.maxPages = 2;
    const more = await runner.runNow("inkr");
    expect(more.status === "synced" && more.report).toMatchObject({ created: 2, delta_more: true });
    expect(runner.status()[0]?.next_due_at).toBe(new Date(clock.now.getTime() + 30 * 60_000).toISOString());
    const last = await runner.runNow("inkr");
    expect(last.status === "synced" && last.report).toMatchObject({ created: 1 });
    expect(last.status === "synced" && last.report.delta_more).toBeUndefined();
    expect(runner.status()[0]?.next_due_at).toBe(new Date(clock.now.getTime() + 240 * 60_000).toISOString());
  }, 60_000);

  it("løperen tvinger full avstemming med samme intervall som versjonsgenveien: delta først, deretter `cursor: null` når `full_resync_hours` er gått, og det leverandøren aldri rapporterte tombstones", async () => {
    const instance = uniq("r2");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    provider.put("b", "bravo notat");
    const source = new FakeDeltaSource(instance, provider);
    const { runner, clock, logs } = await runnerFor(source, { hours: 1 });
    const first = await runner.runNow("inkr");
    expect(first.status === "synced" && first.report).toMatchObject({ listing_mode: "full", created: 2 });
    provider.forgetSilently("a");
    const second = await runner.runNow("inkr");
    expect(second.status === "synced" && second.report).toMatchObject({ listing_mode: "delta", tombstoned: 0 });
    expect(source.calls.map((c) => c.cursor)).toEqual([null, "fx2"]);
    clock.now = new Date(Date.now() + 2 * 3_600_000);
    const third = await runner.runNow("inkr");
    expect(third.status === "synced" && third.report).toMatchObject({ listing_mode: "full", tombstoned: 1, full_read: true });
    expect(source.calls.at(-1)?.cursor).toBeNull();
    expect(await liveIds(instance)).toEqual(["b"]);
    // Loggene bærer tall og modus, aldri markørverdi eller dokument-id.
    const text = JSON.stringify(logs);
    expect(text).toContain("listing_mode");
    for (const forbidden of ["fx2", "fx3", "alfa", "bravo"]) expect(text).not.toContain(forbidden);
  }, 60_000);

  it("en utløpt markør i løperen: runden er degradert med `error_class`, prøves igjen innen 30 minutter, og neste runde er en full listing", async () => {
    const instance = uniq("r3");
    const provider = new FakeProvider();
    provider.put("a", "alfa notat");
    const source = new FakeDeltaSource(instance, provider);
    const { runner, clock, logs } = await runnerFor(source);
    await runner.runNow("inkr");
    provider.expireBelow = provider.seq + 1;
    const failing = await runner.runNow("inkr");
    expect(failing.status === "synced" && failing.report).toMatchObject({ failed: 1, error_class: "CURSOR_INVALID" });
    expect(runner.status()[0]?.next_due_at).toBe(new Date(clock.now.getTime() + 30 * 60_000).toISOString());
    expect(logs.some((l) => l["msg"] === "knowledge_source_sync_degraded" && l["error_class"] === "CURSOR_INVALID")).toBe(true);
    provider.expireBelow = 0;
    const recovered = await runner.runNow("inkr");
    expect(recovered.status === "synced" && recovered.report).toMatchObject({ listing_mode: "full", failed: 0 });
    expect(source.calls.at(-1)?.cursor).toBeNull();
  }, 60_000);
});

/** Generasjonen til en rad i et øyeblikksbilde (0 = ingen rad). */
function generation(snapshot: Awaited<ReturnType<PgKnowledgeSyncStateStore["read"]>>, kind: "listing_cursor" | "listing_watermark"): number {
  return findState(snapshot, kind)?.generation ?? 0;
}
