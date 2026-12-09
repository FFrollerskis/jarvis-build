import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ciSkipFindings } from "../../../ops/acceptance/test/ci-skip-guard.mjs";
import { CorrectionReceivedPayloadSchema, EVENT_REF_KINDS, EVENT_TYPE_REGISTRY, TaskCompletedPayloadSchema } from "../src/event-types.ts";
import { EventEnvelopeV2Schema, parseEventEnvelopeV2, type EventEnvelopeV2 } from "../src/event-v2.ts";
import { TrustLevelSchema } from "../src/job.ts";
import { CI_EVENT_CATALOG, CI_TRUST_LEVELS, ciEventEntry, parseCiEvent, parseCiEventFromEnvelope, refFromScopedRef } from "../src/learning-events.ts";
import { validView } from "./wpci0-fixtures.ts";
import { OperationalGateChangedEventSchema } from "../src/program/gate-events.ts";

/**
 * WP-CI0 K2 / lead-beslutning 1: KONFORMITET mellom produsentkontrakten (DX1: `TaskCompleted` og `CorrectionReceived`, eid av core.event-transport) og HF6s konsument-minimum. CI0 flettes etter DX1, så testen ligger her.
 * Regelen som bevises: ALT en DX1-produsent kan sende gyldig (innenfor realistiske ID-former) kan HF6 lese. Det motsatte (HF6 godtar mer enn DX1 produserer) er ikke et krav.
 * KJENTE GRENSER står som egne tester (ikke skjult): ID-er så lange at `kind:id` overstiger 120 tegn, og dedupe-nøkler som er rene tall, kan DX1 sende men HF6 avviser (lukket feil: aldri en stille avkorting).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const E1 = "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab";
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";
const T0 = "2026-12-03T10:00:00.000Z";
const T1 = "2026-12-03T10:00:01.000Z";

const rawEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  return {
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
    dedupe_key: "task-1:completed",
    trust_level: "internal",
    payload: { task_family: "tool_execution_read", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: "exec-1" }, risk_class: "A", completed_at: T0 },
    ...overrides
  };
};
const envelope = (overrides: Record<string, unknown>): EventEnvelopeV2 => {
  const parsed = parseEventEnvelopeV2(rawEnvelope(overrides));
  if (!parsed.ok) throw new Error(`fixturen er ikke gyldig for DX1: ${JSON.stringify(parsed.issues)}`);
  return parsed.envelope;
};

/** Deterministisk tilfeldighet (LCG): samme frø gir samme tilfeller. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const pick = <T,>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)] as T;
const word = (r: () => number, length: number, chars = ALPHABET): string => Array.from({ length }, () => chars[Math.floor(r() * chars.length)]).join("");
const uuid = (r: () => number): string => [word(r, 8, "0123456789abcdef"), word(r, 4, "0123456789abcdef"), `4${word(r, 3, "0123456789abcdef")}`, `8${word(r, 3, "0123456789abcdef")}`, word(r, 12, "0123456789abcdef")].join("-");
/** ID-former en DX1-produsent realistisk sender: UUID, `prefiks-uuid`, kort løpenummer-ID, blandet alfabet med . _ : - (inntil 100 tegn). */
const realisticId = (r: () => number): string => {
  const form = Math.floor(r() * 5);
  if (form === 0) return uuid(r);
  if (form === 1) return `exec-${uuid(r)}`;
  if (form === 2) return `e${Math.floor(r() * 1e6)}`;
  if (form === 3) return `${word(r, 1, ALPHABET.slice(0, 52))}${word(r, 1 + Math.floor(r() * 98), `${ALPHABET}._:-`)}`;
  return `run.${word(r, 6)}:${word(r, 6)}-${Math.floor(r() * 100)}`;
};
const tenantId = (r: () => number): string => pick(r, ["tenant-a", "t.x_y:z", uuid(r), `org-${word(r, 10)}`, word(r, 128, `${ALPHABET}._:-`)]);
const familyLabel = (r: () => number): string => `${word(r, 1, ALPHABET.slice(0, 52))}${word(r, Math.floor(r() * 64), `${ALPHABET}._-`)}`;

describe("DX1 -> HF6: TaskCompleted (core.event-transport -> ci.experience-ledger)", () => {
  it("en konkret DX1-hendelse leses som en gyldig konsumentvisning med riktig scope, sporing og refs", () => {
    const r = parseCiEventFromEnvelope(envelope({}));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.view).toEqual({
      event_type: "TaskCompleted",
      schema_version: "1.0.0",
      scope: { tenant_id: "tenant-a", memory_space_id: "personal" },
      payload_ref: `event:${E1}`,
      occurred_at: T0,
      dedupe_key: "task-1:completed",
      trace_ref: TRACE,
      // Merking (L7): oppgave, økt, avsender og tillitsnivå følger med fra konvolutten (CI1a merker erfaringer med dem uten en kontraktbump).
      task_id: "task-1",
      session_id: "sess-1",
      source_system: "core.event-transport",
      trust_level: "internal",
      task_family: "tool_execution_read",
      outcome: "SUCCESS",
      outcome_ref: "tool_execution:exec-1",
      risk_class: "A"
    });
    // Det DX1 sender utover minimumet (tidspunkt for fullføring) er et ekstra felt: aldri videre, bare navnet.
    expect(r.extra_keys).toEqual(["completed_at"]);
  });

  it("alle fem utfall og alle fire risikoklasser leses, ABORTED og UNKNOWN uendret (aldri slått sammen)", () => {
    for (const outcome of ["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"]) {
      for (const risk_class of ["A", "B", "C", "D"]) {
        const r = parseCiEventFromEnvelope(envelope({ payload: { task_family: "x", outcome, outcome_ref: { kind: "task", id: "t-1" }, risk_class, completed_at: T0 } }));
        expect(r.ok, `${outcome}/${risk_class}`).toBe(true);
        if (r.ok) expect(r.view).toMatchObject({ outcome, risk_class });
      }
    }
  });

  it("egenskapstest (400 tilfeldige gyldige DX1-hendelser): alt DX1 godtar innenfor realistiske ID-former, leser HF6", () => {
    const r = rng(20261203);
    let checked = 0;
    for (let i = 0; i < 400; i += 1) {
      const kind = pick(r, EVENT_REF_KINDS);
      const withSpace = r() < 0.7;
      const env = envelope({
        event_id: uuid(r),
        tenant_id: tenantId(r),
        ...(withSpace ? {} : { memory_space_id: undefined }),
        ...(withSpace ? { memory_space_id: pick(r, ["personal", "business", "project", "health", "home", "guest", "shared"]) } : {}),
        dedupe_key: `${word(r, 1, ALPHABET.slice(0, 52))}${word(r, Math.floor(r() * 90), `${ALPHABET}._:-`)}`,
        payload: {
          task_family: familyLabel(r),
          outcome: pick(r, ["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"]),
          outcome_ref: { kind, id: realisticId(r) },
          risk_class: pick(r, ["A", "B", "C", "D"]),
          completed_at: T0,
          ...(r() < 0.5 ? { duration_ms: Math.floor(r() * 1000) } : {}),
          ...(r() < 0.5 ? { attempt: 1 + Math.floor(r() * 5) } : {})
        }
      });
      expect(TaskCompletedPayloadSchema.safeParse(env.payload).success).toBe(true);
      const read = parseCiEventFromEnvelope(env);
      expect(read.ok, `${i}: ${JSON.stringify(read)}`).toBe(true);
      checked += 1;
    }
    expect(checked).toBe(400);
  });

  it("oppgavefamilie-formatet er identisk: en streng DX1 godtar som task_family godtar HF6, og omvendt", () => {
    const r = rng(7);
    const candidates = ["a", "A", "x.y", "x_y", "x-y", "tool_execution_read", "1x", "-x", ".x", "x y", "x/y", "", "a".repeat(64), "a".repeat(65), `${familyLabel(r)}`, "x@y", "å"];
    for (const family of candidates) {
      const dx1 = TaskCompletedPayloadSchema.safeParse({ task_family: family, outcome: "UNKNOWN", outcome_ref: { kind: "task", id: "t" }, risk_class: "A", completed_at: T0 }).success;
      const ci = parseCiEventFromEnvelope({ ...envelope({}), payload: { task_family: family, outcome: "UNKNOWN", outcome_ref: { kind: "task", id: "t" }, risk_class: "A" } }).ok;
      expect(ci, JSON.stringify(family)).toBe(dx1);
    }
  });

  it("DX1s registrerte eier og typeversjon stemmer med katalogen (én eier, ingen dobbel kontrakt)", () => {
    for (const type of ["TaskCompleted", "CorrectionReceived"] as const) {
      const entry = ciEventEntry(type);
      expect(entry?.owner_component, type).toBe(EVENT_TYPE_REGISTRY.ownerOf(type));
      expect(entry?.role, type).toBe("consumed");
      expect(EVENT_TYPE_REGISTRY.get(type)?.kind, type).toBe("typed");
      expect(EVENT_TYPE_REGISTRY.get(type)?.payload_schema_version, type).toBe(entry?.schema_version);
    }
  });
});

describe("DX1 -> HF6: CorrectionReceived (aktør fra konvolutten, aldri fra nyttelasten)", () => {
  const correction = (overrides: Record<string, unknown> = {}): EventEnvelopeV2 =>
    envelope({
      event_type: "CorrectionReceived",
      dedupe_key: "corr-1",
      payload: { experience_ref: { kind: "session", id: "sess-1" }, correction_scope: "session", confirmation: "unconfirmed", corrected_at: T0 },
      ...overrides
    });

  it("en konkret DX1-hendelse leses, og aktøren er konvoluttens", () => {
    const r = parseCiEventFromEnvelope(correction());
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) {
      expect(r.view).toMatchObject({ event_type: "CorrectionReceived", experience_ref: "session:sess-1", correction_scope: "session", confirmation: "unconfirmed", actor_ref: "user:person-1", scope: { tenant_id: "tenant-a", memory_space_id: "personal" } });
      expect(r.extra_keys).toEqual(["corrected_at"]);
    }
  });

  it("alle korrigeringsomfang, bekreftelser og aktørtyper leses; target_ref er et ekstra felt som aldri tas med", () => {
    for (const correction_scope of CorrectionReceivedPayloadSchema.shape.correction_scope.options) {
      for (const confirmation of CorrectionReceivedPayloadSchema.shape.confirmation.options) {
        for (const actor_ref of ["user:person-1", "service:core.tool-gateway", "device:phone-1"]) {
          const r = parseCiEventFromEnvelope(correction({ actor_ref, payload: { experience_ref: { kind: "experience", id: "x-1" }, correction_scope, confirmation, corrected_at: T0, target_ref: { kind: "message", id: "m-1" } } }));
          expect(r.ok, `${correction_scope}/${confirmation}/${actor_ref}`).toBe(true);
          if (r.ok) expect(r.extra_keys).toEqual(["corrected_at", "target_ref"]);
        }
      }
    }
  });

  it("egenskapstest (300 tilfeldige gyldige DX1-hendelser)", () => {
    const r = rng(424242);
    for (let i = 0; i < 300; i += 1) {
      const env = correction({
        event_id: uuid(r),
        tenant_id: tenantId(r),
        actor_ref: `${pick(r, ["user", "service", "device"])}:${word(r, 1 + Math.floor(r() * 100), `${ALPHABET}._-`)}`,
        dedupe_key: `corr:${word(r, 1 + Math.floor(r() * 80))}`,
        payload: {
          experience_ref: { kind: pick(r, EVENT_REF_KINDS), id: realisticId(r) },
          correction_scope: pick(r, ["session", "person", "memory_space", "tenant"]),
          confirmation: pick(r, ["unconfirmed", "confirmed", "rejected"]),
          corrected_at: T0
        }
      });
      const read = parseCiEventFromEnvelope(env);
      expect(read.ok, `${i}: ${JSON.stringify(read)}`).toBe(true);
    }
  });

  it("uten aktør i konvolutten leses ikke korrigeringen (en korrigering uten kjent aktør er ikke bevis)", () => {
    const { actor_ref: _omit, ...rest } = correction();
    void _omit;
    expect(parseCiEventFromEnvelope(rest).ok).toBe(false);
  });
});

describe("KJENTE GRENSER mellom DX1 og HF6 (ærlig: lukket feil, aldri stille avkorting)", () => {
  it("en ID så lang at kind:id overstiger 120 tegn er gyldig for DX1 (128), men avvises av HF6: produsenten må holde seg under 104 tegn for tool_execution", () => {
    const longId = "a".repeat(110);
    const env = envelope({ payload: { task_family: "x", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: longId }, risk_class: "A", completed_at: T0 } });
    expect(env.payload).toBeDefined();
    expect(parseCiEventFromEnvelope(env).ok).toBe(false);
    const fits = envelope({ payload: { task_family: "x", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: "a".repeat(104) }, risk_class: "A", completed_at: T0 } });
    expect(parseCiEventFromEnvelope(fits).ok).toBe(true);
  });

  it("en dedupe-nøkkel som er et rent tall (kan være et telefonnummer) er gyldig for DX1, men avvises av HF6; med prefiks er den gyldig", () => {
    expect(parseCiEventFromEnvelope(envelope({ dedupe_key: "20261203" })).ok).toBe(false);
    expect(parseCiEventFromEnvelope(envelope({ dedupe_key: "task:20261203" })).ok).toBe(true);
    expect(EventEnvelopeV2Schema.safeParse({ ...envelope({}), dedupe_key: "20261203" }).success).toBe(true);
  });

  it("en konvolutt med kun payload_ref (ingen innebygd nyttelast) kan ikke leses som minimum før refen er løst mot kilden", () => {
    const { payload: _omit, ...rest } = envelope({});
    void _omit;
    const pointerOnly = { ...rest, payload_ref: { kind: "artifact", id: "a-1" } };
    expect(parseEventEnvelopeV2(pointerOnly).ok).toBe(true);
    const r = parseCiEventFromEnvelope(pointerOnly);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.map((i) => i.path)).toEqual(expect.arrayContaining(["task_family", "outcome", "outcome_ref", "risk_class"]));
  });

  it("span-ID, forelder-span, observasjonstid og årsaksforelder følger fortsatt IKKE med i visningen (HF6 leser dem ikke): DEFERRED til CI1a sier at de trengs; trust_level, task_id, session_id og source_system følger med (L7)", () => {
    const r = parseCiEventFromEnvelope(envelope({ trust_level: "untrusted", parent_span_id: "1111111111111111", causal_parent_event_id: uuid(rng(5)) }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      for (const absent of ["span_id", "parent_span_id", "observed_at", "causal_parent_event_id", "envelope_version", "event_id", "payload_schema_version", "tenant_id", "memory_space_id"]) expect(Object.keys(r.view), absent).not.toContain(absent);
      expect(r.view).toMatchObject({ trust_level: "untrusted", task_id: "task-1", session_id: "sess-1", source_system: "core.event-transport" });
      expect(r.extra_keys).toEqual(["completed_at"]);
    }
  });

  it("I1: DX1s ref-slag er aldri personlige prefiks (hvert slag gir en gyldig ref kind:id), mens et personlig prefiks som slag avvises av refFromScopedRef", () => {
    for (const kind of EVENT_REF_KINDS) expect(refFromScopedRef({ kind, id: "x-1" }), kind).toBe(`${kind}:x-1`);
    for (const kind of ["id", "card", "name", "email", "ssn"]) expect(refFromScopedRef({ kind, id: "x-1" }), kind).toBeNull();
  });

  // Fiks-runde 1 (L7): merkingen fra konvolutten. Paritet mot DX1 pinnes her (HF6-kontrakten er en lokal kopi, aldri en import av produsentkoden).
  it("L7: tillitsnivåene er nøyaktig DX1s, og source_system har DX1s format (samme korrelasjonskontrakt)", () => {
    expect([...CI_TRUST_LEVELS]).toEqual([...TrustLevelSchema.options]);
    expect(CI_TRUST_LEVELS).toHaveLength(3);
    for (const level of TrustLevelSchema.options) {
      expect(parseEventEnvelopeV2({ ...rawEnvelope(), trust_level: level }).ok, level).toBe(true);
      const r = parseCiEventFromEnvelope(envelope({ trust_level: level }));
      expect(r.ok && r.view["trust_level"], level).toBe(level);
    }
    // Alt DX1 godtar som source_system leser HF6, og omvendt (samme mønster).
    const rr = rng(77);
    for (let i = 0; i < 200; i += 1) {
      const candidate = pick(rr, ["core.event-transport", "ci.experience-ledger", word(rr, 1, "abcdefghijklmnopqrstuvwxyz") + word(rr, Math.floor(rr() * 60), "abcdefghijklmnopqrstuvwxyz0123456789.-_"), word(rr, 70), "A.B", "x y", "", "a/b", "a".repeat(65)]);
      const dx1 = parseEventEnvelopeV2({ ...rawEnvelope(), source_system: candidate }).ok;
      const hf6 = parseCiEvent("TaskCompleted", { ...validView("TaskCompleted"), source_system: candidate }).ok;
      expect(hf6, JSON.stringify(candidate)).toBe(dx1);
    }
  });

  it("L7: task_id og session_id i realistiske ID-former (UUID, prefiks-UUID, løpenummer, blandet alfabet) leses; KJENT GRENSE: en ID som er rene sifre (7 eller flere) er gyldig for DX1, men avvises av HF6 (lukket feil, produsenten må bruke et prefiks)", () => {
    const r = rng(20261204);
    for (let i = 0; i < 200; i += 1) {
      const env = envelope({ task_id: realisticId(r), session_id: realisticId(r) });
      const read = parseCiEventFromEnvelope(env);
      expect(read.ok, `${i}: ${JSON.stringify(read)}`).toBe(true);
      if (read.ok) expect(read.view).toMatchObject({ task_id: env.task_id, session_id: env.session_id });
    }
    const numeric = envelope({ task_id: "1234567890" });
    expect(parseEventEnvelopeV2(numeric).ok).toBe(true);
    const read = parseCiEventFromEnvelope(numeric);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.issues.map((i) => i.path)).toContain("task_id");
    expect(parseCiEventFromEnvelope(envelope({ task_id: "t1234567890" })).ok).toBe(true);
    // Uten merking (alle fire utelatt) leses hendelsen fortsatt, og visningen har ingen av dem.
    const bare = parseCiEventFromEnvelope(envelope({ task_id: undefined, session_id: undefined }));
    expect(bare.ok).toBe(true);
    if (bare.ok) for (const f of ["task_id", "session_id"]) expect(Object.keys(bare.view), f).not.toContain(f);
  });
});

describe("OperationalGateChanged: katalogen peker på den autoritative kontrakten, uten kopi", () => {
  it("katalogens referanse er filen som faktisk eksporterer kontrakten, og en ekte nyttelast passerer den (ikke HF6 sitt skjema)", () => {
    const entry = CI_EVENT_CATALOG.find((e) => e.type === "OperationalGateChanged");
    expect(entry?.kind).toBe("reference");
    expect(entry?.kind === "reference" && entry.contract_ref).toBe("packages/contracts/src/program/gate-events.ts");
    const reopen = {
      type: "OperationalGateChanged",
      schema_version: "1.0.0",
      payload: { gate_kind: "program_gate", gate_id: "G09", prior_status: "PASS", new_status: "OPEN", evidence_refs: [], owner: "owner", changed_at: T0, reason: "gjenåpnet etter kontraktendring" }
    };
    expect(OperationalGateChangedEventSchema.safeParse(reopen).success).toBe(true);
    expect(OperationalGateChangedEventSchema.safeParse({ ...reopen, payload: { ...reopen.payload, new_status: "PASS" } }).success).toBe(false);
    expect(OperationalGateChangedEventSchema.safeParse({ ...reopen, payload: { ...reopen.payload, new_status: "FAIL" } }).success).toBe(false);
    expect(EVENT_TYPE_REGISTRY.ownerOf("OperationalGateChanged")).toBe(entry?.owner_component);
    expect(EVENT_TYPE_REGISTRY.get("OperationalGateChanged")?.kind).toBe("external");
  });
});

describe("meta-vakt (L1): ingen CI0-testfil er skippet, utsatt eller betinget", () => {
  it("ingen wpci0-testfil har describe/it/test med skip, todo, only, fails, skipIf eller runIf (en skippet vakt gir en grønn, tom kjøring); filene vokter hverandre", () => {
    expect(ciSkipFindings(ROOT)).toEqual([]);
  });
});
