import { describe, expect, it } from "vitest";
import { CommitmentClosedPayloadSchema, EVENT_TYPE_REGISTRY, ReminderMissedPayloadSchema } from "../src/event-types.ts";
import { EventEnvelopeV2Schema } from "../src/event-v2.ts";
import { parseCiEventFromEnvelope } from "../src/learning-events.ts";

/**
 * WP-JX3a: conformance between the producer contract of `CommitmentClosed` / `ReminderMissed` (jx.commitments) and the CI0 consumer minimum (HF6). Every payload the producer schema accepts, in a
 * valid EventEnvelope v2, is a valid CI0 view; free text, unknown fields and wrong values are refused by the producer schema.
 */
const SOURCE_KINDS = ["commitment", "business_followup", "business_open_loop", "comms_meeting_commitment", "legacy_commitment", "memory_item", "manual"];
const DELIVERY = ["delivered", "not_delivered", "unknown"];
const CLOSURE = { CommitmentClosed: ["closed", "ignored", "wrongly_created"], ReminderMissed: ["open", "delayed"] } as const;
const SCHEMAS = { CommitmentClosed: CommitmentClosedPayloadSchema, ReminderMissed: ReminderMissedPayloadSchema } as const;
const REF = `cmt_${"a2".repeat(13)}`;

const envelope = (type: keyof typeof CLOSURE, payload: Record<string, unknown>): Record<string, unknown> => ({
  envelope_version: 2,
  event_id: "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab",
  event_type: type,
  payload_schema_version: "1.0.0",
  trace_id: "0af7651916cd43dd8448eb211c80319c",
  span_id: "b7ad6b7169203331",
  tenant_id: "tenant-a",
  memory_space_id: "business",
  actor_ref: "service:jx.commitments",
  source_system: "jx.commitments",
  occurred_at: "2027-01-01T10:00:00.000Z",
  observed_at: "2027-01-01T10:00:01.000Z",
  dedupe_key: `commitment_closed:${REF}`,
  trust_level: "internal",
  payload
});

describe.each(Object.keys(CLOSURE) as Array<keyof typeof CLOSURE>)("%s", (type) => {
  const base = { commitment_ref: REF, delivery_state: "unknown", closure_state: CLOSURE[type][0], source_ref: `commitment:${REF}` };

  it("hver gyldig nyttelast er en gyldig konvolutt og et gyldig CI0-minimum", () => {
    let cases = 0;
    for (const delivery of DELIVERY) {
      for (const closure of CLOSURE[type]) {
        for (const kind of SOURCE_KINDS) {
          const payload = { commitment_ref: REF, delivery_state: delivery, closure_state: closure, source_ref: `${kind}:${kind === "commitment" ? REF : "biz-fu_1.2"}` };
          expect(EVENT_TYPE_REGISTRY.validatePayload(type, "1.0.0", payload).ok, JSON.stringify(payload)).toBe(true);
          const full = envelope(type, payload);
          expect(EventEnvelopeV2Schema.safeParse(full).success).toBe(true);
          const parsed = parseCiEventFromEnvelope(full);
          expect(parsed.ok, `${kind} ${JSON.stringify(parsed)}`).toBe(true);
          cases += 1;
        }
      }
    }
    expect(cases).toBe(DELIVERY.length * CLOSURE[type].length * SOURCE_KINDS.length);
  });

  it("fritekst, ukjente felter og feil verdier avvises (tittelen kan aldri bæres i nyttelasten)", () => {
    const schema = SCHEMAS[type];
    expect(schema.safeParse(base).success).toBe(true);
    const bad: Array<Record<string, unknown>> = [
      { ...base, title: "Ring tilbake" },
      { ...base, note: "x" },
      { ...base, closure_state: CLOSURE[type === "CommitmentClosed" ? "ReminderMissed" : "CommitmentClosed"][0] },
      { ...base, closure_state: "unknown" },
      { ...base, delivery_state: "sent" },
      { ...base, commitment_ref: "cmt_SHORT" },
      { ...base, commitment_ref: "Ring kunden i morgen" },
      { ...base, source_ref: "email:person@example.test" },
      { ...base, source_ref: "business_followup:Ring tilbake" },
      { ...base, source_ref: "ukjent_kilde:x-1" },
      { ...base, source_ref: "manual:" },
      { ...base, source_ref: `manual:${"x".repeat(81)}` }
    ];
    for (const field of ["commitment_ref", "delivery_state", "closure_state", "source_ref"]) {
      const missing: Record<string, unknown> = { ...base };
      delete missing[field];
      bad.push(missing);
    }
    for (const payload of bad) {
      expect(schema.safeParse(payload).success, JSON.stringify(payload)).toBe(false);
      expect(EVENT_TYPE_REGISTRY.validatePayload(type, "1.0.0", payload).ok, JSON.stringify(payload)).toBe(false);
    }
  });

  it("registeret: eid av jx.commitments, typet, versjon 1.0.0; en ukjent versjon avvises", () => {
    expect(EVENT_TYPE_REGISTRY.get(type)).toMatchObject({ owner: "jx.commitments", kind: "typed", payload_schema_version: "1.0.0", retention_class: "full_evidence" });
    expect(EVENT_TYPE_REGISTRY.validatePayload(type, "2.0.0", base).ok).toBe(false);
  });
});
