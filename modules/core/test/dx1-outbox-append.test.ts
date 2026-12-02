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

// ---------------------------------------------------------------------------------------------------------------------
// FIKS-RUNDE 1 (uavhengig review: MEDIUM-2, L1, L2, L3, L4). Testene under er skrevet rød-først mot forrige tipp (cd6a75fb).
// ---------------------------------------------------------------------------------------------------------------------

const BACKSLASH = String.fromCharCode(92);
const totalEvents = async (): Promise<number> => Number(((await db.adminPool.query("SELECT count(*)::int AS n FROM events")).rows[0] as { n: number }).n);

interface AuditRow {
  type: string;
  reason: string | null;
  person_id: string;
  session_id: string | null;
  task_id: string | null;
  trace_id: string | null;
  payload: Record<string, unknown>;
  whole: string;
}
const AUDIT_COLUMNS = "a.type, a.reason, a.person_id, a.session_id, a.task_id, a.trace_id, a.payload, row_to_json(a)::text AS whole";
const rejectionAudits = async (traceId: string): Promise<AuditRow[]> =>
  (await db.adminPool.query(`SELECT ${AUDIT_COLUMNS} FROM audit_events a WHERE a.type = 'event.append_rejected' AND a.trace_id = $1 ORDER BY a.audit_id`, [traceId])).rows as AuditRow[];
const conflictAudits = async (dedupeKey: string): Promise<AuditRow[]> =>
  (await db.adminPool.query(`SELECT ${AUDIT_COLUMNS} FROM audit_events a WHERE a.type = 'event.dedupe_conflict' AND a.payload->>'dedupe_key' = $1 ORDER BY a.audit_id`, [dedupeKey])).rows as AuditRow[];

/** Kallerens transaksjon: BEGIN + tenant-kontekst på en egen tilkobling; `fn` committer selv (en åpen transaksjon rulles tilbake når tilkoblingen lukkes). */
async function clientTx<V>(tenant: string, fn: (c: pg.Client) => Promise<V>): Promise<V> {
  const c = await db.connect("app");
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    return await fn(c);
  } finally {
    await c.end();
  }
}

type InsertHook = (params: unknown[]) => { params: unknown[] } | { reject: Error } | { result: { rows: unknown[]; rowCount: number } };

/**
 * Omslag rundt en klient: ALT går videre til ekte Postgres, bortsett fra `INSERT INTO events`, som `hook` kan endre (bytte én parameter, slik at en verdi som databasen avviser når frem selv om kontrakten hadde avvist den: feilen kommer
 * fra den EKTE databasen) eller avvise med en syntetisk feil.
 */
function interceptInsert(real: pg.ClientBase, hook: InsertHook, rejectOther?: (text: string) => Error | undefined): pg.ClientBase {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "query") {
        return (text: unknown, params?: unknown[]): unknown => {
          const call = (args: unknown[]): unknown => (target.query as (...a: unknown[]) => unknown).apply(target, args);
          const refused = typeof text === "string" ? rejectOther?.(text) : undefined;
          if (refused !== undefined) return Promise.reject(refused); // en annen setning enn INSERT som skal feile (f.eks. en tilbakerulling som ikke lar seg gjøre)
          if (typeof text === "string" && /^\s*INSERT INTO events\b/.test(text) && Array.isArray(params)) {
            const r = hook(params);
            if ("reject" in r) return Promise.reject(r.reject);
            if ("result" in r) return Promise.resolve(r.result); // INSERT-en kjøres aldri: kun for å nå grenen «ingen rad satt inn og ingen rad å peke på»
            return call([text, r.params]);
          }
          return params === undefined ? call([text]) : call([text, params]);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}

function interceptInsertPool(real: pg.Pool, hook: InsertHook): pg.Pool {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") return async (): Promise<pg.ClientBase> => interceptInsert(await target.connect(), hook);
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as pg.Pool;
}

/** Bytter parameter `index` i INSERT-en (rekkefølgen er `insertAndResolve`s: 0 event_id, 1 idempotency_key, 9 payload som JSON-tekst, 10 occurred_at). `expected` MÅ stå der, så en endret rekkefølge gir en tydelig feil. */
const swapParam =
  (index: number, expected: unknown, replacement: unknown): InsertHook =>
  (params) => {
    if (params[index] !== expected) throw new Error(`INSERT-parameterrekkefølgen er endret: [${index}] var ${JSON.stringify(params[index])}, forventet ${JSON.stringify(expected)}`);
    const copy = [...params];
    copy[index] = replacement;
    return { params: copy };
  };

const ok1 = { ok: 1 };

describe("FIKS-RUNDE 1 (MEDIUM-2): år 0000 og andre klasse 22-feil gir stabile DX0-feil, aldri en rå databasefeil", () => {
  const ZERO = "0000-01-01T00:00:00Z";

  it("år 0000 avvises av kontrakten FØR databasen i pool- og klient-modus (envelope_invalid, ingenting skrives, kallerens transaksjon er ikke avbrutt); 0001-01-01T00:00:00Z er grensen som virker og lagres", async () => {
    const before = await totalEvents();
    const e1 = await failure(appendEventV2(db.appPool, task({ occurred_at: ZERO, observed_at: ZERO }), { now: clock }));
    expect(e1).toMatchObject({ reason: "envelope_invalid", code: "DB_DATA.CONSTRAINT_VIOLATION" });
    expect(e1.issues).toEqual(expect.arrayContaining([{ path: "occurred_at", code: "instant_out_of_range" }, { path: "observed_at", code: "instant_out_of_range" }]));
    const earliest = task({ occurred_at: "0001-01-01T00:00:00Z", observed_at: "0001-01-01T00:00:00Z" });
    await clientTx(TENANT_A, async (c) => {
      const e2 = await failure(appendEventV2(c, task({ occurred_at: ZERO, observed_at: ZERO }), { now: clock }));
      expect(e2.reason).toBe("envelope_invalid");
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1); // en forutsigbar kontraktfeil kommer FØR databasen: transaksjonen er ikke avbrutt
      expect((await appendEventV2(c, earliest, { now: clock })).status).toBe("inserted");
      await c.query("COMMIT");
    });
    expect(await totalEvents()).toBe(before + 1);
    const stored = (await db.adminPool.query("SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS t FROM events WHERE event_id = $1", [earliest["event_id"]])).rows[0] as { t: string };
    expect(stored.t).toBe("0001-01-01T00:00:00.000Z");
  });

  const CLASS22: Array<[string, string, (input: Record<string, unknown>) => InsertHook]> = [
    ["22008: år 0000 slipper forbi kontrakten", "22008", () => swapParam(10, "2026-12-01T10:00:00.000Z", "0000-01-01T00:00:00.000Z")],
    ["22P05: NUL-escape i jsonb-teksten", "22P05", () => swapParam(9, JSON.stringify({ n: 1 }), `{"a":"${BACKSLASH}u0000"}`)],
    ["22P02: ugyldig uuid", "22P02", (input) => swapParam(0, input["event_id"], "not-a-uuid")]
  ];

  it.each(CLASS22)("%s: gir db_constraint_violation med SQLSTATE som token (aldri en rå databasefeil) i POOL-modus, og ingenting lagres", async (_name, sqlstate, hook) => {
    const input = council({ n: 1 });
    const e = await failure(appendEventV2(interceptInsertPool(db.appPool, hook(input)), input, { now: clock }));
    expect(e).toMatchObject({ reason: "db_constraint_violation", code: "DB_DATA.CONSTRAINT_VIOLATION", issues: [{ path: "db", code: `pg_${sqlstate}` }] });
    expect(isErrorCode(e.code)).toBe(true);
    expect(await row(input["event_id"] as string)).toBeUndefined();
    expect(await countByKey(TENANT_A, input["dedupe_key"] as string)).toBe(0);
  });

  it.each(CLASS22)("%s: mappes likedan i KLIENT-modus, og kallerens transaksjon er brukbar etterpå (savepointet rulles tilbake): en gyldig hendelse i SAMME transaksjon committes, den mislykkede finnes ikke", async (_name, sqlstate, hook) => {
    const bad = council({ n: 1 });
    const good = task();
    await clientTx(TENANT_A, async (c) => {
      const e = await failure(appendEventV2(interceptInsert(c, hook(bad)), bad, { now: clock }));
      expect(e).toMatchObject({ reason: "db_constraint_violation", code: "DB_DATA.CONSTRAINT_VIOLATION", issues: [{ path: "db", code: `pg_${sqlstate}` }] });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      expect((await appendEventV2(c, good, { now: clock })).status).toBe("inserted");
      await c.query("COMMIT");
    });
    expect(await row(bad["event_id"] as string)).toBeUndefined();
    expect(await row(good["event_id"] as string)).toBeDefined();
  });

  it("andre feilkoder er IKKE klasse 22 og gjenmerkes ikke: en retrybar serialiseringsfeil (40001) og en EKTE not-null-feil (23502) kastes URØRT, og kallerens transaksjon er brukbar etterpå", async () => {
    const synthetic = Object.assign(new Error("syntetisk"), { code: "40001" });
    const input = task();
    await clientTx(TENANT_A, async (c) => {
      const serialization = await appendEventV2(interceptInsert(c, () => ({ reject: synthetic })), input, { now: clock }).catch((e: unknown) => e);
      expect(serialization).toBe(synthetic);
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      const notNull = await appendEventV2(interceptInsert(c, swapParam(1, input["dedupe_key"], null)), input, { now: clock }).catch((e: unknown) => e);
      expect(notNull).not.toBeInstanceOf(EventOutboxError);
      expect(notNull).toMatchObject({ code: "23502" });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
    });
    expect(await row(input["event_id"] as string)).toBeUndefined();
  });

  it("kan savepointet ikke rulles tilbake (tilkoblingen er død), kastes den OPPRINNELIGE feilen uendret: den tolkes ikke og mappes ikke", async () => {
    const original = Object.assign(new Error("opprinnelig"), { code: "22008" });
    const dead = Object.assign(new Error("tilkobling død"), { code: "08006" });
    const input = task();
    await clientTx(TENANT_A, async (c) => {
      const wrapped = interceptInsert(c, () => ({ reject: original }), (text) => (/^ROLLBACK TO SAVEPOINT dx1_outbox_insert/.test(text) ? dead : undefined));
      const thrown = await appendEventV2(wrapped, input, { now: clock }).catch((e: unknown) => e);
      expect(thrown).toBe(original);
      await c.query("ROLLBACK");
    });
    expect(await row(input["event_id"] as string)).toBeUndefined();
  });

  it("fiendtlige feilformer fra databasen: et begrensningsnavn som ikke ligner et identifikatornavn gjengis ALDRI (`unique:unknown`), og en SQLSTATE i feil format tolkes ikke som klasse 22 (kastes uendret)", async () => {
    const token = secretValues.token();
    const unique = (constraint?: unknown): Error => Object.assign(new Error("x"), { code: "23505", ...(constraint !== undefined ? { constraint } : {}) });
    const cases: Array<[string, Error, string]> = [
      ["fiendtlig begrensningsnavn", unique(`Hostile ${token}`), "unique:unknown"],
      ["for langt begrensningsnavn", unique(`a${"b".repeat(63)}`), "unique:unknown"],
      ["manglende begrensningsnavn", unique(), "unique:unknown"],
      ["begrensningsnavn som ikke er tekst", unique(5), "unique:unknown"],
      ["et vanlig navn gjengis", unique("some_other_key"), "unique:some_other_key"],
      ["en annen klasse 22-kode i riktig format", Object.assign(new Error("x"), { code: "22000" }), "pg_22000"]
    ];
    for (const [name, error, code] of cases) {
      const e = await failure(appendEventV2(interceptInsertPool(db.appPool, () => ({ reject: error })), task(), { now: clock }));
      expect(e, name).toMatchObject({ reason: "db_constraint_violation", issues: [{ path: "db", code }] });
      expect(JSON.stringify({ m: e.message, i: e.issues }), name).not.toContain(token);
    }
    for (const code of ["22abc", "220000000", "22", "2200A "]) {
      const malformed = Object.assign(new Error("x"), { code });
      const thrown = await appendEventV2(interceptInsertPool(db.appPool, () => ({ reject: malformed })), task(), { now: clock }).catch((e: unknown) => e);
      expect(thrown, code).toBe(malformed);
    }
  });

  it("en klient UTEN åpen transaksjon (autocommit, tenant-kontekst på økten) virker som før: SAVEPOINT er ikke mulig (25P01), så skrivingen går uten savepoint, og resultater og feil er de samme", async () => {
    const c = await db.connect("app");
    try {
      await c.query("SELECT set_config('jarvis.tenant_id', $1, false)", [TENANT_A]);
      const first = task();
      expect((await appendEventV2(c, first, { now: clock })).status).toBe("inserted");
      expect(await row(first["event_id"] as string)).toBeDefined(); // autocommit: committet umiddelbart
      expect((await appendEventV2(c, { ...first, event_id: uuid() }, { now: clock })).status).toBe("duplicate");
      expect(await appendEventV2(c, task({ event_id: first["event_id"] }), { now: clock })).toMatchObject({ status: "conflict", reason: "event_id_taken" });
      const bad = task();
      const e = await failure(appendEventV2(interceptInsert(c, swapParam(10, "2026-12-01T10:00:00.000Z", "0000-01-01T00:00:00.000Z")), bad, { now: clock }));
      expect(e).toMatchObject({ reason: "db_constraint_violation", issues: [{ path: "db", code: "pg_22008" }] });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
    } finally {
      await c.end();
    }
  });
});

describe("FIKS-RUNDE 1 (L3): ON CONFLICT har MÅL (tenant, nøkkel); andre unikhetsbrudd skjules ikke som `conflict`", () => {
  it("PR4: identitetssekvensen bak max(seq) gir et unikhetsbrudd på events_seq_key som KASTES (db_constraint_violation, token unique:events_seq_key), ikke `conflict/event_id_taken`; ingenting lagres, ingen dedupe_conflict revideres, kallerens transaksjon står", async () => {
    await appendEventV2(db.appPool, task(), { now: clock });
    const maxSeq = BigInt(((await db.adminPool.query("SELECT max(seq)::text AS m FROM events")).rows[0] as { m: string }).m);
    const setSequence = async (value: bigint): Promise<void> => {
      await db.adminPool.query("SELECT setval('events_seq_seq', $1::bigint, true)", [value.toString()]);
    };
    try {
      await setSequence(maxSeq - 1n); // neste nextval = maxSeq: kolliderer med den høyeste raden (slik en sekvens bak dataene ser ut, f.eks. etter en restore uten setval)
      const viaPool = task();
      const e1 = await failure(appendEventV2(db.appPool, viaPool, { now: clock }));
      expect(e1).toMatchObject({ reason: "db_constraint_violation", code: "DB_DATA.CONSTRAINT_VIOLATION", issues: [{ path: "db", code: "unique:events_seq_key" }] });
      expect(await row(viaPool["event_id"] as string)).toBeUndefined();
      expect(await conflictAudits(viaPool["dedupe_key"] as string)).toHaveLength(0);

      await setSequence(maxSeq - 1n);
      const viaClient = task();
      const after = task();
      await clientTx(TENANT_A, async (c) => {
        const e2 = await failure(appendEventV2(c, viaClient, { now: clock }));
        expect(e2).toMatchObject({ reason: "db_constraint_violation", issues: [{ path: "db", code: "unique:events_seq_key" }] });
        expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
        // nextval rulles ikke tilbake: sekvensen er gått forbi kollisjonen, så neste skriving i SAMME transaksjon virker
        expect((await appendEventV2(c, after, { now: clock })).status).toBe("inserted");
        await c.query("COMMIT");
      });
      expect(await row(viaClient["event_id"] as string)).toBeUndefined();
      expect(await row(after["event_id"] as string)).toBeDefined();
      expect(await conflictAudits(viaClient["dedupe_key"] as string)).toHaveLength(0);
    } finally {
      await setSequence(maxSeq + 100n);
    }
  });

  it("en UFORKLART no-op (INSERT-en setter ikke inn noen rad, og det finnes ingen rad å peke på) KASTES som db_constraint_violation (token insert_not_applied), aldri gjettet som en konflikt eller et duplikat; i klient-modus står kallerens transaksjon", async () => {
    const none: InsertHook = () => ({ result: { rows: [], rowCount: 0 } });
    const viaPool = task();
    expect(await failure(appendEventV2(interceptInsertPool(db.appPool, none), viaPool, { now: clock }))).toMatchObject({ reason: "db_constraint_violation", code: "DB_DATA.CONSTRAINT_VIOLATION", issues: [{ path: "db", code: "insert_not_applied" }] });
    const viaClient = task();
    await clientTx(TENANT_A, async (c) => {
      expect(await failure(appendEventV2(interceptInsert(c, none), viaClient, { now: clock }))).toMatchObject({ reason: "db_constraint_violation", issues: [{ path: "db", code: "insert_not_applied" }] });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      await c.query("COMMIT");
    });
    expect(await row(viaPool["event_id"] as string)).toBeUndefined();
    expect(await row(viaClient["event_id"] as string)).toBeUndefined();
    expect(await conflictAudits(viaPool["dedupe_key"] as string)).toHaveLength(0);
  });

  it("event_id er opptatt: `conflict/event_id_taken` som RESULTAT (aldri unntak) i pool- og klient-modus, både når raden er i EGEN tenant og når den tilhører en ANNEN tenant som RLS skjuler (kjent eksistensorakel, I5): kallerens transaksjon står, og konflikten revideres i den skrivende tenanten", async () => {
    const owner = task();
    await appendEventV2(db.appPool, owner, { now: clock });
    const sameTenant = task({ event_id: owner["event_id"] });
    expect(await appendEventV2(db.appPool, sameTenant, { now: clock })).toMatchObject({ status: "conflict", reason: "event_id_taken", event_id: owner["event_id"], error_code: "DB_DATA.DUPLICATE_DATA" });
    expect(await conflictAudits(sameTenant["dedupe_key"] as string)).toMatchObject([{ reason: "event_id_taken" }]);

    const foreignViaPool = task({ event_id: owner["event_id"], tenant_id: TENANT_B, actor_ref: `user:${PERSON_B}` });
    expect(await appendEventV2(db.appPool, foreignViaPool, { now: clock })).toMatchObject({ status: "conflict", reason: "event_id_taken", event_id: owner["event_id"] });
    expect(await conflictAudits(foreignViaPool["dedupe_key"] as string)).toHaveLength(1);

    const foreignViaClient = task({ event_id: owner["event_id"], tenant_id: TENANT_B, actor_ref: `user:${PERSON_B}` });
    await clientTx(TENANT_B, async (c) => {
      expect(await appendEventV2(c, foreignViaClient, { now: clock })).toMatchObject({ status: "conflict", reason: "event_id_taken" });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      await c.query("COMMIT");
    });
    expect(await conflictAudits(foreignViaClient["dedupe_key"] as string)).toHaveLength(1);
    expect(await countByKey(TENANT_B, foreignViaPool["dedupe_key"] as string)).toBe(0);
    expect(await countByKey(TENANT_B, foreignViaClient["dedupe_key"] as string)).toBe(0);
    expect(((await row(owner["event_id"] as string)) as Record<string, unknown>)["tenant_id"]).toBe(TENANT_A);
  });
});

describe("FIKS-RUNDE 1 (L1): vakten ser også task_id og session_id; en avvisning ekkoer aldri det flaggede feltet i revisjonen", () => {
  const CASES: Array<[string, (token: string) => Record<string, unknown>, Partial<AuditRow>]> = [
    ["task_id", (t) => ({ task_id: t }), { task_id: null }],
    ["session_id", (t) => ({ session_id: t }), { session_id: null }],
    ["actor_ref (user:)", (t) => ({ actor_ref: `user:${t}` }), { person_id: "system" }]
  ];

  it.each(CASES)("%s med et token avvises (pool): payload_secret_detected, ingen rad, revidert avvisning UTEN tokenet i noen kolonne", async (_name, patchOf, expectedAudit) => {
    const token = secretValues.token();
    const input = task(patchOf(token));
    const e = await failure(appendEventV2(db.appPool, input, { now: clock }));
    expect(e).toMatchObject({ reason: "payload_secret_detected", code: "SECURITY.EXFILTRATION_ATTEMPT" });
    expect(JSON.stringify({ m: e.message, i: e.issues })).not.toContain(token);
    expect(await row(input["event_id"] as string)).toBeUndefined();
    const audits = await rejectionAudits(input["trace_id"] as string);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ reason: "payload_secret_detected", ...expectedAudit });
    expect(audits[0]?.whole).not.toContain(token);
    expect(audits[0]?.payload).toMatchObject({ event_type: "TaskCompleted", kinds: ["github_token"] });
  });

  it.each(CASES)("%s med et token avvises også i KLIENT-modus: revisjonen skrives i kallerens transaksjon (uten tokenet), ingen rad, og transaksjonen er brukbar", async (_name, patchOf, expectedAudit) => {
    const token = secretValues.token();
    const input = task(patchOf(token));
    await clientTx(TENANT_A, async (c) => {
      expect((await failure(appendEventV2(c, input, { now: clock }))).reason).toBe("payload_secret_detected");
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      await c.query("COMMIT");
    });
    expect(await row(input["event_id"] as string)).toBeUndefined();
    const audits = await rejectionAudits(input["trace_id"] as string);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ reason: "payload_secret_detected", ...expectedAudit });
    expect(audits[0]?.whole).not.toContain(token);
  });

  it("kontroll: RENE task_id/session_id beholdes i revisjonen av en avvisning (korrelasjonen er bevart), og en ren `user:`-aktør gir personen", async () => {
    const input = task({ event_type: "council_result", source_system: "core.model-gateway", payload: { note: secretValues.token() }, task_id: "task-ok", session_id: "sess-ok" });
    await failure(appendEventV2(db.appPool, input, { now: clock }));
    expect((await rejectionAudits(input["trace_id"] as string))[0]).toMatchObject({ task_id: "task-ok", session_id: "sess-ok", person_id: PERSON_A });
  });

  it("revisjonen av en avvisning bruker OGSÅ standardskanneren på ID-ene, ikke bare den injiserte vakten: en vakt som kun avviser nyttelasten slipper ikke et token-formet task_id inn i audit-kolonnene", async () => {
    const payloadOnly: PayloadGuard = { check: (subject) => (typeof subject === "object" && subject !== null && "payload" in subject ? { ok: false, kinds: ["custom_rule"] } : { ok: true, kinds: [] }) };
    const token = secretValues.token();
    const input = task({ task_id: token, session_id: "sess-fine" });
    expect((await failure(appendEventV2(db.appPool, input, { now: clock, guard: payloadOnly }))).reason).toBe("payload_secret_detected");
    const audit = (await rejectionAudits(input["trace_id"] as string))[0];
    expect(audit).toMatchObject({ task_id: null, session_id: "sess-fine" });
    expect(audit?.whole).not.toContain(token);
  });

  it("en injisert vakt som avviser en ID får heller ikke ID-en kopiert til revisjonen (vakten brukes også på ID-ene som skal i audit-kolonnene); vakten som kaster gir `system`/ingen ID-er", async () => {
    const flagged = "flagged-task-1";
    const picky: PayloadGuard = {
      check: (subject) => {
        const text = JSON.stringify(subject);
        return text.includes(flagged) ? { ok: false, kinds: ["custom_rule"] } : { ok: true, kinds: [] };
      }
    };
    const input = task({ task_id: flagged, session_id: "sess-fine" });
    await failure(appendEventV2(db.appPool, input, { now: clock, guard: picky }));
    expect((await rejectionAudits(input["trace_id"] as string))[0]).toMatchObject({ task_id: null, session_id: "sess-fine", reason: "payload_secret_detected" });
    const thrower: PayloadGuard = { check: () => { throw new Error("guard_down"); } };
    const input2 = task({ task_id: "task-x", session_id: "sess-x" });
    expect((await failure(appendEventV2(db.appPool, input2, { now: clock, guard: thrower }))).reason).toBe("payload_guard_failed");
    expect((await rejectionAudits(input2["trace_id"] as string))[0]).toMatchObject({ task_id: null, session_id: null, person_id: "system", reason: "payload_guard_failed" });
  });
});

describe("FIKS-RUNDE 1 (L2): nyttelasten klones rett etter parse, så vakt, digest og INSERT ser SAMME innhold", () => {
  it("PR15: en legacy-nyttelast som endres SYNKRONT etter kallet (før første await) gir ikke lenger en lagret rad som avviker fra det vakten og digesten så: raden har det opprinnelige innholdet, digesten stemmer, intet token i databasen", async () => {
    const payload: Record<string, unknown> = { a: "ren verdi", list: [1, 2] };
    const input = council(payload);
    const parsed = parseEventEnvelopeV2({ ...input, observed_at: NOW.toISOString() });
    expect(parsed.ok).toBe(true);
    const expectedDigest = eventContentDigest((parsed as { ok: true; envelope: EventEnvelopeV2 }).envelope);
    const pending = appendEventV2(db.appPool, input, { now: clock });
    payload["a"] = secretValues.token(); // synkron endring ETTER kallet: vakten og digesten er regnet, INSERT kommer etter første await
    (payload["list"] as number[]).push(3);
    payload["extra"] = "ny nøkkel";
    const r = await pending;
    expect(r.status).toBe("inserted");
    const stored = (await row(r.event_id)) as Record<string, unknown>;
    expect(stored["payload"]).toEqual({ a: "ren verdi", list: [1, 2] });
    expect(stored["content_digest"]).toBe(expectedDigest);
    expect(JSON.stringify(stored)).not.toContain("ghp_");
  });

  it("en nyttelast som ikke lar seg klone (en Proxy) gir envelope_invalid (payload_not_cloneable), aldri et rått DataCloneError; ingenting skrives", async () => {
    const input = council({ a: 1 });
    input["payload"] = new Proxy({ a: 1 }, {});
    const e = await failure(appendEventV2(db.appPool, input, { now: clock }));
    expect(e).toMatchObject({ reason: "envelope_invalid", code: "DB_DATA.CONSTRAINT_VIOLATION", issues: [{ path: "payload", code: "payload_not_cloneable" }] });
    expect(await row(input["event_id"] as string)).toBeUndefined();
  });
});

describe("FIKS-RUNDE 1 (L4): revisjon av en avvisning i KLIENT-modus (O39) og fiendtlige feltnavn (V19)", () => {
  it("avvisningen revideres i KALLERENS transaksjon: den committes med den og forsvinner med ROLLBACK; uten riktig tenant-kontekst (feil tenant eller ingen) skrives ingen revisjon, og feilen er fortsatt avvisningen", async () => {
    const committed = council({ note: secretValues.token() });
    await clientTx(TENANT_A, async (c) => {
      expect((await failure(appendEventV2(c, committed, { now: clock }))).reason).toBe("payload_secret_detected");
      await c.query("COMMIT");
    });
    expect(await rejectionAudits(committed["trace_id"] as string)).toMatchObject([{ reason: "payload_secret_detected", payload: { event_type: "council_result", kinds: ["github_token"] } }]);

    const rolledBack = council({ note: secretValues.token() });
    await clientTx(TENANT_A, async (c) => {
      await failure(appendEventV2(c, rolledBack, { now: clock }));
      await c.query("ROLLBACK");
    });
    expect(await rejectionAudits(rolledBack["trace_id"] as string)).toHaveLength(0);

    const wrongTenant = council({ note: secretValues.token() });
    await clientTx(TENANT_B, async (c) => {
      expect((await failure(appendEventV2(c, wrongTenant, { now: clock }))).reason).toBe("payload_secret_detected");
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      await c.query("COMMIT");
    });
    expect(await rejectionAudits(wrongTenant["trace_id"] as string)).toHaveLength(0);

    const noContext = council({ note: secretValues.token() });
    const c = await db.connect("app");
    try {
      await c.query("BEGIN");
      expect((await failure(appendEventV2(c, noContext, { now: clock }))).reason).toBe("payload_secret_detected");
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      await c.query("COMMIT");
    } finally {
      await c.end();
    }
    expect(await rejectionAudits(noContext["trace_id"] as string)).toHaveLength(0);
  });

  it("et fiendtlig toppnivå-feltnavn ekkoes aldri i feilen (verken melding eller issues): kun `(ukjent felt)`", async () => {
    const hostileKey = secretValues.token();
    const e = await failure(appendEventV2(db.appPool, { ...task(), [hostileKey]: "x" }, { now: clock }));
    expect(e).toMatchObject({ reason: "envelope_invalid", issues: [{ path: "(ukjent felt)", code: "unrecognized_key" }] });
    expect(JSON.stringify({ m: e.message, i: e.issues })).not.toContain(hostileKey);
  });
});

describe("FIKS-RUNDE 2 (delta-review NF-1, NF-2, NF-4): savepointet frigis alltid, revisjonen skanner ID-ene SAMMEN, og 23514 mappes", () => {
  const SAVEPOINT_GONE = "3B001"; // invalid_savepoint_specification: savepointet finnes ikke lenger

  const savepointState = async (c: pg.Client): Promise<string> => c.query("ROLLBACK TO SAVEPOINT dx1_outbox_insert").then(() => "exists", (e: unknown) => (e as { code?: string }).code ?? "error");

  it("M02: etter en VELLYKKET skriving i kallerens transaksjon finnes ikke `dx1_outbox_insert` lenger (RELEASE på suksess-veien)", async () => {
    const good = task();
    await clientTx(TENANT_A, async (c) => {
      expect((await appendEventV2(c, good, { now: clock })).status).toBe("inserted");
      expect(await savepointState(c)).toBe(SAVEPOINT_GONE);
    });
  });

  it("NF-2: etter en MISLYKKET skriving (klasse 22) og etter `event_id_taken` er heller ikke savepointet igjen: ROLLBACK TO + RELEASE, ingen henlagt `dx1_outbox_insert`", async () => {
    const bad = council({ n: 1 });
    await clientTx(TENANT_A, async (c) => {
      const e = await failure(appendEventV2(interceptInsert(c, swapParam(10, "2026-12-01T10:00:00.000Z", "0000-01-01T00:00:00.000Z")), bad, { now: clock }));
      expect(e.reason).toBe("db_constraint_violation");
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      const first = task();
      expect((await appendEventV2(c, first, { now: clock })).status).toBe("inserted");
      const taken = await appendEventV2(c, task({ event_id: first["event_id"] }), { now: clock });
      expect(taken).toMatchObject({ status: "conflict", reason: "event_id_taken" });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
      expect(await savepointState(c)).toBe(SAVEPOINT_GONE);
    });
  });

  it("NF-2: kallerens EGET savepoint med samme navn som vårt står alene igjen etter en mislykket skriving (vi legger ingen rest bak oss)", async () => {
    await clientTx(TENANT_A, async (c) => {
      await c.query("SAVEPOINT dx1_outbox_insert"); // kallerens eget (tilfeldigvis samme navn)
      const e = await failure(appendEventV2(interceptInsert(c, swapParam(10, "2026-12-01T10:00:00.000Z", "0000-01-01T00:00:00.000Z")), council({ n: 1 }), { now: clock }));
      expect(e.reason).toBe("db_constraint_violation");
      // Vi frigav vårt (nestede) savepoint; kun kallerens eget med samme navn står igjen: ÉN RELEASE tar det, en NESTE finner ingenting (en henlagt rest fra oss ville gjort at også den lyktes).
      await c.query("RELEASE SAVEPOINT dx1_outbox_insert");
      expect(await c.query("RELEASE SAVEPOINT dx1_outbox_insert").then(() => "exists", (e: unknown) => (e as { code?: string }).code)).toBe(SAVEPOINT_GONE);
    });
  });

  it("M08: 23514 (check constraint) fra databasen gir db_constraint_violation (uten rå databasefeil), og kallerens transaksjon er brukbar", async () => {
    const check = Object.assign(new Error("check"), { code: "23514" });
    const input = task();
    await clientTx(TENANT_A, async (c) => {
      const e = await failure(appendEventV2(interceptInsert(c, () => ({ reject: check })), input, { now: clock }));
      expect(e).toMatchObject({ reason: "db_constraint_violation", code: "DB_DATA.CONSTRAINT_VIOLATION" });
      expect((await c.query("SELECT 1 AS ok")).rows[0]).toEqual(ok1);
    });
    expect(await row(input["event_id"] as string)).toBeUndefined();
  });

  it("NF-1: et token DELT over task_id og session_id avvises, og revisjonen lagrer verken halvdel (ID-ene skannes SAMMEN; pool og klient)", async () => {
    const token = secretValues.token();
    const first = token.slice(0, 22);
    const rest = token.slice(22);
    const mk = (): Record<string, unknown> => task({ task_id: first, session_id: rest });
    const input = mk();
    expect((await failure(appendEventV2(db.appPool, input, { now: clock }))).reason).toBe("payload_secret_detected");
    const audits = await rejectionAudits(input["trace_id"] as string);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ task_id: null, session_id: null, person_id: "system" });
    expect(audits[0]?.whole).not.toContain(first);
    expect(audits[0]?.whole).not.toContain(rest);
    const input2 = mk();
    await clientTx(TENANT_A, async (c) => {
      expect((await failure(appendEventV2(c, input2, { now: clock }))).reason).toBe("payload_secret_detected");
      await c.query("COMMIT");
    });
    const audits2 = await rejectionAudits(input2["trace_id"] as string);
    expect(audits2[0]).toMatchObject({ task_id: null, session_id: null, person_id: "system" });
    expect(audits2[0]?.whole).not.toContain(first);
  });

  it("kontroll: rene task_id/session_id som IKKE danner et token sammen beholdes i revisjonen av en avvisning (ID-ene tapes ikke unødvendig)", async () => {
    const input = task({ event_type: "council_result", source_system: "core.model-gateway", payload: { note: secretValues.token() }, task_id: "task-a1", session_id: "sess-b2" });
    await failure(appendEventV2(db.appPool, input, { now: clock }));
    expect((await rejectionAudits(input["trace_id"] as string))[0]).toMatchObject({ task_id: "task-a1", session_id: "sess-b2" });
  });
});

