import { describe, expect, it } from "vitest";
import { OperationalGateChangedPayloadSchema } from "../src/program/gate-events.ts";
import { EVENT_TYPE, SEMVER } from "../src/program/ids.ts";
import {
  DEFAULT_EVENT_TYPES,
  EVENT_PAYLOAD_SEMVER_FORMAT,
  EVENT_REF_KINDS,
  EVENT_TYPE_FORMAT,
  EVENT_TYPE_REGISTRY,
  EventPayloadRefSchema,
  EventTypeRegistry,
  EventTypeRegistryError,
  JSON_MAX_DEPTH,
  JSON_MAX_NODES,
  LEGACY_PAYLOAD_MAX_BYTES,
  LEGACY_PAYLOAD_MAX_KEYS,
  RETENTION_CLASSES,
  isBoundedJsonObject,
  isStorableText,
  type EventTypeDefInput
} from "../src/event-types.ts";

/**
 * WP-DX1a K4: hendelsestype-registeret. Én eier pr type, strengt typet nyttelast, aldri rå innhold. Registeret er RENT (ingen I/O); at det stemmer med programindeksen testes i `dx1-event-types-repo.test.ts`.
 */
const REF = { kind: "tool_execution", id: "exec-1" } as const;
const omit = (o: object, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const TASK_COMPLETED = {
  task_family: "tool_execution_read",
  outcome: "SUCCESS",
  outcome_ref: REF,
  risk_class: "A",
  started_at: "2026-12-01T10:00:00.000Z",
  completed_at: "2026-12-01T10:00:05.000Z",
  duration_ms: 5000,
  attempt: 1
};
const CORRECTION = { experience_ref: { kind: "session", id: "sess-1" }, correction_scope: "person", confirmation: "confirmed", corrected_at: "2026-12-01T10:00:00.000Z", target_ref: { kind: "message", id: "msg-1" } };

const def = (patch: Partial<EventTypeDefInput> = {}): EventTypeDefInput => ({
  type: "ExampleType",
  owner: "core.event-transport",
  payload_schema_version: "1.0.0",
  kind: "typed",
  retention_class: "standard",
  payload_schema: EVENT_TYPE_REGISTRY.get("TaskCompleted")!.payload_schema,
  ...patch
});

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof EventTypeRegistryError) return e.reason;
    throw e;
  }
  return "no_throw";
};

describe("seed: de eksisterende typene, DX1-eide App B-typer, OperationalGateChanged, CapabilityStateChanged og forpliktelsestypene", () => {
  it("nøyaktig 14 typer: 8 eksisterende (council_*/collaboration_*), TaskCompleted, CorrectionReceived, OperationalGateChanged, CapabilityStateChanged (WP-EV18), CommitmentClosed og ReminderMissed (WP-JX3a)", () => {
    expect(EVENT_TYPE_REGISTRY.types()).toEqual(
      [
        "CapabilityStateChanged", "CommitmentClosed", "CorrectionReceived", "OperationalGateChanged", "ReminderMissed", "TaskCompleted", "collaboration_contributions", "collaboration_result", "collaboration_role_assignment",
        "council_incomplete", "council_result", "council_round_1", "council_round_2", "council_round_3"
      ].sort()
    );
    expect(EVENT_TYPE_REGISTRY.size).toBe(14);
    expect(DEFAULT_EVENT_TYPES).toHaveLength(14);
  });

  it("de 8 eksisterende typene er `legacy` med eier core.model-gateway, én eldre kilde per familie og versjon 1.0.0", () => {
    for (const type of ["council_incomplete", "council_round_1", "council_round_2", "council_round_3", "council_result"]) {
      expect(EVENT_TYPE_REGISTRY.get(type)).toMatchObject({ owner: "core.model-gateway", kind: "legacy", legacy_source: "ai_council", payload_schema_version: "1.0.0", retention_class: "standard" });
    }
    for (const type of ["collaboration_role_assignment", "collaboration_contributions", "collaboration_result"]) {
      expect(EVENT_TYPE_REGISTRY.get(type)).toMatchObject({ owner: "core.model-gateway", kind: "legacy", legacy_source: "ai_collaboration", payload_schema_version: "1.0.0" });
    }
  });

  it("TaskCompleted og CorrectionReceived er typede, eid av core.event-transport, med full bevisoppbevaring (feil og usikre utfall beholdes alltid)", () => {
    for (const type of ["TaskCompleted", "CorrectionReceived"]) {
      expect(EVENT_TYPE_REGISTRY.get(type)).toMatchObject({ owner: "core.event-transport", kind: "typed", payload_schema_version: "1.0.0", retention_class: "full_evidence", legacy_source: null });
    }
    expect(EVENT_TYPE_REGISTRY.get("OperationalGateChanged")).toMatchObject({ owner: "program.operational-gates", kind: "external", retention_class: "full_evidence" });
    expect(EVENT_TYPE_REGISTRY.get("CapabilityStateChanged")).toMatchObject({ owner: "ev.capability-registry", kind: "external", retention_class: "full_evidence", payload_schema_version: "1.0.0" });
    for (const type of ["CommitmentClosed", "ReminderMissed"]) {
      expect(EVENT_TYPE_REGISTRY.get(type)).toMatchObject({ owner: "jx.commitments", kind: "typed", retention_class: "full_evidence", payload_schema_version: "1.0.0", legacy_source: null });
    }
  });

  it("registeret er frosset: definisjonene og listene kan ikke endres av en importerende modul", () => {
    expect(Object.isFrozen(DEFAULT_EVENT_TYPES)).toBe(true);
    expect(Object.isFrozen(EVENT_TYPE_REGISTRY.get("TaskCompleted"))).toBe(true);
    expect(Object.isFrozen(EVENT_TYPE_REGISTRY.types())).toBe(false); // en kopi: å endre den påvirker ikke registeret
    const copy = EVENT_TYPE_REGISTRY.types();
    copy.push("Injected");
    expect(EVENT_TYPE_REGISTRY.has("Injected")).toBe(false);
    expect(Object.isFrozen(RETENTION_CLASSES)).toBe(true);
    expect(Object.isFrozen(EVENT_REF_KINDS)).toBe(true);
  });

  it("oppslag: kjent type, ukjent type og prototype-nøkler (aldri en gjetning)", () => {
    expect(EVENT_TYPE_REGISTRY.has("TaskCompleted")).toBe(true);
    expect(EVENT_TYPE_REGISTRY.ownerOf("TaskCompleted")).toBe("core.event-transport");
    for (const bad of ["taskcompleted", "TaskCompleted ", "KnowledgeNeeded", "constructor", "__proto__", "toString", "hasOwnProperty", "", "council_round_4"]) {
      expect(EVENT_TYPE_REGISTRY.has(bad), JSON.stringify(bad)).toBe(false);
      expect(EVENT_TYPE_REGISTRY.get(bad)).toBeUndefined();
      expect(EVENT_TYPE_REGISTRY.ownerOf(bad)).toBeUndefined();
    }
  });

  it("formatene er identiske med programindeksens (bevisst kopi + paritet)", () => {
    expect(EVENT_TYPE_FORMAT.source).toBe(EVENT_TYPE.source);
    expect(EVENT_PAYLOAD_SEMVER_FORMAT.source).toBe(SEMVER.source);
  });

  it("de planlagte App B-typene som andre pakker eier er IKKE registrert (ukjent type avvises)", () => {
    for (const planned of ["CallCompleted", "CRMOutcome", "ObservationDeferred", "KnowledgeNeeded", "EvalRequested", "EvaluationCompleted", "PersonalityProposalDisposition", "ExpertVersionRecalled", "DataDeletionRequired", "ProgramContractMismatch", "IncidentOpened", "DiagnosticBundleReady", "FaultFingerprintMatched", "RuntimeBaselineChanged"]) {
      expect(EVENT_TYPE_REGISTRY.has(planned), planned).toBe(false);
    }
  });
});

describe("registerets egne regler: én eier pr type", () => {
  it("en gyldig definisjon godtas", () => {
    expect(() => new EventTypeRegistry([def()])).not.toThrow();
    expect(new EventTypeRegistry([def()]).ownerOf("ExampleType")).toBe("core.event-transport");
  });

  it("duplikat type feiler (også med samme eier); to ulike eiere av samme type er `multi_owner`", () => {
    expect(reasonOf(() => new EventTypeRegistry([def(), def()]))).toBe("duplicate_type");
    expect(reasonOf(() => new EventTypeRegistry([def(), def({ owner: "core.model-gateway" })]))).toBe("multi_owner");
    expect(reasonOf(() => new EventTypeRegistry([def({ owner: "core.model-gateway" }), def()]))).toBe("multi_owner");
  });

  it("typenavn følger programindeksens format; store/små bokstaver og understrek/punktum-varianter er ikke to typer", () => {
    for (const bad of ["", "1Bad", "a", "Has Space", "has-dash", "x".repeat(82), "Ex\n", "æøå"]) expect(reasonOf(() => new EventTypeRegistry([def({ type: bad })])), JSON.stringify(bad)).toBe("type_format");
    for (const ok of ["Ab", "TaskCompleted", "council_result", "a.b_c", `A${"b".repeat(80)}`]) expect(reasonOf(() => new EventTypeRegistry([def({ type: ok })])), ok).toBe("no_throw");
    expect(reasonOf(() => new EventTypeRegistry([def({ type: "TaskDone" }), def({ type: "task_done" })]))).toBe("type_variant");
    expect(reasonOf(() => new EventTypeRegistry([def({ type: "Task.Done" }), def({ type: "TaskDone" })]))).toBe("type_variant");
  });

  it("eier må være en komponent-id i programindeksens format", () => {
    for (const bad of ["", "core", "Core.policy", "core.Policy", "core policy", "core.policy.", "core..policy", "owner", "core.policy\n", `core.${"a".repeat(64)}`]) {
      expect(reasonOf(() => new EventTypeRegistry([def({ owner: bad })])), JSON.stringify(bad)).toBe("owner_format");
    }
  });

  it("payload_schema_version er semver (MAJOR.MINOR.PATCH uten ledende nuller)", () => {
    for (const bad of ["", "1", "1.0", "v1.0.0", "01.0.0", "1.0.0-rc1", "1.0.0.0", "1.0.0\n", "a.b.c"]) expect(reasonOf(() => new EventTypeRegistry([def({ payload_schema_version: bad })])), bad).toBe("version_format");
    expect(reasonOf(() => new EventTypeRegistry([def({ payload_schema_version: "12.34.56" })]))).toBe("no_throw");
  });

  it("retensjonsklasse må være en av de kjente (kun etikett: vinduene er en eierbeslutning)", () => {
    expect([...RETENTION_CLASSES]).toEqual(["full_evidence", "standard", "sampleable"]);
    for (const bad of ["", "forever", "7d", "FULL_EVIDENCE"]) expect(reasonOf(() => new EventTypeRegistry([def({ retention_class: bad as never })])), bad).toBe("retention_class_invalid");
    for (const ok of RETENTION_CLASSES) expect(reasonOf(() => new EventTypeRegistry([def({ retention_class: ok })])), ok).toBe("no_throw");
  });

  it("`legacy` krever nøyaktig én eldre kilde; typed/external har ingen; én eldre kilde tilhører høyst én eier", () => {
    expect(reasonOf(() => new EventTypeRegistry([def({ kind: "legacy" })]))).toBe("legacy_source_required");
    expect(reasonOf(() => new EventTypeRegistry([def({ kind: "legacy", legacy_source: "" })]))).toBe("legacy_source_required");
    expect(reasonOf(() => new EventTypeRegistry([def({ kind: "typed", legacy_source: "ai_x" })]))).toBe("legacy_source_forbidden");
    expect(reasonOf(() => new EventTypeRegistry([def({ kind: "external", legacy_source: "ai_x" })]))).toBe("legacy_source_forbidden");
    expect(reasonOf(() => new EventTypeRegistry([def({ type: "LegacyA", kind: "legacy", legacy_source: "ai_x" }), def({ type: "LegacyB", kind: "legacy", legacy_source: "ai_x" })]))).toBe("no_throw");
    expect(reasonOf(() => new EventTypeRegistry([def({ type: "LegacyA", kind: "legacy", legacy_source: "ai_x" }), def({ type: "LegacyB", owner: "core.model-gateway", kind: "legacy", legacy_source: "ai_x" })]))).toBe("legacy_source_multi_owner");
    for (const bad of ["has space", "x".repeat(65), "a\nb"]) expect(reasonOf(() => new EventTypeRegistry([def({ kind: "legacy", legacy_source: bad })])), JSON.stringify(bad)).toBe("legacy_source_format");
  });

  it("feilen bærer en stabil årsak og typenavnet kun når det er trygt (aldri en ugyldig verdi)", () => {
    try {
      new EventTypeRegistry([def({ type: "Bad Type With Space" })]);
      expect.fail("skulle kastet");
    } catch (e) {
      expect(e).toBeInstanceOf(EventTypeRegistryError);
      expect((e as EventTypeRegistryError).message).not.toContain("Bad Type With Space");
    }
  });
});

describe("TaskCompleted-nyttelasten: refs, enum, tall og ISO-tid, aldri rå innhold", () => {
  const schema = EVENT_TYPE_REGISTRY.get("TaskCompleted")!.payload_schema;
  const ok = (v: unknown): boolean => schema.safeParse(v).success;

  it("godtar et komplett og et minimalt utfall for alle utfallsverdiene og alle risikoklasser", () => {
    expect(ok(TASK_COMPLETED)).toBe(true);
    expect(ok(omit(TASK_COMPLETED, "started_at", "duration_ms", "attempt"))).toBe(true);
    for (const outcome of ["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"]) expect(ok({ ...TASK_COMPLETED, outcome }), outcome).toBe(true);
    for (const risk_class of ["A", "B", "C", "D"]) expect(ok({ ...TASK_COMPLETED, risk_class }), risk_class).toBe(true);
    expect(ok({ ...TASK_COMPLETED, task_family: "UNKNOWN" })).toBe(true);
  });

  it("avviser manglende påkrevde felt (oppgavefamilie, utfall, utfallsreferanse, risiko, fullført-tid)", () => {
    for (const key of ["task_family", "outcome", "outcome_ref", "risk_class", "completed_at"]) {
      const copy: Record<string, unknown> = { ...TASK_COMPLETED };
      delete copy[key];
      expect(ok(copy), key).toBe(false);
    }
  });

  it("avviser rå innhold: ukjente felt (tekst, melding, prompt, svar, e-post), fritekst i enum- og ID-felt, e-post/URL/mellomrom i referanser", () => {
    for (const extra of ["text", "message", "content", "prompt", "response", "summary", "error_message", "email", "payload", "details", "reason"]) expect(ok({ ...TASK_COMPLETED, [extra]: "x" }), extra).toBe(false);
    expect(ok({ ...TASK_COMPLETED, outcome: "It worked well" })).toBe(false);
    expect(ok({ ...TASK_COMPLETED, outcome: "success" })).toBe(false);
    expect(ok({ ...TASK_COMPLETED, task_family: "has space" })).toBe(false);
    expect(ok({ ...TASK_COMPLETED, task_family: "x".repeat(65) })).toBe(false);
    expect(ok({ ...TASK_COMPLETED, task_family: ["person", "example.invalid"].join("@") })).toBe(false);
    for (const id of ["has space", "a/b", "https://example.invalid/x", ["person", "example.invalid"].join("@"), "x".repeat(129), "", "line\nbreak"]) {
      expect(ok({ ...TASK_COMPLETED, outcome_ref: { kind: "tool_execution", id } }), JSON.stringify(id)).toBe(false);
    }
    expect(ok({ ...TASK_COMPLETED, outcome_ref: { kind: "tool_execution", id: "exec-1", extra: "x" } })).toBe(false);
    expect(ok({ ...TASK_COMPLETED, outcome_ref: { kind: "url", id: "exec-1" } })).toBe(false);
    expect(ok({ ...TASK_COMPLETED, outcome_ref: "exec-1" })).toBe(false);
  });

  it("avviser ugyldig risiko, tid, varighet og forsøk", () => {
    for (const risk_class of ["E", "a", "AB", "", 1]) expect(ok({ ...TASK_COMPLETED, risk_class }), String(risk_class)).toBe(false);
    for (const completed_at of ["yesterday", "2026-12-01", "2026-12-01T10:00:05+01:00", ""]) expect(ok({ ...TASK_COMPLETED, completed_at }), completed_at).toBe(false);
    expect(ok({ ...TASK_COMPLETED, started_at: "2026-12-01T10:00:06.000Z" })).toBe(false); // fullført før start
    expect(ok({ ...TASK_COMPLETED, started_at: "2026-12-01T10:00:05.000Z" })).toBe(true); // likt tidspunkt er greit
    for (const duration_ms of [-1, 1.5, Number.NaN, "5", 604_800_001]) expect(ok({ ...TASK_COMPLETED, duration_ms }), String(duration_ms)).toBe(false);
    for (const attempt of [0, -1, 1.5, 1001, "1"]) expect(ok({ ...TASK_COMPLETED, attempt }), String(attempt)).toBe(false);
    expect(ok({ ...TASK_COMPLETED, duration_ms: 0, attempt: 1000 })).toBe(true);
  });

  it("ref-slagene er en lukket liste over Jarvis' egne lagre (ingen URL, ingen ekstern id)", () => {
    expect([...EVENT_REF_KINDS]).toEqual(["audit_event", "tool_execution", "policy_decision", "task", "session", "message", "incident", "experience", "artifact", "evidence", "event"]);
    for (const kind of EVENT_REF_KINDS) expect(EventPayloadRefSchema.safeParse({ kind, id: "x-1" }).success, kind).toBe(true);
    expect(EventPayloadRefSchema.safeParse({ kind: "http", id: "x" }).success).toBe(false);
  });
});

describe("CorrectionReceived-nyttelasten", () => {
  const schema = EVENT_TYPE_REGISTRY.get("CorrectionReceived")!.payload_schema;
  const ok = (v: unknown): boolean => schema.safeParse(v).success;

  it("godtar en bekreftet og en ubekreftet korreksjon (med og uten mål-referanse)", () => {
    expect(ok(CORRECTION)).toBe(true);
    expect(ok(omit(CORRECTION, "target_ref"))).toBe(true);
    for (const confirmation of ["unconfirmed", "confirmed", "rejected"]) expect(ok({ ...CORRECTION, confirmation }), confirmation).toBe(true);
    for (const correction_scope of ["session", "person", "memory_space", "tenant"]) expect(ok({ ...CORRECTION, correction_scope }), correction_scope).toBe(true);
  });

  it("avviser rå innhold (selve korreksjonsteksten, før/etter-verdier) og felt utenfor kontrakten", () => {
    for (const extra of ["correction_text", "text", "before", "after", "content", "message", "actor", "prompt", "reason"]) expect(ok({ ...CORRECTION, [extra]: "x" }), extra).toBe(false);
  });

  it("avviser manglende felt, `global` (kryss-tenant-deling er default DENY, D-CI-05) og ukjent bekreftelse", () => {
    for (const key of ["experience_ref", "correction_scope", "confirmation", "corrected_at"]) {
      const copy: Record<string, unknown> = { ...CORRECTION };
      delete copy[key];
      expect(ok(copy), key).toBe(false);
    }
    for (const correction_scope of ["global", "company", "org", "Tenant", ""]) expect(ok({ ...CORRECTION, correction_scope }), correction_scope).toBe(false);
    for (const confirmation of ["yes", "CONFIRMED", "", true]) expect(ok({ ...CORRECTION, confirmation }), String(confirmation)).toBe(false);
    expect(ok({ ...CORRECTION, experience_ref: { kind: "session", id: "has space" } })).toBe(false);
  });
});

describe("legacy- og external-nyttelaster: begrenset JSON-objekt", () => {
  const legacy = EVENT_TYPE_REGISTRY.get("council_result")!.payload_schema;

  it("godtar et JSON-objekt med nøstede verdier (slik dagens produsenter skriver)", () => {
    expect(legacy.safeParse({ council_id: "council-1", round1: [{ provider: "local", text: "hei", tokens: 12, ok: true, meta: null }], unavailable: [] }).success).toBe(true);
    expect(legacy.safeParse({}).success).toBe(true);
  });

  it("avviser ikke-objekter og ikke-JSON-verdier", () => {
    for (const bad of [[], "text", 5, null, undefined, { a: undefined }, { a: () => 1 }, { a: new Date() }, { a: 1n }, { a: Symbol("x") }]) expect(legacy.safeParse(bad).success, String(typeof bad)).toBe(false);
  });

  it("er begrenset: høyst 256 nøkler og høyst 1 MiB serialisert", () => {
    expect(LEGACY_PAYLOAD_MAX_KEYS).toBe(256);
    expect(LEGACY_PAYLOAD_MAX_BYTES).toBe(1024 * 1024);
    const keys = (n: number): Record<string, number> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    expect(legacy.safeParse(keys(256)).success).toBe(true);
    expect(legacy.safeParse(keys(257)).success).toBe(false);
    const big = (bytes: number): Record<string, string> => ({ t: "x".repeat(bytes - JSON.stringify({ t: "" }).length) });
    expect(Buffer.byteLength(JSON.stringify(big(LEGACY_PAYLOAD_MAX_BYTES)))).toBe(LEGACY_PAYLOAD_MAX_BYTES);
    expect(legacy.safeParse(big(LEGACY_PAYLOAD_MAX_BYTES)).success).toBe(true);
    expect(legacy.safeParse(big(LEGACY_PAYLOAD_MAX_BYTES + 1)).success).toBe(false);
  });

  it("valideringen er trygg mot fiendtlig input: dybde, sykluser, brede DAG-er, getter som kaster, ikke-rene objekter og ikke-endelige tall gir false (aldri en RangeError)", () => {
    const nest = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: 1 };
      for (let i = 1; i < depth; i += 1) node = { n: node };
      return node;
    };
    expect(isBoundedJsonObject(nest(JSON_MAX_DEPTH))).toBe(true);
    expect(isBoundedJsonObject(nest(JSON_MAX_DEPTH + 1))).toBe(false);
    expect(isBoundedJsonObject(nest(200_000))).toBe(false); // ville veltet en rekursiv validering
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic["self"] = cyclic;
    expect(isBoundedJsonObject(cyclic)).toBe(false);
    const shared: unknown[] = [1, 2, 3];
    let dag: unknown = shared;
    for (let i = 0; i < 30; i += 1) dag = [dag, dag]; // 2^30 stier, men få unike noder: node-taket stopper den
    expect(isBoundedJsonObject({ dag })).toBe(false);
    const thrower = Object.defineProperty({}, "x", { enumerable: true, get: () => { throw new Error("boom"); } });
    expect(isBoundedJsonObject(thrower)).toBe(false);
    expect(isBoundedJsonObject(new Proxy({}, { ownKeys: () => { throw new Error("boom"); } }))).toBe(false);
    class Custom { x = 1; }
    expect(isBoundedJsonObject(new Custom())).toBe(false);
    expect(isBoundedJsonObject({ a: new Custom() })).toBe(false);
    expect(isBoundedJsonObject(Object.create(null))).toBe(true);
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(isBoundedJsonObject({ n }), String(n)).toBe(false);
    const sparse = [1, 2, 3];
    delete sparse[1];
    expect(isBoundedJsonObject({ a: sparse })).toBe(false); // hull i matrise
    expect(isBoundedJsonObject({ a: [1, "x", null, true, { b: [] }] })).toBe(true);
  });

  it("FIKS-RUNDE 1 (L4/Y05): dybdegrensen er PINNET med literaler (testen over bruker konstanten selv og flyttet seg med den): 64 nøstede beholdere godtas, 65 avvises, for objekter OG matriser, også gjennom registerets legacy-skjema", () => {
    expect(JSON_MAX_DEPTH).toBe(64);
    expect(JSON_MAX_NODES).toBe(100_000);
    const nest = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: 1 };
      for (let i = 1; i < depth; i += 1) node = { n: node };
      return node;
    };
    // matriser teller som beholdere: roten (1) + (depth - 1) matriser
    const nestArrays = (depth: number): Record<string, unknown> => {
      let node: unknown = [1];
      for (let i = 2; i < depth; i += 1) node = [node];
      return { a: node };
    };
    expect(isBoundedJsonObject(nest(64))).toBe(true);
    expect(isBoundedJsonObject(nest(65))).toBe(false);
    expect(isBoundedJsonObject(nestArrays(64))).toBe(true);
    expect(isBoundedJsonObject(nestArrays(65))).toBe(false);
    expect(legacy.safeParse(nest(64)).success).toBe(true);
    expect(legacy.safeParse(nest(65)).success).toBe(false);
  });

  it("nodegrensen er EKSAKT: akkurat JSON_MAX_NODES noder godtas og én til avvises (mutant E08: en grense som er for høy slipper gjennom)", () => {
    // rot (1) + matrise (1) + elementer: JSON_MAX_NODES - 2 elementer gir akkurat JSON_MAX_NODES noder
    expect(isBoundedJsonObject({ a: new Array<number>(JSON_MAX_NODES - 2).fill(0) })).toBe(true);
    expect(isBoundedJsonObject({ a: new Array<number>(JSON_MAX_NODES - 1).fill(0) })).toBe(false);
  });

  it("lagringsbar tekst: NUL og enslige surrogathalvdeler avvises i verdier OG nøkler (Postgres jsonb ville gitt en rå databasefeil som forgifter kallerens transaksjon); gyldige surrogatpar og vanlig Unicode godtas", () => {
    const nul = String.fromCharCode(0);
    const hi = String.fromCharCode(0xd800);
    const lo = String.fromCharCode(0xdc00);
    const pair = hi + lo; // et gyldig surrogatpar (U+10000)
    // Rød-først (ekte Postgres 16): før denne regelen gav `appendEventV2` en rå 22P05/22P02-feil for slike nyttelaster.
    for (const [name, value] of Object.entries({ "NUL i verdi": `x${nul}y`, "NUL alene": nul, "enslig høy halvdel": `x${hi}y`, "enslig lav halvdel": `x${lo}y`, "høy halvdel sist": `x${hi}`, "lav halvdel først": `${lo}x`, "to høye og en lav": hi + hi + lo })) {
      expect(isStorableText(value), name).toBe(false);
      expect(isBoundedJsonObject({ a: value }), `verdi: ${name}`).toBe(false);
      expect(isBoundedJsonObject({ a: { b: [1, value] } }), `nøstet matrise: ${name}`).toBe(false);
      expect(isBoundedJsonObject({ [value]: 1 }), `nøkkel: ${name}`).toBe(false);
      expect(isBoundedJsonObject({ a: { [value]: 1 } }), `nøstet nøkkel: ${name}`).toBe(false);
    }
    for (const ok of ["", "plain", "æøå ÅØÆ", "日本語", pair, `a${pair}b`, pair + pair, "\u{1F600}", "￾￿", "tab\tnewline\n", "back\\slash", "quote\"", "\\u0000 som tekst"]) {
      expect(isStorableText(ok), JSON.stringify(ok)).toBe(true);
      expect(isBoundedJsonObject({ a: ok, [ok]: 1 }), JSON.stringify(ok)).toBe(true);
    }
    // Registeret avviser det samme for en legacy-nyttelast (skrivevei og lesevei deler regelen).
    const legacy = EVENT_TYPE_REGISTRY.get("council_result")!.payload_schema;
    expect(legacy.safeParse({ t: `x${nul}y` }).success).toBe(false);
    expect(legacy.safeParse({ t: `x${pair}y` }).success).toBe(true);
  });

  it("OperationalGateChanged (external): et ekte nyttelastskjema fra PG3 godtas av registeret, og ikke-objekter avvises", () => {
    const external = EVENT_TYPE_REGISTRY.get("OperationalGateChanged")!.payload_schema;
    const real = { gate_kind: "program_gate", gate_id: "G01", prior_status: "OPEN", new_status: "OPEN", evidence_refs: [], owner: "owner", changed_at: "2026-12-01T10:00:00.000Z", reason: "ingen endring" };
    // Fixturen er bevisst IKKE en gyldig overgang for PG3 (samme status): registeret bærer kun en avgrenset JSON-sjekk, og PG3-skjemaet er den autoritative kontrakten.
    expect(OperationalGateChangedPayloadSchema.safeParse(real).success).toBe(false);
    const valid = { ...real, new_status: "FAIL", evidence_refs: [{ path: "docs/evidence/x.md", sha256: "a".repeat(64), git_sha: "b".repeat(40), recorded_at: "2026-12-01T10:00:00.000Z", verified_at: "2026-12-01T10:00:00.000Z", verified_at_source: "flag", contract_fingerprints: {} }] };
    expect(OperationalGateChangedPayloadSchema.safeParse(valid).success).toBe(true);
    expect(external.safeParse(valid).success).toBe(true);
    for (const bad of [[], "x", null]) expect(external.safeParse(bad).success).toBe(false);
  });
});

describe("validatePayload", () => {
  it("sjekker type, versjon og skjema; ukjent type og feil versjon gir stabile koder", () => {
    expect(EVENT_TYPE_REGISTRY.validatePayload("TaskCompleted", "1.0.0", TASK_COMPLETED)).toEqual({ ok: true, payload: TASK_COMPLETED });
    expect(EVENT_TYPE_REGISTRY.validatePayload("Nope", "1.0.0", {})).toEqual({ ok: false, code: "event_type_unknown" });
    expect(EVENT_TYPE_REGISTRY.validatePayload("TaskCompleted", "2.0.0", TASK_COMPLETED)).toEqual({ ok: false, code: "payload_schema_version_mismatch" });
    expect(EVENT_TYPE_REGISTRY.validatePayload("TaskCompleted", "1.0.0", { ...TASK_COMPLETED, text: "x" })).toEqual({ ok: false, code: "payload_invalid" });
    expect(EVENT_TYPE_REGISTRY.validatePayload("__proto__", "1.0.0", {})).toEqual({ ok: false, code: "event_type_unknown" });
  });
});
