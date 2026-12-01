import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ERROR_CODE_DEFS, eventContentDigest, isErrorCode, parseEventEnvelopeV2, type EventEnvelopeV2 } from "@jarvis/contracts";
import { EventOutboxError, appendEventV2, secretScanPayloadGuard, withTenantTransaction, type AppendEventResult, type PayloadGuard } from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./support/dx1-db.ts";

/**
 * WP-DX1a K6: skriving av en v2-hendelse i utboksen. Mot EKTE Postgres 16 med runtime-rollen (RLS gjelder): transaksjonell utboks (raden hører til kallerens transaksjon), idempotent på (tenant, dedupe_key),
 * eksplisitt konflikt når samme nøkkel har annet innhold, fail-closed uten tenant-kontekst, og en nyttelastvakt som AVVISER hemmeligheter (aldri redigering). Hemmelighetsformede verdier bygges sammensatt ved kjøring.
 */
const TENANT_A = "dx1-a-tenant-a";
const TENANT_B = "dx1-a-tenant-b";
const PERSON_A = "dx1-a-person-a";
const PERSON_B = "dx1-a-person-b";
const NOW = new Date("2026-12-01T10:00:05.000Z");
const clock = (): Date => NOW;

let db: Dx1Db;

beforeAll(async () => {
  db = await startDx1Db("dx1a");
  await seedDx1Tenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

let n = 0;
const uuid = (): string => randomUUID();
const hex = (len: number): string => Array.from({ length: len }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("").replace(/^0+$/, "1".repeat(len));

const TASK = { task_family: "tool_execution_read", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: "exec-1" }, risk_class: "A", completed_at: "2026-12-01T10:00:00.000Z" };

/** En gyldig TaskCompleted (typet) for tenant A; `patch` overstyrer. Ny event_id/dedupe_key hver gang. */
function task(patch: Record<string, unknown> = {}): Record<string, unknown> {
  n += 1;
  return {
    envelope_version: 2,
    event_id: uuid(),
    event_type: "TaskCompleted",
    payload_schema_version: "1.0.0",
    trace_id: hex(32),
    span_id: hex(16),
    tenant_id: TENANT_A,
    actor_ref: `user:${PERSON_A}`,
    source_system: "core.event-transport",
    occurred_at: "2026-12-01T10:00:00.000Z",
    payload: { ...TASK },
    dedupe_key: `dx1-a-key-${n}-${randomUUID().slice(0, 8)}`,
    trust_level: "internal",
    ...patch
  };
}

const council = (payload: Record<string, unknown>, patch: Record<string, unknown> = {}): Record<string, unknown> =>
  task({ event_type: "council_result", source_system: "core.model-gateway", actor_ref: "service:core.model-gateway", payload, ...patch });

const row = async (eventId: string): Promise<Record<string, unknown> | undefined> =>
  (
    await db.adminPool.query(
      `SELECT event_id::text AS event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, occurred_at, envelope_version, trace_id, span_id, parent_span_id,
              observed_at, payload_schema_version, actor_ref, payload_ref, causal_parent_event_id::text AS causal_parent_event_id, memory_space_id, component_id, content_digest, seq::text AS seq, tx_id::text AS tx_id
         FROM events WHERE event_id = $1`,
      [eventId]
    )
  ).rows[0] as Record<string, unknown> | undefined;

const countByKey = async (tenant: string, key: string): Promise<number> => Number(((await db.adminPool.query("SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, key])).rows[0] as { n: number }).n);

const failure = async (p: Promise<unknown>): Promise<EventOutboxError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof EventOutboxError) return e;
    throw e;
  }
  throw new Error("forventet EventOutboxError, men kallet lyktes");
};

const secretValues = {
  token: (): string => ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
  privateKey: (): string => ["-----BEGIN ", "PRIVATE KEY-----\nMIIBVgIBADANBgkq\n-----END ", "PRIVATE KEY-----"].join(""),
  named: (): string => ["pass", "word"].join("") + ": " + ["hunter2", "hunter2"].join(""),
  card: (): string => ["4111", "1111", "1111", "1111"].join("")
};

describe("appendEventV2: skriving i en egen transaksjon (pool)", () => {
  it("setter inn en gyldig v2-hendelse: alle kolonner speiler konvolutten, digest = innholdets digest, seq/tx_id gis av databasen, person utledes av aktøren", async () => {
    const input = task({ memory_space_id: "personal", task_id: "task-1", session_id: "sess-1", parent_span_id: "00f067aa0ba902b7", causal_parent_event_id: uuid() });
    const r = await appendEventV2(db.appPool, input, { now: clock });
    expect(r.status).toBe("inserted");
    const parsed = parseEventEnvelopeV2({ ...input, observed_at: NOW.toISOString() });
    expect(parsed.ok).toBe(true);
    const env = (parsed as { ok: true; envelope: EventEnvelopeV2 }).envelope;
    const stored = (await row(env.event_id)) as Record<string, unknown>;
    expect(stored).toMatchObject({
      event_id: env.event_id,
      idempotency_key: env.dedupe_key,
      tenant_id: TENANT_A,
      person_id: PERSON_A,
      session_id: "sess-1",
      task_id: "task-1",
      source: "core.event-transport",
      type: "TaskCompleted",
      trust_level: "internal",
      envelope_version: 2,
      trace_id: env.trace_id,
      span_id: env.span_id,
      parent_span_id: "00f067aa0ba902b7",
      payload_schema_version: "1.0.0",
      actor_ref: `user:${PERSON_A}`,
      payload_ref: null,
      causal_parent_event_id: env.causal_parent_event_id,
      memory_space_id: "personal",
      component_id: "core.event-transport",
      content_digest: eventContentDigest(env)
    });
    expect(stored["payload"]).toEqual(TASK);
    expect((stored["occurred_at"] as Date).toISOString()).toBe(env.occurred_at);
    expect((stored["observed_at"] as Date).toISOString()).toBe(NOW.toISOString());
    expect(r).toMatchObject({ status: "inserted", event_id: env.event_id, seq: stored["seq"], tx_id: stored["tx_id"], content_digest: eventContentDigest(env) });
    expect(Number(stored["seq"])).toBeGreaterThan(0);
  });

  it("en tjeneste som aktør gir ingen person_id; kilden og komponenten er avsenderen (source_system)", async () => {
    const r = await appendEventV2(db.appPool, task({ actor_ref: "service:core.tool-gateway", source_system: "core.tool-gateway" }), { now: clock });
    const stored = (await row(r.event_id)) as Record<string, unknown>;
    expect(stored).toMatchObject({ person_id: null, source: "core.tool-gateway", component_id: "core.tool-gateway", actor_ref: "service:core.tool-gateway" });
  });

  it("observed_at stemples av transportens klokke når den mangler, og en oppgitt observed_at beholdes; envelope_version settes til 2 når den mangler", async () => {
    const input = task();
    delete input["envelope_version"];
    const r1 = await appendEventV2(db.appPool, input, { now: clock });
    expect(((await row(r1.event_id))?.["observed_at"] as Date).toISOString()).toBe(NOW.toISOString());
    expect((await row(r1.event_id))?.["envelope_version"]).toBe(2);
    const r2 = await appendEventV2(db.appPool, task({ observed_at: "2026-12-01T10:00:09.000Z" }), { now: clock });
    expect(((await row(r2.event_id))?.["observed_at"] as Date).toISOString()).toBe("2026-12-01T10:00:09.000Z");
  });

  it("payload_ref: nyttelasten lagres som en scoped ref og `payload` er {} (en ref omgår ikke registeret)", async () => {
    const input = council({}, { payload: undefined, payload_ref: { kind: "artifact", id: "art-1" } });
    delete input["payload"];
    const r = await appendEventV2(db.appPool, input, { now: clock });
    const stored = (await row(r.event_id)) as Record<string, unknown>;
    expect(stored["payload_ref"]).toEqual({ kind: "artifact", id: "art-1" });
    expect(stored["payload"]).toEqual({});
    const bad = council({}, { payload_ref: { kind: "artifact", id: "art-1" }, event_type: "KnowledgeNeeded" });
    delete bad["payload"];
    expect((await failure(appendEventV2(db.appPool, bad, { now: clock }))).reason).toBe("envelope_invalid");
  });

  it("alle de åtte eksisterende typene og de to typede kan skrives (registeret er porten)", async () => {
    for (const type of ["council_incomplete", "council_round_1", "council_round_2", "council_round_3", "council_result", "collaboration_role_assignment", "collaboration_contributions", "collaboration_result"]) {
      expect((await appendEventV2(db.appPool, council({ n: 1 }, { event_type: type }), { now: clock })).status, type).toBe("inserted");
    }
    const correction = { experience_ref: { kind: "session", id: "sess-1" }, correction_scope: "person", confirmation: "confirmed", corrected_at: "2026-12-01T10:00:00.000Z" };
    expect((await appendEventV2(db.appPool, task({ event_type: "CorrectionReceived", payload: correction }), { now: clock })).status).toBe("inserted");
  });
});

describe("appendEventV2: validering FØR databasen (feil bærer stabile DX0-koder, aldri innhold)", () => {
  it("en ugyldig envelope avvises med envelope_invalid og en registrert feilkode; ingenting skrives", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["ukjent type", task({ event_type: "NopeType" })],
      ["feil skjemaversjon", task({ payload_schema_version: "9.0.0" })],
      ["ugyldig nyttelast (ukjent felt)", task({ payload: { ...TASK, text: "rå innhold" } })],
      ["observed før occurred", task({ observed_at: "2026-12-01T09:00:00.000Z" })],
      ["både payload og payload_ref", task({ payload_ref: { kind: "task", id: "t" } })],
      ["verken payload eller ref", (() => { const t = task(); delete t["payload"]; return t; })()],
      ["tenant med mellomrom", task({ tenant_id: "has space" })],
      ["nyttelast over 8 KB", council({ t: "x".repeat(8200) })],
      ["ikke et objekt", "x" as unknown as Record<string, unknown>]
    ];
    const before = Number(((await db.adminPool.query("SELECT count(*)::int AS n FROM events")).rows[0] as { n: number }).n);
    for (const [name, input] of cases) {
      const e = await failure(appendEventV2(db.appPool, input, { now: clock }));
      expect(e.reason, name).toBe("envelope_invalid");
      expect(e.code, name).toBe("DB_DATA.CONSTRAINT_VIOLATION");
      expect(isErrorCode(e.code), name).toBe(true);
      expect(e.issues.length, name).toBeGreaterThan(0);
    }
    expect(Number(((await db.adminPool.query("SELECT count(*)::int AS n FROM events")).rows[0] as { n: number }).n)).toBe(before);
  });

  it("RØD-FØRST (funnet med en probe mot ekte Postgres 16): en nyttelast med NUL eller enslig surrogathalvdel ga en RÅ 22P05/22P02-feil og forgiftet kallerens transaksjon (25P02). Nå avvises den FØR databasen, og kallerens transaksjon er brukbar", async () => {
    const nul = String.fromCharCode(0);
    const lone = String.fromCharCode(0xd800);
    const hostile: Array<[string, Record<string, unknown>]> = [
      ["NUL i verdi", { a: `x${nul}y` }],
      ["NUL i nøkkel", { [`k${nul}`]: 1 }],
      ["enslig surrogat i verdi", { a: `x${lone}y` }],
      ["enslig surrogat i nøstet matrise", { a: { b: [`${lone}`] } }]
    ];
    const before = Number(((await db.adminPool.query("SELECT count(*)::int AS n FROM events")).rows[0] as { n: number }).n);
    for (const [name, payload] of hostile) {
      const e = await failure(appendEventV2(db.appPool, council(payload), { now: clock }));
      expect(e, name).toMatchObject({ reason: "envelope_invalid", code: "DB_DATA.CONSTRAINT_VIOLATION" });
    }
    const c = await db.connect("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
      for (const [name, payload] of hostile) expect((await failure(appendEventV2(c, council(payload), { now: clock }))).reason, name).toBe("envelope_invalid");
      expect((await c.query("SELECT 1 AS ok")).rows[0], "klient-modus: transaksjonen er ikke forgiftet").toEqual({ ok: 1 });
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
    expect(Number(((await db.adminPool.query("SELECT count(*)::int AS n FROM events")).rows[0] as { n: number }).n)).toBe(before);
    // et gyldig surrogatpar og vanlig Unicode lagres og leses uendret
    const pair = lone + String.fromCharCode(0xdc00);
    const ok = council({ a: `x${pair}y`, b: "æøå日本語" });
    const r = await appendEventV2(db.appPool, ok, { now: clock });
    expect(r.status).toBe("inserted");
    expect((await row(r.event_id))?.["payload"]).toEqual({ a: `x${pair}y`, b: "æøå日本語" });
  });

  it("feilen gjengir aldri en avvist verdi (verken i melding eller i issues)", async () => {
    const secretish = ["tok", "en=", "ZYXW".repeat(10)].join("");
    const e = await failure(appendEventV2(db.appPool, task({ payload: { ...TASK, outcome: secretish } }), { now: clock }));
    expect(JSON.stringify({ m: e.message, i: e.issues })).not.toContain(secretish);
  });

  it("alle feilkoder utboksen kan gi er registrerte DX0-koder (ingen ny kode utover registeret)", () => {
    const codes = new Set(ERROR_CODE_DEFS.map((d) => d.code as string));
    for (const code of ["DB_DATA.CONSTRAINT_VIOLATION", "DB_DATA.DUPLICATE_DATA", "DB_DATA.RLS_DENY", "DB_DATA.CORRUPT_DATA", "DB_DATA.STALE_DATA", "SECURITY.EXFILTRATION_ATTEMPT", "SECURITY.CROSS_TENANT_ESCAPE"]) expect(codes.has(code), code).toBe(true);
  });
});

describe("appendEventV2: transaksjonell utboks (klient = kallerens transaksjon)", () => {
  const withTenant = async (client: pg.ClientBase, tenant: string): Promise<void> => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
  };

  it("raden er usynlig for andre til kallerens COMMIT, og forsvinner med ROLLBACK (utboks = samme transaksjon som forretningsskrivingen)", async () => {
    const c = await db.connect("app");
    try {
      const committed = task();
      await withTenant(c, TENANT_A);
      expect((await appendEventV2(c, committed, { now: clock })).status).toBe("inserted");
      expect(await row(committed["event_id"] as string)).toBeUndefined(); // ikke committet ennå
      await c.query("COMMIT");
      expect(await row(committed["event_id"] as string)).toBeDefined();

      const rolledBack = task();
      await withTenant(c, TENANT_A);
      expect((await appendEventV2(c, rolledBack, { now: clock })).status).toBe("inserted");
      await c.query("ROLLBACK");
      expect(await row(rolledBack["event_id"] as string)).toBeUndefined();
    } finally {
      await c.end();
    }
  });

  it("uten tenant-kontekst feiler innsettingen LUKKET (RLS_DENY) og ingenting skrives; kallerens transaksjon er fortsatt brukbar (feilen kom før databasen)", async () => {
    const c = await db.connect("app");
    try {
      const input = task();
      await c.query("BEGIN");
      const e = await failure(appendEventV2(c, input, { now: clock }));
      expect(e).toMatchObject({ reason: "tenant_context_missing", code: "DB_DATA.RLS_DENY" });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual({ ok: 1 }); // ikke forgiftet
      await c.query("ROLLBACK");
      expect(await row(input["event_id"] as string)).toBeUndefined();
    } finally {
      await c.end();
    }
  });

  it("feil tenant-kontekst: en klient i B kan ikke skrive en hendelse for A (CROSS_TENANT_ESCAPE), og ingenting skrives", async () => {
    const c = await db.connect("app");
    try {
      const input = task({ tenant_id: TENANT_A });
      await withTenant(c, TENANT_B);
      const e = await failure(appendEventV2(c, input, { now: clock }));
      expect(e).toMatchObject({ reason: "tenant_context_mismatch", code: "SECURITY.CROSS_TENANT_ESCAPE" });
      await c.query("ROLLBACK");
      expect(await row(input["event_id"] as string)).toBeUndefined();
    } finally {
      await c.end();
    }
  });

  it("RLS er bakstopperen: selv om forhåndssjekken lures (konteksten ser riktig ut, men er feil i databasen), avvises raden av RLS (42501) og feilen mappes til RLS_DENY", async () => {
    const real = await db.connect("app");
    try {
      await withTenant(real, TENANT_B);
      // En klient-omslag som svarer «A» på forhåndssjekken, men sender INSERT til en økt der konteksten er B.
      const liar = {
        query: (text: unknown, params?: unknown) => {
          if (typeof text === "string" && /current_setting\('jarvis\.tenant_id'/.test(text)) return Promise.resolve({ rows: [{ tenant: TENANT_A }], rowCount: 1 });
          return (real.query as (t: unknown, p?: unknown) => Promise<unknown>).call(real, text, params);
        }
      } as unknown as pg.ClientBase;
      const input = task({ tenant_id: TENANT_A });
      const e = await failure(appendEventV2(liar, input, { now: clock }));
      expect(e).toMatchObject({ reason: "rls_denied", code: "DB_DATA.RLS_DENY" });
      await real.query("ROLLBACK");
      expect(await row(input["event_id"] as string)).toBeUndefined();
    } finally {
      await real.end();
    }
  });

  it("en ikke-pooled `pg.Client` fungerer som pool-klient (samme kodevei)", async () => {
    const c = await db.connect("app");
    try {
      const input = task();
      await withTenant(c, TENANT_A);
      expect((await appendEventV2(c, input, { now: clock })).status).toBe("inserted");
      await c.query("COMMIT");
      expect(await row(input["event_id"] as string)).toBeDefined();
    } finally {
      await c.end();
    }
  });
});

describe("appendEventV2: idempotens og eksplisitt konflikt", () => {
  it("samme dedupe_key og samme innhold to ganger (ny event_id, nytt tidspunkt, nye spor-ID-er) gir ÉN rad og `duplicate` med den første radens event_id", async () => {
    const first = task();
    const r1 = await appendEventV2(db.appPool, first, { now: clock });
    const retry = { ...first, event_id: uuid(), observed_at: "2026-12-01T10:00:08.000Z", trace_id: hex(32), span_id: hex(16) };
    const r2 = await appendEventV2(db.appPool, retry, { now: clock });
    expect(r1.status).toBe("inserted");
    expect(r2).toMatchObject({ status: "duplicate", event_id: first["event_id"], content_digest: (r1 as { content_digest: string }).content_digest });
    expect(await countByKey(TENANT_A, first["dedupe_key"] as string)).toBe(1);
    expect(await row(retry.event_id)).toBeUndefined();
  });

  it("samme dedupe_key med ANNET innhold er en eksplisitt `conflict` (aldri et stille duplikat): raden er uendret og feilkoden er DB_DATA.DUPLICATE_DATA", async () => {
    const first = task();
    await appendEventV2(db.appPool, first, { now: clock });
    const stored = (await row(first["event_id"] as string)) as Record<string, unknown>;
    for (const patch of [{ payload: { ...TASK, outcome: "FAILED" } }, { task_id: "other-task" }, { occurred_at: "2026-12-01T09:59:00.000Z" }, { actor_ref: "user:other" }, { memory_space_id: "business" }, { trust_level: "trusted" }]) {
      const r = await appendEventV2(db.appPool, { ...first, event_id: uuid(), ...patch }, { now: clock });
      expect(r, JSON.stringify(patch)).toMatchObject({ status: "conflict", reason: "content_differs", event_id: first["event_id"], error_code: "DB_DATA.DUPLICATE_DATA" });
    }
    expect(await countByKey(TENANT_A, first["dedupe_key"] as string)).toBe(1);
    expect(await row(first["event_id"] as string)).toEqual(stored);
  });

  it("konflikten revideres (audit_events, `event.dedupe_conflict`) uten nyttelast, i samme transaksjon", async () => {
    const first = task({ task_id: "task-audit" });
    await appendEventV2(db.appPool, first, { now: clock });
    const second: Record<string, unknown> = { ...first, event_id: uuid(), payload: { ...TASK, outcome: "FAILED" } };
    const r = await appendEventV2(db.appPool, second, { now: clock });
    expect(r.status).toBe("conflict");
    const audit = (await db.adminPool.query("SELECT type, decision, reason, tenant_id, task_id, trace_id, payload FROM audit_events WHERE type = 'event.dedupe_conflict' AND payload->>'dedupe_key' = $1", [first["dedupe_key"]])).rows as Array<Record<string, unknown>>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ type: "event.dedupe_conflict", reason: "content_differs", tenant_id: TENANT_A, task_id: "task-audit", trace_id: second["trace_id"] });
    expect(JSON.stringify(audit[0]?.["payload"])).not.toContain("FAILED");
    expect(audit[0]?.["payload"]).toMatchObject({ event_type: "TaskCompleted", existing_event_id: first["event_id"] });
  });

  it("dedupe er per tenant: samme nøkkel i B er en egen hendelse (to rader), og B ser aldri A sin", async () => {
    const key = `shared-key-${randomUUID().slice(0, 8)}`;
    const a = await appendEventV2(db.appPool, task({ dedupe_key: key }), { now: clock });
    const b = await appendEventV2(db.appPool, task({ dedupe_key: key, tenant_id: TENANT_B, actor_ref: `user:${PERSON_B}` }), { now: clock });
    expect([a.status, b.status]).toEqual(["inserted", "inserted"]);
    expect(await countByKey(TENANT_A, key)).toBe(1);
    expect(await countByKey(TENANT_B, key)).toBe(1);
  });

  it("en eksisterende v1-rad med samme nøkkel kan ikke sammenlignes på innhold: eksplisitt konflikt (existing_row_is_v1), aldri `duplicate`", async () => {
    const key = `v1-key-${randomUUID().slice(0, 8)}`;
    await db.adminPool.query("INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at) VALUES ($1, $2, $3, 'ai_council', 'council_result', 'internal', '{}', now())", [uuid(), key, TENANT_A]);
    const r = await appendEventV2(db.appPool, task({ dedupe_key: key }), { now: clock });
    expect(r).toMatchObject({ status: "conflict", reason: "existing_row_is_v1", error_code: "DB_DATA.DUPLICATE_DATA" });
  });

  it("samme event_id med en annen nøkkel er en eksplisitt konflikt (event_id_taken) som IKKE avbryter kallerens transaksjon", async () => {
    const first = task();
    await appendEventV2(db.appPool, first, { now: clock });
    const c = await db.connect("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
      const r = await appendEventV2(c, task({ event_id: first["event_id"] }), { now: clock });
      expect(r).toMatchObject({ status: "conflict", reason: "event_id_taken", error_code: "DB_DATA.DUPLICATE_DATA" });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual({ ok: 1 }); // transaksjonen lever
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });

  it("samtidige skrivinger av samme hendelse (10 parallelle): nøyaktig én `inserted`, resten `duplicate`, én rad", async () => {
    const base = task();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => appendEventV2(db.appPool, { ...base, event_id: i === 0 ? base["event_id"] : uuid(), trace_id: hex(32) }, { now: clock })));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual(["duplicate", "duplicate", "duplicate", "duplicate", "duplicate", "duplicate", "duplicate", "duplicate", "duplicate", "inserted"]);
    expect(await countByKey(TENANT_A, base["dedupe_key"] as string)).toBe(1);
    const ids = new Set(results.map((r) => r.event_id));
    expect(ids.size).toBe(1);
  });
});

describe("appendEventV2: nyttelastvakten AVVISER hemmeligheter (aldri redigering)", () => {
  const rejectedFor = async (payload: Record<string, unknown>, patch: Record<string, unknown> = {}): Promise<EventOutboxError> => failure(appendEventV2(db.appPool, council(payload, patch), { now: clock }));

  it("kjente hemmelighetsformer i en nyttelast (token, privat nøkkel, passordfrase, kortnummer) avvises med SECURITY.EXFILTRATION_ATTEMPT og ingenting skrives", async () => {
    for (const [name, payload] of [
      ["token", { note: secretValues.token() }],
      ["privat nøkkel", { note: secretValues.privateKey() }],
      ["passordfrase", { note: secretValues.named() }],
      ["kortnummer som tekst", { note: secretValues.card() }]
      // (Et kortnummer lagret som et JSON-TALL skannes ikke: SEC2 skanner tall kun under sterke nøkkelnavn, fordi 13-sifrede epoch-ms-tall ellers ga ca. 11 % falske kortnummertreff. Kjent grense, se runbooken.)
    ] as const) {
      const input = council({ ...payload });
      const e = await failure(appendEventV2(db.appPool, input, { now: clock }));
      expect(e, name).toMatchObject({ reason: "payload_secret_detected", code: "SECURITY.EXFILTRATION_ATTEMPT" });
      expect(await row(input["event_id"] as string), name).toBeUndefined();
    }
  });

  it("nøkkel/verdi-hemmeligheter i et objekt (der JSON skiller nøkkel og verdi med anførselstegn) fanges også: strukturell skanning, ikke bare tekstskanning av JSON", async () => {
    for (const payload of [
      { api_key: ["abcd", "ef0123456789"].join("") },
      { nested: { deeper: [{ client_secret: ["s3cr3t", "VALUE12345"].join("") }] } },
      { list: [secretValues.token()] },
      { [secretValues.token()]: 1 }
    ]) {
      expect((await rejectedFor(payload)).reason, JSON.stringify(Object.keys(payload))).toBe("payload_secret_detected");
    }
  });

  it("det gjelder også ID-lignende felt: en dedupe_key, en aktør-ID eller en ref-ID som ser ut som et token avvises", async () => {
    const token = secretValues.token();
    expect((await failure(appendEventV2(db.appPool, task({ dedupe_key: token }), { now: clock }))).reason).toBe("payload_secret_detected");
    expect((await failure(appendEventV2(db.appPool, task({ actor_ref: `service:${token}` }), { now: clock }))).reason).toBe("payload_secret_detected");
    expect((await failure(appendEventV2(db.appPool, task({ payload: { ...TASK, outcome_ref: { kind: "tool_execution", id: token } } }), { now: clock }))).reason).toBe("payload_secret_detected");
  });

  it("feilen og revisjonen bærer kun funntyper, aldri verdien; avvisningen revideres (`event.append_rejected`) i pool-modus", async () => {
    const token = secretValues.token();
    const input = council({ note: token });
    const e = await failure(appendEventV2(db.appPool, input, { now: clock }));
    expect(JSON.stringify({ m: e.message, i: e.issues })).not.toContain(token);
    expect(e.issues.some((i) => i.code === "secret:github_token")).toBe(true);
    const audit = (await db.adminPool.query("SELECT type, reason, payload, task_id, trace_id FROM audit_events WHERE type = 'event.append_rejected' AND trace_id = $1", [input["trace_id"]])).rows as Array<Record<string, unknown>>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ type: "event.append_rejected", reason: "payload_secret_detected" });
    expect(JSON.stringify(audit[0])).not.toContain(token);
    expect(audit[0]?.["payload"]).toMatchObject({ event_type: "council_result", kinds: ["github_token"] });
  });

  it("rene nyttelaster med tall, tider og ID-er passerer (ingen falske avvisninger for vanlig typet innhold)", async () => {
    expect((await appendEventV2(db.appPool, task({ payload: { ...TASK, duration_ms: 5000, attempt: 2, started_at: "2026-12-01T09:59:55.000Z" } }), { now: clock })).status).toBe("inserted");
    expect((await appendEventV2(db.appPool, council({ winner: "local", rounds: [1, 2, 3], note: "Alt gikk bra", pct: 0.75 }), { now: clock })).status).toBe("inserted");
  });

  it("vakten er en PORT: en injisert vakt avgjør (avviser alt / godtar alt), og en vakt som kaster er også en avvisning (lukket)", async () => {
    const denyAll: PayloadGuard = { check: () => ({ ok: false, kinds: ["custom_rule"] }) };
    const allowAll: PayloadGuard = { check: () => ({ ok: true, kinds: [] }) };
    const thrower: PayloadGuard = { check: () => { throw new Error("guard_down"); } };
    expect((await failure(appendEventV2(db.appPool, task(), { now: clock, guard: denyAll }))).issues.some((i) => i.code === "secret:custom_rule")).toBe(true);
    expect((await appendEventV2(db.appPool, council({ note: secretValues.token() }), { now: clock, guard: allowAll })).status).toBe("inserted");
    const guardDown = await failure(appendEventV2(db.appPool, task(), { now: clock, guard: thrower }));
    expect(guardDown).toMatchObject({ reason: "payload_guard_failed", code: "WORKER_INFRA.STATE_UNKNOWN" });
    expect(guardDown.message).not.toContain("guard_down");
    expect(secretScanPayloadGuard.check("ingen hemmeligheter her")).toEqual({ ok: true, kinds: [] });
    expect(secretScanPayloadGuard.check(secretValues.token()).ok).toBe(false);
  });
});

describe("appendEventV2: v1 røres ikke", () => {
  it("withTenantTransaction og pool-modus bruker samme RLS som før: en pool-skriving for A er synlig for A og ikke for B", async () => {
    const input = task();
    await appendEventV2(db.appPool, input, { now: clock });
    const a = await withTenantTransaction(db.appPool, TENANT_A, (c) => c.query("SELECT count(*)::int AS n FROM events WHERE event_id = $1", [input["event_id"]]));
    const b = await withTenantTransaction(db.appPool, TENANT_B, (c) => c.query("SELECT count(*)::int AS n FROM events WHERE event_id = $1", [input["event_id"]]));
    expect([a.rows[0], b.rows[0]]).toEqual([{ n: 1 }, { n: 0 }]);
  });

  it("resultattypen er en lukket union (inserted | duplicate | conflict)", async () => {
    const r: AppendEventResult = await appendEventV2(db.appPool, task(), { now: clock });
    expect(["inserted", "duplicate", "conflict"]).toContain(r.status);
  });
});
