import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ERROR_CODE_DEFS, eventContentDigest, parseEventEnvelopeV2, syntheticTraceForV1, upgradeEventEnvelope, type EventEnvelopeV2 } from "@jarvis/contracts";
import {
  EVENT_OUTBOX_ERROR_CODES,
  EventOutboxError,
  EventWriter,
  OUTBOX_DEFAULT_LIMIT,
  OUTBOX_MAX_LIMIT,
  OUTBOX_NEXT_EVENT_SQL,
  appendEventV2,
  consumeEvents,
  createPool,
  readConsumerCursor,
  skipBlockedEvent,
  withTenantTransaction,
  type ConsumeResult,
  type DeliveredEvent,
  type OutboxHandler
} from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./support/dx1-db.ts";

/**
 * WP-DX1a K7/K8: LEVERING fra utboksen mot EKTE Postgres 16 med runtime-rollen (RLS gjelder). Bevisene (K8):
 *  (a) leveringshorisonten: en transaksjon som tok lavere seq men committer SIST taper aldri en rad (den klassiske ren-seq-markør-feilen), og rekkefølgen er (tx_id, seq), ikke seq;
 *  (b) krasj midt i handleren: ingen markørflytt og ingen delvis virkning, replay gir samme rekkefølge;
 *  (c) to samtidige konsumenter med samme id kjører aldri parallelt (rad-lås, `busy`);
 *  (d) tenant-isolasjon A/B; (e) gift: blokkert + eksplisitt, auditert skip (ingen auto-hopp); (f) `limit`-grenser og tom kø; (g) 10 000 rader gir komplett, deterministisk levering.
 * Hver test bruker sin EGEN tenant (en egen kø og egne markører), så testene er uavhengige av rekkefølgen. Hemmelighetsformede verdier bygges sammensatt ved kjøring.
 */
const NOW = new Date("2026-12-01T10:00:05.000Z");
const clock = (): Date => NOW;

let db: Dx1Db;
let tenantCounter = 0;

beforeAll(async () => {
  db = await startDx1Db("dx1c");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

interface T {
  tenant: string;
  person: string;
}

/** Ny tenant (+ person) for én test. */
async function freshTenant(): Promise<T> {
  tenantCounter += 1;
  const t = { tenant: `dx1-c-t${tenantCounter}`, person: `dx1-c-p${tenantCounter}` };
  await seedDx1Tenants(db.adminPool, [{ tenant_id: t.tenant, person_id: t.person }]);
  return t;
}

let keyCounter = 0;
const hex = (len: number): string => Array.from({ length: len }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("").replace(/^0+$/, "1".repeat(len));
const TASK = { task_family: "tool_execution_read", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: "exec-1" }, risk_class: "A", completed_at: "2026-12-01T10:00:00.000Z" };

/** En gyldig TaskCompleted for tenanten; `patch` overstyrer. Ny event_id og dedupe_key hver gang. */
function taskEvent(t: T, patch: Record<string, unknown> = {}): Record<string, unknown> {
  keyCounter += 1;
  return {
    envelope_version: 2,
    event_id: randomUUID(),
    event_type: "TaskCompleted",
    payload_schema_version: "1.0.0",
    trace_id: hex(32),
    span_id: hex(16),
    tenant_id: t.tenant,
    actor_ref: `user:${t.person}`,
    source_system: "core.event-transport",
    occurred_at: "2026-12-01T10:00:00.000Z",
    payload: { ...TASK },
    dedupe_key: `dx1-c-key-${keyCounter}-${randomUUID().slice(0, 8)}`,
    trust_level: "internal",
    ...patch
  };
}

const councilEvent = (t: T, payload: Record<string, unknown>, patch: Record<string, unknown> = {}): Record<string, unknown> =>
  taskEvent(t, { event_type: "council_result", source_system: "core.model-gateway", actor_ref: "service:core.model-gateway", payload, ...patch });

/** Skriver en v2-hendelse og gir event_id. */
async function append(t: T, patch: Record<string, unknown> = {}): Promise<string> {
  const r = await appendEventV2(db.appPool, taskEvent(t, patch), { now: clock });
  if (r.status !== "inserted") throw new Error(`forventet inserted, fikk ${r.status}`);
  return r.event_id;
}

async function appendMany(t: T, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) ids.push(await append(t));
  return ids;
}

/** Skriver en v1-rad (slik produsentene skriver i dag: `EventWriter`). */
async function appendV1(t: T, patch: Record<string, unknown> = {}): Promise<string> {
  const event_id = randomUUID();
  keyCounter += 1;
  await new EventWriter(db.appPool).append({
    event_id,
    idempotency_key: `dx1-c-v1-${keyCounter}-${randomUUID().slice(0, 8)}`,
    occurred_at: "2026-12-01T10:00:00.000Z",
    source: "ai_council",
    type: "council_result",
    tenant_id: t.tenant,
    person_id: t.person,
    trust_level: "internal",
    payload: { council_id: `council-${keyCounter}` },
    ...patch
  } as never);
  return event_id;
}

function collect(): { seen: DeliveredEvent[]; handler: OutboxHandler } {
  const seen: DeliveredEvent[] = [];
  return {
    seen,
    handler: async (event) => {
      seen.push(event);
    }
  };
}

const idsOf = (events: readonly DeliveredEvent[]): string[] => events.map((e) => e.envelope.event_id);
const consume = (t: T, consumer: string, handler: OutboxHandler, options: { limit?: number; retryBlocked?: boolean } = {}): Promise<ConsumeResult> => consumeEvents(db.appPool, t.tenant, consumer, handler, options);

/** Leverer til køen er tom (`drained`) og gir alt som ble levert. */
async function drain(t: T, consumer: string, limit = 50): Promise<DeliveredEvent[]> {
  const { seen, handler } = collect();
  for (let i = 0; i < 1000; i += 1) {
    const r = await consume(t, consumer, handler, { limit });
    if (r.outcome === "drained") return seen;
    if (r.outcome === "blocked" || r.outcome === "busy") throw new Error(`uventet ${r.outcome}`);
  }
  throw new Error("drain: ingen ende");
}

const failure = async (p: Promise<unknown>): Promise<EventOutboxError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof EventOutboxError) return e;
    throw e;
  }
  throw new Error("forventet EventOutboxError, men kallet lyktes");
};

interface CursorRow {
  last_tx: string;
  last_seq: string;
  blocked_event_id: string | null;
  attempts: number;
  last_error_class: string | null;
  blocked_at: Date | null;
}

const adminCursor = async (t: T, consumer: string): Promise<CursorRow | undefined> =>
  (
    await db.adminPool.query(
      "SELECT last_tx::text AS last_tx, last_seq::text AS last_seq, blocked_event_id::text AS blocked_event_id, attempts, last_error_class, blocked_at FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = $2",
      [t.tenant, consumer]
    )
  ).rows[0] as CursorRow | undefined;

const stored = async (eventId: string): Promise<{ tx_id: string; seq: string }> =>
  (await db.adminPool.query("SELECT tx_id::text AS tx_id, seq::text AS seq FROM events WHERE event_id = $1", [eventId])).rows[0] as { tx_id: string; seq: string };

interface AuditRow {
  type: string;
  reason: string | null;
  person_id: string;
  payload: Record<string, unknown>;
  task_id: string | null;
  trace_id: string | null;
  decision: string | null;
}

const audits = async (t: T, type: string): Promise<AuditRow[]> =>
  (await db.adminPool.query("SELECT type, reason, person_id, payload, task_id, trace_id, decision FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [t.tenant, type])).rows as AuditRow[];

function deferred<V = void>(): { promise: Promise<V>; resolve: (v: V) => void } {
  let resolve!: (v: V) => void;
  const promise = new Promise<V>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Faller (i stedet for å henge) hvis et kall ikke er ferdig innen fristen. */
async function within<V>(ms: number, p: Promise<V>, what: string): Promise<V> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`tidsavbrudd: ${what} (> ${ms} ms)`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** En åpen tenant-transaksjon på egen tilkobling (til K8 a: en skriver som committer sist). */
async function openTx(t: T): Promise<pg.Client> {
  const c = await db.connect("app");
  await c.query("BEGIN");
  await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t.tenant]);
  return c;
}

const secretValue = (): string => ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

describe("consumeEvents: levering i (tx_id, seq)-rekkefølge, markør flyttet i samme transaksjon som handleren", () => {
  it("tom kø: drained uten levering; markøren opprettes på 0/0 (readConsumerCursor er null før første kall)", async () => {
    const t = await freshTenant();
    expect(await readConsumerCursor(db.appPool, t.tenant, "alpha")).toBeNull();
    const { seen, handler } = collect();
    const r = await consume(t, "alpha", handler);
    expect(r).toEqual({ outcome: "drained", delivered: 0, position: { tx_id: "0", seq: "0" }, blocked: null });
    expect(seen).toEqual([]);
    const cursor = await readConsumerCursor(db.appPool, t.tenant, "alpha");
    expect(cursor).toMatchObject({ tenant_id: t.tenant, consumer_id: "alpha", position: { tx_id: "0", seq: "0" }, blocked: null });
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: "0", last_seq: "0", blocked_event_id: null, attempts: 0 });
    // samme igjen: idempotent
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 0 });
  });

  it("leverer v2-hendelser i skrivingsrekkefølge; konvolutten er nøyaktig den skrevne, posisjonen er radens (tx_id, seq), og markøren står på siste leverte", async () => {
    const t = await freshTenant();
    const inputs = [taskEvent(t, { task_id: "task-1", session_id: "sess-1", memory_space_id: "personal" }), taskEvent(t), taskEvent(t, { parent_span_id: hex(16) })];
    for (const input of inputs) expect((await appendEventV2(db.appPool, input, { now: clock })).status).toBe("inserted");
    const { seen, handler } = collect();
    const r = await consume(t, "alpha", handler);
    expect(r.outcome).toBe("drained");
    expect(r.delivered).toBe(3);
    expect(idsOf(seen)).toEqual(inputs.map((i) => i["event_id"]));
    for (const [i, input] of inputs.entries()) {
      const parsed = parseEventEnvelopeV2({ ...input, observed_at: NOW.toISOString() });
      expect(parsed.ok).toBe(true);
      expect(seen[i]?.envelope).toEqual((parsed as { ok: true; envelope: EventEnvelopeV2 }).envelope);
      expect(seen[i]?.stored_envelope_version).toBe(2);
      expect(seen[i]?.position).toEqual(await stored(input["event_id"] as string));
    }
    const last = await stored(inputs[2]?.["event_id"] as string);
    expect(r.position).toEqual(last);
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: last.tx_id, last_seq: last.seq, blocked_event_id: null, attempts: 0, last_error_class: null });
    // posisjonene vokser strengt i (tx_id, seq)
    const keys = seen.map((e) => [BigInt(e.position.tx_id), BigInt(e.position.seq)] as const);
    for (let i = 1; i < keys.length; i += 1) expect(keys[i]![0] > keys[i - 1]![0] || (keys[i]![0] === keys[i - 1]![0] && keys[i]![1] > keys[i - 1]![1])).toBe(true);
    // ny kjøring: ingenting nytt (markøren er flyttet), og en NY hendelse leveres alene
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 0 });
    const next = await append(t);
    const again = collect();
    expect(await consume(t, "alpha", again.handler)).toMatchObject({ outcome: "drained", delivered: 1 });
    expect(idsOf(again.seen)).toEqual([next]);
  });

  it("handleren får klienten i samme tenant-transaksjon som markørflyttingen: tenant-konteksten er satt og RLS gjelder (kun egen tenant er synlig)", async () => {
    const t = await freshTenant();
    const other = await freshTenant();
    await appendMany(t, 2);
    await appendMany(other, 3);
    const probes: Array<{ tenant: string | null; events: number; cursor_rows: number }> = [];
    const handler: OutboxHandler = async (_event, { client }) => {
      const r = await client.query("SELECT current_setting('jarvis.tenant_id', true) AS tenant, (SELECT count(*)::int FROM events) AS events, (SELECT count(*)::int FROM event_consumer_cursors) AS cursor_rows");
      probes.push(r.rows[0] as { tenant: string | null; events: number; cursor_rows: number });
    };
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 2 });
    expect(probes).toEqual([
      { tenant: t.tenant, events: 2, cursor_rows: 1 },
      { tenant: t.tenant, events: 2, cursor_rows: 1 }
    ]);
  });

  it("limit: stopper på grensen (`limit`), fortsetter der den slapp og avslutter med `drained`; ingenting leveres to ganger eller hoppes over", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 7);
    const { seen, handler } = collect();
    const first = await consume(t, "alpha", handler, { limit: 3 });
    expect(first).toMatchObject({ outcome: "limit", delivered: 3 });
    expect(idsOf(seen)).toEqual(ids.slice(0, 3));
    expect(first.position).toEqual(await stored(ids[2] as string));
    expect(await consume(t, "alpha", handler, { limit: 3 })).toMatchObject({ outcome: "limit", delivered: 3 });
    expect(await consume(t, "alpha", handler, { limit: 3 })).toMatchObject({ outcome: "drained", delivered: 1 });
    expect(idsOf(seen)).toEqual(ids);
    expect(await consume(t, "alpha", handler, { limit: 3 })).toMatchObject({ outcome: "drained", delivered: 0 });
  });

  it("limit = akkurat antallet: `limit` (kø tømt, men vi vet det ikke); limit 1 leverer én om gangen", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 2);
    const { seen, handler } = collect();
    expect(await consume(t, "alpha", handler, { limit: 2 })).toMatchObject({ outcome: "limit", delivered: 2 });
    expect(await consume(t, "alpha", handler, { limit: 1 })).toMatchObject({ outcome: "drained", delivered: 0 });
    const t2 = await freshTenant();
    const ids2 = await appendMany(t2, 3);
    const one = collect();
    for (let i = 0; i < 3; i += 1) expect(await consume(t2, "alpha", one.handler, { limit: 1 })).toMatchObject({ outcome: "limit", delivered: 1 });
    expect(idsOf(one.seen)).toEqual(ids2);
    expect(idsOf(seen)).toEqual(ids);
  });

  it("limit og argumenter valideres LUKKET (invalid_argument, DB_DATA.CONSTRAINT_VIOLATION) før noe leses eller skrives; standard er 100, tak 1000", async () => {
    expect(OUTBOX_DEFAULT_LIMIT).toBe(100);
    expect(OUTBOX_MAX_LIMIT).toBe(1000);
    const t = await freshTenant();
    await appendMany(t, 2);
    const { seen, handler } = collect();
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1001, 10_000, "5" as unknown as number, null as unknown as number]) {
      const e = await failure(consume(t, "alpha", handler, { limit }));
      expect(e, String(limit)).toMatchObject({ reason: "invalid_argument", code: "DB_DATA.CONSTRAINT_VIOLATION" });
    }
    for (const consumer of ["", "Alpha", "a b", "a--b", "-a", "a-", "1a", "a".repeat(65), "æ", "a;drop", "a\n", 5 as unknown as string, undefined as unknown as string]) {
      expect((await failure(consumeEvents(db.appPool, t.tenant, consumer, handler))).reason, JSON.stringify(consumer)).toBe("invalid_argument");
    }
    for (const tenant of ["", "has space", "a".repeat(129), "x;y", 5 as unknown as string, undefined as unknown as string]) {
      expect((await failure(consumeEvents(db.appPool, tenant, "alpha", handler))).reason, JSON.stringify(tenant)).toBe("invalid_argument");
    }
    expect((await failure(consumeEvents(db.appPool, t.tenant, "alpha", "ikke en funksjon" as unknown as OutboxHandler))).reason).toBe("invalid_argument");
    expect((await failure(consumeEvents(db.appPool, t.tenant, "alpha", handler, { retryBlocked: "ja" as unknown as boolean }))).reason).toBe("invalid_argument");
    expect(seen).toEqual([]);
    expect(await adminCursor(t, "alpha")).toBeUndefined(); // ugyldige argumenter oppretter ingen markør
    // grensene er gyldige
    expect(await consume(t, "alpha", handler, { limit: 1 })).toMatchObject({ delivered: 1 });
    expect((await consume(t, "alpha", handler, { limit: OUTBOX_MAX_LIMIT })).delivered).toBe(1);
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 0 }); // standard
    // 64 tegn er lov (databasen har samme grense)
    expect(await consumeEvents(db.appPool, t.tenant, `a${"b".repeat(63)}`, handler)).toMatchObject({ delivered: 2 });
    expect(await consumeEvents(db.appPool, t.tenant, "a.b_c-d9", handler)).toMatchObject({ delivered: 2 });
  });

  it("alle feilkoder utboksen kan gi (også for levering) er registrerte DX0-koder", () => {
    const registered = new Set(ERROR_CODE_DEFS.map((d) => d.code as string));
    for (const [reason, code] of Object.entries(EVENT_OUTBOX_ERROR_CODES)) expect(registered.has(code), `${reason} -> ${code}`).toBe(true);
    expect(EVENT_OUTBOX_ERROR_CODES.xid_horizon_regression).toBe("DB_DATA.CORRUPT_DATA");
    expect(EVENT_OUTBOX_ERROR_CODES.no_blocked_event).toBe("DB_DATA.STALE_DATA");
    expect(EVENT_OUTBOX_ERROR_CODES.blocked_event_not_next).toBe("DB_DATA.STALE_DATA");
    expect(EVENT_OUTBOX_ERROR_CODES.actor_tenant_mismatch).toBe("SECURITY.CROSS_TENANT_ESCAPE");
  });

  it("v1-rader leveres også, i v2-visning via upgradeEventEnvelope (syntetisk, deterministisk sporing; stored_envelope_version 1), blandet med v2 i skrivingsrekkefølge", async () => {
    const t = await freshTenant();
    const a = await appendV1(t);
    const b = await append(t);
    const c = await appendV1(t, { person_id: undefined, payload: { council_id: "uten-person", nested: { ok: true } } });
    const d = await append(t);
    const delivered = await drain(t, "alpha");
    expect(idsOf(delivered)).toEqual([a, b, c, d]);
    expect(delivered.map((e) => e.stored_envelope_version)).toEqual([1, 2, 1, 2]);
    for (const e of [delivered[0], delivered[2]] as DeliveredEvent[]) {
      const row = (
        await db.adminPool.query(
          `SELECT event_id::text AS event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
                  to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at FROM events WHERE event_id = $1`,
          [e.envelope.event_id]
        )
      ).rows[0] as Record<string, unknown>;
      const v1 = { event_id: row["event_id"], idempotency_key: row["idempotency_key"], occurred_at: row["occurred_at"], source: row["source"], type: row["type"], tenant_id: row["tenant_id"], ...(row["person_id"] !== null ? { person_id: row["person_id"] } : {}), trust_level: row["trust_level"], payload: row["payload"] };
      const upgraded = upgradeEventEnvelope(v1, { recorded_at: row["recorded_at"] as string });
      expect(upgraded.ok).toBe(true);
      expect(e.envelope).toEqual((upgraded as { ok: true; envelope: EventEnvelopeV2 }).envelope);
      expect(e.envelope).toMatchObject({ ...syntheticTraceForV1(e.envelope.event_id), source_system: "core.model-gateway", dedupe_key: row["idempotency_key"] });
    }
    expect(delivered[0]?.envelope.actor_ref).toBe(`user:${t.person}`);
    expect(delivered[2]?.envelope.actor_ref).toBe("service:core.model-gateway");
  });

  it("payload_ref-hendelser leveres uten innebygd nyttelast (konvolutten har ref, ikke payload)", async () => {
    const t = await freshTenant();
    const input = taskEvent(t, { payload_ref: { kind: "artifact", id: "art-1" } });
    delete input["payload"];
    expect((await appendEventV2(db.appPool, input, { now: clock })).status).toBe("inserted");
    const [e] = await drain(t, "alpha");
    expect(e?.envelope.payload).toBeUndefined();
    expect(e?.envelope.payload_ref).toEqual({ kind: "artifact", id: "art-1" });
    expect(e?.envelope.event_id).toBe(input["event_id"]);
  });

  it("rundtur-batteri: ulike nyttelastformer (Unicode, tall, tomme nøkler, dyp nesting, store tekster) leveres uendret og uten falskt digest-avvik", async () => {
    const t = await freshTenant();
    const nest = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: 1 };
      for (let i = 1; i < depth; i += 1) node = { n: node };
      return node;
    };
    const shapes: Array<Record<string, unknown>> = [
      {},
      { a: 1, b: [1, 2, { c: null }], d: true, e: false },
      { "": "tom nøkkel", " ": "mellomrom" },
      { u: `æøå ÅØÆ 日本語 ${String.fromCodePoint(0x1f600)} ${String.fromCodePoint(0x10000)}` },
      // (-0 er bevisst utelatt: JSON har ingen negativ null, så den leses som 0 uansett lagring.)
      { n: [0.1, 1e21, 1e-7, 123456789012345680000, 5e-324, 1.7976931348623157e308, -1.5, 0, 9007199254740991] },
      { deep: nest(40) },
      { big: "x".repeat(5000) },
      { quote: 'a"b', back: "c\\d", ctl: "line\nbreak\ttab" },
      { arr: Array.from({ length: 200 }, (_, i) => ({ i })) },
      { order_b: 1, order_a: 2, order_c: { z: 1, y: 2 } }
    ];
    const ids: string[] = [];
    const payloads: Array<Record<string, unknown>> = [];
    for (const payload of shapes) {
      const input = councilEvent(t, payload);
      const r = await appendEventV2(db.appPool, input, { now: clock });
      expect(r.status).toBe("inserted");
      ids.push(r.event_id);
      payloads.push(payload);
    }
    const delivered = await drain(t, "alpha");
    expect(idsOf(delivered)).toEqual(ids);
    for (const [i, e] of delivered.entries()) {
      expect(e.envelope.payload, `form ${i}`).toEqual(payloads[i]);
      expect(eventContentDigest(e.envelope), `form ${i}`).toBe((await db.adminPool.query("SELECT content_digest FROM events WHERE event_id = $1", [e.envelope.event_id])).rows[0]?.content_digest);
    }
    expect(await adminCursor(t, "alpha")).toMatchObject({ blocked_event_id: null });
  });

  it("uavhengige konsumenter (ulik id) får hver sin komplette strøm og markør; en tredje starter fra begynnelsen", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 4);
    expect(idsOf(await drain(t, "alpha"))).toEqual(ids);
    expect(idsOf(await drain(t, "beta"))).toEqual(ids);
    const more = await append(t);
    expect(idsOf(await drain(t, "alpha"))).toEqual([more]);
    expect(idsOf(await drain(t, "gamma"))).toEqual([...ids, more]);
    expect(idsOf(await drain(t, "beta"))).toEqual([more]);
  });
});

describe("K8 (a): leveringshorisonten taper aldri en rad (den klassiske ren-seq-markør-feilen)", () => {
  it("tx A tar LAVERE seq men committer SIST, tx B committer først: B holdes tilbake (forsinket, ikke tapt) til A er ferdig; så leveres begge, A først, og A-raden går aldri tapt", async () => {
    const t = await freshTenant();
    const a = await openTx(t);
    try {
      const inputA = taskEvent(t);
      const ra = await appendEventV2(a, inputA, { now: clock }); // A tar det lave seq-nummeret og holder transaksjonen åpen
      const inputB = taskEvent(t);
      const rb = await appendEventV2(db.appPool, inputB, { now: clock }); // B tar et høyere seq og committer FØRST
      expect(ra.status === "inserted" && rb.status === "inserted").toBe(true);
      expect(BigInt((ra as { seq: string }).seq) < BigInt((rb as { seq: string }).seq)).toBe(true);
      // en konsument som kikker NÅ ser ikke B: den ligger over horisonten (A er fortsatt åpen)
      const early = collect();
      expect(await consume(t, "alpha", early.handler)).toMatchObject({ outcome: "drained", delivered: 0 });
      expect(early.seen).toEqual([]);
      expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: "0", last_seq: "0" }); // markøren sto stille
      await a.query("COMMIT");
      // nå er begge under horisonten: A (lavere tx_id) først, så B. A-raden er ikke tapt.
      const later = collect();
      expect(await consume(t, "alpha", later.handler)).toMatchObject({ outcome: "drained", delivered: 2 });
      expect(idsOf(later.seen)).toEqual([inputA["event_id"], inputB["event_id"]]);
    } finally {
      await a.end();
    }
  });

  it("tx A ruller tilbake: B leveres etter rollbacken (hullet i seq er harmløst), og A-raden finnes aldri", async () => {
    const t = await freshTenant();
    const a = await openTx(t);
    try {
      const inputA = taskEvent(t);
      expect((await appendEventV2(a, inputA, { now: clock })).status).toBe("inserted");
      const inputB = taskEvent(t);
      expect((await appendEventV2(db.appPool, inputB, { now: clock })).status).toBe("inserted");
      const early = collect();
      expect(await consume(t, "alpha", early.handler)).toMatchObject({ delivered: 0 });
      await a.query("ROLLBACK");
      const later = collect();
      expect(await consume(t, "alpha", later.handler)).toMatchObject({ outcome: "drained", delivered: 1 });
      expect(idsOf(later.seen)).toEqual([inputB["event_id"]]);
    } finally {
      await a.end();
    }
  });

  it("rekkefølgen er (tx_id, seq), ikke seq: en transaksjon som skriver før OG etter en annen leveres samlet, i transaksjonenes rekkefølge", async () => {
    const t = await freshTenant();
    const x = await openTx(t);
    const y = await openTx(t);
    try {
      const x1 = taskEvent(t);
      const yEvent = taskEvent(t);
      const x2 = taskEvent(t);
      const r1 = await appendEventV2(x, x1, { now: clock }); // X får lavest xid og seq 1
      const r2 = await appendEventV2(y, yEvent, { now: clock }); // Y får høyere xid og seq 2
      const r3 = await appendEventV2(x, x2, { now: clock }); // X skriver igjen: seq 3, men X sin (lavere) tx_id
      const seqs = [r1, r2, r3].map((r) => BigInt((r as { seq: string }).seq));
      expect(seqs[0]! < seqs[1]! && seqs[1]! < seqs[2]!).toBe(true); // seq-rekkefølge: x1, y, x2
      await y.query("COMMIT");
      await x.query("COMMIT");
      const delivered = await drain(t, "alpha");
      // (tx_id, seq)-rekkefølge: begge av X før Y (X har lavest tx_id)
      expect(idsOf(delivered)).toEqual([x1["event_id"], x2["event_id"], yEvent["event_id"]]);
      expect(BigInt(delivered[0]!.position.tx_id)).toBe(BigInt(delivered[1]!.position.tx_id));
      expect(BigInt(delivered[2]!.position.tx_id) > BigInt(delivered[1]!.position.tx_id)).toBe(true);
    } finally {
      await x.end();
      await y.end();
    }
  });

  it("en langvarig åpen transaksjon forsinker levering gjentatte ganger, men taper ingenting; alt kommer når den er ferdig", async () => {
    const t = await freshTenant();
    const slow = await openTx(t);
    try {
      const slowEvent = taskEvent(t);
      await appendEventV2(slow, slowEvent, { now: clock });
      const later = await appendMany(t, 3);
      const { seen, handler } = collect();
      for (let i = 0; i < 3; i += 1) expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 0 });
      const more = await append(t); // nye hendelser mens den åpne transaksjonen henger
      await slow.query("COMMIT");
      expect((await consume(t, "alpha", handler)).delivered).toBe(5);
      expect(idsOf(seen)).toEqual([slowEvent["event_id"], ...later, more]);
    } finally {
      await slow.end();
    }
  });

  it("en transaksjon som åpnes ETTER at markøren er flyttet kan aldri gi en rad bak markøren (horisonten er monoton)", async () => {
    const t = await freshTenant();
    const first = await appendMany(t, 2);
    const { seen, handler } = collect();
    await consume(t, "alpha", handler);
    const open = await openTx(t);
    try {
      const lateInput = taskEvent(t);
      await appendEventV2(open, lateInput, { now: clock });
      const ids = await appendMany(t, 2);
      await open.query("COMMIT");
      await consume(t, "alpha", handler);
      expect(idsOf(seen)).toEqual([...first, lateInput["event_id"], ...ids]);
    } finally {
      await open.end();
    }
  });
});

describe("K8 (b): krasj og atomisitet (handler og markørflytt er ÉN transaksjon)", () => {
  const dbConfig = (): { host: string; port: number; database: string; user: string; password: string } => ({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "jarvis_dx1", password: "pw2" });

  it("krasj midt i handleren (backend drept): ingen markørflytt og ingen delvis virkning; replay gir samme rekkefølge", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 4);
    const victim = createPool(dbConfig());
    const effect = async (client: pg.ClientBase, eventId: string): Promise<void> => {
      await client.query("INSERT INTO audit_events (tenant_id, person_id, type, payload) VALUES ($1, 'system', 'dx1.test_effect', $2::jsonb)", [t.tenant, JSON.stringify({ event_id: eventId })]);
    };
    let killedAt = "";
    const handler: OutboxHandler = async (event, { client }) => {
      await effect(client, event.envelope.event_id);
      if (event.envelope.event_id === ids[1]) {
        killedAt = event.envelope.event_id;
        const pid = ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid;
        await db.adminPool.query("SELECT pg_terminate_backend($1)", [pid]);
        await client.query("SELECT 1"); // kaster: tilkoblingen er borte
      }
    };
    try {
      await expect(consumeEvents(victim, t.tenant, "alpha", handler)).rejects.toThrow();
    } finally {
      await victim.end();
    }
    expect(killedAt).toBe(ids[1]);
    // hendelse 1 (levert og committet) står; hendelse 2 (krasjet) har verken markørflytt eller virkning
    const firstPosition = await stored(ids[0] as string);
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: firstPosition.tx_id, last_seq: firstPosition.seq, blocked_event_id: null, attempts: 0 });
    const effects = (await audits(t, "dx1.test_effect")).map((a) => a.payload["event_id"]);
    expect(effects).toEqual([ids[0]]);
    // replay: neste kjøring leverer krasjhendelsen først og resten i samme rekkefølge
    const replay = collect();
    expect(await consume(t, "alpha", replay.handler)).toMatchObject({ outcome: "drained", delivered: 3 });
    expect(idsOf(replay.seen)).toEqual(ids.slice(1));
  });

  it("handlerens egen skriving committer SAMMEN med markøren når den lykkes, og ruller tilbake (savepoint) når handleren feiler etter å ha skrevet: markøren står og hendelsen blokkeres", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 3);
    let failOn: string | null = ids[1] as string;
    const handler: OutboxHandler = async (event, { client }) => {
      await client.query("INSERT INTO audit_events (tenant_id, person_id, type, payload) VALUES ($1, 'system', 'dx1.test_effect', $2::jsonb)", [t.tenant, JSON.stringify({ event_id: event.envelope.event_id })]);
      if (event.envelope.event_id === failOn) throw new Error("etter skriving");
    };
    const r = await consume(t, "alpha", handler);
    expect(r).toMatchObject({ outcome: "blocked", delivered: 1, blocked: { event_id: ids[1], attempts: 1 } });
    expect((await audits(t, "dx1.test_effect")).map((a) => a.payload["event_id"])).toEqual([ids[0]]); // hendelse 2 sin skriving er rullet tilbake
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_seq: (await stored(ids[0] as string)).seq, blocked_event_id: ids[1], attempts: 1 });
    failOn = null; // «feilen er rettet»: nytt forsøk lykkes, og skrivingen committer sammen med markøren
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 2, blocked: null });
    expect((await audits(t, "dx1.test_effect")).map((a) => a.payload["event_id"])).toEqual(ids);
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_seq: (await stored(ids[2] as string)).seq, blocked_event_id: null, attempts: 0, last_error_class: null });
  });

  it("en handler som svelger en SQL-feil og returnerer normalt (transaksjonen er avbrutt) blokkeres med pg_25P02: markøren flyttes ikke, og ingenting committes", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 2);
    const handler: OutboxHandler = async (_event, { client }) => {
      await client.query("INSERT INTO audit_events (tenant_id, person_id, type) VALUES ($1, 'system', 'dx1.test_effect')", [t.tenant]);
      try {
        await client.query("SELECT 1/0");
      } catch {
        // svelget: transaksjonen er nå avbrutt
      }
    };
    const r = await consume(t, "alpha", handler);
    expect(r).toMatchObject({ outcome: "blocked", delivered: 0, blocked: { event_id: ids[0], attempts: 1, error_class: "pg_25P02" } });
    expect(await audits(t, "dx1.test_effect")).toEqual([]);
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: "0", last_seq: "0", blocked_event_id: ids[0] });
  });

  it("en handler som selv committer transaksjonen gir en FEIL (markøren flyttes aldri utenfor transaksjonen), og poolen er fortsatt brukbar", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 2);
    const bad: OutboxHandler = async (_event, { client }) => {
      await client.query("COMMIT");
    };
    await expect(consume(t, "alpha", bad)).rejects.toThrow();
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: "0", last_seq: "0", blocked_event_id: null });
    const { seen, handler } = collect();
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 2 });
    expect(idsOf(seen)).toEqual(ids);
  });
});

describe("K8 (c): to samtidige konsumenter med samme id kjører aldri parallelt", () => {
  it("den andre får `busy` UMIDDELBART (rad-lås med SKIP LOCKED, ingen venting) og handleren kalles aldri; en ANNEN konsument-id er uavhengig og kjører samtidig", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 3);
    const entered = deferred();
    const gate = deferred();
    let inFlight = 0;
    const first = consume(
      t,
      "alpha",
      async () => {
        inFlight += 1;
        entered.resolve();
        await gate.promise;
        inFlight -= 1;
      },
      { limit: 1 }
    );
    await within(10_000, entered.promise, "første handler startet");
    const secondCalls: string[] = [];
    const second = await within(5000, consume(t, "alpha", async (e) => void secondCalls.push(e.envelope.event_id)), "den andre konsumenten (skal ikke vente)");
    expect(second).toEqual({ outcome: "busy", delivered: 0, position: null, blocked: null });
    expect(secondCalls).toEqual([]);
    expect(inFlight).toBe(1);
    // en annen id er uavhengig: leverer alt mens alpha holder låsen
    const beta = await within(10_000, drain(t, "beta"), "beta");
    expect(idsOf(beta)).toEqual(ids);
    expect(inFlight).toBe(1);
    // skip venter heller ikke på en konsument som kjører: `busy` umiddelbart
    const busySkip = await within(5000, skipBlockedEvent(db.appPool, t.tenant, "alpha", { event_id: ids[0] as string, reason: "konsumenten kjører", actor: { tenant_id: t.tenant, person_id: "operator-1" } }), "skipBlockedEvent mot en kjørende konsument");
    expect(busySkip).toEqual({ status: "busy" });
    gate.resolve();
    expect(await first).toMatchObject({ outcome: "limit", delivered: 1 });
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_seq: (await stored(ids[0] as string)).seq });
  });

  it("6 samtidige løkker med samme id over 60 hendelser: aldri to handlere samtidig, og hver hendelse nøyaktig én gang i rekkefølge", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 60);
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    let busy = 0;
    const handler: OutboxHandler = async (event) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(5);
      order.push(event.envelope.event_id);
      inFlight -= 1;
    };
    const runner = async (): Promise<void> => {
      for (let i = 0; i < 2000; i += 1) {
        const r = await consume(t, "alpha", handler, { limit: 7 });
        if (r.outcome === "drained") return;
        if (r.outcome === "busy") {
          busy += 1;
          await sleep(2);
        }
      }
      throw new Error("løkka ble aldri ferdig");
    };
    await within(120_000, Promise.all(Array.from({ length: 6 }, runner)), "samtidige løkker");
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(ids);
    expect(busy).toBeGreaterThan(0); // konkurransen var reell
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_seq: (await stored(ids[59] as string)).seq });
  });

  it("markøren er enkel å lese for en observatør uten å vente på låsen (readConsumerCursor blokkerer ikke mens en handler kjører)", async () => {
    const t = await freshTenant();
    await appendMany(t, 2);
    const entered = deferred();
    const gate = deferred();
    const running = consume(
      t,
      "alpha",
      async () => {
        entered.resolve();
        await gate.promise;
      },
      { limit: 1 }
    );
    await within(10_000, entered.promise, "handler startet");
    const cursor = await within(5000, readConsumerCursor(db.appPool, t.tenant, "alpha"), "readConsumerCursor");
    expect(cursor).toMatchObject({ position: { tx_id: "0", seq: "0" }, blocked: null }); // ikke committet ennå
    gate.resolve();
    await running;
  });
});

describe("K8 (d): tenant-isolasjon A/B", () => {
  it("hver tenant leverer kun egne hendelser; markører er per (tenant, konsument) og kan ikke leses på tvers", async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const idsA = await appendMany(a, 3);
    const idsB = await appendMany(b, 2);
    expect(idsOf(await drain(a, "alpha"))).toEqual(idsA);
    expect(idsOf(await drain(b, "alpha"))).toEqual(idsB); // samme konsument-id, annen tenant: egen markør
    const cursorA = await readConsumerCursor(db.appPool, a.tenant, "alpha");
    const cursorB = await readConsumerCursor(db.appPool, b.tenant, "alpha");
    expect(cursorA?.position).toEqual(await stored(idsA[2] as string));
    expect(cursorB?.position).toEqual(await stored(idsB[1] as string));
    // RLS: i B sin transaksjon er A sine markører usynlige (og omvendt), selv uten WHERE
    const seenFromB = await withTenantTransaction(db.appPool, b.tenant, async (c) => (await c.query("SELECT tenant_id FROM event_consumer_cursors")).rows.map((r) => (r as { tenant_id: string }).tenant_id));
    expect(seenFromB).toEqual([b.tenant]);
    const seenFromA = await withTenantTransaction(db.appPool, a.tenant, async (c) => (await c.query("SELECT tenant_id FROM event_consumer_cursors")).rows.map((r) => (r as { tenant_id: string }).tenant_id));
    expect(seenFromA).toEqual([a.tenant]);
    // en skriving til en annen tenants markør avvises av RLS (WITH CHECK)
    await expect(withTenantTransaction(db.appPool, b.tenant, (c) => c.query("INSERT INTO event_consumer_cursors (tenant_id, consumer_id) VALUES ($1, 'sneak')", [a.tenant]))).rejects.toThrow();
    // tilbakestilling: en UPDATE fra B treffer ikke A sin markør
    const updated = await withTenantTransaction(db.appPool, b.tenant, (c) => c.query("UPDATE event_consumer_cursors SET last_seq = 0 WHERE tenant_id = $1", [a.tenant]));
    expect(updated.rowCount).toBe(0);
    expect(await readConsumerCursor(db.appPool, a.tenant, "alpha")).toEqual(cursorA);
    expect(await readConsumerCursor(db.appPool, b.tenant, "nope")).toBeNull();
  });

  it("en ny hendelse i B leveres ikke til A, og A sin konsument ser aldri B sin hendelse selv om den ligger bak i tx_id/seq", async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const idA1 = await append(a);
    await append(b);
    const idA2 = await append(a);
    expect(idsOf(await drain(a, "alpha"))).toEqual([idA1, idA2]);
  });

  it("en ukjent tenant gir invalid_argument (markøren har fremmednøkkel til tenants), og ingenting opprettes", async () => {
    const { handler } = collect();
    const e = await failure(consumeEvents(db.appPool, "dx1-c-finnes-ikke", "alpha", handler));
    expect(e).toMatchObject({ reason: "invalid_argument", code: "DB_DATA.CONSTRAINT_VIOLATION" });
    expect((await db.adminPool.query("SELECT count(*)::int AS n FROM event_consumer_cursors WHERE tenant_id = 'dx1-c-finnes-ikke'")).rows[0]).toEqual({ n: 0 });
  });
});

describe("K8 (e): gift: blokkert, aldri auto-hopp; eneste vei forbi er en eksplisitt, auditert skipBlockedEvent", () => {
  const actorOf = (t: T, person = "operator-1"): { tenant_id: string; person_id: string } => ({ tenant_id: t.tenant, person_id: person });

  it("handleren feiler på hendelse 3: to leveres, markøren står, blokkert med forsøk 1 og feilklasse; audit `event.consumer_blocked` NØYAKTIG én gang selv ved gjentatte forsøk", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 5);
    const poison = ids[2] as string;
    const seen: string[] = [];
    let calls = 0;
    const failing: OutboxHandler = async (e) => {
      calls += 1;
      if (e.envelope.event_id === poison) throw new Error("boom");
      seen.push(e.envelope.event_id);
    };
    const r1 = await consume(t, "alpha", failing);
    expect(r1).toMatchObject({ outcome: "blocked", delivered: 2, position: await stored(ids[1] as string), blocked: { event_id: poison, attempts: 1, error_class: "Error" } });
    expect(seen).toEqual(ids.slice(0, 2));
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_seq: (await stored(ids[1] as string)).seq, blocked_event_id: poison, attempts: 1, last_error_class: "Error" });
    // nytt forsøk (standard: retryBlocked): samme hendelse feiler igjen, forsøk 2, ingenting etter den leveres
    const r2 = await consume(t, "alpha", failing);
    expect(r2).toMatchObject({ outcome: "blocked", delivered: 0, blocked: { event_id: poison, attempts: 2 } });
    expect(r2.blocked?.blocked_at).toBe(r1.blocked?.blocked_at); // blokkert-tidspunktet er første gang
    expect(seen).toEqual(ids.slice(0, 2)); // aldri forbi giften
    expect(await consume(t, "alpha", failing)).toMatchObject({ blocked: { attempts: 3 } });
    const blockedAudits = await audits(t, "event.consumer_blocked");
    expect(blockedAudits).toHaveLength(1);
    expect(blockedAudits[0]).toMatchObject({ person_id: "system", reason: "Error", decision: null });
    expect(blockedAudits[0]?.payload).toMatchObject({ consumer_id: "alpha", event_id: poison, event_type: "TaskCompleted", attempts: 1, error_class: "Error", position: await stored(poison) });
    expect(calls).toBe(5); // to vellykkede, så ett forsøk på giften per kall (tre kall)
  });

  it("retryBlocked: false rapporterer blokkeringen UTEN å kalle handleren (planleggeren kan selv styre nedtrapping); standard prøver hendelsen på nytt", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 2);
    const boom: OutboxHandler = async () => {
      throw new Error("x");
    };
    expect(await consume(t, "alpha", boom)).toMatchObject({ outcome: "blocked", blocked: { event_id: ids[0], attempts: 1 } });
    let called = 0;
    const counting: OutboxHandler = async () => {
      called += 1;
    };
    const r = await consume(t, "alpha", counting, { retryBlocked: false });
    expect(r).toMatchObject({ outcome: "blocked", delivered: 0, blocked: { event_id: ids[0], attempts: 1 } });
    expect(called).toBe(0);
    expect(await adminCursor(t, "alpha")).toMatchObject({ attempts: 1 }); // ikke et nytt forsøk
  });

  it("rettet feil: nytt forsøk lykkes, blokkeringen ryddes (markøren fri, forsøk 0) og `event.consumer_recovered` auditeres med antall forsøk", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 3);
    let broken = true;
    const handler: OutboxHandler = async (e) => {
      if (broken && e.envelope.event_id === ids[1]) throw new Error("midlertidig");
    };
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "blocked", delivered: 1 });
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "blocked", blocked: { attempts: 2 } });
    broken = false;
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 2, blocked: null });
    expect(await adminCursor(t, "alpha")).toMatchObject({ blocked_event_id: null, attempts: 0, last_error_class: null, blocked_at: null, last_seq: (await stored(ids[2] as string)).seq });
    const recovered = await audits(t, "event.consumer_recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.payload).toMatchObject({ consumer_id: "alpha", event_id: ids[1], attempts: 2 });
    expect(await audits(t, "event.consumer_blocked")).toHaveLength(1);
    expect(await audits(t, "event.consumer_skipped")).toHaveLength(0);
  });

  it("skipBlockedEvent er eneste vei forbi: feil event_id, ikke-blokkert markør, hemmelighet i begrunnelsen, ugyldig begrunnelse og fremmed aktør-tenant avvises; riktig skip flytter markøren og auditerer", async () => {
    const t = await freshTenant();
    const other = await freshTenant();
    const ids = await appendMany(t, 5);
    const poison = ids[2] as string;
    const seen: string[] = [];
    const handler: OutboxHandler = async (e) => {
      if (e.envelope.event_id === poison) throw new Error("poison");
      seen.push(e.envelope.event_id);
    };
    await consume(t, "alpha", handler);
    const input = { event_id: poison, reason: "feilformet nyttelast, avklart med eier", actor: actorOf(t) };

    // ikke blokkert: en annen konsument-id har ingen blokkering
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "beta", input))).toMatchObject({ reason: "no_blocked_event", code: "DB_DATA.STALE_DATA" });
    // feil hendelse
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, event_id: ids[3] as string }))).toMatchObject({ reason: "blocked_event_not_next", code: "DB_DATA.STALE_DATA" });
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, event_id: randomUUID() }))).toMatchObject({ reason: "blocked_event_not_next" });
    // hemmelighet i begrunnelsen
    const leaky = await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, reason: `bruk ${secretValue()} her` }));
    expect(leaky).toMatchObject({ reason: "payload_secret_detected", code: "SECURITY.EXFILTRATION_ATTEMPT" });
    expect(leaky.message + JSON.stringify(leaky.issues)).not.toContain(secretValue());
    // ugyldige argumenter
    for (const reason of ["", "   ", "x".repeat(501), 5 as unknown as string, `ny${String.fromCharCode(0)}linje`]) expect((await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, reason }))).reason, JSON.stringify(reason)).toBe("invalid_argument");
    for (const event_id of ["", "ikke-uuid", 5 as unknown as string]) expect((await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, event_id }))).reason, JSON.stringify(event_id)).toBe("invalid_argument");
    expect((await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, actor: { tenant_id: t.tenant, person_id: "" } }))).reason).toBe("invalid_argument");
    // et skip skal ha en ANSVARLIG aktør: «system» (som revisjonen merker som en systemhandling) er ikke en person (mutant K33)
    expect((await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, actor: { tenant_id: t.tenant, person_id: "system" } }))).reason).toBe("invalid_argument");
    // en aktør fra en ANNEN tenant kan ikke skippe (CROSS_TENANT_ESCAPE)
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, actor: actorOf(other) }))).toMatchObject({ reason: "actor_tenant_mismatch", code: "SECURITY.CROSS_TENANT_ESCAPE" });
    // ingenting av dette flyttet noe
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_seq: (await stored(ids[1] as string)).seq, blocked_event_id: poison, attempts: 1 });
    expect(await audits(t, "event.consumer_skipped")).toHaveLength(0);

    // riktig skip
    const skipped = await skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, actor: { ...actorOf(t, "operator-1"), session_id: "sess-op" } });
    expect(skipped).toMatchObject({ status: "skipped", event_id: poison, position: await stored(poison), attempts: 1, error_class: "Error" });
    expect(await adminCursor(t, "alpha")).toMatchObject({ last_tx: (await stored(poison)).tx_id, last_seq: (await stored(poison)).seq, blocked_event_id: null, attempts: 0, last_error_class: null, blocked_at: null });
    const skips = await audits(t, "event.consumer_skipped");
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatchObject({ person_id: "operator-1", reason: input.reason });
    expect(skips[0]?.payload).toMatchObject({ consumer_id: "alpha", event_id: poison, attempts: 1, error_class: "Error", position: await stored(poison) });
    // en gammel skip kan ikke gjentas (nå er ingenting blokkert)
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", input))).toMatchObject({ reason: "no_blocked_event" });
    // resten leveres, giften aldri; en annen konsument får den (skip gjelder KUN denne konsumenten)
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 2 });
    expect(seen).toEqual([ids[0], ids[1], ids[3], ids[4]]);
    const beta = await drain(t, "beta");
    expect(idsOf(beta)).toEqual(ids);
  });

  it("skip er bundet til BÅDE den blokkerte og den NESTE hendelsen: en manipulert markør (blokkert på en annen hendelse enn den neste) gir blocked_event_not_next uansett hvilken av dem som navngis, og markøren står (mutantene K11/K12b)", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 4);
    const failFirst: OutboxHandler = async (e) => {
      if (e.envelope.event_id === ids[0]) throw new Error("x");
    };
    expect(await consume(t, "alpha", failFirst)).toMatchObject({ outcome: "blocked", blocked: { event_id: ids[0] } });
    // manipuler markøren: den sier blokkert på hendelse 3, men neste hendelse er fortsatt hendelse 1
    await db.adminPool.query("UPDATE event_consumer_cursors SET blocked_event_id = $3::uuid WHERE tenant_id = $1 AND consumer_id = $2", [t.tenant, "alpha", ids[2]]);
    const before = await adminCursor(t, "alpha");
    const input = { reason: "manipulert markør", actor: actorOf(t) };
    // (1) navngi den NESTE hendelsen: markøren sier at noe annet er blokkert
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, event_id: ids[0] as string }))).toMatchObject({ reason: "blocked_event_not_next", code: "DB_DATA.STALE_DATA" });
    // (2) navngi hendelsen markøren sier er blokkert: den er ikke den neste
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", { ...input, event_id: ids[2] as string }))).toMatchObject({ reason: "blocked_event_not_next", code: "DB_DATA.STALE_DATA" });
    expect(await adminCursor(t, "alpha")).toEqual(before);
    expect(await audits(t, "event.consumer_skipped")).toHaveLength(0);
  });

  it("feilklassen er et BEGRENSET token: feilmeldingen (som kan bære hemmeligheter) lagres aldri; kode/navn brukes, et hemmelighetsformet token erstattes, ikke-feil gir unknown_error", async () => {
    const t = await freshTenant();
    await appendMany(t, 1);
    const leakyMessage = `${secretValue()} i meldingen`;
    const cases: Array<[string, () => unknown, string]> = [
      ["melding", () => new Error(leakyMessage), "Error"],
      ["TypeError", () => new TypeError(leakyMessage), "TypeError"],
      ["pg-kode", () => Object.assign(new Error(leakyMessage), { code: "23505" }), "pg_23505"],
      ["DX0-kode", () => Object.assign(new Error(leakyMessage), { code: "DB_DATA.STALE_DATA" }), "DB_DATA.STALE_DATA"],
      ["utboksfeil", () => new EventOutboxError("rls_denied"), "DB_DATA.RLS_DENY"],
      ["hemmelighetsformet kode", () => Object.assign(new Error("x"), { code: secretValue() }), "Error"],
      ["hemmelighetsformet navn", () => Object.assign(new Error("x"), { name: secretValue() }), "unknown_error"],
      ["streng kastet", () => leakyMessage, "unknown_error"],
      ["null kastet", () => null, "unknown_error"],
      ["objekt kastet", () => ({ message: leakyMessage }), "unknown_error"],
      ["lang kode", () => Object.assign(new Error("x"), { code: `A${"b".repeat(100)}` }), "Error"]
    ];
    for (const [name, make, expected] of cases) {
      const r = await consume(t, "alpha", async () => {
        throw make();
      });
      expect(r.blocked?.error_class, name).toBe(expected);
      const row = JSON.stringify(await adminCursor(t, "alpha"));
      expect(row, name).not.toContain(secretValue());
      expect(row, name).not.toContain("i meldingen");
    }
    const everything = JSON.stringify((await db.adminPool.query("SELECT payload, reason FROM audit_events WHERE tenant_id = $1", [t.tenant])).rows);
    expect(everything).not.toContain(secretValue());
    expect(everything).not.toContain("i meldingen");
  });

  it("uleselige lagrede rader BLOKKERER likt (aldri stille hopp): v1-rad med uregistrert type, v2-rad der source og component_id ikke stemmer, feil digest og ugyldig konvolutt; handleren kalles aldri for dem", async () => {
    const t = await freshTenant();
    const good = await append(t);
    const unregistered = await appendV1(t, { type: "tool_call.denied", source: "core.policy" });
    const { handler, seen } = collect();
    const r = await consume(t, "alpha", handler);
    expect(r).toMatchObject({ outcome: "blocked", delivered: 1, blocked: { event_id: unregistered, attempts: 1, error_class: "stored_row_invalid:event_type_unregistered" } });
    expect(idsOf(seen)).toEqual([good]);
    expect(await audits(t, "event.consumer_blocked")).toHaveLength(1);
    expect(await skipBlockedEvent(db.appPool, t.tenant, "alpha", { event_id: unregistered, reason: "uregistrert eldre type", actor: actorOf(t) })).toMatchObject({ status: "skipped", event_id: unregistered });
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 0 });

    // (1) source != component_id (egen tenant: en ren kø)
    const t1 = await freshTenant();
    const goodInT1 = await append(t1);
    const forgeIn = async (target: T, patch: Record<string, unknown>): Promise<string> => {
      const eventId = randomUUID();
      const base = {
        event_id: eventId,
        idempotency_key: `forged-${eventId}`,
        tenant_id: target.tenant,
        source: "core.event-transport",
        type: "TaskCompleted",
        trust_level: "internal",
        payload: JSON.stringify(TASK),
        occurred_at: "2026-12-01T10:00:00.000Z",
        envelope_version: 2,
        trace_id: "a".repeat(32),
        span_id: "b".repeat(16),
        observed_at: "2026-12-01T10:00:01.000Z",
        payload_schema_version: "1.0.0",
        actor_ref: "service:core.event-transport",
        component_id: "core.event-transport",
        content_digest: "c".repeat(64),
        ...patch
      } as Record<string, unknown>;
      const cols = Object.keys(base);
      await db.adminPool.query(`INSERT INTO events (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => base[c]));
      return eventId;
    };
    const mismatch = await forgeIn(t1, { source: "core.other-component" });
    const mismatchRun = collect();
    expect(await consume(t1, "alpha", mismatchRun.handler)).toMatchObject({ outcome: "blocked", delivered: 1, blocked: { event_id: mismatch, error_class: "stored_row_invalid:component_mismatch" } });
    expect(idsOf(mismatchRun.seen)).toEqual([goodInT1]);
    // (2) digest som ikke stemmer med innholdet
    const t2 = await freshTenant();
    const wrongDigest = await (async (): Promise<string> => {
      const eventId = randomUUID();
      await db.adminPool.query(
        `INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at, envelope_version, trace_id, span_id, observed_at, payload_schema_version, actor_ref, component_id, content_digest)
         VALUES ($1, $2, $3, 'core.event-transport', 'TaskCompleted', 'internal', $4::jsonb, '2026-12-01T10:00:00Z', 2, $5, $6, '2026-12-01T10:00:01Z', '1.0.0', 'service:core.event-transport', 'core.event-transport', $7)`,
        [eventId, `forged-${eventId}`, t2.tenant, JSON.stringify(TASK), "a".repeat(32), "b".repeat(16), "c".repeat(64)]
      );
      return eventId;
    })();
    expect(await consume(t2, "alpha", handler)).toMatchObject({ outcome: "blocked", blocked: { event_id: wrongDigest, error_class: "stored_row_invalid:digest_mismatch" } });
    // (3) en forfalsket rad MED riktig digest og riktige felt leveres (kontrollen er ikke en falsk-positiv-generator)
    const t3 = await freshTenant();
    const eventId = randomUUID();
    const parsed = parseEventEnvelopeV2({
      envelope_version: 2,
      event_id: eventId,
      event_type: "TaskCompleted",
      payload_schema_version: "1.0.0",
      trace_id: "a".repeat(32),
      span_id: "b".repeat(16),
      tenant_id: t3.tenant,
      actor_ref: "service:core.event-transport",
      source_system: "core.event-transport",
      occurred_at: "2026-12-01T10:00:00.000Z",
      observed_at: "2026-12-01T10:00:01.000Z",
      payload: TASK,
      dedupe_key: `forged-${eventId}`,
      trust_level: "internal"
    });
    expect(parsed.ok).toBe(true);
    await db.adminPool.query(
      `INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at, envelope_version, trace_id, span_id, observed_at, payload_schema_version, actor_ref, component_id, content_digest)
       VALUES ($1, $2, $3, 'core.event-transport', 'TaskCompleted', 'internal', $4::jsonb, '2026-12-01T10:00:00Z', 2, $5, $6, '2026-12-01T10:00:01Z', '1.0.0', 'service:core.event-transport', 'core.event-transport', $7)`,
      [eventId, `forged-${eventId}`, t3.tenant, JSON.stringify(TASK), "a".repeat(32), "b".repeat(16), eventContentDigest((parsed as { ok: true; envelope: EventEnvelopeV2 }).envelope)]
    );
    expect(idsOf(await drain(t3, "alpha"))).toEqual([eventId]);
    // (4) en konvolutt som består CHECK, men ikke det strenge skjemaet (observed_at mer enn 5 s før occurred_at)
    const t4 = await freshTenant();
    const skewed = randomUUID();
    await db.adminPool.query(
      `INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at, envelope_version, trace_id, span_id, observed_at, payload_schema_version, actor_ref, component_id, content_digest)
       VALUES ($1, $2, $3, 'core.event-transport', 'TaskCompleted', 'internal', $4::jsonb, '2026-12-01T10:00:00Z', 2, $5, $6, '2026-12-01T09:00:00Z', '1.0.0', 'service:core.event-transport', 'core.event-transport', $7)`,
      [skewed, `forged-${skewed}`, t4.tenant, JSON.stringify(TASK), "a".repeat(32), "b".repeat(16), "c".repeat(64)]
    );
    expect(await consume(t4, "alpha", handler)).toMatchObject({ outcome: "blocked", blocked: { event_id: skewed, error_class: "stored_row_invalid:envelope_invalid" } });
  });
});

describe("K8 (f)/(g): grenser, tom kø og stor kø", () => {
  it("10 000 rader gir komplett, deterministisk levering: hver rad nøyaktig én gang, i (tx_id, seq)-rekkefølge, over flere kall; to uavhengige konsumenter får identisk rekkefølge", async () => {
    const t = await freshTenant();
    const TOTAL = 10_000;
    const BATCH = 1000;
    for (let from = 1; from <= TOTAL; from += BATCH) {
      // hver INSERT er sin egen transaksjon (eget tx_id); radene i en batch deler tx_id og får seq i genereringsrekkefølge
      await db.adminPool.query(
        `INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at)
         SELECT gen_random_uuid(), 'bulk-' || g, $1, 'ai_council', 'council_result', 'internal', jsonb_build_object('i', g), '2026-12-01T10:00:00Z' FROM generate_series($2::int, $3::int) AS g`,
        [t.tenant, from, from + BATCH - 1]
      );
    }
    // Egen pool uten ventetid på WAL-flush ved COMMIT: kun for å korte ned testen (holdbarhet er ikke det som testes her; 20 000 commits med fsync tok to-tre minutter).
    const fast = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "jarvis_dx1", password: "pw2", options: "-c synchronous_commit=off", max: 4 });
    fast.on("error", () => undefined);
    const run = async (consumer: string): Promise<{ order: number[]; calls: number; positions: string[] }> => {
      const order: number[] = [];
      const positions: string[] = [];
      let calls = 0;
      for (;;) {
        calls += 1;
        const r = await consumeEvents(
          fast,
          t.tenant,
          consumer,
          async (e) => {
            order.push(Number((e.envelope.payload as { i: number }).i));
            positions.push(`${e.position.tx_id}/${e.position.seq}`);
          },
          { limit: OUTBOX_MAX_LIMIT }
        );
        if (r.outcome === "drained") break;
        expect(r.outcome).toBe("limit");
      }
      return { order, calls, positions };
    };
    try {
      const one = await run("alpha");
      expect(one.order).toHaveLength(TOTAL);
      expect(one.order).toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1)); // hver rad nøyaktig én gang, i rekkefølge
      expect(one.calls).toBe(11); // 10 × limit (1000) + 1 × drained
      expect(new Set(one.positions).size).toBe(TOTAL);
      expect(await adminCursor(t, "alpha")).toMatchObject({ blocked_event_id: null });
      // deterministisk: leveringen er NØYAKTIG databasens egen (tx_id, seq)-rekkefølge (uavhengig fasit), og posisjonene vokser strengt
      // (NB: ORDER BY på de KVALIFISERTE kolonnene: `ORDER BY tx_id` ville truffet tekst-aliaset og sortert leksikografisk.)
      const oracle = (await db.adminPool.query("SELECT (e.payload->>'i')::int AS i, e.tx_id::text AS tx_id, e.seq::text AS seq FROM events e WHERE e.tenant_id = $1 ORDER BY e.tx_id, e.seq", [t.tenant])).rows as Array<{ i: number; tx_id: string; seq: string }>;
      expect(oracle).toHaveLength(TOTAL);
      expect(one.order).toEqual(oracle.map((r) => r.i));
      expect(one.positions).toEqual(oracle.map((r) => `${r.tx_id}/${r.seq}`));
      const last = await adminCursor(t, "alpha");
      expect(last).toMatchObject({ last_tx: oracle[TOTAL - 1]?.tx_id, last_seq: oracle[TOTAL - 1]?.seq });

      // YTELSESVERN (rød-først: restore-vakten var først en `EXISTS (... tx_id >= xmax)`, som planleggeren løste med en sekvensiell skanning av hele tabellen for HVER levering: O(n²), 3,5 ms pr hendelse ved 10 000 rader).
      // Med standard planleggerinnstillinger og oppdatert statistikk skal HELE leveringsspørringen kun bruke leveringsindeksen.
      await db.adminPool.query("ANALYZE events");
      const admin = await db.connect("admin");
      try {
        const plan = JSON.stringify((await admin.query(`EXPLAIN (FORMAT JSON) ${OUTBOX_NEXT_EVENT_SQL}`, [t.tenant, "0", "5000"])).rows[0]);
        expect(plan).toContain("events_delivery_idx");
        expect(plan).not.toContain("Seq Scan");
      } finally {
        await admin.end();
      }
    } finally {
      await fast.end();
    }
  }, 600_000);
});

describe("restore-fare: xid-tellerne nullstilles av en logisk restore (pg_dump/pg_restore); levering feiler LUKKET i stedet for å stå stille", () => {
  it("en markør «fra fremtiden» (last_tx >= xmax, slik en gjenopprettet markør ser ut i en ny klynge): xid_horizon_regression (DB_DATA.CORRUPT_DATA), ingenting leveres, ingenting endres; tilbakestilling av markøren gjenoppretter driften", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 3);
    const { seen, handler } = collect();
    await consume(t, "alpha", handler, { limit: 1 });
    await db.adminPool.query("UPDATE event_consumer_cursors SET last_tx = '999999999999'::xid8 WHERE tenant_id = $1 AND consumer_id = 'alpha'", [t.tenant]);
    const before = await adminCursor(t, "alpha");
    const e = await failure(consume(t, "alpha", handler));
    expect(e).toMatchObject({ reason: "xid_horizon_regression", code: "DB_DATA.CORRUPT_DATA" });
    expect(seen).toHaveLength(1);
    expect(await adminCursor(t, "alpha")).toEqual(before);
    // oppskriften: sett markøren om til siste kjente gode posisjon (her: begynnelsen) og la konsumenten gjenta (handlere er idempotente)
    await db.adminPool.query("UPDATE event_consumer_cursors SET last_tx = '0'::xid8, last_seq = 0 WHERE tenant_id = $1 AND consumer_id = 'alpha'", [t.tenant]);
    const replay = collect();
    expect(await consume(t, "alpha", replay.handler)).toMatchObject({ outcome: "drained", delivered: 3 });
    expect(idsOf(replay.seen)).toEqual(ids);
  });

  it("en RAD «fra fremtiden» (tx_id >= xmax: en restore der utløseren ikke normaliserte): xid_horizon_regression for den tenanten; andre tenants er upåvirket", async () => {
    const t = await freshTenant();
    const healthy = await freshTenant();
    await appendMany(t, 2);
    const healthyIds = await appendMany(healthy, 2);
    const admin = await db.connect("admin");
    try {
      await admin.query("SET session_replication_role = replica"); // slår av utløserne (stempling og append-only) i DENNE økten: slik kan en feilaktig restore lage en slik rad
      await admin.query(
        "INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at, tx_id) VALUES (gen_random_uuid(), 'future-row', $1, 'ai_council', 'council_result', 'internal', '{}'::jsonb, '2026-12-01T10:00:00Z', '999999999999'::xid8)",
        [t.tenant]
      );
      expect((await admin.query("SELECT tx_id::text AS tx_id FROM events WHERE tenant_id = $1 AND idempotency_key = 'future-row'", [t.tenant])).rows[0]).toEqual({ tx_id: "999999999999" });
    } finally {
      await admin.end();
    }
    const { seen, handler } = collect();
    expect(await failure(consume(t, "alpha", handler))).toMatchObject({ reason: "xid_horizon_regression", code: "DB_DATA.CORRUPT_DATA" });
    expect(seen).toEqual([]);
    expect(idsOf(await drain(healthy, "alpha"))).toEqual(healthyIds);

    // OPPSKRIFTEN (runbook §6): normaliser radene som superbruker i én transaksjon (append-only-utløseren slås av midlertidig), og konsumenten leverer alt, også raden som var «fra fremtiden»
    const fix = await db.connect("admin");
    try {
      await fix.query("BEGIN");
      await fix.query("ALTER TABLE events DISABLE TRIGGER events_append_only");
      await fix.query("UPDATE events SET tx_id = pg_current_xact_id() WHERE tx_id >= pg_snapshot_xmax(pg_current_snapshot())");
      await fix.query("ALTER TABLE events ENABLE TRIGGER events_append_only");
      await fix.query("COMMIT");
    } finally {
      await fix.end();
    }
    const recovered = collect();
    expect(await consume(t, "alpha", recovered.handler)).toMatchObject({ outcome: "drained", delivered: 3 });
    expect(recovered.seen.map((e) => e.envelope.dedupe_key)).toContain("future-row");
    // append-only er aktiv igjen etter oppskriften
    await expect(db.appPool.query("UPDATE events SET type = 'x'")).rejects.toThrow();
  });

  it("OPPSKRIFTEN «rebase» (runbook §6): en markør fra fremtiden settes til posisjonen til siste leverte hendelse i den nye nummereringen, og levering fortsetter etter den (ingenting gjentas, ingenting hoppes over)", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 5);
    const first = collect();
    await consume(t, "alpha", first.handler, { limit: 2 });
    await db.adminPool.query("UPDATE event_consumer_cursors SET last_tx = '999999999999'::xid8, last_seq = 777 WHERE tenant_id = $1 AND consumer_id = 'alpha'", [t.tenant]);
    expect((await failure(consume(t, "alpha", first.handler))).reason).toBe("xid_horizon_regression");
    await db.adminPool.query("UPDATE event_consumer_cursors c SET last_tx = e.tx_id, last_seq = e.seq FROM events e WHERE e.event_id = $3 AND e.tenant_id = c.tenant_id AND c.tenant_id = $1 AND c.consumer_id = $2", [t.tenant, "alpha", ids[1]]);
    const rest = collect();
    expect(await consume(t, "alpha", rest.handler)).toMatchObject({ outcome: "drained", delivered: 3 });
    expect(idsOf(rest.seen)).toEqual(ids.slice(2));
  });

  it("en normal markør er aldri «fra fremtiden»: last_tx er alltid under xmax (xid-teller vokser monotont), også etter mange leveringer", async () => {
    const t = await freshTenant();
    await appendMany(t, 5);
    await drain(t, "alpha");
    const r = await db.adminPool.query("SELECT (last_tx < pg_snapshot_xmax(pg_current_snapshot())) AS ok FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = 'alpha'", [t.tenant]);
    expect(r.rows[0]).toEqual({ ok: true });
  });
});

describe("FIKS-RUNDE 1 (MEDIUM-1, L4): restore-oppskriftene og xid-vakten i skipBlockedEvent", () => {
  const FUTURE_BASE = 999_999_999_000n;

  /** Som superbruker, i ÉN transaksjon: slå av append-only-utløseren, kjør `sql`, slå den på igjen (slik en operatør må gjøre det: runbook §6). */
  async function asOperator(sql: string, params: unknown[] = []): Promise<void> {
    const admin = await db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("ALTER TABLE events DISABLE TRIGGER events_append_only");
      await admin.query(sql, params);
      await admin.query("ALTER TABLE events ENABLE TRIGGER events_append_only");
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
  }

  /** Oppskrift 3 (normaliser rader): alle rader fra fremtiden får den normaliserende transaksjonens xid (seq og rekkefølgen innen gruppen bevares). */
  const normalizeFutureRows = (): Promise<void> => asOperator("UPDATE events SET tx_id = pg_current_xact_id() WHERE tx_id >= pg_snapshot_xmax(pg_current_snapshot())");

  /** Simulerer en FULL restore fra en klynge med høyere xid-teller: radene og markøren beholder kildens (høyere) tx_id ordrett, i samme innbyrdes rekkefølge som før. */
  async function simulateFullRestore(t: T, consumer: string, lastDelivered: string): Promise<void> {
    await asOperator(
      "UPDATE events e SET tx_id = ($2::bigint + s.rn)::text::xid8 FROM (SELECT event_id, row_number() OVER (ORDER BY seq) AS rn FROM events WHERE tenant_id = $1) s WHERE e.event_id = s.event_id",
      [t.tenant, FUTURE_BASE.toString()]
    );
    await db.adminPool.query(
      "UPDATE event_consumer_cursors c SET last_tx = e.tx_id, last_seq = e.seq FROM events e WHERE e.event_id = $3 AND e.tenant_id = c.tenant_id AND c.tenant_id = $1 AND c.consumer_id = $2",
      [t.tenant, consumer, lastDelivered]
    );
  }

  it("OPPSKRIFT 2 (normaliser rader + rebase markør, uten gjentakelse) gjelder KUN når alle produsenter er stoppet mellom restore og normalisering: hendelser skrevet i mellomtiden havner BAK den rebasede markøren og leveres aldri (tapet vises); OPPSKRIFT 1 (nullstill markør og gjenta) leverer alt", async () => {
    const t = await freshTenant();
    const old = await appendMany(t, 4);
    const first = collect();
    expect(await consume(t, "alpha", first.handler)).toMatchObject({ outcome: "drained", delivered: 4 });
    await simulateFullRestore(t, "alpha", old[3] as string);
    // produsentene kjører videre mens konsumentene feiler lukket: tre NYE hendelser (normale tx_id under xmax)
    const fresh = await appendMany(t, 3);
    expect((await failure(consume(t, "alpha", collect().handler))).reason).toBe("xid_horizon_regression");
    expect((await failure(consume(t, "newcomer", collect().handler))).reason).toBe("xid_horizon_regression");

    // operatøren normaliserer radene (obligatorisk) og REBASER markøren til siste leverte hendelse i den nye nummereringen (oppskrift 2)
    await normalizeFutureRows();
    expect(BigInt((await stored(old[3] as string)).tx_id)).toBeGreaterThan(BigInt((await stored(fresh[2] as string)).tx_id)); // de normaliserte gamle radene er NYERE enn de tre nye
    await db.adminPool.query(
      "UPDATE event_consumer_cursors c SET last_tx = e.tx_id, last_seq = e.seq FROM events e WHERE e.event_id = $3 AND e.tenant_id = c.tenant_id AND c.tenant_id = $1 AND c.consumer_id = $2",
      [t.tenant, "alpha", old[3]]
    );
    const afterRebase = collect();
    expect(await consume(t, "alpha", afterRebase.handler)).toMatchObject({ outcome: "drained", delivered: 0 });
    expect(afterRebase.seen).toEqual([]); // TAPET: de tre nye ligger bak markøren for alltid

    // oppskrift 1: nullstill markøren og la konsumenten gjenta (handlere er idempotente): ALT leveres, de tre nye først (lavere tx_id), så de fire gamle
    await db.adminPool.query("UPDATE event_consumer_cursors SET last_tx = '0'::xid8, last_seq = 0 WHERE tenant_id = $1 AND consumer_id = 'alpha'", [t.tenant]);
    const replay = collect();
    expect(await consume(t, "alpha", replay.handler)).toMatchObject({ outcome: "drained", delivered: 7 });
    expect(idsOf(replay.seen)).toEqual([...fresh, ...old]);
    // en NY konsument (aldri levert noe) får også alt: normalisering av radene alene er nok for den
    expect(idsOf(await drain(t, "newcomer"))).toEqual([...fresh, ...old]);
  });

  it("OPPSKRIFT 2 er trygg når ingen skriver mellom restore og normalisering (forutsetningen): alt etter rebasen leveres, ingenting gjentas, ingenting hoppes over", async () => {
    const t = await freshTenant();
    const old = await appendMany(t, 4);
    expect(await consume(t, "alpha", collect().handler)).toMatchObject({ delivered: 4 });
    await simulateFullRestore(t, "alpha", old[3] as string);
    expect((await failure(consume(t, "alpha", collect().handler))).reason).toBe("xid_horizon_regression");
    await normalizeFutureRows();
    await db.adminPool.query(
      "UPDATE event_consumer_cursors c SET last_tx = e.tx_id, last_seq = e.seq FROM events e WHERE e.event_id = $3 AND e.tenant_id = c.tenant_id AND c.tenant_id = $1 AND c.consumer_id = $2",
      [t.tenant, "alpha", old[3]]
    );
    const after = await appendMany(t, 2); // produsentene startes FØRST nå (etter normalisering og rebase)
    const rest = collect();
    expect(await consume(t, "alpha", rest.handler)).toMatchObject({ outcome: "drained", delivered: 2 });
    expect(idsOf(rest.seen)).toEqual(after);
  });

  it("L4/O16: skipBlockedEvent feiler LUKKET (xid_horizon_regression) også når raden eller markøren er «fra fremtiden», selv om den blokkerte hendelsen ellers er den neste: ingenting flyttes og ingenting auditeres; etter normalisering virker et riktig skip", async () => {
    const t = await freshTenant();
    const ids = await appendMany(t, 3);
    const failSecond: OutboxHandler = async (e) => {
      if (e.envelope.event_id === ids[1]) throw new Error("x");
    };
    expect(await consume(t, "alpha", failSecond)).toMatchObject({ outcome: "blocked", blocked: { event_id: ids[1] } });
    const input = { event_id: ids[1] as string, reason: "avklart med eier", actor: { tenant_id: t.tenant, person_id: "operator-1" } };
    const before = await adminCursor(t, "alpha");

    // (1) en RAD fra fremtiden (den siste i tenantens rekkefølge), mens den blokkerte hendelsen fortsatt er neste og under horisonten: uten vakten ville skippen gått gjennom
    await asOperator("UPDATE events SET tx_id = '999999999999'::xid8 WHERE event_id = $1", [ids[2]]);
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", input))).toMatchObject({ reason: "xid_horizon_regression", code: "DB_DATA.CORRUPT_DATA" });
    expect(await adminCursor(t, "alpha")).toEqual(before);
    expect(await audits(t, "event.consumer_skipped")).toHaveLength(0);

    // (2) en MARKØR fra fremtiden mens den blokkerte hendelsen er blokkert: også lukket (uten vakten ville det blitt blocked_event_not_next)
    await normalizeFutureRows();
    await db.adminPool.query("UPDATE event_consumer_cursors SET last_tx = '999999999999'::xid8 WHERE tenant_id = $1 AND consumer_id = 'alpha'", [t.tenant]);
    expect(await failure(skipBlockedEvent(db.appPool, t.tenant, "alpha", input))).toMatchObject({ reason: "xid_horizon_regression", code: "DB_DATA.CORRUPT_DATA" });
    expect(await audits(t, "event.consumer_skipped")).toHaveLength(0);

    // gjenopprett markøren til posisjonen før den blokkerte hendelsen: nå virker et riktig skip (vakten var det eneste som stoppet det)
    await db.adminPool.query("UPDATE event_consumer_cursors SET last_tx = $3::xid8, last_seq = $4::bigint WHERE tenant_id = $1 AND consumer_id = $2", [t.tenant, "alpha", before?.last_tx, before?.last_seq]);
    expect(await skipBlockedEvent(db.appPool, t.tenant, "alpha", input)).toMatchObject({ status: "skipped", event_id: ids[1] });
    expect(await audits(t, "event.consumer_skipped")).toHaveLength(1);
  });

  it("savepointet rundt hver skriving endrer ikke leveringen: 100 skrivinger i ÉN klienttransaksjon (langt over 64 subxid-er) får ÉN felles tx_id (den ytre transaksjonens, ikke et subtransaksjons-xid), committes sammen og leveres komplett i skrivingsrekkefølge", async () => {
    const t = await freshTenant();
    const c = await db.connect("app");
    const ids: string[] = [];
    let outerTx = "";
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t.tenant]);
      for (let i = 0; i < 100; i += 1) {
        const r = await appendEventV2(c, taskEvent(t), { now: clock });
        if (r.status !== "inserted") throw new Error(`forventet inserted, fikk ${r.status}`);
        ids.push(r.event_id);
      }
      outerTx = ((await c.query("SELECT pg_current_xact_id()::text AS tx")).rows[0] as { tx: string }).tx;
      await c.query("COMMIT");
    } finally {
      await c.end();
    }
    const txIds = new Set((await db.adminPool.query("SELECT tx_id::text AS tx FROM events WHERE tenant_id = $1", [t.tenant])).rows.map((r) => (r as { tx: string }).tx));
    expect([...txIds]).toEqual([outerTx]);
    const seen = await drain(t, "alpha");
    expect(idsOf(seen)).toEqual(ids);
    expect(new Set(seen.map((e) => e.position.tx_id))).toEqual(new Set([outerTx]));
  });

  it("L4: et vellykket år-0001-rundtur: den tidligste lagringsbare tiden leveres uendret (digesten stemmer), så grensen i kontrakten er også grensen i lagring og lesing", async () => {
    const t = await freshTenant();
    const id = await append(t, { occurred_at: "0001-01-01T00:00:00Z", observed_at: "0001-01-01T00:00:00Z" });
    const { seen, handler } = collect();
    expect(await consume(t, "alpha", handler)).toMatchObject({ outcome: "drained", delivered: 1, blocked: null });
    expect(seen[0]?.envelope).toMatchObject({ event_id: id, occurred_at: "0001-01-01T00:00:00.000Z", observed_at: "0001-01-01T00:00:00.000Z" });
  });
});
