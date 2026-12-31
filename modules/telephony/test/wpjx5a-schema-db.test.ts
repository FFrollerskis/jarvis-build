import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { END_REASONS, END_REASONS_BY_STATE, RESPONSE_CODES, STATES_BY_DIRECTION, CALL_STATES, type CallState } from "../src/contract.ts";
import { TelephonyStore, type EventContext, type NumberRow, type SessionRow } from "../src/store.ts";
import { allTransitionKeys } from "../src/machine.ts";
import { newCallId, newNumberId } from "../src/ids.ts";
import { failureOf, inContext, seedTenants, startTelephonyDb, testNumber, type TelephonyDb } from "./support/db.ts";

/**
 * WP-JX5a: migrasjon 223 mot ekte Postgres. CHECK-ene er lik TS-vokabularet, og databasen (kjørt med den ikke-privilegerte runtime-rollen) nekter selv ulovlige tilstander og overganger, tilstandsendringer uten
 * historikk, redigert historikk, sletting utenom slette-/ryddetransaksjoner, markedsføring uten bevis og tilgang på tvers av tenant eller rom.
 */
const A = "jx5a-a";
const B = "jx5a-b";
const TABLES = ["telephony_numbers", "telephony_call_sessions", "telephony_call_session_events"] as const;

let db: TelephonyDb;
let app: pg.Client;
let store: TelephonyStore;
let numberA: NumberRow;
let numberB: NumberRow;

const actorA = { person_id: "p-a", session_id: "s-a" };
const context: EventContext = { actor_kind: "owner", channel: "tool", actor: actorA };

beforeAll(async () => {
  db = await startTelephonyDb("jx5a-schema");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: "p-a" }, { tenant_id: B, person_id: "p-b" }]);
  app = await db.connect("app");
  store = new TelephonyStore(db.appPool, { retentionDays: 30 });
  numberA = await store.tx(A, ["business"], (c) => store.insertNumber(c, { tenant_id: A, space: "business", e164: testNumber(1), transfer_e164: testNumber(2), max_active_inbound: 1, actor: actorA }));
  numberB = await store.tx(B, ["business"], (c) => store.insertNumber(c, { tenant_id: B, space: "business", e164: testNumber(3), transfer_e164: null, max_active_inbound: 1, actor: { person_id: "p-b", session_id: "s-b" } }));
}, 240_000);

afterAll(async () => {
  await app?.end();
  await db?.stop();
}, 60_000);

const constraintDef = async (name: string): Promise<string> => {
  const { rows } = await db.adminPool.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1", [name]);
  expect(rows, name).toHaveLength(1);
  return rows[0]!.def;
};
const literalsOf = async (name: string): Promise<string[]> => [...(await constraintDef(name)).matchAll(/'([^']*)'::text/g)].map((m) => m[1] as string);
const sorted = (values: readonly string[]): string[] => [...values].sort();

let keys = 0;
const newKey = (): string => `k-${(keys += 1)}`;
const inbound = (space = "business" as const, tenant = A, number = numberA): Promise<SessionRow> =>
  store.tx(tenant, [space], (c) => store.createSession(c, { tenant_id: tenant, space, direction: "inbound", number_id: number.number_id, idempotency_key: newKey() }, { event_type: "received", reason: "incoming", context }));
const step = (session: SessionRow, to: CallState, event: Parameters<TelephonyStore["transition"]>[2]["event"], patch: Parameters<TelephonyStore["transition"]>[2]["patch"] = {}): Promise<SessionRow> =>
  store.tx(session.tenant_id, [session.memory_space_id], async (c) => store.transition(c, (await store.lockSession(c, session.tenant_id, session.call_id, [session.memory_space_id]))!, { to, event, reason: "test_reason", context, patch }));

describe("CHECK-listene er lik TS-vokabularet", () => {
  it("overgangstabellen i databasen = TRANSITIONS", async () => {
    const keys = (await literalsOf("telephony_call_session_events_transition_ck")).filter((v) => /^(?:inbound|outbound):/.test(v));
    expect(sorted(keys)).toEqual(sorted(allTransitionKeys()));
  });

  it("tilstander per retning, slutt-årsaker og svarkoder", async () => {
    const stateLiterals = await literalsOf("telephony_call_sessions_state_ck");
    expect(sorted(stateLiterals.filter((v) => v !== "outbound" && v !== "inbound"))).toEqual(sorted([...STATES_BY_DIRECTION.outbound, ...STATES_BY_DIRECTION.inbound]));
    expect(sorted([...new Set(stateLiterals.filter((v) => v !== "outbound" && v !== "inbound"))])).toEqual(sorted(CALL_STATES));
    const endDef = await constraintDef("telephony_call_sessions_end_ck");
    for (const reason of END_REASONS) expect(endDef).toContain(`'${reason}'`);
    for (const [state, reasons] of Object.entries(END_REASONS_BY_STATE)) {
      const branch = endDef.split(`WHEN '${state}'`)[1]?.split("WHEN")[0] ?? endDef.split(`'${state}'::text`)[1]?.split("THEN")[1] ?? "";
      for (const reason of reasons) expect(endDef.includes(reason), `${state} ${reason} ${branch}`).toBe(true);
    }
    const delivery = await literalsOf("telephony_call_session_events_delivery_ck");
    expect(sorted(delivery.filter((v) => (RESPONSE_CODES as readonly string[]).includes(v)))).toEqual(sorted(RESPONSE_CODES));
  });

  it("databasen avviser en slutt-årsak som ikke hører til tilstanden (atferd, ikke bare tekst)", async () => {
    const s = await inbound();
    await step(s, "callback_pending", "callback_requested", { expires_at: new Date(Date.now() + 60_000) });
    const failure = await failureOf(() => step(s, "completed", "callback_resolved", { end_reason: "busy" }));
    expect(failure?.message).toContain("telephony_call_sessions_end_ck");
    await step(s, "completed", "callback_resolved", { end_reason: "callback_resolved" });
  });
});

describe("RLS, rom og rettigheter", () => {
  it("tenant B ser aldri tenant A (heller ikke med alle rom), og uten tenant-kontekst ses ingenting", async () => {
    const s = await inbound();
    for (const table of TABLES) {
      const mine = await inContext(app, A, ["business"], () => app.query(`SELECT count(*)::int AS n FROM ${table}`));
      expect((mine.rows[0] as { n: number }).n, table).toBeGreaterThan(0);
      const other = await inContext(app, B, ["personal", "business", "project", "shared"], () => app.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [A]));
      expect((other.rows[0] as { n: number }).n, table).toBe(0);
      const none = await inContext(app, null, ["business"], () => app.query(`SELECT count(*)::int AS n FROM ${table}`));
      expect((none.rows[0] as { n: number }).n, table).toBe(0);
      const wrongRoom = await inContext(app, A, ["personal"], () => app.query(`SELECT count(*)::int AS n FROM ${table}`));
      expect((wrongRoom.rows[0] as { n: number }).n, table).toBe(0);
    }
    expect(s.tenant_id).toBe(A);
  });

  it("B kan ikke skrive i A sitt navn, ikke bruke A sitt nummer og ikke oppdatere A sine rader", async () => {
    const s = await inbound();
    const forged = await failureOf(() => store.tx(B, ["business"], (c) => store.createSession(c, { tenant_id: A, space: "business", direction: "inbound", number_id: numberA.number_id, idempotency_key: newKey() }, { event_type: "received", reason: "incoming", context })));
    expect(forged?.message).toMatch(/row-level security|violates/);
    const borrowed = await failureOf(() => inbound("business", B, numberA));
    expect(borrowed?.message).toContain("telephony_call_sessions_number_fk");
    const updated = await inContext(app, B, ["business"], () => app.query("UPDATE telephony_call_sessions SET version = version + 1 WHERE call_id = $1", [s.call_id]));
    expect(updated.rowCount).toBe(0);
    expect(numberB.tenant_id).toBe(B);
  });

  it("hendelser kan aldri endres, og ingen sletting utenom slette- eller ryddetransaksjon", async () => {
    const s = await inbound();
    const edit = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_session_events SET reason_code = 'x' WHERE call_id = $1", [s.call_id])));
    expect(edit?.message).toMatch(/permission denied|telephony_change_forbidden/);
    for (const table of TABLES) {
      const del = await failureOf(() => inContext(app, A, ["business"], () => app.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [A])));
      expect(del?.message, table).toMatch(/telephony_delete_forbidden|violates foreign key/);
      const trunc = await failureOf(() => app.query(`TRUNCATE ${table}`));
      expect(trunc, table).not.toBeNull();
    }
    // Ryddemerket alene sletter ikke en ikke-utløpt sesjon.
    const purge = await failureOf(() => inContext(app, A, ["business"], async () => {
      await app.query("SELECT set_config('jarvis.telephony_retention', 'true', true)");
      await app.query("DELETE FROM telephony_call_session_events WHERE call_id = $1", [s.call_id]);
    }));
    expect(purge?.message).toContain("telephony_delete_forbidden");
    // Selv superbrukeren stoppes av ALWAYS-triggerne uten merket.
    const su = await failureOf(() => db.adminPool.query("DELETE FROM telephony_call_session_events WHERE call_id = $1", [s.call_id]));
    expect(su?.message).toContain("telephony_delete_forbidden");
  });

  it("numre: ett aktivt nummer tilhører én tenant; et tilbakekalt nummer blir aldri aktivt igjen", async () => {
    const taken = await failureOf(() => store.tx(B, ["business"], (c) => store.insertNumber(c, { tenant_id: B, space: "business", e164: numberA.e164, transfer_e164: null, max_active_inbound: 1, actor: { person_id: "p-b", session_id: "s-b" } })));
    expect(taken?.message).toBe("telephony_number_in_use");
    const n = await store.tx(A, ["business"], (c) => store.insertNumber(c, { tenant_id: A, space: "business", e164: testNumber(9), transfer_e164: null, max_active_inbound: 1, actor: actorA }));
    await store.tx(A, ["business"], (c) => store.revokeNumber(c, A, n.number_id));
    const back = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_numbers SET status = 'active' WHERE number_id = $1", [n.number_id])));
    expect(back?.message).toContain("telephony_number_is_revoked");
    const rewrite = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_numbers SET e164 = $2 WHERE number_id = $1", [numberA.number_id, testNumber(10)])));
    expect(rewrite?.message).toContain("permission denied");
  });
});

describe("historikk og tilstand kan aldri skille lag", () => {
  it("en tilstandsendring uten hendelse, en versjon som hopper og en ny sesjon uten hendelse avvises ved commit", async () => {
    const s = await inbound();
    const silent = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_sessions SET state = 'active', version = version + 1 WHERE call_id = $1", [s.call_id])));
    expect(silent?.message).toContain("telephony_history_out_of_step");
    const jump = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_sessions SET version = version + 2 WHERE call_id = $1", [s.call_id])));
    expect(jump?.message).toContain("telephony_call_version_must_advance_by_one");
    const orphan = await failureOf(() => inContext(app, A, ["business"], () => app.query(
      `INSERT INTO telephony_call_sessions (call_id, tenant_id, memory_space_id, direction, state, number_id, idempotency_key, actor_person_id, session_id, source) VALUES ($1, $2, 'business', 'inbound', 'ringing', $3, $4, 'p-a', 's-a', 'tool')`,
      [newCallId(), A, numberA.number_id, newKey()]
    )));
    expect(orphan?.message).toContain("telephony_history_out_of_step");
  });

  it("en ulovlig (fra, til, hendelse) avvises av databasen selv om tjenesten skulle forsøke", async () => {
    const s = await inbound();
    const skip = await failureOf(() => inContext(app, A, ["business"], async () => {
      await app.query("UPDATE telephony_call_sessions SET state = 'transferred', version = version + 1, end_reason = 'transferred_to_human', retention_until = now() WHERE call_id = $1", [s.call_id]);
      await app.query(
        `INSERT INTO telephony_call_session_events (event_id, tenant_id, call_id, memory_space_id, direction, from_state, to_state, event_type, reason_code, actor_kind, actor_person_id, channel, session_id)
         VALUES ($1, $2, $3, 'business', 'inbound', 'ringing', 'transferred', 'transfer_completed', 'x', 'owner', 'p-a', 'tool', 's-a')`,
        [`tce_${"a".repeat(26)}`, A, s.call_id]
      );
    }));
    expect(skip?.message).toContain("telephony_call_session_events_transition_ck");
    const digits = await failureOf(() => inContext(app, A, ["business"], () => app.query(
      `INSERT INTO telephony_call_session_events (event_id, tenant_id, call_id, memory_space_id, direction, from_state, to_state, event_type, reason_code, actor_kind, actor_person_id, channel, session_id)
       VALUES ($1, $2, $3, 'business', 'inbound', 'ringing', 'ringing', 'caller_match_corrected', $4, 'owner', 'p-a', 'tool', 's-a')`,
      [`tce_${"b".repeat(26)}`, A, s.call_id, testNumber(1).slice(1)]
    )));
    expect(digits?.message).toContain("telephony_call_session_events_reason_ck");
  });

  it("terminale sesjoner er uforanderlige (kun identitetsrettingen), nødflagget er klebrig og identiteten uforanderlig", async () => {
    const s = await inbound();
    const flagged = await step(await step(s, "active", "accepted"), "callback_pending", "emergency_detected", { emergency: true, automation_stopped: true, expires_at: new Date(Date.now() + 60_000) });
    const unflag = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_sessions SET emergency = false, version = version + 1 WHERE call_id = $1", [flagged.call_id])));
    expect(unflag?.message).toContain("telephony_call_emergency_is_sticky");
    const done = await step(flagged, "completed", "callback_resolved", { end_reason: "callback_resolved" });
    expect(done.closed_at).not.toBeNull();
    expect(done.retention_until).not.toBeNull();
    const reopen = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_sessions SET state = 'ringing', version = version + 1 WHERE call_id = $1", [done.call_id])));
    expect(reopen?.message).toContain("telephony_call_is_terminal");
    const corrected = await step(done, "completed", "caller_match_corrected", { identity_id: "cid-1", identity_confidence: "owner_corrected" });
    expect(corrected.identity_id).toBe("cid-1");
    const immutable = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_sessions SET number_id = $2, version = version + 1 WHERE call_id = $1", [done.call_id, numberB.number_id])));
    expect(immutable?.message).toContain("permission denied");
  });

  it("oppbevaringsfristen kan bare stå på en avsluttet sesjon (en levende samtale kan aldri gjøres slettbar)", async () => {
    const s = await inbound();
    const early = await failureOf(() => inContext(app, A, ["business"], () => app.query("UPDATE telephony_call_sessions SET retention_until = now() - interval '1 day', version = version + 1 WHERE call_id = $1", [s.call_id])));
    expect(early?.message).toContain("telephony_call_sessions_closed_ck");
  });

  it("markedsføring uten datert, bestått kontroll kan ikke engang lagres", async () => {
    const attempt = (check: unknown): Promise<unknown> => store.tx(A, ["business"], (c) => store.createSession(c, {
      tenant_id: A, space: "business", direction: "outbound", number_id: numberA.number_id, idempotency_key: newKey(), request_digest: "0".repeat(64), remote_hash: (keys.toString(16) + "f".repeat(64)).slice(0, 64),
      remote_hint: "+47•••", remote_e164: testNumber(20 + keys), script: "Hei", purpose: "marketing", content_sha256: "0".repeat(64), expires_at: new Date(Date.now() + 60_000),
      ...(check === undefined ? {} : { marketing_check: check as never })
    }, { event_type: "enqueued", reason: "owner_request", context }));
    for (const bad of [undefined, {}, { checked_at: "2030-01-01T00:00:00Z", reservation_register: "unverified", prior_consent: true }, { checked_at: "2030-01-01T00:00:00Z", reservation_register: "not_reserved", prior_consent: false }, { reservation_register: "not_reserved", prior_consent: true }]) {
      expect((await failureOf(() => attempt(bad)))?.message, JSON.stringify(bad)).toContain("telephony_call_sessions_marketing_ck");
    }
    expect(await failureOf(() => attempt({ checked_at: "2030-01-01T00:00:00Z", reservation_register: "not_reserved", prior_consent: true }))).toBeNull();
  });

  it("høyst ett åpent utgående anrop per mottaker, også når det første er uavklart", async () => {
    const remote = "a".repeat(64);
    const create = (): Promise<SessionRow> => store.tx(A, ["business"], (c) => store.createSession(c, {
      tenant_id: A, space: "business", direction: "outbound", number_id: numberA.number_id, idempotency_key: newKey(), request_digest: "0".repeat(64), remote_hash: remote, remote_hint: "+47•••", remote_e164: testNumber(30),
      script: "Hei", purpose: "transactional", content_sha256: "0".repeat(64), expires_at: new Date(Date.now() + 60_000)
    }, { event_type: "enqueued", reason: "owner_request", context }));
    const first = await create();
    expect((await failureOf(create))?.message).toContain("telephony_call_sessions_one_open_outbound");
    const dialing = await step(first, "dialing", "dispatch_started");
    await step(dialing, "unknown", "outcome_unknown");
    expect((await failureOf(create))?.message).toContain("telephony_call_sessions_one_open_outbound");
  });
});

describe("oppbevaring", () => {
  it("kun utløpte, avsluttede sesjoner ryddes; åpne og ikke-utløpte står", async () => {
    const past = new TelephonyStore(db.appPool, { retentionDays: 1, clock: () => new Date(Date.now() - 5 * 86_400_000) });
    const number = await store.tx(A, ["project"], (c) => store.insertNumber(c, { tenant_id: A, space: "project", e164: testNumber(40), transfer_e164: null, max_active_inbound: 5, actor: actorA }));
    const make = (): Promise<SessionRow> => past.tx(A, ["project"], (c) => past.createSession(c, { tenant_id: A, space: "project", direction: "inbound", number_id: number.number_id, idempotency_key: newKey() }, { event_type: "received", reason: "incoming", context }));
    const expired = await make();
    const open = await make();
    const fresh = await make();
    const close = async (s: SessionRow, st: TelephonyStore): Promise<void> => {
      await st.tx(A, ["project"], async (c) => {
        const pending = await st.transition(c, (await st.lockSession(c, A, s.call_id, ["project"]))!, { to: "callback_pending", event: "callback_requested", reason: "x", context, patch: { expires_at: new Date() } });
        await st.transition(c, pending, { to: "canceled", event: "canceled", reason: "x", context, patch: { end_reason: "canceled_by_owner" } });
      });
    };
    await close(expired, past);
    await close(fresh, store);
    const removed = await store.tx(A, ["project"], (c) => store.purgeExpired(c, A, 100));
    expect(removed).toBe(1);
    const left = await db.adminPool.query<{ call_id: string }>("SELECT call_id FROM telephony_call_sessions WHERE memory_space_id = 'project'");
    expect(left.rows.map((r) => r.call_id).sort()).toEqual([open.call_id, fresh.call_id].sort());
    const events = await db.adminPool.query<{ n: number }>("SELECT count(*)::int AS n FROM telephony_call_session_events WHERE call_id = $1", [expired.call_id]);
    expect(events.rows[0]!.n).toBe(0);
  });
});

describe("idene", () => {
  it("har skjemaets form og kolliderer ikke", () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newNumberId()));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(id).toMatch(/^tnu_[a-z2-7]{26}$/);
    expect(newCallId()).toMatch(/^tcl_[a-z2-7]{26}$/);
  });
});
