import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventWriter, consumeEvents } from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./support/dx1-db.ts";

/**
 * WP-DX1a K9: v1-PARITET. `EventWriter.append` (v1) er uendret og skriver NØYAKTIG samme rad og samme revisjonsrader FØR og ETTER migrasjon 250: de nye kolonnene blir NULL (unntatt `seq`/`tx_id`, som databasen fyller),
 * en duplikat er fortsatt «ikke satt inn» med `event.duplicate_ignored`, og `events_envelope_v2_ck` slipper en ren v1-rad gjennom. Samme scenario kjøres mot skjemaet før 250 og mot skjemaet etter 250, og de normaliserte resultatene
 * er IDENTISKE. (At `event.ts`/`event-writer.ts`/`audit-writer.ts` er byte-identiske vises av `git diff` mot basen, ikke av en låst hash her: andre ordrer eier endringer i dem.)
 */
const PERSON = "dx1-v1-person";
const TENANT_BEFORE = "dx1-v1-before";
const TENANT_AFTER = "dx1-v1-after";

let db: Dx1Db;

beforeAll(async () => {
  db = await startDx1Db("dx1v1", { stopBefore: 250 });
  await seedDx1Tenants(db.adminPool, [
    { tenant_id: TENANT_BEFORE, person_id: PERSON },
    { tenant_id: TENANT_AFTER, person_id: PERSON }
  ]);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

interface Scenario {
  label: string;
  event: Record<string, unknown>;
}

/** Samme logiske hendelser for en tenant: ulike valgfrie felt, tillitsnivå og nyttelastformer. Nøklene er like på tvers av tenants (unik pr tenant); event_id er nye. */
function scenario(tenant: string): Scenario[] {
  const base = { occurred_at: "2026-12-01T10:00:00.000Z", tenant_id: tenant };
  return [
    { label: "minimal", event: { ...base, event_id: randomUUID(), idempotency_key: "k-minimal", source: "ai_council", type: "council_result", trust_level: "internal", payload: {} } },
    {
      label: "full",
      event: {
        ...base,
        event_id: randomUUID(),
        idempotency_key: "k-full",
        source: "ai_collaboration",
        type: "collaboration_result",
        person_id: PERSON,
        session_id: "sess-v1",
        task_id: "task-v1",
        trust_level: "trusted",
        payload: { council_id: "c-1", nested: { a: [1, 2, { b: null }], t: "æøå" }, ok: true }
      }
    },
    { label: "untrusted-array", event: { ...base, event_id: randomUUID(), idempotency_key: "k-untrusted", source: "ai_council", type: "council_round_1", person_id: PERSON, trust_level: "untrusted", payload: { rows: [{ i: 1 }, { i: 2 }] } } },
    // en annen type og kilde enn de registrerte: v1-skriving er fortsatt åpen for alt `EventEnvelopeSchema` godtar (registeret gjelder kun v2)
    { label: "other-type", event: { ...base, event_id: randomUUID(), idempotency_key: "k-other", source: "core.policy", type: "tool_call.denied", trust_level: "internal", payload: { reason: "ingen" } } }
  ];
}

interface Snapshot {
  appended: Array<{ label: string; inserted: boolean }>;
  events: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
}

/** Kjører scenarioet (inkl. en duplikat av første hendelse) via den uendrede `EventWriter` og henter ut det som ble skrevet, normalisert (uten event_id, tidsstempler og tellere). */
async function run(tenant: string): Promise<Snapshot> {
  const writer = new EventWriter(db.appPool);
  const items = scenario(tenant);
  const appended: Snapshot["appended"] = [];
  for (const item of items) {
    const r = await writer.append(item.event as never);
    expect(r.event_id).toBe(item.event["event_id"]);
    appended.push({ label: item.label, inserted: r.inserted });
  }
  const dup = await writer.append({ ...items[0]?.event, event_id: randomUUID() } as never); // samme (tenant, nøkkel): ingen ny rad
  appended.push({ label: "duplicate-of-minimal", inserted: dup.inserted });
  const events = (
    await db.adminPool.query(
      `SELECT idempotency_key, person_id, session_id, task_id, source, type, trust_level, payload, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
         FROM events WHERE tenant_id = $1 ORDER BY recorded_at, idempotency_key`,
      [tenant]
    )
  ).rows as Array<Record<string, unknown>>;
  const audits = (
    await db.adminPool.query(
      `SELECT type, decision, reason, tool_id, action, capability_class, payload, person_id, session_id, device_id, task_id, trace_id, actor_kind, process
         FROM audit_events WHERE tenant_id = $1 ORDER BY audit_id`,
      [tenant]
    )
  ).rows as Array<Record<string, unknown>>;
  return { appended, events, audits };
}

describe("K9: EventWriter.append (v1) er byte-lik atferd før og etter migrasjon 250", () => {
  let before: Snapshot;
  let after: Snapshot;

  it("scenarioet kjøres mot skjemaet FØR 250 (uten v2-kolonner, seq og tx_id)", async () => {
    const cols = (await db.adminPool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'events' ORDER BY ordinal_position")).rows.map((r) => (r as { column_name: string }).column_name);
    expect(cols).not.toContain("seq");
    expect(cols).not.toContain("envelope_version");
    before = await run(TENANT_BEFORE);
    expect(before.appended).toEqual([
      { label: "minimal", inserted: true },
      { label: "full", inserted: true },
      { label: "untrusted-array", inserted: true },
      { label: "other-type", inserted: true },
      { label: "duplicate-of-minimal", inserted: false }
    ]);
    expect(before.events).toHaveLength(4);
    expect(before.audits.map((a) => a["type"])).toEqual(["event.recorded", "event.recorded", "event.recorded", "event.recorded", "event.duplicate_ignored"]);
  });

  it("migrasjon 250 anvendes, og SAMME scenario gir identiske rader og identiske revisjonsrader (kun tenant og event_id er ulike)", async () => {
    const applied = await db.migrateRemaining();
    expect(applied.some((f) => f.startsWith("250_"))).toBe(true);
    after = await run(TENANT_AFTER);
    expect(after.appended).toEqual(before.appended);
    expect(after.events).toEqual(before.events);
    expect(after.audits).toEqual(before.audits);
  });

  it("de nye kolonnene er NULL på v1-radene (unntatt seq og tx_id, som databasen fyller), og CHECK-en godtar dem", async () => {
    const rows = (
      await db.adminPool.query(
        `SELECT envelope_version, trace_id, span_id, parent_span_id, observed_at, payload_schema_version, actor_ref, payload_ref, causal_parent_event_id, memory_space_id, component_id, content_digest,
                seq IS NOT NULL AS has_seq, tx_id IS NOT NULL AS has_tx
           FROM events WHERE tenant_id = $1`,
        [TENANT_AFTER]
      )
    ).rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r).toEqual({
        envelope_version: null,
        trace_id: null,
        span_id: null,
        parent_span_id: null,
        observed_at: null,
        payload_schema_version: null,
        actor_ref: null,
        payload_ref: null,
        causal_parent_event_id: null,
        memory_space_id: null,
        component_id: null,
        content_digest: null,
        has_seq: true,
        has_tx: true
      });
    }
  });

  it("v1-radene skrevet FØR migrasjonen er uendret og kan leveres av utboksen i v2-visning (de registrerte legacy-typene), mens uregistrerte v1-typer blokkerer konsumenten (aldri stille hopp)", async () => {
    const seen: string[] = [];
    const r = await consumeEvents(db.appPool, TENANT_BEFORE, "alpha", async (e) => void seen.push(`${e.envelope.event_type}:${e.stored_envelope_version}`));
    // minimal (council_result), full (collaboration_result), untrusted-array (council_round_1) leveres; other-type (tool_call.denied) er ikke registrert og blokkerer
    expect(seen).toEqual(["council_result:1", "collaboration_result:1", "council_round_1:1"]);
    expect(r).toMatchObject({ outcome: "blocked", delivered: 3, blocked: { attempts: 1, error_class: "stored_row_invalid:event_type_unregistered" } });
  });

  it("append-only og RLS er uendret: runtime-rollen kan fortsatt ikke endre eller slette en v1-rad, og ser kun egen tenant", async () => {
    await expect(db.appPool.query("UPDATE events SET type = 'x'")).rejects.toThrow();
    await expect(db.appPool.query("DELETE FROM events")).rejects.toThrow();
    const c = await db.appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_AFTER]);
      const rows = (await c.query("SELECT DISTINCT tenant_id FROM events")).rows as Array<{ tenant_id: string }>;
      expect(rows).toEqual([{ tenant_id: TENANT_AFTER }]);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});
