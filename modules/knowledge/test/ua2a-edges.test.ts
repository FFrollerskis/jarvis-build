import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import type {
  KnowledgeIncrementalResult, KnowledgeIncrementalState, KnowledgeListOptions, KnowledgeListResult, KnowledgeRecord, KnowledgeSource, KnowledgeUnchangedRecord, SkippedRecord, SourceErrorClass
} from "../src/source.ts";
import { KnowledgeSyncService, type KnowledgeEntityIndexPort, type SyncReport } from "../src/sync.ts";
import { PgKnowledgeSyncStateStore, isFullResyncDueFor, type KnowledgeSyncStateOptions, type SyncStateRecord, type SyncStateScope, type SyncStateSnapshot } from "../src/sync-state.ts";

/**
 * WP-UA2a, kantene mutasjonstesten fant: hull i beviset for tilstandsporten og synk-tjenesten som de øvrige UA2a-testene ikke fanget. Hver test er skrevet mot en NAMNGITT mutant (se kommentar), og går mot ekte embedded Postgres.
 * Romskoping i koden (i tillegg til RLS) bevises med en tjeneste på superuser-pool: da stopper kun `memory_space_id`-vilkåret i SQL-en en krysning mellom rom.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const T = "tenant-ua2a-edges";
const TYPE = "ua2a_edges";
const identity: IdentityContext = { person_id: "person-ua2a-edges", tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a-edges", device_id: "dev-ua2a-edges", channel: "api", auth_strength: "active" };
const identityHealth: IdentityContext = { ...identity, memory_space_id: "health" };

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  failOn: string | null = null;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    if (this.failOn !== null && text.includes(this.failOn)) throw new Error("embedding_down");
    return super.embed(text);
  }
}
const embeddings = new CountingEmbedding();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let counter = 0;
const uniq = (prefix: string): string => `${prefix}-${(counter += 1)}`;

let service: KnowledgeSyncService;
let adminService: KnowledgeSyncService;
let store: PgKnowledgeSyncStateStore;
let adminStore: PgKnowledgeSyncStateStore;
const on = (s: PgKnowledgeSyncStateStore = store): KnowledgeSyncStateOptions => ({ store: s });

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-edges-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_edges LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_edges");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','E','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-ua2a-edges','E');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-ua2a-edges','${T}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_edges", password: "pw2" });
  service = new KnowledgeSyncService(appPool, embeddings);
  adminService = new KnowledgeSyncService(adminPool, embeddings);
  store = new PgKnowledgeSyncStateStore(appPool);
  adminStore = new PgKnowledgeSyncStateStore(adminPool);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const scopeOf = (instance: string, space: MemorySpace = "personal"): SyncStateScope => ({ tenant_id: T, memory_space_id: space, source_type: TYPE, source_instance_id: instance });
const rec = (instance: string, id: string, content: string, version?: string): KnowledgeRecord => ({
  source_type: TYPE, source_instance_id: instance, external_id: id, canonical_uri: `test://${instance}/${id}`, title: id, content, content_type: "text/plain",
  content_hash: sha(content), modified_at: null, metadata: {}, ...(version !== undefined ? { source_version: version } : {})
});
const answer = (id: string, version: string, metadata: Record<string, JsonValue> = {}): KnowledgeUnchangedRecord => ({
  external_id: id, canonical_uri: `test://x/${id}`, title: id, content_type: "text/plain", modified_at: null, metadata, source_version: version
});

/** En kilde med manus: `list` og `listIncremental` styres av testen (og kan holdes igjen av en port). */
class ScriptedSource implements KnowledgeSource {
  readonly source_type = TYPE;
  listOptions: Array<KnowledgeListOptions | undefined> = [];
  incrementalStates: KnowledgeIncrementalState[] = [];
  onList: (options?: KnowledgeListOptions) => Promise<KnowledgeListResult> | KnowledgeListResult = () => ({ records: [], skipped: [] });
  onIncremental: ((state: KnowledgeIncrementalState) => Promise<KnowledgeIncrementalResult> | KnowledgeIncrementalResult) | undefined;
  constructor(readonly source_instance_id: string) {}
  async list(options?: KnowledgeListOptions): Promise<KnowledgeListResult> {
    this.listOptions.push(options);
    return this.onList(options);
  }
  /** Finnes kun når testen har satt `onIncremental` (en kilde uten delta har ingen `listIncremental`). Typen utelater `undefined` bevisst (`exactOptionalPropertyTypes`); ved kjøretid er egenskapen `undefined` uten manus. */
  get listIncremental(): (state: KnowledgeIncrementalState) => Promise<KnowledgeIncrementalResult> {
    const handler = this.onIncremental;
    if (handler === undefined) return undefined as never;
    return async (state) => {
      this.incrementalStates.push(state);
      return handler(state);
    };
  }
}
const withList = (instance: string, records: KnowledgeRecord[]): ScriptedSource => {
  const source = new ScriptedSource(instance);
  source.onList = () => ({ records, skipped: [] });
  return source;
};
const run = (source: KnowledgeSource, who: IdentityContext = identity, space: MemorySpace = "personal", svc: KnowledgeSyncService = service, s: PgKnowledgeSyncStateStore = store): Promise<SyncReport> =>
  svc.sync(who, space, source, { sync_state: on(s) });

interface DocRow { external_id: string; deleted: boolean; memory_space_id: string }
async function docs(instance: string): Promise<DocRow[]> {
  return (await adminPool.query("SELECT external_id, deleted, memory_space_id FROM knowledge_documents WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 ORDER BY memory_space_id, external_id", [T, TYPE, instance])).rows as DocRow[];
}
const live = async (instance: string, space = "personal"): Promise<string[]> => (await docs(instance)).filter((d) => !d.deleted && d.memory_space_id === space).map((d) => d.external_id);
async function cursorValue(instance: string): Promise<string | null | undefined> {
  const result = await adminPool.query("SELECT cursor_value FROM knowledge_sync_state WHERE tenant_id = $1 AND source_instance_id = $2 AND state_kind = 'listing_cursor'", [T, instance]);
  return (result.rows[0] as { cursor_value: string | null } | undefined)?.cursor_value;
}

describe("tilstandsporten: ferskhet (mutantene SS13, SS15, SS19)", () => {
  it("freshness gir den NYESTE ugyldig-markeringen på tvers av radene, i begge rekkefølger (SS13)", async () => {
    const first = scopeOf(uniq("fresh"));
    await store.invalidate(first, "listing_cursor", "cursor_invalid");
    await sleep(25);
    await store.invalidate(first, "ingest_checkpoint", "window_changed", "email-ingest");
    expect((await store.freshness(first)).invalid).toMatchObject({ kind: "ingest_checkpoint", reason: "window_changed" });
    const second = scopeOf(uniq("fresh"));
    await store.invalidate(second, "ingest_checkpoint", "window_changed", "email-ingest");
    await sleep(25);
    await store.invalidate(second, "listing_cursor", "cursor_invalid");
    expect((await store.freshness(second)).invalid).toMatchObject({ kind: "listing_cursor", reason: "cursor_invalid" });
  });

  it("open_checkpoints teller kun ÅPNE sjekkpunkt (markør satt): et lukket sjekkpunkt teller ikke (SS15)", async () => {
    const scope = scopeOf(uniq("chk"));
    expect((await store.freshness(scope)).open_checkpoints).toBe(0);
    expect(await store.commit(scope, { kind: "ingest_checkpoint", key: "run-a", expected_generation: 0, cursor: "v1:abc:1", watermark_at: null, full_listing_at: null })).toEqual({ ok: true, generation: 1 });
    expect(await store.commit(scope, { kind: "ingest_checkpoint", key: "run-b", expected_generation: 0, cursor: "v1:def:2", watermark_at: null, full_listing_at: null })).toEqual({ ok: true, generation: 1 });
    expect((await store.freshness(scope)).open_checkpoints).toBe(2);
    expect(await store.commit(scope, { kind: "ingest_checkpoint", key: "run-a", expected_generation: 1, cursor: null, watermark_at: null, full_listing_at: null })).toEqual({ ok: true, generation: 2 });
    expect((await store.freshness(scope)).open_checkpoints).toBe(1);
  });

  it("isFullResyncDueFor: en ugyldig MARKØR alene (med gyldig målepunkt) gjør full lesing forfalt, og det samme gjør et ugyldig målepunkt (SS19)", () => {
    const at = new Date();
    const row = (kind: "listing_watermark" | "listing_cursor", invalid: boolean): SyncStateRecord => ({
      kind, key: "", cursor: null, watermark_at: at, watermark_exact: at.toISOString(), full_listing_at: at, generation: 1, invalid: invalid ? { reason: "cursor_invalid", at } : null, updated_at: at
    });
    const snapshot = (watermarkInvalid: boolean, cursorInvalid: boolean): SyncStateSnapshot => ({ rows: [row("listing_watermark", watermarkInvalid), row("listing_cursor", cursorInvalid)] });
    expect(isFullResyncDueFor(snapshot(false, false), at, 168)).toBe(false);
    expect(isFullResyncDueFor(snapshot(false, true), at, 168)).toBe(true);
    expect(isFullResyncDueFor(snapshot(true, false), at, 168)).toBe(true);
  });
});

describe("inkrementell listing: svar og markør (mutantene SY06, SY07, SY08, SY25)", () => {
  it("ugyldige id-er i `deleted` (tom streng, tall, null) ignoreres: kun en ekte streng-id tombstones, og et dokument med id «1» står (SY06)", async () => {
    const instance = uniq("delbad");
    const source = new ScriptedSource(instance);
    source.onIncremental = (state) =>
      state.cursor === null
        ? { mode: "full", records: [rec(instance, "1", "tall-id notat"), rec(instance, "gone.md", "skal bort"), rec(instance, "keep.md", "skal bli")], skipped: [], next_cursor: "c1" }
        : { mode: "delta", records: [], skipped: [], deleted: ["", 1 as unknown as string, null as unknown as string, "gone.md"], next_cursor: "c2" };
    await run(source);
    const second = await run(source);
    expect(second).toMatchObject({ listing_mode: "delta", tombstoned: 1, failed: 0 });
    expect(await live(instance)).toEqual(["1", "keep.md"]);
  }, 60_000);

  it("en `full`-respons med `more: true` gir ikke `delta_more` (kun et delta kan ha flere sider) (SY08)", async () => {
    const instance = uniq("fullmore");
    const source = new ScriptedSource(instance);
    source.onIncremental = () => ({ mode: "full", records: [rec(instance, "a", "a notat")], skipped: [], next_cursor: "c1", more: true });
    const first = await run(source);
    expect(first).toMatchObject({ listing_mode: "full", created: 1 });
    expect(first.delta_more).toBeUndefined();
  }, 60_000);

  it("en kilde uten markør får `known`, og et «uendret»-svar i en `full`-respons er IKKE en full lesing: `full_read` uteblir og «siste fulle lesing» flyttes ikke (SY07)", async () => {
    const instance = uniq("fullknown");
    const source = new ScriptedSource(instance);
    source.onIncremental = (state) =>
      state.known === undefined || state.known.size === 0
        ? { mode: "full", records: [rec(instance, "a", "a notat", "v1"), rec(instance, "b", "b notat", "v1")], skipped: [], next_cursor: null }
        : { mode: "full", records: [], unchanged: [...state.known].map(([id, version]) => answer(id, version)), skipped: [], next_cursor: null };
    const first = await run(source);
    expect(first).toMatchObject({ created: 2, full_read: true });
    const fullAt = (await store.freshness(scopeOf(instance))).full_listing_at;
    expect(fullAt).not.toBeNull();
    await sleep(25);
    const second = await run(source);
    expect(second).toMatchObject({ unchanged_by_version: 2, created: 0, failed: 0 });
    expect(second.full_read).toBeUndefined();
    expect((await store.freshness(scopeOf(instance))).full_listing_at).toBe(fullAt);
  }, 60_000);

  it("et avvist «uendret»-svar (feil versjon) i en inkrementell runde stopper markøren: den står uendret og posten er hoppet over, ikke tombstonet (SY25)", async () => {
    const instance = uniq("mismatch");
    const source = new ScriptedSource(instance);
    let round = 0;
    source.onIncremental = (state) => {
      round += 1;
      if (round === 1) return { mode: "full", records: [rec(instance, "a", "a notat", "v1"), rec(instance, "b", "b notat", "v1")], skipped: [], next_cursor: null };
      return { mode: "full", records: [], unchanged: [answer("a", state.known?.get("a") ?? "v1"), answer("b", "feil-versjon")], skipped: [], next_cursor: "c2" };
    };
    await run(source);
    expect(await cursorValue(instance)).toBeNull();
    const second = await run(source);
    expect(second).toMatchObject({ unchanged_by_version: 1, version_mismatch: 1, skipped: 1, tombstoned: 0 });
    expect(await cursorValue(instance)).toBeNull();
    expect(await live(instance)).toEqual(["a", "b"]);
  }, 60_000);
});

describe("synk-tjenesten: full lesing, svar som feiler og tilstand som flytter seg (mutantene SY20, SY13, SY10, SY11)", () => {
  it("en feilet post i en full lesing flytter IKKE «siste fulle lesing»; først en feilfri kjøring gjør det (SY20)", async () => {
    const instance = uniq("failfull");
    const records = [rec(instance, "ok", "vanlig notat", "v1"), rec(instance, "bad", "dette notatet inneholder boom", "v1")];
    embeddings.failOn = "boom";
    let failed: SyncReport;
    try {
      failed = await run(withList(instance, records));
    } finally {
      embeddings.failOn = null;
    }
    expect(failed).toMatchObject({ created: 1, failed: 1, full_read: true });
    expect((await store.freshness(scopeOf(instance))).full_listing_at).toBeNull();
    const retry = await run(withList(instance, records));
    expect(retry).toMatchObject({ created: 1, failed: 0, full_read: true });
    expect((await store.freshness(scopeOf(instance))).full_listing_at).not.toBeNull();
  }, 60_000);

  it("et «uendret»-svar som FEILER ved skrivingen er fortsatt ikke bekreftet borte: dokumentet beskyttes mot tombstone og feilen telles (SY13)", async () => {
    const instance = uniq("answerfail");
    const first = withList(instance, [rec(instance, "a", "a notat", "v1"), rec(instance, "b", "b notat", "v1")]);
    await run(first);
    const poisoned = new ScriptedSource(instance);
    // Et NUL-tegn i en metadataverdi kan ikke lagres som jsonb: skrivingen av a feiler inne i savepointet (tegnet bygges ved kjøring, ikke skrevet som escape i kilden).
    const nul = String.fromCharCode(0);
    poisoned.onList = (options) => ({ records: [], skipped: [], unchanged: [answer("a", options?.known?.get("a") ?? "v1", { note: ["a", "b"].join(nul) }), answer("b", options?.known?.get("b") ?? "v1")] });
    const second = await run(poisoned);
    expect(second).toMatchObject({ failed: 1, unchanged_by_version: 1, tombstoned: 0 });
    expect(await live(instance)).toEqual(["a", "b"]);
  }, 60_000);

  it("tilstanden som flyttet seg mens listingen pågikk (annen synk committet) gir conflict FØR noen embedding-kall (SY10)", async () => {
    const instance = uniq("early");
    await run(withList(instance, [rec(instance, "a", "a notat", "v1")]));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = new ScriptedSource(instance);
    slow.onList = async () => {
      await gate;
      return { records: [rec(instance, "bare-i-slow", "nytt innhold bare i den trege synken", "v9")], skipped: [] };
    };
    const pending = run(slow);
    await sleep(200);
    await run(withList(instance, [rec(instance, "a", "a notat", "v1"), rec(instance, "b", "b notat", "v1")]));
    const before = embeddings.calls;
    release();
    const report = await pending;
    expect(report.sync_state).toBe("conflict");
    expect(embeddings.calls).toBe(before);
    expect(await live(instance)).toEqual(["a", "b"]);
  }, 60_000);

  it("en markør som ble ugyldiggjort mens deltaet ble hentet gir conflict FØR noen embedding-kall (SY11)", async () => {
    const instance = uniq("earlycursor");
    const source = new ScriptedSource(instance);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let round = 0;
    source.onIncremental = async (state) => {
      round += 1;
      if (round === 1) return { mode: "full", records: [rec(instance, "a", "a notat")], skipped: [], next_cursor: "c1" };
      expect(state.cursor).toBe("c1");
      await gate;
      return { mode: "delta", records: [rec(instance, "ny", "nytt innhold fra deltaet")], skipped: [], deleted: [], next_cursor: "c2" };
    };
    await run(source);
    const pending = run(source);
    await sleep(200);
    await store.invalidate(scopeOf(instance), "listing_cursor", "cursor_invalid");
    const before = embeddings.calls;
    release();
    const report = await pending;
    expect(report.sync_state).toBe("conflict");
    expect(embeddings.calls).toBe(before);
    expect(await live(instance)).toEqual(["a"]);
  }, 60_000);
});

/**
 * En pool der `onBeforeStateCommit` kjøres på en ANNEN tilkobling akkurat før tjenesten committer tilstanden (etter alle tidlige kontroller): en samtidig skriver uten lås, f.eks. en ugyldiggjøring fra en annen prosess.
 * `matches` velger hvilken setning som utløser det (standard: tilstandens tidsstempel-spørring rett før commit); kroken kjøres FØR setningen sendes, hver gang den treffer.
 */
function racingPool(real: pg.Pool, onBeforeStateCommit: () => Promise<void>, matches: (normalizedText: string) => boolean = (text) => text === "select now()::text as at"): pg.Pool {
  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return async (...args: unknown[]) => {
            const text = String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string }).text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
            if (matches(text)) await onBeforeStateCommit();
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") return async () => wrapClient(await target.connect());
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}
const bump = (instance: string, kind: string): Promise<unknown> =>
  adminPool.query("UPDATE knowledge_sync_state SET generation = generation + 1 WHERE tenant_id = $1 AND source_instance_id = $2 AND state_kind = $3", [T, instance, kind]);

describe("tilstand som flytter seg MELLOM lesing og commit ruller alt tilbake (mutantene SY42, SY46, SY48)", () => {
  it("en ukjent `mode` fra en inkrementell kilde feiler runden også når en markør finnes: ingenting behandles (SY42)", async () => {
    const instance = uniq("badmode");
    const source = new ScriptedSource(instance);
    let round = 0;
    source.onIncremental = () => {
      round += 1;
      return round === 1
        ? { mode: "full", records: [rec(instance, "a", "a notat")], skipped: [], next_cursor: "c1" }
        : { mode: "bogus" as unknown as "delta", records: [rec(instance, "ny", "skal aldri lagres")], skipped: [], deleted: ["a"], next_cursor: "c2" };
    };
    await run(source);
    const before = embeddings.calls;
    const bad = await run(source);
    expect(bad).toMatchObject({ failed: 1, created: 0, tombstoned: 0 });
    expect(embeddings.calls).toBe(before);
    expect(await live(instance)).toEqual(["a"]);
    expect(await cursorValue(instance)).toBe("c1");
  }, 60_000);

  it("markøren flyttet av en annen skriver rett før commit gir conflict og ruller dokumentene tilbake (SY48)", async () => {
    const instance = uniq("racecursor");
    const source = new ScriptedSource(instance);
    let round = 0;
    source.onIncremental = () => {
      round += 1;
      return round === 1
        ? { mode: "full", records: [rec(instance, "a", "a notat")], skipped: [], next_cursor: "c1" }
        : { mode: "delta", records: [rec(instance, "ny", "nytt innhold fra deltaet")], skipped: [], deleted: [], next_cursor: "c2" };
    };
    await run(source);
    const racing = new KnowledgeSyncService(racingPool(appPool, async () => { await bump(instance, "listing_cursor"); }), embeddings);
    const report = await racing.sync(identity, "personal", source, { sync_state: on() });
    expect(report.sync_state).toBe("conflict");
    expect(await live(instance)).toEqual(["a"]);
    expect(await cursorValue(instance)).toBe("c1");
  }, 60_000);

  it("sjekkpunktet flyttet av en annen skriver rett før commit gir conflict og ruller dokumentene tilbake (SY46)", async () => {
    const instance = uniq("racechk");
    const first = await service.sync(identity, "personal", withList(instance, [rec(instance, "a", "a notat")]), { sync_state: { store, checkpoint: { key: "run", cursor: "v1:abc:1" } } });
    expect(first.failed).toBe(0);
    const racing = new KnowledgeSyncService(racingPool(appPool, async () => { await bump(instance, "ingest_checkpoint"); }), embeddings);
    const report = await racing.sync(identity, "personal", withList(instance, [rec(instance, "a", "a notat"), rec(instance, "b", "b notat")]), { sync_state: { store, checkpoint: { key: "run", cursor: "v1:abc:2" } } });
    expect(report.sync_state).toBe("conflict");
    expect(await live(instance)).toEqual(["a"]);
  }, 60_000);
});

describe("romskoping i koden, bevist uten RLS (superuser-pool): mutantene SY18 og SY32", () => {
  it("en eksplisitt sletting i et delta i `personal` rører aldri samme instans og id i `health` (SY18)", async () => {
    const instance = uniq("scope-del");
    const seedBoth = async (): Promise<void> => {
      await run(withList(instance, [rec(instance, "d1", "felles notat", "v1")]), identity, "personal", adminService, adminStore);
      await run(withList(instance, [rec(instance, "d1", "felles notat", "v1")]), identityHealth, "health", adminService, adminStore);
    };
    await seedBoth();
    expect(await live(instance, "personal")).toEqual(["d1"]);
    expect(await live(instance, "health")).toEqual(["d1"]);
    const source = new ScriptedSource(instance);
    source.onIncremental = (state) => (state.cursor === null ? { mode: "full", records: [rec(instance, "d1", "felles notat", "v1")], skipped: [], next_cursor: "c1" } : { mode: "delta", records: [], skipped: [], deleted: ["d1"], next_cursor: "c2" });
    await run(source, identity, "personal", adminService, adminStore);
    const delta = await run(source, identity, "personal", adminService, adminStore);
    expect(delta).toMatchObject({ listing_mode: "delta", tombstoned: 1 });
    expect(await live(instance, "personal")).toEqual([]);
    expect(await live(instance, "health")).toEqual(["d1"]);
  }, 60_000);

  it("kartet over lagrede versjoner (`known`) i `personal` inneholder aldri dokumenter fra samme instans i `health` (SY32)", async () => {
    const instance = uniq("scope-known");
    await run(withList(instance, [rec(instance, "h1", "helsenotat", "v-health")]), identityHealth, "health", adminService, adminStore);
    await sleep(25);
    await run(withList(instance, [rec(instance, "p1", "personlig notat", "v-personal")]), identity, "personal", adminService, adminStore);
    const probe = withList(instance, [rec(instance, "p1", "personlig notat", "v-personal")]);
    await run(probe, identity, "personal", adminService, adminStore);
    const last = probe.listOptions[probe.listOptions.length - 1];
    expect([...(last?.known?.keys() ?? [])]).toEqual(["p1"]);
  }, 60_000);
});

interface VersionedItem { id: string; content: string; version: string }
/**
 * En kilde som en ekte kilde med versjonsgenvei: svarer «uendret» KUN når `known` har byte-lik versjon, ellers leser den innholdet. `skipped` = poster kilden akkurat nå ikke fikk lest (de listes ikke som poster og er ikke svart «uendret»).
 */
const versionAware = (instance: string, items: () => VersionedItem[], skipped: () => SkippedRecord[] = () => []): ScriptedSource => {
  const source = new ScriptedSource(instance);
  source.onList = (options) => {
    const skippedNow = skipped();
    const unreadable = new Set(skippedNow.map((entry) => entry.external_id));
    const records: KnowledgeRecord[] = [];
    const unchanged: KnowledgeUnchangedRecord[] = [];
    for (const item of items()) {
      if (unreadable.has(item.id)) continue;
      if (options?.known?.get(item.id) === item.version) unchanged.push(answer(item.id, item.version));
      else records.push(rec(instance, item.id, item.content, item.version));
    }
    return { records, skipped: skippedNow, ...(unchanged.length > 0 ? { unchanged } : {}) };
  };
  return source;
};

describe("kartet over lagrede versjoner (`known`) utelater slettede dokumenter: et tombstonet dokument som dukker opp igjen leses i sin helhet", () => {
  it("a slettes i kilden (tombstone) og er tilbake med SAMME versjonsmarkør: `known` har ikke a, så a leses fullt og reaktiveres i samme runde (ikke et avvist «uendret»-svar)", async () => {
    const instance = uniq("known-tomb");
    const alpha: VersionedItem = { id: "a", content: "alfa innhold", version: "V1" };
    const beta: VersionedItem = { id: "b", content: "beta innhold", version: "VB1" };
    let items: VersionedItem[] = [alpha, beta];
    const source = versionAware(instance, () => items);
    expect(await run(source)).toMatchObject({ created: 2, failed: 0 });

    items = [beta];
    expect(await run(source)).toMatchObject({ tombstoned: 1, unchanged_by_version: 1 });
    expect(await live(instance)).toEqual(["b"]);

    items = [alpha, beta];
    const back = await run(source);
    expect([...(source.listOptions[source.listOptions.length - 1]?.known?.keys() ?? [])], "kartet over lagrede versjoner har kun levende dokumenter").toEqual(["b"]);
    expect(back).toMatchObject({ reactivated: 1, unchanged_by_version: 1, failed: 0, skipped: 0, tombstoned: 0 });
    expect(back.version_mismatch).toBeUndefined();
    expect(await live(instance)).toEqual(["a", "b"]);
    const stored = await adminPool.query("SELECT content, deleted FROM knowledge_documents WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = 'a'", [T, TYPE, instance]);
    expect(stored.rows).toEqual([{ content: "alfa innhold", deleted: false }]);
  }, 60_000);
});

describe("«siste fulle lesing» flyttes kun av en kjøring der alle poster faktisk ble lest: en forbigående hoppet-over post flytter den ikke", () => {
  const HOUR_MS = 3_600_000;
  const fullListingAt = async (instance: string): Promise<Date | null> => {
    const at = (await store.freshness(scopeOf(instance))).full_listing_at;
    return at === null ? null : new Date(at);
  };
  const plus = (base: Date | null, ms: number): Date => new Date((base?.getTime() ?? Number.NaN) + ms);
  const options = (now: Date) => ({ sync_state: { store, full_resync_hours: 1 }, now });

  it("tvunget full lesing der a hoppes over med RATE_LIMIT: målepunktet står, og a leses i sin helhet i neste forfalne runde (utdatert innhold blir ikke stående et helt intervall til)", async () => {
    const instance = uniq("fullskip");
    let a: VersionedItem = { id: "a", content: "A innhold 1", version: "V1" };
    const b: VersionedItem = { id: "b", content: "B innhold 1", version: "VB1" };
    let skipped: SkippedRecord[] = [];
    const source = versionAware(instance, () => [a, b], () => skipped);

    // Runde 1: første synk er en full lesing (ingen tilstand finnes ennå).
    expect(await service.sync(identity, "personal", source, options(new Date()))).toMatchObject({ created: 2, full_read: true, failed: 0 });
    const first = await fullListingAt(instance);
    expect(first).not.toBeNull();
    await sleep(25); // et senere målepunkt skal kunne skilles fra det første

    // Runde 2 (ikke forfalt): kilden har endret innholdet i a men IKKE markøren (en leverandørmarkør er ikke bevist å endres ved enhver innholdsendring): «uendret», og lagret innhold er fortsatt «A innhold 1».
    a = { ...a, content: "A innhold 2" };
    expect(await service.sync(identity, "personal", source, options(new Date()))).toMatchObject({ unchanged_by_version: 2, created: 0, updated: 0, failed: 0 });

    // Runde 3 (forfalt, tvunget full lesing): a ble IKKE lest (RATE_LIMIT), så kjøringen har ikke avstemt a og «siste fulle lesing» skal stå.
    skipped = [{ external_id: "a", reason: "RATE_LIMIT" }];
    expect(await service.sync(identity, "personal", source, options(plus(first, 2 * HOUR_MS)))).toMatchObject({ full_read: true, skipped: 1, failed: 0 });
    expect(await fullListingAt(instance), "målepunktet står uendret").toEqual(first);

    // Runde 4: a er tilgjengelig igjen, og målepunktet er fortsatt forfalt (1 time + 1 ms etter runde 1): full lesing, og a leses i sin helhet.
    skipped = [];
    const again = await service.sync(identity, "personal", source, options(plus(first, HOUR_MS + 1)));
    expect(again).toMatchObject({ full_read: true, updated: 1, failed: 0 });
    expect(again.unchanged_by_version).toBeUndefined();
    const stored = await adminPool.query("SELECT content FROM knowledge_documents WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = 'a'", [T, TYPE, instance]);
    expect(stored.rows).toEqual([{ content: "A innhold 2" }]);
    expect((await fullListingAt(instance))?.getTime(), "nå er alt lest, og målepunktet flyttes").toBeGreaterThan(first?.getTime() ?? Number.POSITIVE_INFINITY);
  }, 60_000);

  it("kun en FORBIGÅENDE årsak (RATE_LIMIT, TRANSIENT_NETWORK, SOURCE_UNAVAILABLE) hindrer flyttingen; en deterministisk (UNSUPPORTED_CONTENT, NOT_FOUND) gjør det ikke (ellers ville én ustøttet fil hindret alle fremtidige fulle lesinger)", async () => {
    const cases: Array<[SourceErrorClass, boolean]> = [
      ["RATE_LIMIT", false], ["TRANSIENT_NETWORK", false], ["SOURCE_UNAVAILABLE", false], ["UNSUPPORTED_CONTENT", true], ["NOT_FOUND", true]
    ];
    for (const [reason, completes] of cases) {
      const instance = uniq(`fullskip-${reason.toLowerCase()}`);
      const source = versionAware(instance, () => [{ id: "a", content: "A innhold", version: "V1" }, { id: "b", content: "B innhold", version: "VB1" }], () => [{ external_id: "a", reason }]);
      expect(await service.sync(identity, "personal", source, { sync_state: { store, full_resync_hours: 1 } }), reason).toMatchObject({ full_read: true, created: 1, skipped: 1, failed: 0 });
      expect((await fullListingAt(instance)) !== null, `${reason}: er den fulle lesingen regnet som fullført?`).toBe(completes);
    }
  }, 60_000);

  it("en INKREMENTELL kilde (`listIncremental`) følger samme regel: en forbigående hoppet-over post i en full listing flytter verken «siste fulle lesing» eller markøren, både første gang (målepunktet er da null) og ved en tvungen full lesing (målepunktet står uendret)", async () => {
    const instance = uniq("fullskip-inc");
    let skipped: SkippedRecord[] = [];
    let proposed = "c1";
    const source = new ScriptedSource(instance);
    // Kilden svarer alltid `mode: "full"` (hele tilstanden, unntatt det som akkurat nå hoppes over) og foreslår en startmarkør: det er tjenesten som avgjør om målepunktet og markøren får flyttes.
    source.onIncremental = () => ({
      mode: "full",
      records: ["a", "b"].filter((id) => !skipped.some((entry) => entry.external_id === id)).map((id) => rec(instance, id, `${id} innhold`, `V-${id}`)),
      skipped,
      next_cursor: proposed
    });
    const lastRequestedCursor = (): string | null | undefined => source.incrementalStates[source.incrementalStates.length - 1]?.cursor;

    // Runde 1: første listing, og a hoppes over med RATE_LIMIT. Ingen full lesing er fullført, så målepunktet er fortsatt null, og markøren er ikke lagret (et delta fra den ville hoppet forbi a).
    skipped = [{ external_id: "a", reason: "RATE_LIMIT" }];
    expect(await service.sync(identity, "personal", source, options(new Date())), "runde 1").toMatchObject({ listing_mode: "full", full_read: true, created: 1, skipped: 1, failed: 0, tombstoned: 0 });
    expect(await fullListingAt(instance), "runde 1: ingen full lesing er fullført").toBeNull();
    expect(await cursorValue(instance), "runde 1: markøren er ikke flyttet").toBeUndefined();

    // Runde 2: a er tilgjengelig. Nå er alt lest, og både målepunktet og markøren flyttes (kontroll: nullen over skyldes hoppet, ikke at en inkrementell kilde aldri flytter målepunktet).
    skipped = [];
    expect(await service.sync(identity, "personal", source, options(new Date())), "runde 2").toMatchObject({ listing_mode: "full", full_read: true, created: 1, skipped: 0, failed: 0 });
    const completed = await fullListingAt(instance);
    expect(completed, "runde 2: en full lesing er fullført").not.toBeNull();
    expect(await cursorValue(instance), "runde 2: markøren er flyttet").toBe("c1");

    // Runde 3: tvunget full lesing (intervallet er utløpt, så tjenesten ber om en full listing selv om en markør finnes), og a hoppes over med RATE_LIMIT igjen: målepunktet og markøren står uendret.
    skipped = [{ external_id: "a", reason: "RATE_LIMIT" }];
    proposed = "c2";
    expect(await service.sync(identity, "personal", source, options(plus(completed, 2 * HOUR_MS))), "runde 3").toMatchObject({ listing_mode: "full", full_read: true, skipped: 1, failed: 0, tombstoned: 0 });
    expect(lastRequestedCursor(), "runde 3: tjenesten ba om en full listing (tvunget)").toBeNull();
    expect(await fullListingAt(instance), "runde 3: målepunktet står uendret").toEqual(completed);
    expect(await cursorValue(instance), "runde 3: markøren står uendret").toBe("c1");

    // Runde 4: a er tilgjengelig igjen, og målepunktet er fortsatt forfalt: full lesing, og nå flyttes begge.
    await sleep(25); // et senere målepunkt skal kunne skilles fra det forrige
    skipped = [];
    proposed = "c3";
    expect(await service.sync(identity, "personal", source, options(plus(completed, HOUR_MS + 1))), "runde 4").toMatchObject({ listing_mode: "full", full_read: true, skipped: 0, failed: 0 });
    expect((await fullListingAt(instance))?.getTime(), "runde 4: nå er alt lest, og målepunktet flyttes").toBeGreaterThan(completed?.getTime() ?? Number.POSITIVE_INFINITY);
    expect(await cursorValue(instance), "runde 4: markøren er flyttet").toBe("c3");
  }, 60_000);
});

describe("kildeidentitet som tilstandstabellen kan bære: instans opptil 1024 tegn og type opptil 128; utenfor gir `unavailable` uten kast", () => {
  const padded = (prefix: string, length: number): string => prefix.padEnd(length, "x");
  /** Deterministisk «tilfeldig» tekst av tegn som tar 3 byte i UTF-8 (CJK). Den lar seg ikke komprimere, så størrelsen på indeksraden i databasen er ekte. */
  const cjk = (length: number): string => {
    let text = "";
    let seed = 12345;
    for (let i = 0; i < length; i += 1) {
      seed = (seed * 48271) % 2147483647;
      text += String.fromCharCode(0x4e00 + (seed % 20000));
    }
    return text;
  };
  /** En kilde med fri kildetype og kildeinstans (grensene i tilstandstabellen); `listed` teller kall til `list()`. Postene bærer kildens egen identitet. */
  const withIdentity = (type: string, instance: string): KnowledgeSource & { listed: number } => {
    const source = {
      source_type: type, source_instance_id: instance, listed: 0,
      async list(): Promise<KnowledgeListResult> {
        source.listed += 1;
        return { records: [{ ...rec(instance, "a", "A innhold", "V1"), source_type: type }], skipped: [] };
      }
    };
    return source;
  };
  const stored = async (type: string, instance: string): Promise<{ docs: number; state: number }> => {
    const count = async (table: string): Promise<number> =>
      ((await adminPool.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3`, [T, type, instance])).rows[0] as { n: number }).n;
    return { docs: await count("knowledge_documents"), state: await count("knowledge_sync_state") };
  };

  it("en instans over den gamle grensen på 256 (257, 300 og 1024 tegn) synkes med tilstanden PÅ: dokumentet lagres, målepunktet skrives og neste runde hopper over uendret innhold", async () => {
    for (const length of [257, 300, 1024]) {
      const instance = padded(uniq(`lang${length}-`), length);
      expect(instance.length).toBe(length);
      const source = versionAware(instance, () => [{ id: "a", content: "A innhold", version: "V1" }]);
      const first = await service.sync(identity, "personal", source, { sync_state: on() });
      expect(first.sync_state, `${length}: første runde`).toBeUndefined();
      expect(first, `${length}: første runde`).toMatchObject({ created: 1, failed: 0, full_read: true });
      expect(await stored(TYPE, instance), `${length}: lagret`).toEqual({ docs: 1, state: 1 });
      const second = await service.sync(identity, "personal", source, { sync_state: on() });
      expect(second.sync_state, `${length}: andre runde`).toBeUndefined();
      expect(second, `${length}: andre runde`).toMatchObject({ unchanged_by_version: 1, created: 0, failed: 0 });
    }
  }, 60_000);

  it("grensen er 1024 for instans og 128 for type (og ett tegn er nok): nøyaktig på grensene virker; én over (og tom) gir `unavailable` uten kast, uten at kilden listes og uten dokumenter eller tilstand", async () => {
    const atLimit: Array<[string, string, string]> = [
      ["instans 1024", TYPE, padded(uniq("grense-"), 1024)],
      ["type 128", "t".repeat(128), uniq("typegrense")],
      // Grensen er også i byte (UTF-8): 2 byte per tegn gir nøyaktig 2048 byte ved 1024 tegn; 3 byte per tegn gir 2046 byte ved 682 tegn.
      ["instans 1024 tegn à 2 byte (2048 byte)", TYPE, "\u00e9".repeat(1024)],
      ["instans 682 CJK-tegn (2046 byte)", TYPE, cjk(682)],
      // Nedre grense: ett enkelt tegn er lov (kun tom er avvist, se under), både som instans og som type.
      ["instans 1 tegn", TYPE, "q"],
      ["type 1 tegn", "z", uniq("typemin")]
    ];
    for (const [name, type, instance] of atLimit) {
      const source = withIdentity(type, instance);
      const report = await service.sync(identity, "personal", source, { sync_state: on() });
      expect(report.sync_state, name).toBeUndefined();
      expect(report, name).toMatchObject({ created: 1, failed: 0 });
      expect(await stored(type, instance), name).toEqual({ docs: 1, state: 1 });
    }
    const outside: Array<[string, string, string]> = [
      ["instans 1025", TYPE, padded(uniq("over-"), 1025)],
      ["type 129", "t".repeat(129), uniq("typeover")],
      ["tom instans", TYPE, ""],
      ["tom type", "", uniq("tomtype")],
      // Over byte-grensen selv om tegn-antallet er innenfor 1024: 683 CJK-tegn = 2049 byte; 900 CJK-tegn = 2700 byte gir (uten sperren) en rå databasefeil fordi en indeksrad ikke kan være så stor.
      ["instans 683 CJK-tegn (2049 byte)", TYPE, cjk(683)],
      ["instans 900 CJK-tegn (2700 byte)", TYPE, cjk(900)]
    ];
    for (const [name, type, instance] of outside) {
      const source = withIdentity(type, instance);
      const report = await service.sync(identity, "personal", source, { sync_state: on() });
      expect(report, name).toMatchObject({ failed: 1, created: 0, updated: 0, sync_state: "unavailable" });
      expect(source.listed, `${name}: kilden listes aldri`).toBe(0);
      expect(await stored(type, instance), `${name}: ingen dokumenter og ingen tilstand`).toEqual({ docs: 0, state: 0 });
    }
  }, 60_000);

  it("tilstanden AV: ingen validering og ingen tilstand (som før pakken): en instans på 1025 tegn og en type på 129 tegn synkes som før", async () => {
    const type = "t".repeat(129);
    const instance = padded(uniq("av-"), 1025);
    const source = withIdentity(type, instance);
    expect(await service.sync(identity, "personal", source)).toMatchObject({ created: 1, failed: 0 });
    expect(source.listed).toBe(1);
    expect(await stored(type, instance)).toEqual({ docs: 1, state: 0 });
  });
});

describe("et «uendret»-svar mot en skriver UTENFOR synken (erasure, en gammel worker uten lås): det andre laget avviser svaret (mutantene SY33, SY34)", () => {
  /** Skrivesetningens lesning av raden (andre lag): kjører etter at første lag (`loadStoredForAnswer`) allerede har godtatt svaret. */
  const secondLayerRead = (text: string): boolean => text.startsWith("select knowledge_document_id, content_hash, deleted, entities_indexed_key from knowledge_documents");
  const stored = async (instance: string): Promise<{ deleted: boolean; content: string; version: number }> =>
    (await adminPool.query("SELECT deleted, content, version FROM knowledge_documents WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = 'd'", [T, TYPE, instance])).rows[0] as { deleted: boolean; content: string; version: number };

  async function seedThenAnswer(instance: string, outOfBand: () => Promise<unknown>): Promise<SyncReport> {
    expect(await run(withList(instance, [rec(instance, "d", "opprinnelig innhold", "v1")]))).toMatchObject({ created: 1, failed: 0 });
    const source = new ScriptedSource(instance);
    source.onList = () => ({ records: [], skipped: [], unchanged: [answer("d", "v1")] });
    let fired = false;
    const racing = new KnowledgeSyncService(racingPool(appPool, async () => { if (fired) return; fired = true; await outOfBand(); }, secondLayerRead), embeddings);
    return run(source, identity, "personal", racing);
  }

  it("dokumentet slettes (tombstone) av en annen skriver etter første kontroll: svaret avvises og dokumentet gjenopplives ALDRI (SY33)", async () => {
    const instance = uniq("race-deleted");
    const report = await seedThenAnswer(instance, () => adminPool.query("UPDATE knowledge_documents SET deleted = true, deleted_at = now() WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = 'd'", [T, TYPE, instance]));
    expect(report).toMatchObject({ version_mismatch: 1, reactivated: 0, failed: 0 });
    expect(report.unchanged_by_version).toBeUndefined();
    expect((await stored(instance)).deleted).toBe(true);
  }, 60_000);

  it("innholdet endres av en annen skriver etter første kontroll: svaret avvises, og det nyere innholdet overskrives ALDRI med det gamle (SY34)", async () => {
    const instance = uniq("race-changed");
    const newer = "nyere innhold fra en annen skriver";
    const report = await seedThenAnswer(instance, () => adminPool.query("UPDATE knowledge_documents SET content = $4, content_hash = $5, version = version + 1 WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = 'd'", [T, TYPE, instance, newer, sha(newer)]));
    expect(report).toMatchObject({ version_mismatch: 1, updated: 0, failed: 0 });
    expect(report.unchanged_by_version).toBeUndefined();
    expect(await stored(instance)).toMatchObject({ deleted: false, content: newer, version: 2 });
  }, 60_000);

  it("kontroll: uten en samtidig skriver godtas svaret (ingen ny lesing, ingen ny versjon)", async () => {
    const instance = uniq("race-none");
    const report = await seedThenAnswer(instance, async () => undefined);
    expect(report).toMatchObject({ unchanged_by_version: 1, failed: 0 });
    expect(report.version_mismatch).toBeUndefined();
    expect(await stored(instance)).toMatchObject({ deleted: false, content: "opprinnelig innhold", version: 1 });
  }, 60_000);
});

describe("entitetsindekseringen og et «uendret»-svar: nær no-op ved samme nøkkel, men bygges fra det LAGREDE innholdet når nøkkelen er ny eller mangler", () => {
  /** En indekserer som bare husker hva den fikk (ingen modellkall, ingen skriving). */
  class RecordingIndexer implements KnowledgeEntityIndexPort {
    readonly calls: Array<{ title: string; content: string }> = [];
    constructor(readonly version: string) {}
    async index(_client: pg.PoolClient, input: Parameters<KnowledgeEntityIndexPort["index"]>[1]): Promise<void> {
      this.calls.push({ title: input.title, content: input.content });
    }
  }
  const answering = (instance: string, id: string, version: string): ScriptedSource => {
    const source = new ScriptedSource(instance);
    source.onList = () => ({ records: [], skipped: [], unchanged: [answer(id, version)] });
    return source;
  };
  const using = (indexer: KnowledgeEntityIndexPort) => ({ sync_state: on(), entity_indexer: indexer });

  it("grafen slått på etterpå indekserer fra lagret innhold; samme versjon hopper over; ny versjon bygger på nytt (svaret bærer aldri innhold)", async () => {
    const instance = uniq("ent-unchanged");
    expect(await service.sync(identity, "personal", withList(instance, [rec(instance, "a", "alfa innhold", "src-1")]), { sync_state: on() })).toMatchObject({ created: 1, failed: 0 });

    const v1 = new RecordingIndexer("v1");
    const late = await service.sync(identity, "personal", answering(instance, "a", "src-1"), using(v1));
    expect(late).toMatchObject({ unchanged_by_version: 1, failed: 0 });
    expect(v1.calls).toEqual([{ title: "a", content: "alfa innhold" }]);

    const same = await service.sync(identity, "personal", answering(instance, "a", "src-1"), using(v1));
    expect(same).toMatchObject({ unchanged_by_version: 1, failed: 0 });
    expect(same.entity_index_failed).toBeUndefined();
    expect(v1.calls).toHaveLength(1);

    const v2 = new RecordingIndexer("v2");
    expect(await service.sync(identity, "personal", answering(instance, "a", "src-1"), using(v2))).toMatchObject({ unchanged_by_version: 1, failed: 0 });
    expect(v2.calls).toEqual([{ title: "a", content: "alfa innhold" }]);
  }, 60_000);
});
