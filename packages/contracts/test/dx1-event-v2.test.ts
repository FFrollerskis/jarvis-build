import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "../src/event.ts";
import { EVENT_TYPE_REGISTRY, EventTypeRegistry, type EventTypeDefInput } from "../src/event-types.ts";
import {
  EVENT_ENVELOPE_V2_VERSION,
  EVENT_INLINE_PAYLOAD_MAX_BYTES,
  EventActorRefSchema,
  EventEnvelopeV2Schema,
  OBSERVED_AT_TOLERANCE_MS,
  downgradeEventEnvelope,
  eventContentDigest,
  parseEventEnvelopeV2,
  syntheticTraceForV1,
  upgradeEventEnvelope,
  type EventEnvelopeV2
} from "../src/event-v2.ts";
import { legacySpanToW3c, legacyTraceToW3c } from "../src/trace-context.ts";

/**
 * WP-DX1a K3: EventEnvelope v2 + upgrade/downgrade. Konvolutten har INGEN felt for rå innhold: nyttelasten er en typet nyttelast for en REGISTRERT type (maks 8 KB) ELLER en scoped ref, aldri begge.
 * Hemmelighetsformede verdier bygges sammensatt ved kjøring (aldri som literal).
 */
const E1 = "3f2b8c1e-5d4a-4e7b-9a10-0c2d3e4f5a6b";
const E2 = "9a1f4c7e-2b3d-4f58-8e61-7d0c9b2a1e34";
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";
const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T10:00:01.000Z";

const TASK_PAYLOAD = { task_family: "tool_execution_read", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: "exec-1" }, risk_class: "A", completed_at: T0 };

const V2: EventEnvelopeV2 = {
  envelope_version: 2,
  event_id: E1,
  event_type: "TaskCompleted",
  payload_schema_version: "1.0.0",
  trace_id: TRACE,
  span_id: SPAN,
  tenant_id: "tenant-a",
  memory_space_id: "personal",
  actor_ref: "user:person-1",
  source_system: "core.event-transport",
  task_id: "task-1",
  session_id: "sess-1",
  occurred_at: T0,
  observed_at: T1,
  payload: TASK_PAYLOAD,
  dedupe_key: "task-1:completed",
  trust_level: "internal"
};

const ok = (v: unknown): boolean => EventEnvelopeV2Schema.safeParse(v).success;
const without = <T extends object>(o: T, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const issuesOf = (v: unknown): string[] => {
  const r = parseEventEnvelopeV2(v);
  return r.ok ? [] : r.issues.map((i) => `${i.path}:${i.code}`);
};

describe("EventEnvelopeV2Schema: struktur", () => {
  it("godtar en komplett envelope med typet nyttelast og en med payload_ref", () => {
    expect(EVENT_ENVELOPE_V2_VERSION).toBe(2);
    expect(ok(V2)).toBe(true);
    expect(ok({ ...without(V2, "payload"), payload_ref: { kind: "artifact", id: "art-1" } })).toBe(true);
  });

  it("minimum: kun de påkrevde feltene (ingen rom, oppgave, økt, forelder, spenn-forelder)", () => {
    const minimal = without(V2, "memory_space_id", "task_id", "session_id");
    expect(ok(minimal)).toBe(true);
    for (const key of ["envelope_version", "event_id", "event_type", "payload_schema_version", "trace_id", "span_id", "tenant_id", "actor_ref", "source_system", "occurred_at", "observed_at", "dedupe_key", "trust_level"]) {
      expect(ok(without(V2, key)), `uten ${key}`).toBe(false);
    }
  });

  it(".strict(): ingen felt for rå innhold eller noe annet utenfor kontrakten", () => {
    for (const extra of ["content", "raw_payload", "body", "text", "message", "prompt", "email", "secret", "data", "details", "idempotency_key", "source", "type", "person_id"]) expect(ok({ ...V2, [extra]: "x" }), extra).toBe(false);
  });

  it("envelope_version er bokstavelig 2", () => {
    for (const bad of [1, 3, "2", 2.5, null, undefined]) expect(ok({ ...V2, envelope_version: bad }), String(bad)).toBe(false);
  });

  it("event_id og causal_parent_event_id er uuid; en hendelse er ikke sin egen forelder", () => {
    for (const bad of ["", "not-a-uuid", "3f2b8c1e5d4a4e7b9a100c2d3e4f5a6b", `${E1}0`]) {
      expect(ok({ ...V2, event_id: bad }), bad).toBe(false);
      expect(ok({ ...V2, causal_parent_event_id: bad }), bad).toBe(false);
    }
    expect(ok({ ...V2, causal_parent_event_id: E2 })).toBe(true);
    expect(ok({ ...V2, causal_parent_event_id: E1 })).toBe(false);
  });

  it("trace_id/span_id/parent_span_id er W3C-ID-er (små heksadesimale, ikke alle-null), og forelderen er ikke spennet selv", () => {
    for (const bad of ["0".repeat(32), TRACE.toUpperCase(), TRACE.slice(1), "", "z".repeat(32)]) expect(ok({ ...V2, trace_id: bad }), bad).toBe(false);
    for (const bad of ["0".repeat(16), SPAN.toUpperCase(), SPAN.slice(1), "", "z".repeat(16)]) {
      expect(ok({ ...V2, span_id: bad }), bad).toBe(false);
      expect(ok({ ...V2, parent_span_id: bad }), bad).toBe(false);
    }
    expect(ok({ ...V2, parent_span_id: "00f067aa0ba902b7" })).toBe(true);
    expect(ok({ ...V2, parent_span_id: SPAN })).toBe(false);
  });

  it("actor_ref: user:/service:/device: + ID uten kolon, maks 128 tegn", () => {
    for (const good of ["user:p-1", "service:core.model-gateway", "device:dev_1.x", `user:${"a".repeat(128)}`]) expect(EventActorRefSchema.safeParse(good).success, good).toBe(true);
    for (const bad of ["", "user", "user:", ":p", "admin:x", "User:x", "user:a b", "user:a:b", "user:a/b", "user:a@b", `user:${"a".repeat(129)}`, "user:p\n", "person-1"]) expect(EventActorRefSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("source_system er en komponent-id (programindeksens format), tenant/task/session/dedupe er ID-trygge, rom er enum, tillit er enum", () => {
    for (const bad of ["core", "Core.policy", "core.Policy", "core policy", "", "core..x"]) expect(ok({ ...V2, source_system: bad }), bad).toBe(false);
    for (const field of ["tenant_id", "task_id", "session_id", "dedupe_key"]) {
      for (const bad of ["", "has space", "a/b", "x".repeat(129), "line\nbreak", ["a", "b.invalid"].join("@")]) expect(ok({ ...V2, [field]: bad }), `${field}=${JSON.stringify(bad).slice(0, 20)}`).toBe(false);
      expect(ok({ ...V2, [field]: "A1._:-x" }), field).toBe(true);
    }
    for (const bad of ["work", "Personal", ""]) expect(ok({ ...V2, memory_space_id: bad }), bad).toBe(false);
    for (const bad of ["secret", "", "Trusted"]) expect(ok({ ...V2, trust_level: bad }), bad).toBe(false);
    for (const good of ["trusted", "internal", "untrusted"]) expect(ok({ ...V2, trust_level: good }), good).toBe(true);
  });
});

describe("tidspunkt: observed_at >= occurred_at minus en liten toleranse", () => {
  const at = (iso: string, deltaMs: number): string => new Date(Date.parse(iso) + deltaMs).toISOString();

  it("toleransen er 5 s: nøyaktig grensen godtas, 1 ms utenfor avvises, etter er alltid greit", () => {
    expect(OBSERVED_AT_TOLERANCE_MS).toBe(5000);
    expect(ok({ ...V2, observed_at: at(T0, -5000) })).toBe(true);
    expect(ok({ ...V2, observed_at: at(T0, -5001) })).toBe(false);
    expect(ok({ ...V2, observed_at: T0 })).toBe(true);
    expect(ok({ ...V2, observed_at: at(T0, 86_400_000) })).toBe(true);
    expect(issuesOf({ ...V2, observed_at: at(T0, -5001) })).toContain("observed_at:observed_before_occurred");
  });

  it("kun ISO-8601 i UTC (Z); andre former, ugyldige datoer og tekst avvises; tidspunkt normaliseres til millisekunder", () => {
    for (const bad of ["2026-12-01T10:00:00+01:00", "2026-12-01", "2026-12-01 10:00:00", "yesterday", "2026-02-30T10:00:00Z", "", "2026-12-01T25:00:00Z"]) {
      expect(ok({ ...V2, occurred_at: bad }), bad).toBe(false);
      expect(ok({ ...V2, observed_at: bad }), bad).toBe(false);
    }
    const parsed = EventEnvelopeV2Schema.parse({ ...V2, occurred_at: "2026-12-01T10:00:00Z", observed_at: "2026-12-01T10:00:01.123456Z" });
    expect(parsed.occurred_at).toBe("2026-12-01T10:00:00.000Z");
    expect(parsed.observed_at).toBe("2026-12-01T10:00:01.123Z");
  });

  it("FIKS-RUNDE 1 (MEDIUM-2): ISO-året 0000 finnes ikke i Postgres (timestamptz gir 22008), så alt FØR 0001-01-01T00:00:00Z avvises av kontrakten med en stabil kode; selve grensen og alt etter den godtas", () => {
    const EARLIEST = "0001-01-01T00:00:00.000Z";
    for (const field of ["occurred_at", "observed_at"] as const) {
      for (const bad of ["0000-01-01T00:00:00Z", "0000-06-15T12:00:00.000Z", "0000-12-31T23:59:59.999Z", "0000-12-31T23:59:59.9999999Z"]) {
        // begge feltene settes likt så observed_at-regelen ikke gir en ekstra feil; koden for feltet under test er den samme uansett
        expect(ok({ ...V2, occurred_at: bad, observed_at: bad }), `${field}=${bad}`).toBe(false);
        expect(issuesOf({ ...V2, [field]: bad, ...(field === "occurred_at" ? { observed_at: bad } : {}) }), `${field}=${bad}`).toContain(`${field}:instant_out_of_range`);
      }
      // grensen: nøyaktig 0001-01-01T00:00:00Z og første millisekund etter godtas (og normaliseres til millisekunder)
      expect(ok({ ...V2, occurred_at: "0001-01-01T00:00:00Z", observed_at: "0001-01-01T00:00:00Z" }), field).toBe(true);
      expect(EventEnvelopeV2Schema.parse({ ...V2, occurred_at: "0001-01-01T00:00:00Z", observed_at: "0001-01-01T00:00:00Z" })[field]).toBe(EARLIEST);
      expect(ok({ ...V2, occurred_at: "0001-01-01T00:00:00.001Z", observed_at: "0001-01-01T00:00:00.001Z" }), field).toBe(true);
      expect(ok({ ...V2, occurred_at: "9999-12-31T23:59:59.999Z", observed_at: "9999-12-31T23:59:59.999Z" }), field).toBe(true);
    }
    // ugyldig tekst har fortsatt den gamle, egne koden (året 0000 er en gyldig ISO-tekst, men ingen lagringsbar tid)
    expect(issuesOf({ ...V2, occurred_at: "yesterday" })).toContain("occurred_at:invalid_string");
    expect(issuesOf({ ...V2, occurred_at: "yesterday" })).not.toContain("occurred_at:instant_out_of_range");
    // skrivevei: samme avvisning (ingen vei utenom skjemaet)
    expect(issuesOf({ ...V2, occurred_at: "0000-01-01T00:00:00Z", observed_at: "0000-01-01T00:00:00Z" })).toEqual(expect.arrayContaining(["occurred_at:instant_out_of_range", "observed_at:instant_out_of_range"]));
  });
});

describe("FIKS-RUNDE 1 (L4/V19): fiendtlige nøkkelnavn ekkoes aldri i feilstien", () => {
  it("et ukjent toppnivåfelt vises kun hvis det ser ut som et feltnavn (små bokstaver, tall, understrek, maks 40 tegn); ellers `(ukjent felt)`, aldri selve teksten", () => {
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const hostile = [token, "a".repeat(41), "Has-Upper", "with space", "dot.ted", "ølbjørn", "1starts_with_digit", "line\nbreak", "kebab-case", "UPPER", "_lead", ""];
    for (const key of hostile) {
      const r = parseEventEnvelopeV2({ ...V2, [key]: "x" });
      expect(r.ok, JSON.stringify(key)).toBe(false);
      if (r.ok) continue;
      expect(r.issues, JSON.stringify(key)).toContainEqual({ path: "(ukjent felt)", code: "unrecognized_key" });
      if (key !== "") expect(JSON.stringify(r.issues), JSON.stringify(key)).not.toContain(JSON.stringify(key).slice(1, -1));
    }
    // et vanlig feltnavn vises (feilen er til å forstå); grensen er nøyaktig 40 tegn
    expect(issuesOf({ ...V2, extra_field: 1 })).toContain("extra_field:unrecognized_key");
    expect(issuesOf({ ...V2, [`a${"b".repeat(39)}`]: 1 })).toContain(`a${"b".repeat(39)}:unrecognized_key`);
    expect(issuesOf({ ...V2, a: 1 })).toContain("a:unrecognized_key");
  });
});

describe("nyttelast: typet nyttelast ELLER payload_ref, aldri begge, aldri ingen", () => {
  it("begge er avvist med en stabil kode; ingen av dem er avvist", () => {
    expect(ok({ ...V2, payload_ref: { kind: "task", id: "t-1" } })).toBe(false);
    expect(issuesOf({ ...V2, payload_ref: { kind: "task", id: "t-1" } })).toContain("payload_ref:payload_and_ref_both");
    expect(ok(without(V2, "payload"))).toBe(false);
    expect(issuesOf(without(V2, "payload"))).toContain("payload:payload_or_ref_required");
  });

  it("payload_ref er en scoped ref {kind, id} med kjent slag og ID-trygg id; ingen URL, ingen ekstra felt", () => {
    const base = without(V2, "payload");
    for (const bad of [{ kind: "url", id: "x" }, { kind: "task" }, { id: "x" }, { kind: "task", id: "has space" }, { kind: "task", id: "x", extra: 1 }, "task:x", null, []]) expect(ok({ ...base, payload_ref: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("nyttelasten er et JSON-objekt: matrise, streng, tall og null avvises; dypt nøstet avvises uten å kaste", () => {
    for (const bad of [[], "x", 5, null, true]) expect(ok({ ...V2, payload: bad }), JSON.stringify(bad)).toBe(false);
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 100_000; i += 1) deep = { n: deep };
    expect(() => EventEnvelopeV2Schema.safeParse({ ...V2, payload: deep })).not.toThrow();
    expect(ok({ ...V2, payload: deep })).toBe(false);
  });
});

describe("parseEventEnvelopeV2 (skrivevei): registeret er porten", () => {
  it("en registrert type med gyldig nyttelast godtas", () => {
    const r = parseEventEnvelopeV2(V2);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.envelope).toEqual(V2);
  });

  it("ukjent type er avvist (også en type som bare er planlagt i programindeksen)", () => {
    expect(issuesOf({ ...V2, event_type: "KnowledgeNeeded" })).toContain("event_type:event_type_unknown");
    expect(issuesOf({ ...V2, event_type: "taskcompleted" })).toContain("event_type:event_type_unknown");
    expect(issuesOf({ ...V2, event_type: "constructor" })).toContain("event_type:event_type_unknown");
  });

  it("feil skjemaversjon og ugyldig typet nyttelast avvises med stabile koder", () => {
    expect(issuesOf({ ...V2, payload_schema_version: "2.0.0" })).toContain("payload_schema_version:payload_schema_version_mismatch");
    expect(issuesOf({ ...V2, payload: { ...TASK_PAYLOAD, text: "rå innhold" } })).toContain("payload:payload_invalid");
    expect(issuesOf({ ...V2, payload: { ...TASK_PAYLOAD, outcome: "great" } })).toContain("payload:payload_invalid");
  });

  it("payload_ref omgår ikke typeregisteret: ukjent type og feil versjon avvises også da", () => {
    const base = { ...without(V2, "payload"), payload_ref: { kind: "artifact", id: "art-1" } };
    expect(parseEventEnvelopeV2(base).ok).toBe(true);
    expect(issuesOf({ ...base, event_type: "Nope" })).toContain("event_type:event_type_unknown");
    expect(issuesOf({ ...base, payload_schema_version: "9.9.9" })).toContain("payload_schema_version:payload_schema_version_mismatch");
  });

  it("taket på 8 KB: nøyaktig 8192 byte godtas, 8193 avvises; måles i UTF-8-byte (ikke tegn)", () => {
    expect(EVENT_INLINE_PAYLOAD_MAX_BYTES).toBe(8192);
    const legacy = { ...V2, event_type: "council_result", source_system: "core.model-gateway" };
    const sized = (bytes: number, fill: string, fillBytes: number): Record<string, unknown> => ({ t: fill.repeat((bytes - JSON.stringify({ t: "" }).length) / fillBytes) });
    const exact = sized(8192, "x", 1);
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8192);
    expect(parseEventEnvelopeV2({ ...legacy, payload: exact }).ok).toBe(true);
    const over = { t: "x".repeat(8185) };
    expect(Buffer.byteLength(JSON.stringify(over))).toBe(8193);
    expect(issuesOf({ ...legacy, payload: over })).toContain("payload:payload_too_large");
    // 4092 tegn "æ" + 8 byte struktur = 8192 byte i UTF-8 (2 byte per "æ"): godtas; 4093 = 8194 byte: avvises, selv om begge har langt under 8192 tegn
    expect(parseEventEnvelopeV2({ ...legacy, payload: { t: "æ".repeat(4092) } }).ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ t: "æ".repeat(4093) }))).toBeGreaterThan(8192);
    expect(issuesOf({ ...legacy, payload: { t: "æ".repeat(4093) } })).toContain("payload:payload_too_large");
  });

  it("en nyttelast som ikke kan lagres (NUL, enslig surrogathalvdel, i verdi eller nøkkel) avvises FØR databasen med en kode; et gyldig surrogatpar godtas", () => {
    const legacy = { ...V2, event_type: "council_result", source_system: "core.model-gateway" };
    const nul = String.fromCharCode(0);
    const lone = String.fromCharCode(0xd800);
    const pair = lone + String.fromCharCode(0xdc00);
    for (const payload of [{ t: `x${nul}y` }, { [`k${nul}`]: 1 }, { t: `x${lone}y` }, { n: { a: [`${lone}`] } }]) {
      const issues = issuesOf({ ...legacy, payload });
      expect(issues.length, JSON.stringify(Object.keys(payload))).toBeGreaterThan(0);
      expect(issues.every((i) => i.startsWith("payload:")), issues.join(",")).toBe(true);
    }
    expect(parseEventEnvelopeV2({ ...legacy, payload: { t: `x${pair}y` } }).ok).toBe(true);
    // en typet nyttelast kan heller ikke omgå regelen (basisskjemaet avviser før typeskjemaet)
    expect(parseEventEnvelopeV2({ ...V2, payload: { ...TASK_PAYLOAD, task_family: `a${nul}` } }).ok).toBe(false);
  });

  it("registeret er injiserbart: en annen register bestemmer hvilke typer som godtas", () => {
    const def: EventTypeDefInput = { type: "OnlyHere", owner: "core.event-transport", payload_schema_version: "3.1.4", kind: "external", retention_class: "standard", payload_schema: EVENT_TYPE_REGISTRY.get("OperationalGateChanged")!.payload_schema };
    const custom = new EventTypeRegistry([def]);
    const env = { ...V2, event_type: "OnlyHere", payload_schema_version: "3.1.4", payload: { a: 1 } };
    expect(parseEventEnvelopeV2(env, custom).ok).toBe(true);
    expect(parseEventEnvelopeV2(env).ok).toBe(false);
    expect(parseEventEnvelopeV2(V2, custom).ok).toBe(false);
  });

  it("feilene bærer kun stier og koder, aldri verdien (en hemmelighetsformet nyttelast gjengis ikke)", () => {
    const secretish = ["tok", "en=", "ABCD".repeat(10)].join("");
    const r = parseEventEnvelopeV2({ ...V2, payload: { ...TASK_PAYLOAD, outcome: secretish } });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(secretish);
    const r2 = parseEventEnvelopeV2({ ...V2, dedupe_key: secretish });
    expect(JSON.stringify(r2)).not.toContain(secretish);
  });

  it("ugyldig struktur gir issues (aldri unntak), også for ikke-objekter", () => {
    for (const bad of [null, undefined, 5, "x", [], () => 1]) expect(() => parseEventEnvelopeV2(bad)).not.toThrow();
    expect(parseEventEnvelopeV2(null).ok).toBe(false);
  });
});

describe("eventContentDigest: innholdets identitet (dedupe: samme nøkkel med annet innhold er en konflikt)", () => {
  const digest = (e: Record<string, unknown>): string => eventContentDigest(EventEnvelopeV2Schema.parse(e));

  it("64 små heksadesimale tegn, deterministisk", () => {
    expect(digest(V2)).toMatch(/^[0-9a-f]{64}$/);
    expect(digest(V2)).toBe(digest({ ...V2 }));
  });

  it("uavhengig av det som er IKKE innhold: event_id, observed_at, trace_id, span_id, parent_span_id, dedupe_key (en retry får nye ID-er og samme innhold)", () => {
    const base = digest(V2);
    expect(digest({ ...V2, event_id: E2 })).toBe(base);
    expect(digest({ ...V2, observed_at: "2026-12-02T00:00:00.000Z" })).toBe(base);
    expect(digest({ ...V2, trace_id: "11111111111111111111111111111111" })).toBe(base);
    expect(digest({ ...V2, span_id: "2222222222222222" })).toBe(base);
    expect(digest({ ...V2, parent_span_id: "3333333333333333" })).toBe(base);
    expect(digest({ ...V2, dedupe_key: "other-key" })).toBe(base);
  });

  it("endres av hvert innholdsfelt: type, versjon, tenant, rom, aktør, kilde, oppgave, økt, tidspunkt, nyttelast/ref, årsaksforelder, tillit", () => {
    const base = digest(V2);
    const variants: Array<[string, Record<string, unknown>]> = [
      ["event_type", { event_type: "CorrectionReceived", payload: { experience_ref: { kind: "session", id: "s" }, correction_scope: "person", confirmation: "confirmed", corrected_at: T0 } }],
      ["tenant_id", { tenant_id: "tenant-b" }],
      ["memory_space_id", { memory_space_id: "business" }],
      ["memory_space_id borte", { memory_space_id: undefined }],
      ["actor_ref", { actor_ref: "user:person-2" }],
      ["source_system", { source_system: "core.api" }],
      ["task_id", { task_id: "task-2" }],
      ["session_id", { session_id: "sess-2" }],
      ["occurred_at", { occurred_at: "2026-12-01T09:59:59.000Z" }],
      ["payload", { payload: { ...TASK_PAYLOAD, outcome: "FAILED" } }],
      ["causal_parent", { causal_parent_event_id: E2 }],
      ["trust_level", { trust_level: "trusted" }]
    ];
    for (const [name, patch] of variants) {
      const changed = { ...V2, ...patch };
      for (const k of Object.keys(changed)) if ((changed as Record<string, unknown>)[k] === undefined) delete (changed as Record<string, unknown>)[k];
      // typen i rene identitetsvarianter må fortsatt være en gyldig envelope (struktur) for å kunne regnes
      expect(digest(changed), name).not.toBe(base);
    }
    const viaRef = digest({ ...without(V2, "payload"), payload_ref: { kind: "artifact", id: "art-1" } });
    expect(viaRef).not.toBe(base);
    expect(digest({ ...without(V2, "payload"), payload_ref: { kind: "artifact", id: "art-2" } })).not.toBe(viaRef);
    expect(digest({ ...without(V2, "payload"), payload_ref: { kind: "task", id: "art-1" } })).not.toBe(viaRef);
    const v3 = { ...V2, payload_schema_version: "1.0.1" };
    expect(digest(v3)).not.toBe(base);
  });

  it("rekkefølgen på nøkler i nyttelasten spiller ingen rolle; rekkefølgen i en matrise gjør det; tall og tekst er forskjellige", () => {
    const a = { ...V2, event_type: "council_result", source_system: "core.model-gateway", payload: { x: 1, y: [1, 2], z: { b: 1, a: 2 } } };
    const b = { ...V2, event_type: "council_result", source_system: "core.model-gateway", payload: { z: { a: 2, b: 1 }, y: [1, 2], x: 1 } };
    expect(digest(a)).toBe(digest(b));
    expect(digest({ ...a, payload: { x: 1, y: [2, 1], z: { b: 1, a: 2 } } })).not.toBe(digest(a));
    expect(digest({ ...a, payload: { x: "1", y: [1, 2], z: { b: 1, a: 2 } } })).not.toBe(digest(a));
    expect(digest({ ...a, payload: { x: 1, y: [1, 2], z: { b: 1, a: 2 }, extra: null } })).not.toBe(digest(a));
  });

  it("tidspunkt som er samme øyeblikk i ulik form gir samme digest (normalisert)", () => {
    expect(digest({ ...V2, occurred_at: "2026-12-01T10:00:00Z" })).toBe(digest({ ...V2, occurred_at: "2026-12-01T10:00:00.000Z" }));
  });
});

// --- upgrade / downgrade ----------------------------------------------------------------------------------------------------------------

const V1: EventEnvelope = {
  event_id: E1,
  idempotency_key: "council-1:council_result",
  occurred_at: T0,
  source: "ai_council",
  type: "council_result",
  tenant_id: "tenant-a",
  person_id: "person-1",
  session_id: "sess-1",
  task_id: "task-1",
  trust_level: "internal",
  payload: { winner: "local", rounds: [1, 2, 3], note: null }
};

describe("upgradeEventEnvelope: v1 -> v2-visning", () => {
  it("gir en gyldig v2 med de samme verdiene, syntetisk (deterministisk) sporing, aktør fra person, eier som kilde og observed_at fra raden", () => {
    const r = upgradeEventEnvelope(V1, { recorded_at: T1 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const t = syntheticTraceForV1(E1);
    expect(r.envelope).toEqual({
      envelope_version: 2,
      event_id: E1,
      event_type: "council_result",
      payload_schema_version: "1.0.0",
      trace_id: t.trace_id,
      span_id: t.span_id,
      tenant_id: "tenant-a",
      actor_ref: "user:person-1",
      source_system: "core.model-gateway",
      task_id: "task-1",
      session_id: "sess-1",
      occurred_at: T0,
      observed_at: T1,
      payload: { winner: "local", rounds: [1, 2, 3], note: null },
      dedupe_key: "council-1:council_result",
      trust_level: "internal"
    });
    expect(EventEnvelopeV2Schema.safeParse(r.envelope).success).toBe(true);
  });

  it("sporingen er syntetisk og deterministisk: en hash av event_id, samme inn gir samme ut, ulike hendelser får ulike spor", () => {
    const t = syntheticTraceForV1(E1);
    expect(t.trace_id).toBe(legacyTraceToW3c(`dx1:v1:${E1}`));
    expect(t.span_id).toBe(legacySpanToW3c(`dx1:v1:${E1}`));
    expect(syntheticTraceForV1(E1)).toEqual(t);
    expect(syntheticTraceForV1(E2).trace_id).not.toBe(t.trace_id);
  });

  it("uten person blir aktøren tjenesten (eierkomponenten); uten oppgave/økt utelates feltene", () => {
    const r = upgradeEventEnvelope(without(V1, "person_id", "task_id", "session_id"), { recorded_at: T1 });
    expect(r.ok && r.envelope.actor_ref).toBe("service:core.model-gateway");
    expect(r.ok && "task_id" in r.envelope).toBe(false);
    expect(r.ok && "session_id" in r.envelope).toBe(false);
  });

  it("observed_at er radens registreringstid, men aldri tidligere enn occurred_at (en rad der klokkene skjev ut får occurred_at)", () => {
    const early = "2026-12-01T09:00:00.000Z";
    const r = upgradeEventEnvelope(V1, { recorded_at: early });
    expect(r.ok && r.envelope.observed_at).toBe(T0);
    const exactly = upgradeEventEnvelope(V1, { recorded_at: T0 });
    expect(exactly.ok && exactly.envelope.observed_at).toBe(T0);
  });

  it("stor nyttelast (over 8 KB) oppgraderes: taket på 8 KB gjelder kun NYE v2-skrivinger, aldri lesing av gamle rader", () => {
    const big = { ...V1, payload: { text: "x".repeat(200_000) } };
    const r = upgradeEventEnvelope(big, { recorded_at: T1 });
    expect(r.ok).toBe(true);
    expect(parseEventEnvelopeV2(r.ok ? r.envelope : null).ok).toBe(false); // som en NY skriving ville den vært avvist
  });

  it("alle åtte eksisterende typer oppgraderes med riktig kilde; feil kilde for typen avvises (ingen feilattribusjon)", () => {
    for (const [type, source] of [
      ["council_incomplete", "ai_council"], ["council_round_1", "ai_council"], ["council_round_2", "ai_council"], ["council_round_3", "ai_council"], ["council_result", "ai_council"],
      ["collaboration_role_assignment", "ai_collaboration"], ["collaboration_contributions", "ai_collaboration"], ["collaboration_result", "ai_collaboration"]
    ] as const) {
      expect(upgradeEventEnvelope({ ...V1, type, source }, { recorded_at: T1 }).ok, type).toBe(true);
      const wrong = source === "ai_council" ? "ai_collaboration" : "ai_council";
      expect(upgradeEventEnvelope({ ...V1, type, source: wrong }, { recorded_at: T1 })).toEqual({ ok: false, reason: "legacy_source_mismatch" });
    }
  });

  const fails: Array<[string, unknown, Record<string, unknown>, string]> = [
    ["ukjent type", { ...V1, type: "tool_call.denied" }, { recorded_at: T1 }, "event_type_unregistered"],
    ["en typet type finnes ikke som v1 (kan ikke stoles på som typet)", { ...V1, type: "TaskCompleted", source: "core.event-transport" }, { recorded_at: T1 }, "event_type_not_legacy"],
    ["ikke en envelope", "x", { recorded_at: T1 }, "v1_invalid"],
    ["null", null, { recorded_at: T1 }, "v1_invalid"],
    ["manglende felt (idempotency_key)", without(V1, "idempotency_key"), { recorded_at: T1 }, "v1_invalid"],
    ["ukjent felt (v1 er strengt)", { ...V1, extra: 1 }, { recorded_at: T1 }, "v1_invalid"],
    ["tenant med mellomrom kan ikke vises i v2", { ...V1, tenant_id: "has space" }, { recorded_at: T1 }, "id_not_representable"],
    ["nøkkel med mellomrom", { ...V1, idempotency_key: "a b" }, { recorded_at: T1 }, "id_not_representable"],
    ["person med kolon", { ...V1, person_id: "a:b" }, { recorded_at: T1 }, "id_not_representable"],
    ["oppgave med skråstrek", { ...V1, task_id: "a/b" }, { recorded_at: T1 }, "id_not_representable"],
    ["nyttelast som ikke er JSON-objekt", { ...V1, payload: [] }, { recorded_at: T1 }, "payload_invalid"],
    ["ugyldig registreringstid", V1, { recorded_at: "i går" }, "recorded_at_invalid"]
  ];
  it.each(fails)("avviser: %s", (_name, v1, ctx, reason) => {
    expect(upgradeEventEnvelope(v1, ctx as { recorded_at: string })).toEqual({ ok: false, reason });
  });

  it("fiendtlig nyttelast (for dyp, for stor) gir avvisning, aldri unntak", () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 100_000; i += 1) deep = { n: deep };
    expect(upgradeEventEnvelope({ ...V1, payload: deep }, { recorded_at: T1 })).toEqual({ ok: false, reason: "payload_invalid" });
    expect(upgradeEventEnvelope({ ...V1, payload: { t: "x".repeat(1024 * 1024 + 1) } }, { recorded_at: T1 })).toEqual({ ok: false, reason: "payload_invalid" });
  });

  it("registeret er injiserbart og inndata endres ikke", () => {
    const frozen = Object.freeze({ ...V1, payload: Object.freeze({ a: 1 }) });
    expect(upgradeEventEnvelope(frozen, { recorded_at: T1 }).ok).toBe(true);
    const empty = new EventTypeRegistry([]);
    expect(upgradeEventEnvelope(V1, { recorded_at: T1, registry: empty })).toEqual({ ok: false, reason: "event_type_unregistered" });
  });
});

describe("downgradeEventEnvelope: v2 -> v1, tapsfritt eller avvist", () => {
  const up = (v1: EventEnvelope, recorded: string = T1): EventEnvelopeV2 => {
    const r = upgradeEventEnvelope(v1, { recorded_at: recorded });
    if (!r.ok) throw new Error(`oppgradering feilet: ${r.reason}`);
    return r.envelope;
  };

  it("en oppgradert v1 kan nedgraderes til NØYAKTIG den samme v1, og registreringstiden bæres med ut", () => {
    const d = downgradeEventEnvelope(up(V1));
    expect(d).toEqual({ ok: true, envelope: V1, recorded_at: T1 });
  });

  it("rundtur begge veier for et utvalg (fast seed): downgrade(upgrade(v1)) = v1 og upgrade(downgrade(v2)) = v2", () => {
    let seed = 12345;
    const next = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 0x100000000;
    };
    const types = [["council_result", "ai_council"], ["council_round_1", "ai_council"], ["collaboration_contributions", "ai_collaboration"], ["collaboration_result", "ai_collaboration"]] as const;
    for (let i = 0; i < 300; i += 1) {
      const [type, source] = types[Math.floor(next() * types.length)] as (typeof types)[number];
      const occurred = new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + Math.floor(next() * 86_400_000)).toISOString();
      const recorded = new Date(Date.parse(occurred) + Math.floor(next() * 60_000)).toISOString();
      const v1: EventEnvelope = {
        event_id: `${(1000 + i).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`,
        idempotency_key: `run-${i}:${type}`,
        occurred_at: occurred,
        source,
        type,
        tenant_id: next() < 0.5 ? "tenant-a" : "tenant-b",
        ...(next() < 0.6 ? { person_id: `person-${i % 7}` } : {}),
        ...(next() < 0.6 ? { session_id: `sess-${i}` } : {}),
        ...(next() < 0.6 ? { task_id: `task-${i}` } : {}),
        trust_level: (["trusted", "internal", "untrusted"] as const)[Math.floor(next() * 3)] as "trusted",
        payload: { n: i, nested: { a: [i, "x", null, true], b: { c: next() } } }
      };
      const v2 = up(v1, recorded);
      expect(downgradeEventEnvelope(v2), `v1 #${i}`).toEqual({ ok: true, envelope: v1, recorded_at: recorded });
      const back = downgradeEventEnvelope(v2);
      if (!back.ok) throw new Error("ventet ok");
      expect(upgradeEventEnvelope(back.envelope, { recorded_at: back.recorded_at }), `v2 #${i}`).toEqual({ ok: true, envelope: v2 });
    }
  });

  const v2 = up(V1);
  const reject: Array<[string, Record<string, unknown>, string[]]> = [
    ["payload_ref (v1 har bare innebygd nyttelast)", { ...without(v2, "payload"), payload_ref: { kind: "artifact", id: "a-1" } }, ["payload_ref"]],
    ["memory_space_id (v1 har ikke minnerom)", { ...v2, memory_space_id: "personal" }, ["memory_space_id"]],
    ["parent_span_id (v1 har ikke spenn)", { ...v2, parent_span_id: "00f067aa0ba902b7" }, ["parent_span_id"]],
    ["causal_parent_event_id", { ...v2, causal_parent_event_id: E2 }, ["causal_parent_event_id"]],
    ["en reell trace_id (ikke den syntetiske)", { ...v2, trace_id: TRACE }, ["trace_id"]],
    ["et reelt span_id", { ...v2, span_id: SPAN }, ["span_id"]],
    ["en annen skjemaversjon", { ...v2, payload_schema_version: "1.1.0" }, ["payload_schema_version"]],
    ["en annen kilde enn eieren", { ...v2, source_system: "core.api" }, ["source_system"]],
    ["en enhet som aktør", { ...v2, actor_ref: "device:dev-1" }, ["actor_ref"]],
    ["en annen tjeneste som aktør", { ...v2, actor_ref: "service:core.api" }, ["actor_ref"]],
    ["flere tap samtidig listes alle (sortert)", { ...v2, memory_space_id: "home", trace_id: TRACE, parent_span_id: "00f067aa0ba902b7" }, ["memory_space_id", "parent_span_id", "trace_id"]]
  ];
  it.each(reject)("avviser (aldri stille tap): %s", (_name, input, lost) => {
    expect(downgradeEventEnvelope(input)).toEqual({ ok: false, unrepresentable: lost });
  });

  it("en typet type kan ikke nedgraderes (v1 kan ikke bære typingen), en ukjent type likeså, og en ugyldig envelope gir envelope_invalid", () => {
    expect(downgradeEventEnvelope(V2)).toMatchObject({ ok: false });
    expect((downgradeEventEnvelope(V2) as { unrepresentable: string[] }).unrepresentable).toContain("event_type");
    expect(downgradeEventEnvelope({ ...v2, event_type: "Nope" })).toEqual({ ok: false, unrepresentable: ["event_type"] });
    expect(downgradeEventEnvelope(null)).toEqual({ ok: false, unrepresentable: ["envelope_invalid"] });
    expect(downgradeEventEnvelope({ ...v2, tenant_id: "has space" })).toEqual({ ok: false, unrepresentable: ["envelope_invalid"] });
    expect(downgradeEventEnvelope({ ...v2, extra: 1 })).toEqual({ ok: false, unrepresentable: ["envelope_invalid"] });
  });

  it("er ren: inndata (også frosset) endres ikke og samme inn gir samme ut", () => {
    const frozen = Object.freeze(JSON.parse(JSON.stringify(v2)) as EventEnvelopeV2);
    expect(downgradeEventEnvelope(frozen)).toEqual(downgradeEventEnvelope(frozen));
    expect(downgradeEventEnvelope(frozen).ok).toBe(true);
  });
});
