import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { computeErasureFingerprint, containsSecret, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, withMemoryTransaction } from "@jarvis/memory";
import { KnowledgeSyncService, type SyncReport } from "../src/sync.ts";
import {
  FULL_RESYNC_CLOCK_SKEW_MS,
  PgKnowledgeSyncStateStore,
  SyncStateRejectedError,
  findState,
  fullResyncHoursFromEnv,
  generationOf,
  isFullResyncDue,
  knowledgeSyncStateFromEnv,
  syncStateModeFromEnv,
  type KnowledgeSyncStateOptions,
  type SyncStateScope
} from "../src/sync-state.ts";
import type { KnowledgeListOptions, KnowledgeListResult, KnowledgeRecord, KnowledgeSource, KnowledgeUnchangedRecord } from "../src/source.ts";

/**
 * WP-UA2a pkt 3 + 4: porten `KnowledgeSyncStateStore` (optimistisk commit, ugyldiggjøring, ferskhet, hemmelighetsskanning) og tjenestens bruk av den: «uendret»-svar uten innholdslesing, tvungen full lesing, commit i SAMME transaksjon som dokumentene, én synk om gangen
 * per kildeinstans, og at alt dette er AV (og byte-likt) uten `sync_state`. Hele kjeden går mot ekte embedded Postgres som runtime-rollen (NOSUPERUSER, NOBYPASSRLS); kun kilden og embedding-leverandøren er falske.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

const T = "tenant-ua2a-state";
const T2 = "tenant-ua2a-state-other";
const identity: IdentityContext = { person_id: "person-ua2a", tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a", device_id: "dev-ua2a", channel: "api", auth_strength: "active" };
const identityHealth: IdentityContext = { ...identity, memory_space_id: "health" };

class CountingEmbedding extends LocalHashEmbedding {
  calls = 0;
  delayMs = 0;
  override async embed(text: string): Promise<number[]> {
    this.calls += 1;
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return super.embed(text);
  }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-state-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_state LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_state");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','S','person'), ('${T2}','S2','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-ua2a','Ua2a');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-ua2a','${T}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_state", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

let counter = 0;
const uniq = (prefix: string): string => `${prefix}-${(counter += 1)}`;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Ventetid med tak: gir `"timeout"` i stedet for å henge hvis løftet ikke avgjøres innen `ms` (en regresjon skal gi en tydelig feil, ikke en test som henger). */
const within = <T>(ms: number, promise: Promise<T>): Promise<T | "timeout"> => Promise.race([promise, sleep(ms).then(() => "timeout" as const)]);

interface HeldEmbedding {
  embeddings: CountingEmbedding;
  /** Antall embedding-kall som er STARTET (også det som holdes). */
  entered: () => number;
  /** Avgjøres når det første kallet er startet: en synk står da midt i skrivingen og holder transaksjonslåsen. */
  firstCallStarted: Promise<void>;
  release: () => void;
}
/**
 * En embedding-leverandør som holder igjen KUN det første kallet (til testen slipper det). Første kall betyr at synken har tatt transaksjonslåsen og står midt i skrivingen: testen trenger hverken forsinkelser eller gjetting på tid
 * for å vite hvem som har låsen, og kan kjøre en andre synk mens den første står stille.
 */
function holdFirstEmbedding(): HeldEmbedding {
  let entered = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started: () => void = () => undefined;
  const firstCallStarted = new Promise<void>((resolve) => (started = resolve));
  class HoldFirst extends CountingEmbedding {
    override async embed(text: string): Promise<number[]> {
      entered += 1;
      if (entered === 1) {
        started();
        await gate;
      }
      return super.embed(text);
    }
  }
  return { embeddings: new HoldFirst(), entered: () => entered, firstCallStarted, release: () => release() };
}

function scopeOf(instance: string, space: MemorySpace = "personal", tenant: string = T): SyncStateScope {
  return { tenant_id: tenant, memory_space_id: space, source_type: "ua2a_test", source_instance_id: instance };
}

interface Item {
  id: string;
  content: string;
  version: string | null;
  modified_at?: string | null;
  title?: string;
  metadata?: Record<string, JsonValue>;
}
interface Counters {
  list_calls: number;
  content_reads: number;
  list_args: Array<KnowledgeListOptions | undefined>;
}
const newCounters = (): Counters => ({ list_calls: 0, content_reads: 0, list_args: [] });

/** En kilde som oppfører seg som en ekte kilde med versjonsgenvei: svarer «uendret» KUN når `known` har byte-lik versjon, ellers leser den innholdet (telles). */
function versionedSource(instance: string, items: () => Item[], counters: Counters, type = "ua2a_test"): KnowledgeSource {
  return {
    source_type: type,
    source_instance_id: instance,
    list: async (options?: KnowledgeListOptions): Promise<KnowledgeListResult> => {
      counters.list_calls += 1;
      counters.list_args.push(options);
      const records: KnowledgeRecord[] = [];
      const unchanged: KnowledgeUnchangedRecord[] = [];
      for (const item of items()) {
        const known = options?.known?.get(item.id);
        const base = { canonical_uri: `test://${item.id}`, title: item.title ?? item.id, content_type: "text/plain", modified_at: item.modified_at ?? null, metadata: item.metadata ?? {} };
        if (item.version !== null && known !== undefined && known === item.version) {
          unchanged.push({ external_id: item.id, ...base, source_version: item.version });
          continue;
        }
        counters.content_reads += 1;
        records.push({ source_type: type, source_instance_id: instance, external_id: item.id, ...base, content: item.content, content_hash: sha(item.content), ...(item.version !== null ? { source_version: item.version } : {}) });
      }
      return { records, skipped: [], ...(unchanged.length > 0 ? { unchanged } : {}) };
    }
  };
}

const stateOn = (store = new PgKnowledgeSyncStateStore(appPool), hours?: number): KnowledgeSyncStateOptions => ({ store, ...(hours !== undefined ? { full_resync_hours: hours } : {}) });

interface DocRow {
  external_id: string;
  deleted: boolean;
  source_version: string | null;
  content: string;
  sensitivity: string;
  last_synced_at: Date;
}
async function docs(instance: string, space: MemorySpace = "personal", type = "ua2a_test"): Promise<DocRow[]> {
  const result = await adminPool.query(
    "SELECT external_id, deleted, source_version, content, sensitivity, last_synced_at FROM knowledge_documents WHERE source_type = $1 AND source_instance_id = $2 AND memory_space_id = $3 ORDER BY external_id",
    [type, instance, space]
  );
  return result.rows as DocRow[];
}
async function stateRows(instance: string, space: MemorySpace = "personal"): Promise<Array<{ state_kind: string; state_key: string; cursor_value: string | null; generation: number; full_listing_at: Date | null; watermark_at: Date | null; invalid_reason: string | null }>> {
  const result = await adminPool.query(
    "SELECT state_kind, state_key, cursor_value, generation, full_listing_at, watermark_at, invalid_reason FROM knowledge_sync_state WHERE source_type = 'ua2a_test' AND source_instance_id = $1 AND memory_space_id = $2 ORDER BY state_kind, state_key",
    [instance, space]
  );
  return result.rows;
}

const items3 = (): Item[] => [
  { id: "a", content: "alfa dokument om kaffe", version: "v1" },
  { id: "b", content: "beta dokument om te", version: "v1" },
  { id: "c", content: "gamma dokument om vann", version: "v1" }
];

describe("porten: optimistisk commit på generasjon", () => {
  const store = (): PgKnowledgeSyncStateStore => new PgKnowledgeSyncStateStore(appPool);
  const base = { kind: "listing_watermark", cursor: null, watermark_at: new Date("2026-01-02T03:04:05Z"), full_listing_at: new Date("2026-01-01T00:00:00Z") } as const;

  it("første commit forventer generasjon 0 og gir 1; en gammel forventning (0) feiler etterpå; riktig forventning flytter til 2", async () => {
    const scope = scopeOf(uniq("port-gen"));
    const s = store();
    expect((await s.read(scope)).rows).toEqual([]);
    expect(await s.commit(scope, { ...base, expected_generation: 0 })).toEqual({ ok: true, generation: 1 });
    expect(await s.commit(scope, { ...base, expected_generation: 0 })).toEqual({ ok: false, reason: "conflict" });
    expect(await s.commit(scope, { ...base, expected_generation: 1 })).toEqual({ ok: true, generation: 2 });
    expect(await s.commit(scope, { ...base, expected_generation: 1 })).toEqual({ ok: false, reason: "conflict" });
    const snapshot = await s.read(scope);
    expect(findState(snapshot, "listing_watermark")?.generation).toBe(2);
    expect(generationOf(findState(snapshot, "listing_watermark"))).toBe(2);
    expect(generationOf(findState(snapshot, "listing_cursor"))).toBe(0);
  });

  it("en forventet generasjon større enn 0 mot en rad som ikke finnes (slettet av erasure) er en konflikt - tilstanden gjenopprettes aldri stille", async () => {
    const scope = scopeOf(uniq("port-gone"));
    expect(await store().commit(scope, { ...base, expected_generation: 3 })).toEqual({ ok: false, reason: "conflict" });
    expect((await store().read(scope)).rows).toEqual([]);
  });

  it("commit og read respekterer rommet og tenanten: en annen tenant ser aldri raden og kan ikke flytte den", async () => {
    const instance = uniq("port-scope");
    await store().commit(scopeOf(instance), { ...base, expected_generation: 0 });
    expect((await store().read(scopeOf(instance, "personal", T2))).rows).toEqual([]);
    expect((await store().read(scopeOf(instance, "business"))).rows).toEqual([]);
    // Samme kilde i et annet rom er en egen rad med egen generasjon.
    expect(await store().commit(scopeOf(instance, "business"), { ...base, expected_generation: 0 })).toEqual({ ok: true, generation: 1 });
  });

  it("to samtidige førstegangs-commits fra to tilkoblinger: nøyaktig én vinner (den andre venter på unik-nøkkelen og får DO NOTHING = konflikt)", async () => {
    const scope = scopeOf(uniq("port-race0"));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let firstDone: () => void = () => undefined;
    const firstCommitted = new Promise<void>((resolve) => (firstDone = resolve));
    const winner = withMemoryTransaction(appPool, T, ["personal"], async (client) => {
      const result = await store().commit(scope, { ...base, expected_generation: 0 }, client);
      firstDone();
      await gate;
      return result;
    });
    await firstCommitted;
    const loser = withMemoryTransaction(appPool, T, ["personal"], (client) => store().commit(scope, { ...base, expected_generation: 0 }, client));
    await sleep(150);
    release();
    const results = await Promise.all([winner, loser]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "conflict" }]);
    expect(findState(await store().read(scope), "listing_watermark")?.generation).toBe(1);
  });

  it("to samtidige oppdateringer med samme forventede generasjon: nøyaktig én vinner (den andre venter på radlåsen og ser generasjonen flyttet)", async () => {
    const scope = scopeOf(uniq("port-race1"));
    await store().commit(scope, { ...base, expected_generation: 0 });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let firstDone: () => void = () => undefined;
    const firstCommitted = new Promise<void>((resolve) => (firstDone = resolve));
    const winner = withMemoryTransaction(appPool, T, ["personal"], async (client) => {
      const result = await store().commit(scope, { ...base, expected_generation: 1 }, client);
      firstDone();
      await gate;
      return result;
    });
    await firstCommitted;
    const loser = withMemoryTransaction(appPool, T, ["personal"], (client) => store().commit(scope, { ...base, expected_generation: 1 }, client));
    await sleep(150);
    release();
    const results = await Promise.all([winner, loser]);
    expect(results.filter((r) => r.ok)).toEqual([{ ok: true, generation: 2 }]);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
    expect(findState(await store().read(scope), "listing_watermark")?.generation).toBe(2);
  });

  it("commit i en transaksjon som rulles tilbake flytter ingenting (markøren følger transaksjonen)", async () => {
    const scope = scopeOf(uniq("port-rollback"));
    await expect(
      withMemoryTransaction(appPool, T, ["personal"], async (client) => {
        expect(await store().commit(scope, { ...base, expected_generation: 0 }, client)).toEqual({ ok: true, generation: 1 });
        throw new Error("krasj midt i transaksjonen");
      })
    ).rejects.toThrow("krasj");
    expect((await store().read(scope)).rows).toEqual([]);
  });
});

describe("porten: ugyldiggjøring, ferskhet og avvisning av verdier", () => {
  const store = (): PgKnowledgeSyncStateStore => new PgKnowledgeSyncStateStore(appPool);

  it("invalidate fjerner markøren, merker raden ugyldig og bumper generasjonen (en samtidig commit på gammel generasjon feiler); neste commit fjerner markeringen", async () => {
    const scope = scopeOf(uniq("port-inval"));
    const s = store();
    await s.commit(scope, { kind: "listing_cursor", expected_generation: 0, cursor: "markor-1", watermark_at: null, full_listing_at: null });
    await s.invalidate(scope, "listing_cursor", "cursor_expired");
    const afterInvalid = findState(await s.read(scope), "listing_cursor");
    expect(afterInvalid?.cursor).toBeNull();
    expect(afterInvalid?.invalid?.reason).toBe("cursor_expired");
    expect(afterInvalid?.generation).toBe(2);
    expect(await s.commit(scope, { kind: "listing_cursor", expected_generation: 1, cursor: "gammel", watermark_at: null, full_listing_at: null })).toEqual({ ok: false, reason: "conflict" });
    expect(await s.commit(scope, { kind: "listing_cursor", expected_generation: 2, cursor: "markor-2", watermark_at: null, full_listing_at: null })).toEqual({ ok: true, generation: 3 });
    const cleared = findState(await s.read(scope), "listing_cursor");
    expect(cleared?.invalid).toBeNull();
    expect(cleared?.cursor).toBe("markor-2");
  });

  it("invalidate på en rad som ikke finnes oppretter en ugyldig rad (neste synk må lese alt) og avviser en årsak som ikke er en kort kode", async () => {
    const scope = scopeOf(uniq("port-inval-new"));
    const s = store();
    await s.invalidate(scope, "listing_watermark", "operator_reset");
    expect(findState(await s.read(scope), "listing_watermark")?.invalid?.reason).toBe("operator_reset");
    await expect(s.invalidate(scope, "listing_watermark", "Cursor expired: 410 Gone")).rejects.toBeInstanceOf(SyncStateRejectedError);
    await expect(s.invalidate(scope, "listing_watermark", "a".repeat(49))).rejects.toBeInstanceOf(SyncStateRejectedError);
  });

  it("en hemmelighetslignende markør lagres ALDRI (skannet før databasen), og ingen rad opprettes", async () => {
    const scope = scopeOf(uniq("port-secret"));
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    expect(containsSecret(token), "fixturen må faktisk ligne en hemmelighet, ellers beviser testen ingenting").toBe(true);
    await expect(store().commit(scope, { kind: "listing_cursor", expected_generation: 0, cursor: token, watermark_at: null, full_listing_at: null })).rejects.toMatchObject({ code: "cursor_secret_like" });
    await expect(store().commit(scope, { kind: "ingest_checkpoint", key: "run", expected_generation: 0, cursor: `v1:${token}:3`, watermark_at: null, full_listing_at: null })).rejects.toMatchObject({ code: "cursor_secret_like" });
    expect((await store().read(scope)).rows).toEqual([]);
  });

  it("andre uholdbare verdier avvises FØR databasen: for lang markør, for lang nøkkel, ukjent type, målepunkt med markør, negativ generasjon", async () => {
    const scope = scopeOf(uniq("port-reject"));
    const s = store();
    const ok = { expected_generation: 0, watermark_at: null, full_listing_at: null };
    await expect(s.commit(scope, { kind: "listing_cursor", cursor: "x".repeat(2049), ...ok })).rejects.toMatchObject({ code: "cursor_length" });
    await expect(s.commit(scope, { kind: "listing_cursor", cursor: "", ...ok })).rejects.toMatchObject({ code: "cursor_length" });
    await expect(s.commit(scope, { kind: "ingest_checkpoint", key: "k".repeat(129), cursor: "x", ...ok })).rejects.toMatchObject({ code: "state_key_too_long" });
    await expect(s.commit(scope, { kind: "content_dump" as never, cursor: "x", ...ok })).rejects.toMatchObject({ code: "state_kind_unknown" });
    await expect(s.commit(scope, { kind: "listing_watermark", cursor: "x", ...ok })).rejects.toMatchObject({ code: "watermark_has_no_cursor" });
    await expect(s.commit(scope, { kind: "listing_cursor", cursor: "x", ...ok, expected_generation: -1 })).rejects.toMatchObject({ code: "generation_invalid" });
    expect((await s.read(scope)).rows).toEqual([]);
  });

  it("freshness gir tidspunkter, ugyldig-markering og antall åpne sjekkpunkter - og aldri markørverdien", async () => {
    const scope = scopeOf(uniq("port-fresh"));
    const s = store();
    const empty = await s.freshness(scope);
    expect(empty).toEqual({ full_listing_at: null, last_synced_at: null, invalid: null, has_delta_cursor: false, open_checkpoints: 0 });
    await s.commit(scope, { kind: "listing_watermark", expected_generation: 0, cursor: null, watermark_at: new Date("2026-05-02T10:00:00Z"), full_listing_at: new Date("2026-05-01T09:00:00Z") });
    await s.commit(scope, { kind: "listing_cursor", expected_generation: 0, cursor: "hemmelig-markor-verdi-12345", watermark_at: null, full_listing_at: null });
    await s.commit(scope, { kind: "ingest_checkpoint", key: "run-a", expected_generation: 0, cursor: "v1:abc:2", watermark_at: null, full_listing_at: null });
    await s.commit(scope, { kind: "ingest_checkpoint", key: "run-b", expected_generation: 0, cursor: "v1:def:1", watermark_at: null, full_listing_at: null });
    const fresh = await s.freshness(scope);
    expect(fresh).toEqual({ full_listing_at: "2026-05-01T09:00:00.000Z", last_synced_at: "2026-05-02T10:00:00.000Z", invalid: null, has_delta_cursor: true, open_checkpoints: 2 });
    expect(JSON.stringify(fresh)).not.toContain("hemmelig-markor-verdi");
    expect(JSON.stringify(fresh)).not.toContain("v1:abc");
    await s.invalidate(scope, "listing_cursor", "cursor_expired");
    const afterInvalid = await s.freshness(scope);
    expect(afterInvalid.invalid).toMatchObject({ kind: "listing_cursor", reason: "cursor_expired" });
    expect(afterInvalid.has_delta_cursor).toBe(false);
  });
});

describe("miljøbryterne og forfallsreglene", () => {
  it("JARVIS_KNOWLEDGE_SYNC_STATE: KUN eksakt `on` slår tilstanden på; alt annet er av (fail-closed)", () => {
    expect(syncStateModeFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: "on" })).toBe("on");
    for (const v of [undefined, "", "off", "ON", " on", "on ", "true", "1", "yes", "onn"]) expect(syncStateModeFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: v }), String(v)).toBe("off");
    expect(syncStateModeFromEnv({})).toBe("off");
  });

  it("JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: standard 168; kun heltall 1..8784 godtas", () => {
    expect(fullResyncHoursFromEnv({})).toBe(168);
    expect(fullResyncHoursFromEnv({ JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: "24" })).toBe(24);
    expect(fullResyncHoursFromEnv({ JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: "1" })).toBe(1);
    expect(fullResyncHoursFromEnv({ JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: "8784" })).toBe(8784);
    for (const v of ["0", "-5", "8785", "1.5", "abc", "", " 24", "24h", "99999999"]) expect(fullResyncHoursFromEnv({ JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: v }), v).toBe(168);
  });

  it("fabrikken gir ingenting når bryteren er av, og porten + intervallet når den er på", () => {
    expect(knowledgeSyncStateFromEnv({}, appPool)).toBeUndefined();
    expect(knowledgeSyncStateFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: "off" }, appPool)).toBeUndefined();
    const on = knowledgeSyncStateFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: "on", JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: "48" }, appPool);
    expect(on?.store).toBeInstanceOf(PgKnowledgeSyncStateStore);
    expect(on?.full_resync_hours).toBe(48);
  });

  it("full lesing er forfalt: ugyldig tilstand, aldri full lesing, for gammel, eller et tidspunkt i fremtiden (ukjent alder stoles ikke på)", () => {
    const now = new Date("2026-06-10T12:00:00Z");
    const hoursAgo = (h: number): Date => new Date(now.getTime() - h * 3_600_000);
    expect(isFullResyncDue(now, hoursAgo(1), false, 168)).toBe(false);
    expect(isFullResyncDue(now, hoursAgo(167), false, 168)).toBe(false);
    expect(isFullResyncDue(now, hoursAgo(168), false, 168)).toBe(true);
    expect(isFullResyncDue(now, hoursAgo(500), false, 168)).toBe(true);
    expect(isFullResyncDue(now, null, false, 168)).toBe(true);
    expect(isFullResyncDue(now, hoursAgo(1), true, 168)).toBe(true);
    // Klokkeavvik: en databaseklokke noen sekunder foran regnes som «nå» (ikke forfalt), men et tydelig fremtidig tidspunkt (over 5 minutter) stoles ikke på.
    expect(isFullResyncDue(now, new Date(now.getTime() + 60_000), false, 168)).toBe(false);
    expect(isFullResyncDue(now, new Date(now.getTime() + FULL_RESYNC_CLOCK_SKEW_MS), false, 168)).toBe(false);
    expect(isFullResyncDue(now, new Date(now.getTime() + FULL_RESYNC_CLOCK_SKEW_MS + 1), false, 168)).toBe(true);
    expect(isFullResyncDue(now, hoursAgo(2), false, 1)).toBe(true);
  });
});

describe("tjenesten med synk-tilstand PÅ: versjonsgenveien", () => {
  it("første synk leser alt og lagrer versjonene; andre synk gir «uendret» for alle uten ett eneste innholdskall og uten ny embedding", async () => {
    const instance = uniq("svc-skip");
    const embeddings = new CountingEmbedding();
    const svc = new KnowledgeSyncService(appPool, embeddings);
    const counters = newCounters();
    const src = versionedSource(instance, items3, counters);
    const state = stateOn();

    const first = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(first).toMatchObject({ scanned: 3, created: 3, unchanged: 0, tombstoned: 0, failed: 0, full_read: true });
    expect(first.unchanged_by_version).toBeUndefined();
    expect(counters.content_reads).toBe(3);
    expect(counters.list_args[0]).toBeUndefined();
    expect((await docs(instance)).map((d) => [d.external_id, d.source_version])).toEqual([["a", "v1"], ["b", "v1"], ["c", "v1"]]);
    const rows1 = await stateRows(instance);
    expect(rows1).toHaveLength(1);
    expect(rows1[0]).toMatchObject({ state_kind: "listing_watermark", generation: 1 });
    expect(rows1[0]?.full_listing_at).toBeInstanceOf(Date);
    const embeddedAfterFirst = embeddings.calls;
    expect(embeddedAfterFirst).toBe(3);
    const syncedBefore = (await docs(instance)).map((d) => d.last_synced_at.getTime());

    await sleep(20);
    const second = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(second).toMatchObject({ scanned: 3, created: 0, updated: 0, unchanged: 3, unchanged_by_version: 3, tombstoned: 0, failed: 0 });
    expect(second.full_read).toBeUndefined();
    expect(second.version_mismatch).toBeUndefined();
    expect(counters.content_reads, "ingen innholdskall i andre synk").toBe(3);
    expect(counters.list_args[1]?.known?.size).toBe(3);
    expect(embeddings.calls, "ingen ny embedding").toBe(embeddedAfterFirst);
    const syncedAfter = (await docs(instance)).map((d) => d.last_synced_at.getTime());
    for (let i = 0; i < syncedAfter.length; i += 1) expect(syncedAfter[i], "last_synced_at oppdateres også for uendrede").toBeGreaterThan(syncedBefore[i] ?? Infinity);
    expect((await stateRows(instance))[0]?.generation).toBe(2);
  });

  it("en endret post (ny versjon og nytt innhold) gir nøyaktig ÉN innholdslesing, én oppdatering og ny versjon; en slettet post tombstones som før", async () => {
    const instance = uniq("svc-change");
    const embeddings = new CountingEmbedding();
    const svc = new KnowledgeSyncService(appPool, embeddings);
    const counters = newCounters();
    let current = items3();
    const src = versionedSource(instance, () => current, counters);
    const state = stateOn();
    await svc.sync(identity, "personal", src, { sync_state: state });
    const readsBefore = counters.content_reads;
    const embedBefore = embeddings.calls;

    current = [
      { id: "a", content: "alfa dokument om kaffe er endret", version: "v2" },
      { id: "b", content: "beta dokument om te", version: "v1" }
      // «c» er borte fra kilden
    ];
    const report = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(report).toMatchObject({ scanned: 2, created: 0, updated: 1, unchanged: 1, unchanged_by_version: 1, tombstoned: 1, failed: 0 });
    expect(counters.content_reads - readsBefore, "kun den endrede posten leses").toBe(1);
    expect(embeddings.calls - embedBefore, "kun den endrede posten embeddes").toBe(1);
    const rows = await docs(instance);
    expect(rows.map((d) => [d.external_id, d.deleted, d.source_version])).toEqual([["a", false, "v2"], ["b", false, "v1"], ["c", true, "v1"]]);
    expect(rows[0]?.content).toBe("alfa dokument om kaffe er endret");
  });

  it("en post med ny versjon men BYTE-LIKT innhold lagrer den nye versjonen uten ny embedding (neste synk kan hoppe over)", async () => {
    const instance = uniq("svc-sameHash");
    const embeddings = new CountingEmbedding();
    const svc = new KnowledgeSyncService(appPool, embeddings);
    const counters = newCounters();
    let current: Item[] = [{ id: "x", content: "samme innhold hele tiden", version: "m1" }];
    const src = versionedSource(instance, () => current, counters);
    const state = stateOn();
    await svc.sync(identity, "personal", src, { sync_state: state });
    current = [{ id: "x", content: "samme innhold hele tiden", version: "m2" }];
    const second = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(second).toMatchObject({ unchanged: 1, updated: 0, created: 0 });
    expect(second.unchanged_by_version).toBeUndefined();
    expect(embeddings.calls).toBe(1);
    expect((await docs(instance))[0]?.source_version).toBe("m2");
    const third = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(third.unchanged_by_version).toBe(1);
  });

  it("godtatt «uendret»-svar: svarets metadata legges OVER lagret metadata (svaret vinner), og nøkler svaret utelater beholdes (utledet av innholdet kilden ikke har lest)", async () => {
    const instance = uniq("svc-meta-merge");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    const item: Item = { id: "m", content: "tekst som ikke endres", version: "v1", metadata: { rows: 3, truncated: true, label: "gammel" } };
    const src = versionedSource(instance, () => [item], counters);
    const state = stateOn();
    await svc.sync(identity, "personal", src, { sync_state: state });
    item.metadata = { label: "ny", extra: 1 };
    const second = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(second).toMatchObject({ unchanged: 1, unchanged_by_version: 1 });
    expect(counters.content_reads).toBe(1);
    const stored = await adminPool.query("SELECT metadata FROM knowledge_documents WHERE source_type = 'ua2a_test' AND source_instance_id = $1", [instance]);
    expect((stored.rows[0] as { metadata: Record<string, JsonValue> }).metadata).toEqual({ rows: 3, truncated: true, label: "ny", extra: 1 });
  });

  it("en kilde uten versjoner (null) leses i sin helhet hver gang, og kolonnen forblir NULL", async () => {
    const instance = uniq("svc-noversion");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    const src = versionedSource(instance, () => [{ id: "n", content: "uten versjon", version: null }], counters);
    const state = stateOn();
    await svc.sync(identity, "personal", src, { sync_state: state });
    const second = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(second).toMatchObject({ unchanged: 1 });
    expect(second.unchanged_by_version).toBeUndefined();
    expect(counters.content_reads).toBe(2);
    expect((await docs(instance))[0]?.source_version).toBeNull();
  });

  it("en versjonsmarkør som ligner en hemmelighet eller er for lang lagres ikke (posten leses i sin helhet neste gang)", async () => {
    const instance = uniq("svc-badversion");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const counters = newCounters();
    const src = versionedSource(instance, () => [{ id: "s", content: "hemmelig versjon", version: token }, { id: "l", content: "lang versjon", version: "v".repeat(257) }], counters);
    const state = stateOn();
    const first = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(first.failed).toBe(0);
    expect(first.version_rejected).toBe(2); // synlig i rapporten: en kilde som aldri får snarveien er ikke stille treg
    expect((await docs(instance)).map((d) => d.source_version)).toEqual([null, null]);
    const second = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(second.unchanged_by_version).toBeUndefined();
    expect(second.version_rejected).toBe(2);
    expect(counters.content_reads).toBe(4);
    // En kilde som gir gyldige markører, eller ingen, har ikke feltet.
    const fine = await svc.sync(identity, "personal", versionedSource(uniq("svc-goodversion"), () => [{ id: "g", content: "grei versjon", version: "v1" }, { id: "n", content: "ingen versjon", version: null }], newCounters()), { sync_state: state });
    expect(fine.version_rejected).toBeUndefined();
  });

  it("en markør som er et kortnummer-kandidat (13+ siffer som består Luhn) lagres ikke, mens samme tall som ISO-tekst lagres", async () => {
    const instance = uniq("svc-cardlike");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const state = stateOn();
    // 1797501511000 består Luhn-kontrollen (kortnummer-kandidat), 1797501512000 gjør det ikke.
    const src = versionedSource(instance, () => [{ id: "luhn", content: "kortlignende markør", version: "fs-v1:5:1797501511000" }, { id: "plain", content: "vanlig markør", version: "fs-v1:5:1797501512000" }], newCounters());
    const report = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(report.version_rejected).toBe(1);
    expect((await docs(instance)).map((d) => [d.external_id, d.source_version])).toEqual([["luhn", null], ["plain", "fs-v1:5:1797501512000"]]);
  });

  it("tvungen full lesing: eldre enn full_resync_hours gir ingen `known` og full lesing; innenfor gir versjonsgenvei; målepunktet flyttes kun av en full lesing", async () => {
    const instance = uniq("svc-forced");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    const src = versionedSource(instance, items3, counters);
    const state = stateOn(undefined, 168);
    await svc.sync(identity, "personal", src, { sync_state: state });
    const fullAt1 = (await stateRows(instance))[0]?.full_listing_at;
    expect(fullAt1).toBeInstanceOf(Date);

    const dayLater = new Date(Date.now() + 24 * 3_600_000);
    const withinInterval = await svc.sync(identity, "personal", src, { sync_state: state, now: dayLater });
    expect(withinInterval.unchanged_by_version).toBe(3);
    expect(withinInterval.full_read).toBeUndefined();
    expect((await stateRows(instance))[0]?.full_listing_at?.getTime(), "en synk med versjonsgenvei flytter IKKE målepunktet for full lesing").toBe(fullAt1?.getTime());

    const weekLater = new Date(Date.now() + 8 * 24 * 3_600_000);
    const readsBefore = counters.content_reads;
    const forced = await svc.sync(identity, "personal", src, { sync_state: state, now: weekLater });
    expect(forced.full_read).toBe(true);
    expect(forced.unchanged_by_version).toBeUndefined();
    expect(forced.unchanged).toBe(3);
    expect(counters.content_reads - readsBefore, "alt innhold leses ved tvunget full lesing").toBe(3);
    expect(counters.list_args.at(-1)).toBeUndefined();
    expect((await stateRows(instance))[0]?.full_listing_at?.getTime()).toBeGreaterThan(fullAt1?.getTime() ?? Infinity);
  });

  it("full_resync_hours er konfigurerbart: 1 time gir full lesing etter to timer", async () => {
    const instance = uniq("svc-forced1h");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    const src = versionedSource(instance, items3, counters);
    const state = stateOn(undefined, 1);
    await svc.sync(identity, "personal", src, { sync_state: state });
    const twoHours = new Date(Date.now() + 2 * 3_600_000);
    expect((await svc.sync(identity, "personal", src, { sync_state: state, now: twoHours })).full_read).toBe(true);
  });

  it("en ugyldiggjort tilstand tvinger full lesing og committen fjerner markeringen", async () => {
    const instance = uniq("svc-invalid");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    const src = versionedSource(instance, items3, counters);
    const state = stateOn();
    await svc.sync(identity, "personal", src, { sync_state: state });
    await state.store.invalidate(scopeOf(instance), "listing_watermark", "operator_reset");
    const readsBefore = counters.content_reads;
    const report = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(report.full_read).toBe(true);
    expect(counters.content_reads - readsBefore).toBe(3);
    expect(findState(await state.store.read(scopeOf(instance)), "listing_watermark")?.invalid).toBeNull();
    const next = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(next.unchanged_by_version).toBe(3);
  });

  it("tilstand-AV-synk mellom to PÅ-synker: dokumenter den rørte (potensielt utdatert versjon) leses i sin helhet neste gang tilstanden er på", async () => {
    const instance = uniq("svc-toggle");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    let current: Item[] = [{ id: "t1", content: "første innhold", version: "v1" }, { id: "t2", content: "andre innhold", version: "v1" }];
    const src = versionedSource(instance, () => current, counters);
    const state = stateOn();
    await svc.sync(identity, "personal", src, { sync_state: state });
    await sleep(20);
    // AV-synk: innholdet endres, men versjonskolonnen røres ikke (og `last_synced_at` flyttes).
    current = [{ id: "t1", content: "første innhold endret mens tilstanden var av", version: "v2" }, { id: "t2", content: "andre innhold", version: "v1" }];
    await svc.sync(identity, "personal", src);
    expect((await docs(instance)).map((d) => [d.external_id, d.source_version])).toEqual([["t1", "v1"], ["t2", "v1"]]);
    // Kilden går tilbake til versjon v1 (f.eks. en gjenopprettet fil med bevart tidsstempel): uten vakten ville t1 blitt hoppet over med feil innhold i databasen.
    current = [{ id: "t1", content: "første innhold", version: "v1" }, { id: "t2", content: "andre innhold", version: "v1" }];
    const readsBefore = counters.content_reads;
    const on = await svc.sync(identity, "personal", src, { sync_state: state });
    expect(on.unchanged_by_version ?? 0).toBe(0);
    expect(counters.content_reads - readsBefore, "begge dokumentene er rørt av AV-synken og leses i sin helhet").toBe(2);
    expect((await docs(instance))[0]?.content).toBe("første innhold");
  });
});

describe("tjenesten: et «uendret»-svar kan aldri brukes til å omgå noe", () => {
  /** En kilde som ALLTID svarer «uendret» med en gitt versjon, uansett hva som er lagret (en ond/feilaktig kilde). */
  function answeringSource(instance: string, answers: Array<{ id: string; version: string }>, type = "ua2a_test", extra: Partial<KnowledgeListResult> = {}): KnowledgeSource {
    return {
      source_type: type,
      source_instance_id: instance,
      list: async (): Promise<KnowledgeListResult> => ({
        records: [],
        skipped: [],
        unchanged: answers.map((a) => ({ external_id: a.id, canonical_uri: `test://${a.id}`, title: a.id, content_type: "text/plain", modified_at: null, metadata: {}, source_version: a.version })),
        ...extra
      })
    };
  }

  async function seed(instance: string, space: MemorySpace = "personal"): Promise<KnowledgeSyncService> {
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const ident = space === "health" ? identityHealth : identity;
    await svc.sync(ident, space, versionedSource(instance, items3, newCounters()), { sync_state: stateOn() });
    return svc;
  }

  it("forfalsket versjon: svaret avvises (skipped + version_mismatch), dokumentet står urørt (ikke tombstonet, ikke oppdatert), og alt annet i listingen påvirkes ikke", async () => {
    const instance = uniq("adv-forged");
    const svc = await seed(instance);
    const before = await docs(instance);
    await sleep(20);
    const report = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "a", version: "FORFALSKET" }, { id: "b", version: "v1" }]), { sync_state: stateOn() });
    expect(report).toMatchObject({ scanned: 2, unchanged: 1, unchanged_by_version: 1, skipped: 1, version_mismatch: 1, created: 0, updated: 0, failed: 0 });
    const after = await docs(instance);
    expect(after.find((d) => d.external_id === "a")).toEqual(before.find((d) => d.external_id === "a"));
    expect(after.find((d) => d.external_id === "a")?.deleted).toBe(false);
    // «c» var ikke i listingen i det hele tatt: tombstones som vanlig (kun avviste svar er beskyttet).
    expect(after.find((d) => d.external_id === "c")?.deleted).toBe(true);
    expect(report.tombstoned).toBe(1);
  });

  it("svar for et dokument som aldri er lagret: avvist, ingenting opprettes uten innhold", async () => {
    const instance = uniq("adv-unknown");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const report = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "finnes-ikke", version: "v1" }]), { sync_state: stateOn() });
    expect(report).toMatchObject({ scanned: 1, created: 0, unchanged: 0, skipped: 1, version_mismatch: 1 });
    expect(await docs(instance)).toEqual([]);
  });

  it("svar for et TOMBSTONET dokument (selv med lik lagret versjon): avvist, dokumentet reaktiveres aldri uten innhold", async () => {
    const instance = uniq("adv-tomb");
    const svc = await seed(instance);
    await svc.sync(identity, "personal", versionedSource(instance, () => [{ id: "a", content: "alfa dokument om kaffe", version: "v1" }, { id: "b", content: "beta dokument om te", version: "v1" }], newCounters()), { sync_state: stateOn() });
    expect((await docs(instance)).find((d) => d.external_id === "c")?.deleted).toBe(true);
    const report = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "c", version: "v1" }]), { sync_state: stateOn() });
    expect(report).toMatchObject({ unchanged: 0, reactivated: 0, skipped: 1, version_mismatch: 1 });
    expect((await docs(instance)).find((d) => d.external_id === "c")?.deleted, "forblir tombstonet").toBe(true);
  });

  it("identiteten er kildens EGEN: et dokument med lik ekstern id og versjon i en ANNEN kildeinstans eller kildetype telles ikke som svar for denne kilden", async () => {
    const other = uniq("adv-other");
    const mine = uniq("adv-mine");
    const svc = await seed(other);
    // Samme ekstern id og versjon finnes i `other`, men ikke i `mine`.
    const report = await svc.sync(identity, "personal", answeringSource(mine, [{ id: "a", version: "v1" }]), { sync_state: stateOn() });
    expect(report).toMatchObject({ unchanged: 0, skipped: 1, version_mismatch: 1 });
    expect(await docs(mine)).toEqual([]);
    const otherType = await svc.sync(identity, "personal", answeringSource(other, [{ id: "a", version: "v1" }], "annen_type"), { sync_state: stateOn() });
    expect(otherType).toMatchObject({ unchanged: 0, skipped: 1, version_mismatch: 1 });
    expect((await docs(other)).find((d) => d.external_id === "a")?.deleted).toBe(false);
  });

  it("rommet er en del av identiteten: et dokument i et annet rom (samme tenant, kilde, id og versjon) godtas ikke", async () => {
    const instance = uniq("adv-space");
    const svc = await seed(instance, "business");
    const report = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "a", version: "v1" }]), { sync_state: stateOn() });
    expect(report).toMatchObject({ unchanged: 0, skipped: 1, version_mismatch: 1 });
    expect(await docs(instance, "personal")).toEqual([]);
    expect((await docs(instance, "business")).map((d) => d.deleted)).toEqual([false, false, false]);
  });

  it("helse-rommet fungerer som egen kontekst: versjonsgenvei innenfor health, aldri på tvers", async () => {
    const instance = uniq("adv-health");
    const svc = await seed(instance, "health");
    const counters = newCounters();
    const report = await svc.sync(identityHealth, "health", versionedSource(instance, items3, counters), { sync_state: stateOn() });
    expect(report).toMatchObject({ unchanged: 3, unchanged_by_version: 3 });
    expect(counters.content_reads).toBe(0);
    expect((await docs(instance, "health")).every((d) => d.sensitivity === "special")).toBe(true);
    expect(await docs(instance, "personal")).toEqual([]);
  });

  it("slettet via erasure (raden er borte, fingerprint finnes): et «uendret»-svar gjenoppliver ikke noe, og en vanlig post med samme identitet undertrykkes som før", async () => {
    const instance = uniq("adv-erased");
    const svc = await seed(instance);
    expect((await docs(instance)).find((d) => d.external_id === "a")).toBeDefined();
    // Hard sletting + fingerprint slik `executeErasure` gjør det (tenant-bred identitet = kildetype, instans og ekstern id).
    const requestId = `er-${instance}`;
    await adminPool.query("DELETE FROM knowledge_embeddings WHERE knowledge_document_id IN (SELECT knowledge_document_id FROM knowledge_documents WHERE source_instance_id = $1 AND external_id = 'a')", [instance]);
    await adminPool.query("DELETE FROM knowledge_documents WHERE source_instance_id = $1 AND external_id = 'a'", [instance]);
    await adminPool.query("INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status) VALUES ($1, $2, 'knowledge_document', '{}'::jsonb, 'completed')", [requestId, T]);
    await adminPool.query("INSERT INTO erasure_fingerprints (fingerprint, tenant_id, source_type, source_instance_id, erasure_request_id) VALUES ($1, $2, 'ua2a_test', $3, $4)", [
      computeErasureFingerprint(T, "ua2a_test", instance, "a"), T, instance, requestId
    ]);
    const answer = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "a", version: "v1" }]), { sync_state: stateOn() });
    expect(answer).toMatchObject({ created: 0, unchanged: 0, skipped: 1, version_mismatch: 1 });
    expect((await docs(instance)).find((d) => d.external_id === "a"), "ingenting gjenopplives uten innhold").toBeUndefined();
    const full = await svc.sync(identity, "personal", versionedSource(instance, () => [{ id: "a", content: "alfa dokument om kaffe", version: "v1" }], newCounters()), { sync_state: stateOn() });
    expect(full, "en vanlig post med samme identitet undertrykkes som før").toMatchObject({ created: 0, suppressed: 1 });
    expect((await docs(instance)).find((d) => d.external_id === "a")).toBeUndefined();
  });

  it("sensitivitet vurderes mot det LAGREDE innholdet også for et «uendret»-svar: over kildens tak = ikke indeksert og tombstonet, som for en vanlig post", async () => {
    const instance = uniq("adv-ceiling");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const content = "Notat om diagnose og medisin etter legetimen";
    const items: Item[] = [{ id: "h", content, version: "v1" }];
    await svc.sync(identity, "personal", versionedSource(instance, () => items, newCounters()), { sync_state: stateOn(), policy: { default_sensitivity: "normal" } });
    expect((await docs(instance))[0]?.sensitivity).toBe("special");
    const counters = newCounters();
    const report = await svc.sync(identity, "personal", versionedSource(instance, () => items, counters), { sync_state: stateOn(), policy: { default_sensitivity: "normal", max_sensitivity: "sensitive" } });
    expect(counters.content_reads).toBe(0);
    expect(report).toMatchObject({ excluded: 1, unchanged: 0, tombstoned: 1 });
    expect(report.unchanged_by_version).toBeUndefined();
    expect((await docs(instance))[0]?.deleted).toBe(true);
  });

  it("sensitivitetsgulvet vurderes på nytt for et «uendret»-svar: strengere policy løfter det lagrede merket uten innholdslesing", async () => {
    const instance = uniq("adv-floor");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const items: Item[] = [{ id: "f", content: "vanlig innhold om hagearbeid", version: "v1" }];
    await svc.sync(identity, "personal", versionedSource(instance, () => items, newCounters()), { sync_state: stateOn(), policy: { default_sensitivity: "normal" } });
    expect((await docs(instance))[0]?.sensitivity).toBe("normal");
    const counters = newCounters();
    const report = await svc.sync(identity, "personal", versionedSource(instance, () => items, counters), { sync_state: stateOn(), policy: { default_sensitivity: "special" } });
    expect(counters.content_reads).toBe(0);
    expect(report.unchanged_by_version).toBe(1);
    expect((await docs(instance))[0]?.sensitivity).toBe("special");
  });

  it("oppbevaringsfrist vurderes mot svarets modified_at: for gammelt = utløpt og tombstonet (ikke beskyttet), som for en vanlig post", async () => {
    const instance = uniq("adv-retention");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const old = "2020-01-01T00:00:00Z";
    const items: Item[] = [{ id: "r", content: "gammelt dokument", version: "v1", modified_at: old }];
    await svc.sync(identity, "personal", versionedSource(instance, () => items, newCounters()), { sync_state: stateOn() });
    expect((await docs(instance))[0]?.deleted).toBe(false);
    const counters = newCounters();
    const report = await svc.sync(identity, "personal", versionedSource(instance, () => items, counters), { sync_state: stateOn(), retention_days: 30 });
    expect(counters.content_reads).toBe(0);
    expect(report).toMatchObject({ expired: 1, unchanged: 0, tombstoned: 1 });
    expect((await docs(instance))[0]?.deleted).toBe(true);
  });

  it("et avvist svar beskytter dokumentet mot tombstone i en komplett listing, men et dokument UTEN svar og uten post tombstones", async () => {
    const instance = uniq("adv-protect");
    const svc = await seed(instance);
    const report = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "a", version: "feil" }]), { sync_state: stateOn() });
    expect(report).toMatchObject({ skipped: 1, version_mismatch: 1, tombstoned: 2 });
    expect((await docs(instance)).map((d) => [d.external_id, d.deleted])).toEqual([["a", false], ["b", true], ["c", true]]);
  });

  it("med tilstanden AV godtas aldri et «uendret»-svar (en kilde skal ikke gi dem uten `known`): avvist og beskyttet, ingenting skrives", async () => {
    const instance = uniq("adv-off");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    await svc.sync(identity, "personal", versionedSource(instance, items3, newCounters()));
    const report = await svc.sync(identity, "personal", answeringSource(instance, [{ id: "a", version: "v1" }]));
    expect(report).toMatchObject({ unchanged: 0, skipped: 1, version_mismatch: 1, tombstoned: 2 });
    expect((await docs(instance)).find((d) => d.external_id === "a")?.deleted).toBe(false);
    expect((await docs(instance)).every((d) => d.source_version === null)).toBe(true);
  });
});

describe("tjenesten: commit i samme transaksjon, ett skriv om gangen, ingen duplikater", () => {
  class ThrowingCommitStore extends PgKnowledgeSyncStateStore {
    override async commit(): Promise<never> {
      throw new Error("simulert krasj mellom skriving og commit");
    }
  }
  class RefusingCommitStore extends PgKnowledgeSyncStateStore {
    override async commit(): Promise<{ ok: false; reason: "conflict" }> {
      return { ok: false, reason: "conflict" };
    }
  }
  class UnreadableStore extends PgKnowledgeSyncStateStore {
    override async read(): Promise<never> {
      throw new Error("tilstanden kan ikke leses");
    }
  }

  it("krasj etter at dokumentene er skrevet men før committen: ALT rulles tilbake (ingen dokumenter, ingen tilstand); samme delta gir nøyaktig N dokumenter og deretter null duplikater", async () => {
    const instance = uniq("svc-crash");
    const embeddings = new CountingEmbedding();
    const svc = new KnowledgeSyncService(appPool, embeddings);
    const src = versionedSource(instance, items3, newCounters());
    await expect(svc.sync(identity, "personal", src, { sync_state: stateOn(new ThrowingCommitStore(appPool)) })).rejects.toThrow("simulert krasj");
    expect(await docs(instance), "dokumentene hørte til transaksjonen som krasjet").toEqual([]);
    expect(await stateRows(instance)).toEqual([]);
    const embeddedInCrashedRun = embeddings.calls;
    expect(embeddedInCrashedRun).toBe(3);

    const again = await svc.sync(identity, "personal", src, { sync_state: stateOn() });
    expect(again).toMatchObject({ created: 3, unchanged: 0, failed: 0 });
    expect(await docs(instance)).toHaveLength(3);
    const replay = await svc.sync(identity, "personal", src, { sync_state: stateOn() });
    expect(replay).toMatchObject({ created: 0, unchanged: 3, unchanged_by_version: 3 });
    expect(await docs(instance)).toHaveLength(3);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM knowledge_embeddings WHERE knowledge_document_id IN (SELECT knowledge_document_id FROM knowledge_documents WHERE source_instance_id = $1)", [instance])).rows[0]).toEqual({ n: 3 });
  });

  it("en commit som nektes (konflikt) ruller tilbake alle dokumentskrivinger og tombstones, og rapporten sier `conflict` med null tellere", async () => {
    const instance = uniq("svc-refused");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const src = versionedSource(instance, items3, newCounters());
    const report = await svc.sync(identity, "personal", src, { sync_state: stateOn(new RefusingCommitStore(appPool)) });
    expect(report).toMatchObject({ sync_state: "conflict", created: 0, updated: 0, unchanged: 0, tombstoned: 0 });
    expect(await docs(instance)).toEqual([]);
    expect(await stateRows(instance)).toEqual([]);
  });

  it("allerede lagrede dokumenter uten tilstand (en tidligere synk uten commit) gir samme delta igjen: null duplikater, ingen ny embedding, og tilstanden commites", async () => {
    const instance = uniq("svc-replay");
    const embeddings = new CountingEmbedding();
    const svc = new KnowledgeSyncService(appPool, embeddings);
    const src = versionedSource(instance, items3, newCounters());
    await svc.sync(identity, "personal", src); // tilstand AV: dokumenter lagret, ingen tilstand
    const embedded = embeddings.calls;
    const report = await svc.sync(identity, "personal", src, { sync_state: stateOn() });
    expect(report).toMatchObject({ created: 0, unchanged: 3, failed: 0, full_read: true });
    expect(embeddings.calls).toBe(embedded);
    expect(await docs(instance)).toHaveLength(3);
    expect((await stateRows(instance))[0]?.generation).toBe(1);
  });

  it("tilstanden kan ikke leses: ingenting kjøres og ingenting tombstones (failed=1, sync_state=unavailable), og kilden kalles aldri", async () => {
    const instance = uniq("svc-unreadable");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    await svc.sync(identity, "personal", versionedSource(instance, items3, newCounters()));
    const counters = newCounters();
    const report = await svc.sync(identity, "personal", versionedSource(instance, () => [], counters), { sync_state: stateOn(new UnreadableStore(appPool)) });
    expect(report).toMatchObject({ failed: 1, sync_state: "unavailable", tombstoned: 0 });
    expect(counters.list_calls).toBe(0);
    expect((await docs(instance)).every((d) => !d.deleted)).toBe(true);
  });

  it("to samtidige synker av samme kilde (to tilkoblinger, begge har lest tilstanden FØR listingen): kun én flytter markøren, den andre er `busy`, ingen duplikater", async () => {
    const instance = uniq("svc-race-busy");
    const embeddings = new CountingEmbedding();
    embeddings.delayMs = 120;
    const svc = new KnowledgeSyncService(appPool, embeddings);
    let arrived = 0;
    let open: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => (open = resolve));
    const racing = (): KnowledgeSource => {
      const inner = versionedSource(instance, items3, newCounters());
      return {
        source_type: inner.source_type,
        source_instance_id: inner.source_instance_id,
        list: async (options?: KnowledgeListOptions): Promise<KnowledgeListResult> => {
          arrived += 1;
          if (arrived === 2) open();
          await barrier;
          return inner.list(options);
        }
      };
    };
    const state = stateOn();
    const reports: SyncReport[] = await Promise.all([
      svc.sync(identity, "personal", racing(), { sync_state: state }),
      svc.sync(identity, "personal", racing(), { sync_state: state })
    ]);
    const winners = reports.filter((r) => r.sync_state === undefined);
    const losers = reports.filter((r) => r.sync_state !== undefined);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]).toMatchObject({ created: 3 });
    expect(["busy", "conflict"]).toContain(losers[0]?.sync_state);
    expect(losers[0]).toMatchObject({ created: 0, tombstoned: 0 });
    expect(await docs(instance)).toHaveLength(3);
    expect((await stateRows(instance))[0]?.generation, "markøren er flyttet nøyaktig én gang").toBe(1);
    expect(embeddings.calls, "taperen embedder aldri").toBe(3);
  });

  it("to synker mot EKSISTERENDE, endrede dokumenter: den andre er `busy` og embedder ingenting mens den første holder låsen, og kun vinnerens skriving står igjen (låsen har egen virkning, ikke bare generasjonskonflikten)", async () => {
    const instance = uniq("svc-lock-update");
    const state = stateOn();
    expect(await new KnowledgeSyncService(appPool, new CountingEmbedding()).sync(identity, "personal", versionedSource(instance, items3, newCounters()), { sync_state: state })).toMatchObject({ created: 3, failed: 0 });
    // Alle tre er endret i kilden (ny versjonsmarkør og nytt innhold): begge synkene har lest den samme, uendrede tilstanden og vil oppdatere de samme tre radene.
    const changed = (): Item[] => items3().map((item) => ({ ...item, content: `${item.content} (endret)`, version: "v2" }));

    const held = holdFirstEmbedding();
    const svc = new KnowledgeSyncService(appPool, held.embeddings);
    const winnerRun = svc.sync(identity, "personal", versionedSource(instance, changed, newCounters()), { sync_state: state });
    let loserRun: Promise<SyncReport> | undefined;
    let loser: SyncReport | "timeout" | undefined;
    try {
      expect(await within(30_000, held.firstCallStarted), "vinneren står midt i skrivingen").toBeUndefined();
      // Den andre synken starter først nå, mens vinneren holder låsen. Uten lås-sjekken ville den begynt å skrive de samme radene og blitt stående og vente på vinnerens radlås: tidsavbruddet under er da feilen.
      loserRun = svc.sync(identity, "personal", versionedSource(instance, changed, newCounters()), { sync_state: state });
      loser = await within(20_000, loserRun);
      expect(held.entered(), "den andre synken har ikke embeddet noe (kun vinnerens første kall er startet)").toBe(1);
    } finally {
      held.release();
      await Promise.allSettled([winnerRun, ...(loserRun !== undefined ? [loserRun] : [])]);
    }
    expect(loser).toEqual({ scanned: 0, created: 0, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0, sync_state: "busy" });
    const won = await winnerRun;
    expect(won).toMatchObject({ updated: 3, created: 0, failed: 0 });
    expect(won.sync_state).toBeUndefined();
    expect(held.entered(), "kun vinnerens tre embedding-kall").toBe(3);
    const stored = await adminPool.query("SELECT external_id, content, version, source_version FROM knowledge_documents WHERE source_type = 'ua2a_test' AND source_instance_id = $1 ORDER BY external_id", [instance]);
    expect(stored.rows).toEqual([
      { external_id: "a", content: "alfa dokument om kaffe (endret)", version: 2, source_version: "v2" },
      { external_id: "b", content: "beta dokument om te (endret)", version: 2, source_version: "v2" },
      { external_id: "c", content: "gamma dokument om vann (endret)", version: 2, source_version: "v2" }
    ]);
    expect((await stateRows(instance)).find((row) => row.state_kind === "listing_watermark")?.generation, "markøren er flyttet av vinneren alene").toBe(2);
  }, 120_000);

  it("synker som skiller seg i ÉN dimensjon av kildeidentiteten (rom, instans, kildetype, tenant) blokkerer ikke hverandre: låsnøkkelen har alle fire i seg, så ingen får en falsk `busy` mens den første holder sin lås", async () => {
    const variants: Array<{ name: string; who: IdentityContext; space: MemorySpace; type: string; instance: (base: string) => string }> = [
      { name: "rom", who: identityHealth, space: "health", type: "ua2a_test", instance: (base) => base },
      { name: "instans", who: identity, space: "personal", type: "ua2a_test", instance: (base) => `${base}-annen` },
      { name: "kildetype", who: identity, space: "personal", type: "ua2a_annen", instance: (base) => base },
      { name: "tenant", who: { ...identity, tenant_id: T2 }, space: "personal", type: "ua2a_test", instance: (base) => base }
    ];
    const storedDocs = async (tenant: string, type: string, instance: string, space: MemorySpace): Promise<number> =>
      Number(((await adminPool.query("SELECT count(*) AS n FROM knowledge_documents WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND memory_space_id = $4", [tenant, type, instance, space])).rows[0] as { n: string }).n);
    for (const variant of variants) {
      const base = uniq(`svc-lock-${variant.name}`);
      const state = stateOn();
      const held = holdFirstEmbedding();
      const svc = new KnowledgeSyncService(appPool, held.embeddings);
      const firstRun = svc.sync(identity, "personal", versionedSource(base, items3, newCounters()), { sync_state: state });
      let otherRun: Promise<SyncReport> | undefined;
      let other: SyncReport | "timeout" | undefined;
      try {
        expect(await within(30_000, held.firstCallStarted), `${variant.name}: den første synken står midt i skrivingen og holder sin lås`).toBeUndefined();
        // En ANNEN kilde (egne dokumenter, egen tilstand) som bare skiller seg i én dimensjon: den skal verken vente på eller avvises av låsen til den første.
        otherRun = svc.sync(variant.who, variant.space, versionedSource(variant.instance(base), items3, newCounters(), variant.type), { sync_state: state });
        other = await within(20_000, otherRun);
      } finally {
        held.release();
        await Promise.allSettled([firstRun, ...(otherRun !== undefined ? [otherRun] : [])]);
      }
      expect(other, `${variant.name}: den andre synken fullføres uten å vente`).toMatchObject({ created: 3, failed: 0 });
      expect(typeof other === "object" ? other.sync_state : "timeout", `${variant.name}: ingen falsk \`busy\``).toBeUndefined();
      expect(await firstRun, `${variant.name}: den første synken`).toMatchObject({ created: 3, failed: 0 });
      expect(await storedDocs(identity.tenant_id, "ua2a_test", base, "personal"), `${variant.name}: dokumenter fra den første`).toBe(3);
      expect(await storedDocs(variant.who.tenant_id, variant.type, variant.instance(base), variant.space), `${variant.name}: dokumenter fra den andre`).toBe(3);
    }
  }, 120_000);

  it("en synk som leste tilstanden før en annen rakk å committe er utdatert: den avbrytes etter låsen FØR noen embedding (conflict), og dokumentene fra vinneren står urørt", async () => {
    const instance = uniq("svc-race-stale");
    const embeddings = new CountingEmbedding();
    const svc = new KnowledgeSyncService(appPool, embeddings);
    const state = stateOn();
    let winnerDone: () => void = () => undefined;
    const winnerFinished = new Promise<void>((resolve) => (winnerDone = resolve));
    let staleReady: () => void = () => undefined;
    const staleHasRead = new Promise<void>((resolve) => (staleReady = resolve));
    const staleInner = versionedSource(instance, items3, newCounters());
    const stale: KnowledgeSource = {
      source_type: staleInner.source_type,
      source_instance_id: staleInner.source_instance_id,
      list: async (options?: KnowledgeListOptions): Promise<KnowledgeListResult> => {
        staleReady();
        await winnerFinished;
        return staleInner.list(options);
      }
    };
    const stalePromise = svc.sync(identity, "personal", stale, { sync_state: state });
    await staleHasRead;
    const winner = await svc.sync(identity, "personal", versionedSource(instance, items3, newCounters()), { sync_state: state });
    winnerDone();
    expect(winner).toMatchObject({ created: 3 });
    const embeddedByWinner = embeddings.calls;
    const loser = await stalePromise;
    expect(loser).toMatchObject({ sync_state: "conflict", created: 0, updated: 0, unchanged: 0, tombstoned: 0 });
    expect(embeddings.calls, "ingen embedding etter at låsen viste at tilstanden var flyttet").toBe(embeddedByWinner);
    expect(await docs(instance)).toHaveLength(3);
    expect((await stateRows(instance))[0]?.generation).toBe(1);
  });

  it("en ugyldiggjøring mens synken kjører (generasjonen bumpes) gjør at committen feiler og hele synken rulles tilbake", async () => {
    const instance = uniq("svc-race-invalidate");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const state = stateOn();
    await svc.sync(identity, "personal", versionedSource(instance, items3, newCounters()), { sync_state: state });
    const inner = versionedSource(instance, () => [{ id: "z", content: "ny post", version: "v1" }, ...items3()], newCounters());
    const racing: KnowledgeSource = {
      source_type: inner.source_type,
      source_instance_id: inner.source_instance_id,
      list: async (options?: KnowledgeListOptions): Promise<KnowledgeListResult> => {
        await state.store.invalidate(scopeOf(instance), "listing_watermark", "operator_reset");
        return inner.list(options);
      }
    };
    const report = await svc.sync(identity, "personal", racing, { sync_state: state });
    expect(report).toMatchObject({ sync_state: "conflict", created: 0 });
    expect((await docs(instance)).map((d) => d.external_id)).toEqual(["a", "b", "c"]);
  });

  it("sjekkpunktet committes i SAMME transaksjon som dokumentene (og rulles tilbake sammen med dem)", async () => {
    const instance = uniq("svc-checkpoint");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const src = versionedSource(instance, items3, newCounters());
    const withCheckpoint = (cursor: string): KnowledgeSyncStateOptions => ({ store: new PgKnowledgeSyncStateStore(appPool), checkpoint: { key: "run-1", cursor } });
    await expect(svc.sync(identity, "personal", src, { sync_state: { store: new ThrowingCommitStore(appPool), checkpoint: { key: "run-1", cursor: "v1:fp:1" } } })).rejects.toThrow();
    expect(await stateRows(instance)).toEqual([]);
    await svc.sync(identity, "personal", src, { sync_state: withCheckpoint("v1:fp:1") });
    await svc.sync(identity, "personal", src, { sync_state: withCheckpoint("v1:fp:2") });
    const rows = await stateRows(instance);
    expect(rows.map((r) => [r.state_kind, r.state_key, r.cursor_value, r.generation])).toEqual([
      ["ingest_checkpoint", "run-1", "v1:fp:2", 2],
      ["listing_watermark", "", null, 2]
    ]);
  });
});

describe("tilstanden AV: ingen lesing eller skriving av tabellen eller kolonnen, og `list()` kalles uten argumenter", () => {
  it("uten sync_state: kilden får ingen argumenter, ingen tilstandsrad skrives, kolonnen forblir NULL og rapporten har ingen nye felt", async () => {
    const instance = uniq("off-plain");
    const svc = new KnowledgeSyncService(appPool, new CountingEmbedding());
    const counters = newCounters();
    const src = versionedSource(instance, items3, counters);
    const first = await svc.sync(identity, "personal", src);
    const second = await svc.sync(identity, "personal", src);
    expect(first).toEqual({ scanned: 3, created: 3, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    expect(second).toEqual({ scanned: 3, created: 0, updated: 0, unchanged: 3, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0 });
    expect(counters.list_args).toEqual([undefined, undefined]);
    expect(await stateRows(instance)).toEqual([]);
    expect((await docs(instance)).every((d) => d.source_version === null)).toBe(true);
  });

  it("ingen setning mot `knowledge_sync_state`, `source_version` eller advisory-lås sendes når tilstanden er AV (statementene er de samme som før pakken)", async () => {
    const instance = uniq("off-statements");
    const seen: string[] = [];
    const spyPool = new Proxy(appPool, {
      get(target, prop, receiver) {
        if (prop === "connect") {
          return async (): Promise<pg.PoolClient> => {
            const client = await target.connect();
            const original = client.query.bind(client) as (...args: unknown[]) => unknown;
            (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]): unknown => {
              const first = args[0];
              seen.push(typeof first === "string" ? first : (first as { text?: string } | undefined)?.text ?? "");
              return original(...args);
            };
            return client;
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      }
    });
    const svc = new KnowledgeSyncService(spyPool, new CountingEmbedding());
    const src = versionedSource(instance, items3, newCounters());
    await svc.sync(identity, "personal", src);
    await svc.sync(identity, "personal", src);
    await svc.sync(identity, "personal", versionedSource(instance, () => items3().slice(0, 2), newCounters()));
    const joined = seen.join("\n");
    expect(seen.length).toBeGreaterThan(10);
    expect(joined).not.toMatch(/knowledge_sync_state|source_version|advisory|hashtextextended/);
    expect(joined).toMatch(/INSERT INTO knowledge_documents/);
  });
});
