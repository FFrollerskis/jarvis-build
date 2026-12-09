import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CI_CAPABILITY_STATES,
  CI_COMMITMENT_CLOSURE_STATES,
  CI_COMMITMENT_DELIVERY_STATES,
  CI_CORRECTION_CONFIRMATIONS,
  CI_CORRECTION_SCOPES,
  CI_EVAL_SAFETY_VERDICTS,
  CI_EVENT_CATALOG,
  CI_EVENT_TYPES,
  CI_IMPACT_LEVELS,
  CI_INCIDENT_SEVERITIES,
  CI_KNOWLEDGE_TRIGGERS,
  CI_PROPOSAL_DISPOSITIONS,
  CI_SITUATION_STAGES,
  CI_URGENCY_LEVELS,
  ciEventEntry,
  consumerViewFromEnvelope,
  parseCiEvent,
  parseCiEventFromEnvelope,
  refFromScopedRef,
  type CiEventSchemaEntry,
  type CiEventType
} from "../src/learning-events.ts";
import { BAD_STRINGS, SCHEMA_TYPES, SECRETISH, leafPaths, validView, withLeaf, without, type Json } from "./wpci0-fixtures.ts";
import { leafViolations } from "./wpci0-schema-walk.ts";

/**
 * WP-CI0 K2/K3: hendelseskatalogen (App B, 20 navn) og konsument-minimum-kontraktene. Rød-først: filen finnes ikke før kontraktene er skrevet. Fixturene bygges ved kjøring (`wpci0-fixtures.ts`).
 */
const APP_B_NAMES = [
  "TaskCompleted", "CommitmentClosed", "ReminderMissed", "CallCompleted", "CRMOutcome", "CorrectionReceived", "ObservationDeferred", "KnowledgeNeeded", "EvalRequested", "EvaluationCompleted",
  "CapabilityStateChanged", "PersonalityProposalDisposition", "ExpertVersionRecalled", "DataDeletionRequired", "ProgramContractMismatch", "IncidentOpened", "DiagnosticBundleReady",
  "FaultFingerprintMatched", "RuntimeBaselineChanged", "OperationalGateChanged"
] as const;

const schemaEntries = (): CiEventSchemaEntry[] => CI_EVENT_CATALOG.filter((e): e is CiEventSchemaEntry => e.kind === "schema");
const ok = (type: string, input: unknown): boolean => parseCiEvent(type, input).ok;
const issuesOf = (type: string, input: unknown): string[] => {
  const r = parseCiEvent(type, input);
  return r.ok ? [] : r.issues.map((i) => `${i.path}:${i.code}`);
};

const COMMON = ["dedupe_key", "event_type", "occurred_at", "payload_ref", "schema_version", "scope"];
/** Merking (L7): valgfrie felt i ALLE schema-hendelser, fra konvolutten alene. */
const COMMON_OPTIONAL = ["session_id", "source_system", "task_id", "trust_level"];
/** App B «Minimum payload» omsatt i felt (påkrevd). Pinnet så et felt som forsvinner fra et skjema feller testen. */
const SPECIFIC_REQUIRED: Readonly<Record<string, readonly string[]>> = {
  TaskCompleted: ["outcome", "outcome_ref", "risk_class", "task_family", "trace_ref"],
  CommitmentClosed: ["closure_state", "commitment_ref", "delivery_state", "source_ref"],
  ReminderMissed: ["closure_state", "commitment_ref", "delivery_state", "source_ref"],
  CallCompleted: ["call_ref", "contact_ref", "identity_confidence", "outcome", "task_ref"],
  CRMOutcome: ["contact_ref", "identity_confidence", "outcome", "task_ref"],
  CorrectionReceived: ["actor_ref", "confirmation", "correction_scope", "experience_ref"],
  ObservationDeferred: ["decision_state", "observation_ref", "policy_version", "reason_code"],
  KnowledgeNeeded: ["impact", "question_ref", "trigger", "urgency"],
  EvalRequested: ["candidate_ref", "dataset_plan_ref", "evidence_refs", "risk_class"],
  EvaluationCompleted: ["dataset_version", "eval_ref", "metrics", "safety"],
  CapabilityStateChanged: ["capability_version", "ev_capability_id", "new_state", "policy_refs", "prior_state"],
  PersonalityProposalDisposition: ["disposition", "proposal_ref"],
  ExpertVersionRecalled: ["expert_ref", "expert_version", "recall_reason"],
  DataDeletionRequired: ["source_refs"],
  ProgramContractMismatch: ["actual_version", "component_id", "deploy_ref", "expected_version"],
  IncidentOpened: ["component_id", "incident_ref", "severity"],
  DiagnosticBundleReady: ["evidence_refs", "incident_ref"],
  FaultFingerprintMatched: ["evidence_score", "fingerprint_ref", "incident_ref"],
  RuntimeBaselineChanged: ["component_id", "evidence_ref", "new_version_set_ref", "prior_version_set_ref"]
};
const SPECIFIC_OPTIONAL: Readonly<Record<string, readonly string[]>> = {
  CRMOutcome: ["call_ref"],
  PersonalityProposalDisposition: ["applied_version", "canary_ref"],
  DataDeletionRequired: ["deadline_at", "policy_ref"],
  ProgramContractMismatch: ["affected_capability"],
  IncidentOpened: ["error_code", "task_ref", "trace_ref"],
  DiagnosticBundleReady: ["last_known_good_ref", "suspected_change_set_ref"],
  FaultFingerprintMatched: ["known_fix_ref", "regression_ref"]
};

describe("katalogen: 20 App B-navn, 19 kontrakter og en referanse", () => {
  it("har nøyaktig de 20 navnene i App B-rekkefølge, uten duplikater eller varianter av samme navn", () => {
    expect([...CI_EVENT_TYPES]).toEqual([...APP_B_NAMES]);
    expect(CI_EVENT_CATALOG.map((e) => e.type)).toEqual([...APP_B_NAMES]);
    expect(new Set(CI_EVENT_TYPES).size).toBe(20);
    const variants = new Set(CI_EVENT_TYPES.map((t) => t.toLowerCase().replace(/[_.]/g, "")));
    expect(variants.size).toBe(20);
  });

  it("roller: HF6 produserer nøyaktig KnowledgeNeeded og EvalRequested (strenge), 17 er mottatt (minimum), OperationalGateChanged er kun en referanse", () => {
    const byRole = (role: string): string[] => CI_EVENT_CATALOG.filter((e) => e.role === role).map((e) => e.type);
    expect(byRole("produced")).toEqual(["KnowledgeNeeded", "EvalRequested"]);
    expect(byRole("referenced")).toEqual(["OperationalGateChanged"]);
    expect(byRole("consumed")).toHaveLength(17);
  });

  it("eierskap: kun produserte hendelser eies av en ci.*-komponent (læringslaget eier sine egne projeksjoner og de to hendelsene; alt annet eies av andre planer)", () => {
    for (const e of CI_EVENT_CATALOG) {
      expect(e.owner_component.startsWith("ci."), e.type).toBe(e.role === "produced");
      expect(e.owner_component, e.type).toMatch(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/);
      expect(e.schema_version, e.type).toBe("1.0.0");
      expect([...e.consumers], e.type).toEqual([...new Set(e.consumers)].sort());
      for (const c of e.consumers) expect(c, `${e.type} -> ${c}`).toMatch(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/);
    }
  });

  it("OperationalGateChanged har KUN en kontraktref (ingen skjema, ingen import, intet duplikat), og katalogen avviser den i parseCiEvent", () => {
    const entry = ciEventEntry("OperationalGateChanged");
    expect(entry).toMatchObject({ kind: "reference", role: "referenced", owner_component: "program.operational-gates", contract_ref: "packages/contracts/src/program/gate-events.ts" });
    expect(entry).not.toHaveProperty("schema");
    expect(parseCiEvent("OperationalGateChanged", validView("TaskCompleted"))).toEqual({ ok: false, issues: [{ path: "event_type", code: "external_contract" }] });
  });

  it("katalogen er uforanderlig (frosset: oppføringer, lister og ordforråd)", () => {
    expect(Object.isFrozen(CI_EVENT_CATALOG)).toBe(true);
    expect(Object.isFrozen(CI_EVENT_TYPES)).toBe(true);
    for (const e of CI_EVENT_CATALOG) {
      expect(Object.isFrozen(e), e.type).toBe(true);
      expect(Object.isFrozen(e.consumers), e.type).toBe(true);
      if (e.kind === "schema") expect(Object.isFrozen(e.fields), e.type).toBe(true);
    }
    expect(() => (CI_EVENT_CATALOG as unknown as unknown[]).push({})).toThrow(TypeError);
    for (const list of [CI_SITUATION_STAGES, CI_INCIDENT_SEVERITIES, CI_CORRECTION_SCOPES, CI_CAPABILITY_STATES, CI_KNOWLEDGE_TRIGGERS]) expect(Object.isFrozen(list)).toBe(true);
  });

  it("oppslag er et Map-oppslag: constructor, __proto__ og ikke-strenger er aldri typer", () => {
    for (const bad of ["constructor", "__proto__", "toString", "hasOwnProperty", "", "taskcompleted", "TaskCompleted ", null, undefined, 1, {}]) expect(ciEventEntry(bad), String(bad)).toBeUndefined();
    expect(parseCiEvent("constructor", {})).toEqual({ ok: false, issues: [{ path: "event_type", code: "event_type_unknown" }] });
  });

  it("minimumsfeltene er pinnet per hendelse (App B «Minimum payload» omsatt): felles felt + hendelsens egne, og hvilke som er valgfrie", () => {
    expect(schemaEntries().map((e) => e.type).sort()).toEqual([...SCHEMA_TYPES].sort());
    for (const e of schemaEntries()) {
      const required = [...COMMON, ...(SPECIFIC_REQUIRED[e.type] ?? [])].sort();
      const optional = [...COMMON_OPTIONAL, ...(SPECIFIC_OPTIONAL[e.type] ?? [])].sort();
      expect([...e.fields].sort(), e.type).toEqual([...required, ...optional].sort());
      const shape = unwrapObject(e.schema).shape as Record<string, z.ZodTypeAny>;
      for (const f of required) expect(shape[f]?.isOptional(), `${e.type}.${f} påkrevd`).toBe(false);
      for (const f of optional) expect(shape[f]?.isOptional(), `${e.type}.${f} valgfri`).toBe(true);
    }
  });
});

function unwrapObject(schema: z.ZodTypeAny): z.AnyZodObject {
  let current = schema;
  while (current instanceof z.ZodEffects) current = current.innerType() as z.ZodTypeAny;
  return current as z.AnyZodObject;
}

describe("gyldige visninger og påkrevde felt", () => {
  for (const type of SCHEMA_TYPES) {
    it(`${type}: den gyldige fixturen godtas og gir nøyaktig minimumsfeltene`, () => {
      const input = validView(type);
      const r = parseCiEvent(type, input);
      expect(r.ok, JSON.stringify(issuesOf(type, input))).toBe(true);
      if (r.ok) {
        expect(r.type).toBe(type);
        expect(r.extra_keys).toEqual([]);
        expect(Object.keys(r.view).sort()).toEqual(Object.keys(input).sort());
        expect(r.view).toEqual(input);
      }
    });

    it(`${type}: hvert påkrevd felt er påkrevd (fjernet = avvist med feltets sti), og feltene er ikke valgfrie ved et uhell`, () => {
      for (const field of SPECIFIC_REQUIRED[type] ?? []) {
        const issues = issuesOf(type, without(validView(type), field));
        expect(issues.some((i) => i.startsWith(`${field}:`)), `${type}.${field}: ${issues.join(",")}`).toBe(true);
      }
      for (const field of COMMON) {
        const issues = issuesOf(type, without(validView(type), field));
        expect(issues.some((i) => i.startsWith(`${field}:`)), `${type}.${field}: ${issues.join(",")}`).toBe(true);
      }
    });

    it(`${type}: valgfrie felt kan utelates`, () => {
      for (const field of SPECIFIC_OPTIONAL[type] ?? []) {
        const view = validView(type);
        if (!(field in view)) continue;
        // Reglene som krever minst ett av to felt (IncidentOpened, DataDeletionRequired) har egne tester under.
        if (["trace_ref", "policy_ref", "deadline_at", "applied_version"].includes(field)) continue;
        expect(ok(type, without(view, field)), `${type}.${field}`).toBe(true);
      }
    });

    it(`${type}: typen er bundet til visningen (en annen typenavn-literal avvises)`, () => {
      expect(ok(type, { ...validView(type), event_type: type === "TaskCompleted" ? "IncidentOpened" : "TaskCompleted" })).toBe(false);
      for (const other of SCHEMA_TYPES) if (other !== type) expect(ok(other, validView(type)), `${type} som ${other}`).toBe(false);
    });
  }
});

describe("ingen felt kan bære rått innhold (hvert strengblad avviser e-post, URL, telefon, fritekst, flerlinjers, Bearer, nøkkel=verdi, PEM og lange blobber)", () => {
  for (const type of SCHEMA_TYPES) {
    it(`${type}: hvert strengblad avviser alle skjulte innholdsformer`, () => {
      const view = validView(type);
      let tested = 0;
      for (const path of leafPaths(view as Json)) {
        const leaf = path.reduce<Json>((node, step) => (node as Record<string | number, Json>)[step] as Json, view as Json);
        if (typeof leaf !== "string") continue;
        for (const [label, bad] of Object.entries(BAD_STRINGS)) {
          expect(ok(type, withLeaf(view, path, bad)), `${type} ${path.join(".")} <- ${label}`).toBe(false);
          tested += 1;
        }
      }
      expect(tested).toBeGreaterThanOrEqual(6 * Object.keys(BAD_STRINGS).length);
    });

    it(`${type}: hvert tallblad avviser utenfor-intervall, ikke-endelige tall og strenger`, () => {
      const view = validView(type);
      for (const path of leafPaths(view as Json)) {
        const leaf = path.reduce<Json>((node, step) => (node as Record<string | number, Json>)[step] as Json, view as Json);
        if (typeof leaf !== "number") continue;
        for (const bad of [1e13, -1e13, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, String(leaf), null]) {
          expect(ok(type, withLeaf(view, path, bad as Json)), `${type} ${path.join(".")} <- ${String(bad)}`).toBe(false);
        }
      }
    });
  }

  it("tallgrensene er presise: sannsynlighet 0..1, antall heltall >= 0, usikkerhet >= 0, verdi innenfor 1e12", () => {
    const evaluation = (m: Record<string, Json>): Record<string, Json> => ({ ...validView("EvaluationCompleted"), metrics: [{ name: "x", value: 0, n: 1, uncertainty: 0, ...m }] });
    expect(ok("EvaluationCompleted", evaluation({}))).toBe(true);
    for (const bad of [{ n: 1.5 }, { n: -1 }, { n: 1_000_000_001 }, { uncertainty: -0.1 }, { value: 1e12 + 1 }, { value: -1e12 - 1 }]) expect(ok("EvaluationCompleted", evaluation(bad as Record<string, Json>)), JSON.stringify(bad)).toBe(false);
    for (const good of [{ n: 0 }, { n: 1_000_000_000 }, { value: 1e12 }, { value: -1e12 }, { uncertainty: 1e12 }]) expect(ok("EvaluationCompleted", evaluation(good as Record<string, Json>)), JSON.stringify(good)).toBe(true);
    for (const score of [0, 0.5, 1]) expect(ok("FaultFingerprintMatched", { ...validView("FaultFingerprintMatched"), evidence_score: score })).toBe(true);
    for (const score of [-0.01, 1.01]) expect(ok("FaultFingerprintMatched", { ...validView("FaultFingerprintMatched"), evidence_score: score })).toBe(false);
    for (const c of [-0.01, 1.01]) expect(ok("CallCompleted", { ...validView("CallCompleted"), identity_confidence: c })).toBe(false);
  });

  it("lister har tak: 0 elementer er avvist der minst ett kreves, og for mange er avvist", () => {
    const cap = (type: CiEventType, field: string, max: number, schemaMin: number): void => {
      const view = validView(type);
      const make = (n: number): Json => Array.from({ length: n }, (_, i) => `evidence:e-${i}`);
      expect(ok(type, { ...view, [field]: make(max) }), `${type}.${field} ${max}`).toBe(true);
      expect(ok(type, { ...view, [field]: make(max + 1) }), `${type}.${field} ${max + 1}`).toBe(false);
      expect(ok(type, { ...view, [field]: make(schemaMin) }), `${type}.${field} ${schemaMin}`).toBe(true);
      if (schemaMin >= 1) expect(ok(type, { ...view, [field]: make(schemaMin - 1) }), `${type}.${field} ${schemaMin - 1}`).toBe(false);
    };
    cap("EvalRequested", "evidence_refs", 20, 1);
    cap("DiagnosticBundleReady", "evidence_refs", 50, 1);
    cap("DataDeletionRequired", "source_refs", 100, 1);
    cap("CapabilityStateChanged", "policy_refs", 10, 0);
    const metric = { name: "m", value: 1, n: 1, uncertainty: 0 };
    expect(ok("EvaluationCompleted", { ...validView("EvaluationCompleted"), metrics: Array.from({ length: 32 }, () => metric) })).toBe(true);
    expect(ok("EvaluationCompleted", { ...validView("EvaluationCompleted"), metrics: Array.from({ length: 33 }, () => metric) })).toBe(false);
    expect(ok("EvaluationCompleted", { ...validView("EvaluationCompleted"), metrics: [] })).toBe(false);
    expect(ok("EvaluationCompleted", { ...validView("EvaluationCompleted"), metrics: "x" })).toBe(false);
  });

  it("scope: manglende, uten tenant, med ekstra felt (person, navn, e-post) eller feil minneområde avvises; tenant kommer aldri fra et felt ved siden av", () => {
    for (const type of SCHEMA_TYPES) {
      expect(ok(type, without(validView(type), "scope")), `${type} uten scope`).toBe(false);
      expect(ok(type, { ...validView(type), scope: {} }), `${type} tom scope`).toBe(false);
      expect(ok(type, { ...validView(type), scope: { memory_space_id: "business" } }), `${type} uten tenant`).toBe(false);
      expect(ok(type, { ...validView(type), scope: { tenant_id: "t", memory_space_id: "global" } }), `${type} ukjent rom`).toBe(false);
      for (const extra of ["person_id", "email", "name", "org_id"]) expect(ok(type, { ...validView(type), scope: { tenant_id: "t", [extra]: "x" } }), `${type} scope.${extra}`).toBe(false);
    }
  });

  it("payload_ref: manglende eller ikke-ref (URL, e-post, telefon, objekt) avvises for alle typer", () => {
    for (const type of SCHEMA_TYPES) {
      expect(ok(type, without(validView(type), "payload_ref")), `${type} uten payload_ref`).toBe(false);
      for (const bad of [BAD_STRINGS.url, BAD_STRINGS.email, BAD_STRINGS.phone, { kind: "event", id: "x" }, 12, null]) expect(ok(type, { ...validView(type), payload_ref: bad }), `${type} ${typeof bad}`).toBe(false);
    }
  });
});

describe("ukjent enum avvises: hvert enum-felt i hvert skjema (hentet fra skjemaet selv)", () => {
  for (const entry of schemaEntries()) {
    it(`${entry.type}: ukjent verdi og feil bokstavstørrelse avvises`, () => {
      const shape = unwrapObject(entry.schema).shape as Record<string, z.ZodTypeAny>;
      let enums = 0;
      for (const [field, schema] of Object.entries(shape)) {
        let inner = schema;
        while (inner instanceof z.ZodOptional || inner instanceof z.ZodEffects) inner = inner instanceof z.ZodOptional ? (inner.unwrap() as z.ZodTypeAny) : (inner.innerType() as z.ZodTypeAny);
        if (!(inner instanceof z.ZodEnum)) continue;
        enums += 1;
        const options = inner.options as readonly string[];
        const view = validView(entry.type);
        if (!(field in view)) continue;
        for (const bad of ["NOT_A_VALUE", `${options[0]}_`, options[0] === options[0]?.toLowerCase() ? options[0]?.toUpperCase() : options[0]?.toLowerCase(), ` ${options[0]}`, ""]) {
          expect(ok(entry.type, { ...view, [field]: bad }), `${entry.type}.${field} <- ${String(bad)}`).toBe(false);
        }
      }
      expect(enums).toBeGreaterThanOrEqual(0);
    });
  }

  it("ordforrådene er nøyaktig de pinnede (en verdi som slettes eller legges til er en bevisst endring)", () => {
    // Rekkefølgen er pinnet mot migrasjon 139 i `modules/core/test/wpci0-catalog-parity.test.ts`; her pinnes mengden.
    expect([...CI_SITUATION_STAGES].sort()).toEqual(["act", "act_notify", "escalate", "ignore", "inform", "remember", "suggest"]);
    expect([...CI_INCIDENT_SEVERITIES]).toEqual(["low", "normal", "high", "critical"]);
    expect([...CI_CORRECTION_SCOPES]).toEqual(["session", "person", "memory_space", "tenant"]);
    expect([...CI_CORRECTION_CONFIRMATIONS]).toEqual(["unconfirmed", "confirmed", "rejected"]);
    expect([...CI_COMMITMENT_DELIVERY_STATES]).toEqual(["delivered", "not_delivered", "unknown"]);
    expect([...CI_COMMITMENT_CLOSURE_STATES]).toEqual(["open", "closed", "ignored", "delayed", "wrongly_created", "unknown"]);
    expect([...CI_CAPABILITY_STATES].sort()).toEqual(["ACTIVE", "APPROVED", "DEPRECATED", "DISCOVERED", "SANDBOX", "VERIFIED"]);
    expect([...CI_PROPOSAL_DISPOSITIONS]).toEqual(["accepted", "rejected"]);
    expect([...CI_KNOWLEDGE_TRIGGERS]).toEqual(["capture_gap", "task_failure", "recall_replacement", "practice_gap"]);
    expect([...CI_IMPACT_LEVELS]).toEqual(["low", "medium", "high"]);
    expect([...CI_URGENCY_LEVELS]).toEqual(["routine", "soon", "blocking"]);
    expect([...CI_EVAL_SAFETY_VERDICTS]).toEqual(["pass", "fail", "unknown"]);
  });

  it("ExpertVersionRecalled: årsaken er en ÅPEN, form-låst kode (et tilbakekall avvises aldri fordi årsaken er ny), men formen er låst", () => {
    const view = validView("ExpertVersionRecalled");
    for (const reason of ["security_incident", "poisoned_source", "en_helt_ny_aarsak", "a"]) expect(ok("ExpertVersionRecalled", { ...view, recall_reason: reason }), reason).toBe(true);
    for (const bad of ["", "Security_Incident", "med mellomrom", "x".repeat(65), "1start", BAD_STRINGS.email, "kode-med-bindestrek", null, 7]) expect(ok("ExpertVersionRecalled", { ...view, recall_reason: bad }), String(bad)).toBe(false);
    expect(ok("ExpertVersionRecalled", { ...view, recall_reason: undefined })).toBe(false);
  });

  it("korrigeringsomfang har aldri `global` (deling på tvers av tenants er standard avslag), og lukking er aldri det samme som levering", () => {
    expect(CI_CORRECTION_SCOPES as readonly string[]).not.toContain("global");
    expect(ok("CorrectionReceived", { ...validView("CorrectionReceived"), correction_scope: "global" })).toBe(false);
    expect(ok("CommitmentClosed", { ...validView("CommitmentClosed"), closure_state: "delivered" })).toBe(false);
  });
});

describe("refinements: regler som krever to felt sammen", () => {
  it("PersonalityProposalDisposition: godtatt krever brukt versjon, avvist tillater den ikke", () => {
    const accepted = validView("PersonalityProposalDisposition");
    expect(ok("PersonalityProposalDisposition", accepted)).toBe(true);
    expect(issuesOf("PersonalityProposalDisposition", without(accepted, "applied_version"))).toContain("applied_version:applied_version_required");
    const rejected = { ...accepted, disposition: "rejected" };
    expect(issuesOf("PersonalityProposalDisposition", rejected)).toContain("applied_version:applied_version_forbidden");
    expect(ok("PersonalityProposalDisposition", without(rejected as Record<string, Json>, "applied_version"))).toBe(true);
    expect(ok("PersonalityProposalDisposition", { ...accepted, canary_ref: "canary:c-1" })).toBe(true);
  });

  it("DataDeletionRequired: minst én av frist og policy-ref", () => {
    const view = validView("DataDeletionRequired");
    expect(ok("DataDeletionRequired", view)).toBe(true);
    expect(ok("DataDeletionRequired", { ...without(view, "policy_ref"), deadline_at: "2026-12-31T00:00:00Z" })).toBe(true);
    expect(issuesOf("DataDeletionRequired", without(view, "policy_ref"))).toContain("deadline_at:deadline_or_policy_required");
    expect(ok("DataDeletionRequired", { ...view, deadline_at: "i morgen" })).toBe(false);
  });

  it("IncidentOpened: minst én av sporings- og oppgaveref; feilkoden må ha DX0-formen", () => {
    const view = validView("IncidentOpened");
    expect(ok("IncidentOpened", view)).toBe(true);
    expect(ok("IncidentOpened", { ...without(view, "trace_ref"), task_ref: "task:t-1" })).toBe(true);
    expect(issuesOf("IncidentOpened", without(view, "trace_ref"))).toContain("trace_ref:trace_or_task_required");
    for (const bad of ["feil", "lower.case", "A", "A.", ".B", "A B.C"]) expect(ok("IncidentOpened", { ...view, error_code: bad }), bad).toBe(false);
    expect(ok("IncidentOpened", without(view, "error_code"))).toBe(true);
  });

  it("CRMOutcome tåler manglende samtaleref (en CRM-utfallspost trenger ikke ha en samtale), CallCompleted gjør det ikke", () => {
    expect(ok("CRMOutcome", validView("CRMOutcome"))).toBe(true);
    expect(ok("CRMOutcome", { ...validView("CRMOutcome"), call_ref: "call:ca-1" })).toBe(true);
    expect(ok("CallCompleted", without(validView("CallCompleted"), "call_ref"))).toBe(false);
  });

  it("ABORTED er et eget utfall og aksepteres der utfall leses (aldri slått sammen med FAILED eller UNKNOWN)", () => {
    for (const type of ["TaskCompleted", "CallCompleted", "CRMOutcome"] as const) {
      for (const outcome of ["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"]) expect(ok(type, { ...validView(type), outcome }), `${type} ${outcome}`).toBe(true);
    }
  });

  it("evneregisterets ACTIVE er et leseverdi i hendelsen (EV-18 eier den); ingen skriveflate finnes i katalogen", () => {
    expect(ok("CapabilityStateChanged", { ...validView("CapabilityStateChanged"), new_state: "ACTIVE" })).toBe(true);
    expect(ciEventEntry("CapabilityStateChanged")).toMatchObject({ role: "consumed", owner_component: "ev.capability-registry" });
  });
});

describe(".passthrough(): ekstra felt bryter ikke minimumet, men blir aldri med videre", () => {
  const consumedTypes = schemaEntries().filter((e) => e.role === "consumed").map((e) => e.type);

  it("hver mottatt type godtar ekstra felt på toppnivå; utdata har KUN minimumsfeltene, og navnet (ikke verdien) rapporteres", () => {
    for (const type of consumedTypes) {
      const raw = ["rå innhold: ", SECRETISH.value].join("");
      const r = parseCiEvent(type, { ...validView(type), raw_text: raw, body: { nested: raw } });
      expect(r.ok, type).toBe(true);
      if (!r.ok) continue;
      expect(Object.keys(r.view)).not.toContain("raw_text");
      expect(Object.keys(r.view)).not.toContain("body");
      expect(r.extra_keys).toEqual(["body", "raw_text"]);
      expect(JSON.stringify(r)).not.toContain(SECRETISH.value);
    }
  });

  it("ekstra felt kan ikke svekke minimumet: et ugyldig minimumsfelt feiler selv med ekstra felt, og ekstra felt i scope er avvist (strengt under toppnivået)", () => {
    for (const type of consumedTypes) {
      expect(ok(type, { ...without(validView(type), "scope"), extra: "x" }), type).toBe(false);
      expect(ok(type, { ...validView(type), scope: { tenant_id: "t", extra: "x" } }), type).toBe(false);
      expect(ok(type, { ...validView(type), dedupe_key: BAD_STRINGS.email, extra: "x" }), type).toBe(false);
    }
  });

  it("ekstra felt som ligner minimumsfelt med feil form feller ikke noe annet; ukjente navn med farlige tegn rapporteres som (ukjent felt), og listen har tak", () => {
    const view = validView("TaskCompleted");
    const hostile = JSON.parse('{"__proto__": {"polluted": "ja"}, "constructor": "x", "Bad-Name": 1, "a b": 2}') as Record<string, Json>;
    const r = parseCiEvent("TaskCompleted", { ...view, ...hostile });
    expect(r.ok).toBe(true);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    if (r.ok) {
      expect(Object.getPrototypeOf(r.view)).toBe(Object.prototype);
      expect(Object.keys(r.view).sort()).toEqual(Object.keys(view).sort());
      expect(r.extra_keys).toContain("(ukjent felt)");
      expect(r.extra_keys).toContain("constructor");
      expect(JSON.stringify(r)).not.toContain("polluted");
    }
    const many: Record<string, Json> = {};
    for (let i = 0; i < 60; i += 1) many[`extra_${String(i).padStart(2, "0")}`] = i;
    const capped = parseCiEvent("TaskCompleted", { ...view, ...many });
    expect(capped.ok && capped.extra_keys.length).toBe(20);
  });

  it("produserte typer er strenge: ekstra felt avvises med feltets navn (aldri verdien)", () => {
    for (const type of ["KnowledgeNeeded", "EvalRequested"] as const) {
      const issues = issuesOf(type, { ...validView(type), question_text: SECRETISH.value });
      expect(issues).toContain("question_text:unrecognized_key");
      expect(JSON.stringify(parseCiEvent(type, { ...validView(type), question_text: SECRETISH.value }))).not.toContain(SECRETISH.value);
      expect(ok(type, { ...validView(type), schema_version: "1.0.1" })).toBe(false);
      for (const raw of ["question", "text", "body", "prompt", "email", "message", "details"]) expect(ok(type, { ...validView(type), [raw]: "x" }), `${type}.${raw}`).toBe(false);
    }
  });

  it("mottatte typer godtar enhver semver som produsentens skjemaversjon; produserte typer har den låst til katalogens", () => {
    expect(ok("TaskCompleted", { ...validView("TaskCompleted"), schema_version: "7.3.1" })).toBe(true);
    for (const bad of ["1.0", "v1", "01.0.0", "1.0.0-rc1", "", "1.0.0.0"]) expect(ok("TaskCompleted", { ...validView("TaskCompleted"), schema_version: bad }), bad).toBe(false);
  });
});

describe("feil bærer kun stier og koder, aldri verdier; ingen kast", () => {
  it("en hemmelighetsformet verdi i et felt gjengis aldri i resultatet", () => {
    for (const type of SCHEMA_TYPES) {
      const view = validView(type);
      for (const path of leafPaths(view as Json)) {
        const leaf = path.reduce<Json>((node, step) => (node as Record<string | number, Json>)[step] as Json, view as Json);
        if (typeof leaf !== "string") continue;
        const r = parseCiEvent(type, withLeaf(view, path, SECRETISH.value));
        expect(r.ok, `${type} ${path.join(".")}`).toBe(false);
        expect(JSON.stringify(r)).not.toContain(SECRETISH.value);
      }
    }
  });

  it("fiendtlige inndata (getter som kaster, proxy som kaster, ikke-objekter, sirkler) gir ok:false uten å kaste", () => {
    const throwing = { get event_type(): string { throw new Error("hemmelig"); } };
    const proxy = new Proxy({}, { get() { throw new Error("hemmelig"); }, ownKeys() { throw new Error("hemmelig"); } });
    const circular: Record<string, unknown> = { ...validView("TaskCompleted") };
    circular["self"] = circular;
    for (const bad of [throwing, proxy, null, undefined, 1, "x", [], () => 1, Symbol("s"), circular]) {
      let result: ReturnType<typeof parseCiEvent> | undefined;
      expect(() => { result = parseCiEvent("TaskCompleted", bad); }, String(typeof bad)).not.toThrow();
      if (bad !== circular) expect(result?.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("hemmelig");
    }
  });
});

describe("strukturell vakt: ingen skjemablad kan bære fritekst eller ubegrenset data (og vakten er ikke vakuøs)", () => {
  it("alle 19 katalogskjemaer har 0 funn", () => {
    expect(schemaEntries()).toHaveLength(19);
    for (const e of schemaEntries()) expect(leafViolations(e.schema), e.type).toEqual([]);
  });

  it("selvtest: vakten feller hvert forbudt blad (ubegrenset streng, streng uten form, tall uten grenser, liste uten tak, post, any, unknown, passthrough under toppnivå, strip-objekt)", () => {
    const REGEXED = z.string().max(40).regex(/^[a-z]+$/);
    const cases: Array<[string, z.ZodTypeAny, string]> = [
      ["ubegrenset streng", z.object({ a: z.string() }).strict(), "a:"],
      ["streng med kun lengdetak", z.object({ a: z.string().max(10) }).strict(), "a:"],
      ["streng med regex uten tak", z.object({ a: z.string().regex(/^[a-z]+$/) }).strict(), "a:"],
      ["streng med for høyt tak", z.object({ a: z.string().max(5000).regex(/^[a-z]+$/) }).strict(), "a:"],
      ["tall uten grenser", z.object({ a: z.number() }).strict(), "a:"],
      ["tall med kun min", z.object({ a: z.number().min(0) }).strict(), "a:"],
      ["liste uten tak", z.object({ a: z.array(REGEXED) }).strict(), "a:"],
      ["liste med for høyt tak", z.object({ a: z.array(REGEXED).max(5000) }).strict(), "a:"],
      ["post", z.object({ a: z.record(REGEXED) }).strict(), "a:"],
      ["any", z.object({ a: z.any() }).strict(), "a:"],
      ["unknown", z.object({ a: z.unknown() }).strict(), "a:"],
      ["objekt uten strict/passthrough", z.object({ a: REGEXED }), "(rot):"],
      ["passthrough under toppnivå", z.object({ a: z.object({ b: REGEXED }).passthrough() }).strict(), "a:"],
      ["nøstet ubegrenset streng", z.object({ a: z.array(z.object({ b: z.string() }).strict()).max(3) }).strict(), "a[].b:"],
      ["effekt rundt ubegrenset streng", z.object({ a: z.string().refine(() => true) }).strict(), "a:"],
      ["valgfri ubegrenset streng", z.object({ a: z.string().optional() }).strict(), "a:"],
      ["date", z.object({ a: z.date() }).strict(), "a:"],
      ["catchall", z.object({ a: REGEXED }).catchall(z.string()), "(rot):"]
    ];
    for (const [label, schema, prefix] of cases) {
      const found = leafViolations(schema);
      expect(found.length, `${label}: ${found.join(" | ")}`).toBeGreaterThan(0);
      expect(found.some((f) => f.startsWith(prefix)), `${label}: ${found.join(" | ")}`).toBe(true);
    }
    // ...og godtar det som er lovlig:
    const fine: Array<[string, z.ZodTypeAny]> = [
      ["regex + tak", z.object({ a: REGEXED }).strict()],
      ["dato", z.object({ a: z.string().max(40).datetime() }).strict()],
      ["enum", z.object({ a: z.enum(["x", "y"]) }).strict()],
      ["literal", z.object({ a: z.literal("x") }).strict()],
      ["tall med min og max", z.object({ a: z.number().min(0).max(1) }).strict()],
      ["liste med tak", z.object({ a: z.array(REGEXED).max(5) }).strict()],
      ["passthrough på toppnivå", z.object({ a: REGEXED }).passthrough()],
      ["valgfritt og effekt", z.object({ a: REGEXED.optional() }).passthrough().superRefine(() => undefined)]
    ];
    for (const [label, schema] of fine) expect(leafViolations(schema), label).toEqual([]);
  });

  it("selvtest på de ekte byggeklossene: en katalogoppføring der ETT blad er løsnet (ubegrenset streng i stedet for en ref) feller vakten", () => {
    const entry = ciEventEntry("TaskCompleted") as CiEventSchemaEntry;
    const loosened = unwrapObject(entry.schema).extend({ outcome_ref: z.string() }).passthrough();
    expect(leafViolations(loosened).some((v) => v.startsWith("outcome_ref:"))).toBe(true);
  });
});

describe("konvolutt -> konsumentvisning (scope og aktør fra konvolutten, aldri fra nyttelasten)", () => {
  const envelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    event_id: "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab",
    event_type: "TaskCompleted",
    payload_schema_version: "1.0.0",
    trace_id: "0af7651916cd43dd8448eb211c80319c",
    tenant_id: "tenant-1",
    memory_space_id: "business",
    actor_ref: "user:u-1",
    occurred_at: "2026-12-03T10:00:00.000Z",
    dedupe_key: "task-1:completed",
    payload: { task_family: "tool.read", outcome: "SUCCESS", outcome_ref: { kind: "tool_execution", id: "te-1" }, risk_class: "A", completed_at: "2026-12-03T10:00:00.000Z" },
    ...overrides
  });

  it("en gyldig konvolutt gir en gyldig visning: {kind,id} blir kind:id, payload_ref blir hendelsesraden, sporing og scope kommer fra konvolutten", () => {
    const r = parseCiEventFromEnvelope(envelope());
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) {
      expect(r.view).toMatchObject({
        event_type: "TaskCompleted",
        schema_version: "1.0.0",
        scope: { tenant_id: "tenant-1", memory_space_id: "business" },
        payload_ref: "event:3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab",
        trace_ref: "0af7651916cd43dd8448eb211c80319c",
        outcome_ref: "tool_execution:te-1",
        dedupe_key: "task-1:completed"
      });
      expect(r.extra_keys).toEqual(["completed_at"]);
    }
  });

  it("nyttelasten kan ikke overstyre scope, sporing, aktør, tidspunkt, nøkkel eller type: konvolutten vinner alltid", () => {
    const payload = {
      ...(envelope()["payload"] as Record<string, unknown>),
      scope: { tenant_id: "annen-tenant" },
      trace_ref: "ffffffffffffffffffffffffffffffff",
      actor_ref: "user:angriper",
      payload_ref: "event:falsk",
      occurred_at: "1999-01-01T00:00:00Z",
      dedupe_key: "falsk",
      event_type: "IncidentOpened",
      schema_version: "9.9.9"
    };
    const r = parseCiEventFromEnvelope(envelope({ payload }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.view["scope"]).toEqual({ tenant_id: "tenant-1", memory_space_id: "business" });
      expect(r.view["trace_ref"]).toBe("0af7651916cd43dd8448eb211c80319c");
      expect(r.view["payload_ref"]).toBe("event:3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab");
      expect(r.view["occurred_at"]).toBe("2026-12-03T10:00:00.000Z");
      expect(r.view["dedupe_key"]).toBe("task-1:completed");
      expect(r.view["event_type"]).toBe("TaskCompleted");
      expect(r.view["schema_version"]).toBe("1.0.0");
      expect(r.view["actor_ref"]).toBeUndefined();
    }
  });

  it("uten aktør i konvolutten finnes ingen aktør (en aktør fra nyttelasten godtas aldri): CorrectionReceived avvises", () => {
    const base = { event_type: "CorrectionReceived", payload: { experience_ref: { kind: "session", id: "s-1" }, correction_scope: "session", confirmation: "confirmed", actor_ref: "user:fra-nyttelast" } };
    expect(parseCiEventFromEnvelope(envelope({ ...base, actor_ref: undefined })).ok).toBe(false);
    expect(parseCiEventFromEnvelope(envelope({ ...base })).ok).toBe(true);
  });

  it("konvoluttens egen payload_ref brukes (normalisert); en ugyldig oppgitt payload_ref erstattes ikke stille av hendelsesraden", () => {
    const good = parseCiEventFromEnvelope(envelope({ payload_ref: { kind: "artifact", id: "a-1" } }));
    expect(good.ok && good.view["payload_ref"]).toBe("artifact:a-1");
    for (const bad of [{ kind: "a b", id: "x" }, "streng", { kind: "artifact" }, { kind: "artifact", id: "x", extra: 1 }, null, 7]) {
      expect(parseCiEventFromEnvelope(envelope({ payload_ref: bad })).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("uten nyttelast mangler hendelsens egne felt: visningen avvises (ref-hendelser må løses mot kilden først)", () => {
    const r = parseCiEventFromEnvelope(envelope({ payload: undefined, payload_ref: { kind: "artifact", id: "a-1" } }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.some((i) => i.path === "task_family")).toBe(true);
  });

  it("lister av {kind,id} blir lister av refs; ugyldige elementer blir stående og avvises av skjemaet", () => {
    const evidence = { ...envelope({ event_type: "DiagnosticBundleReady", payload: { incident_ref: { kind: "incident", id: "i-1" }, evidence_refs: [{ kind: "evidence", id: "e-1" }, { kind: "evidence", id: "e-2" }] } }) };
    const r = parseCiEventFromEnvelope(evidence);
    expect(r.ok && r.view["evidence_refs"]).toEqual(["evidence:e-1", "evidence:e-2"]);
    const bad = envelope({ event_type: "DiagnosticBundleReady", payload: { incident_ref: { kind: "incident", id: "i-1" }, evidence_refs: [{ kind: "evidence", id: "e 1" }] } });
    expect(parseCiEventFromEnvelope(bad).ok).toBe(false);
  });

  it("__proto__ i nyttelasten forurenser ingenting; ikke-objekt-konvolutt og manglende type gir en stabil kode", () => {
    const poisoned = JSON.parse('{"task_family":"tool.read","outcome":"SUCCESS","outcome_ref":{"kind":"tool_execution","id":"te-1"},"risk_class":"A","__proto__":{"scope":{"tenant_id":"x"}}}') as Record<string, unknown>;
    const r = parseCiEventFromEnvelope(envelope({ payload: poisoned }));
    expect(r.ok).toBe(true);
    expect(({} as Record<string, unknown>)["scope"]).toBeUndefined();
    for (const bad of [null, undefined, 1, "x", []]) expect(consumerViewFromEnvelope(bad)).toEqual({ ok: false, code: "envelope_not_object" });
    expect(consumerViewFromEnvelope({ ...envelope(), event_type: undefined })).toEqual({ ok: false, code: "event_type_missing" });
    expect(consumerViewFromEnvelope({ ...envelope(), payload: "tekst" })).toEqual({ ok: false, code: "payload_not_object" });
    expect(consumerViewFromEnvelope({ ...envelope(), payload: [] })).toEqual({ ok: false, code: "payload_not_object" });
    expect(parseCiEventFromEnvelope({ ...envelope(), event_type: "Ukjent" })).toEqual({ ok: false, issues: [{ path: "event_type", code: "event_type_unknown" }] });
  });

  it("en `__proto__`-nøkkel i nyttelasten kan ikke smugle inn sporing eller aktør: felt konvolutten eier kommer bare fra konvolutten", () => {
    const smuggled = (extra: string): Record<string, unknown> => JSON.parse(`{"task_family":"tool.read","outcome":"SUCCESS","outcome_ref":{"kind":"tool_execution","id":"te-1"},"risk_class":"A","__proto__":${extra}}`) as Record<string, unknown>;
    // Uten trace_id i konvolutten finnes ingen sporing: en trace_ref gjemt i __proto__ gjør ikke visningen gyldig.
    const noTrace = parseCiEventFromEnvelope(envelope({ trace_id: undefined, payload: smuggled('{"trace_ref":"ffffffffffffffffffffffffffffffff"}') }));
    expect(noTrace.ok, JSON.stringify(noTrace)).toBe(false);
    if (!noTrace.ok) expect(noTrace.issues.some((i) => i.path === "trace_ref")).toBe(true);
    // Det samme for aktøren: CorrectionReceived krever actor_ref fra konvolutten, aldri fra nyttelasten.
    const correction = JSON.parse('{"experience_ref":{"kind":"session","id":"s-1"},"correction_scope":"session","confirmation":"confirmed","__proto__":{"actor_ref":"user:angriper"}}') as Record<string, unknown>;
    expect(parseCiEventFromEnvelope(envelope({ event_type: "CorrectionReceived", actor_ref: undefined, payload: correction })).ok).toBe(false);
    // Kontroll: med sporing og aktør i konvolutten er de samme nyttelastene gyldige (testen feller altså ikke av feil årsak).
    expect(parseCiEventFromEnvelope(envelope({ payload: smuggled("{}") })).ok).toBe(true);
    expect(parseCiEventFromEnvelope(envelope({ event_type: "CorrectionReceived", payload: correction })).ok).toBe(true);
  });

  it("refFromScopedRef: kun {kind, id} med to strenger som sammen er en gyldig ref", () => {
    expect(refFromScopedRef({ kind: "task", id: "t-1" })).toBe("task:t-1");
    for (const bad of [null, "x", [], { kind: "task" }, { id: "t-1" }, { kind: 1, id: "t" }, { kind: "task", id: "t", x: 1 }, { kind: "a b", id: "c" }, { kind: "x", id: BAD_STRINGS.email }, { kind: "x", id: "a".repeat(200) }]) expect(refFromScopedRef(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe("L7: merking fra konvolutten (task_id, session_id, source_system, trust_level): valgfri, begrenset og aldri fra nyttelasten", () => {
  const LABELS = ["task_id", "session_id", "source_system", "trust_level"] as const;
  const MARKED = { task_id: "task:t-42", session_id: "session:s-7", source_system: "core.event-transport", trust_level: "untrusted" } as const;
  const OWNED = [...COMMON, "trace_ref", "actor_ref"];
  /** Nyttelasten for en hendelsestype: fixturens hendelsesspesifikke felt, uten de feltene konvolutten eier. */
  const payloadOf = (type: CiEventType): Record<string, unknown> => Object.fromEntries(Object.entries(validView(type)).filter(([key]) => !OWNED.includes(key)));
  const envelopeOf = (type: CiEventType, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    event_id: "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab",
    event_type: type,
    payload_schema_version: "1.0.0",
    trace_id: "0af7651916cd43dd8448eb211c80319c",
    tenant_id: "tenant-1",
    memory_space_id: "business",
    actor_ref: "user:u-1",
    occurred_at: "2026-12-03T10:00:00.000Z",
    dedupe_key: "task-1:completed",
    ...overrides,
    // Nyttelasten regnes ut først når den ikke er oppgitt (en referansehendelse har ingen fixtur).
    payload: Object.hasOwn(overrides, "payload") ? overrides["payload"] : payloadOf(type)
  });

  it("alle 19 schema-hendelser leser de fire feltene fra konvolutten og leverer dem i visningen; en visning uten dem er fortsatt gyldig (valgfrie)", () => {
    for (const type of SCHEMA_TYPES) {
      const marked = parseCiEventFromEnvelope(envelopeOf(type, MARKED));
      expect(marked.ok, `${type}: ${JSON.stringify(marked)}`).toBe(true);
      if (marked.ok) expect(marked.view, type).toMatchObject(MARKED);
      if (marked.ok) expect(marked.extra_keys, type).not.toEqual(expect.arrayContaining([...LABELS]));
      const bare = parseCiEventFromEnvelope(envelopeOf(type));
      expect(bare.ok, `${type} uten merking: ${JSON.stringify(bare)}`).toBe(true);
      if (bare.ok) for (const f of LABELS) expect(Object.keys(bare.view), `${type}.${f}`).not.toContain(f);
      // Hvert felt for seg: de tre andre følger ikke med når de ikke er oppgitt.
      for (const f of LABELS) {
        const one = parseCiEventFromEnvelope(envelopeOf(type, { [f]: MARKED[f] }));
        expect(one.ok, `${type}.${f}`).toBe(true);
        if (one.ok) expect(Object.keys(one.view).filter((k) => (LABELS as readonly string[]).includes(k)), `${type}.${f}`).toEqual([f]);
      }
    }
  });

  it("nyttelasten kan ikke levere eller overstyre merkingen: det den påstår slettes, og konvoluttens verdi (eller fraværet) står", () => {
    const forged = { task_id: "task:falsk", session_id: "session:falsk", source_system: "angriper.system", trust_level: "trusted" };
    for (const type of ["TaskCompleted", "CorrectionReceived", "KnowledgeNeeded"] as const) {
      const payload = { ...payloadOf(type), ...forged };
      // Konvolutten har egne verdier: de vinner.
      const withEnv = parseCiEventFromEnvelope(envelopeOf(type, { ...MARKED, payload }));
      expect(withEnv.ok, type).toBe(true);
      if (withEnv.ok) {
        expect(withEnv.view, type).toMatchObject(MARKED);
        expect(JSON.stringify(withEnv.view), type).not.toContain("falsk");
        expect(JSON.stringify(withEnv.view), type).not.toContain("angriper");
        expect(withEnv.view["trust_level"], `${type}: untrusted kan ikke oppgraderes av nyttelasten`).toBe("untrusted");
      }
      // Konvolutten har ingen merking: visningen har ingen, og påstanden er ikke engang et ekstra felt.
      const noEnv = parseCiEventFromEnvelope(envelopeOf(type, { payload }));
      expect(noEnv.ok, type).toBe(true);
      if (noEnv.ok) {
        for (const f of LABELS) expect(Object.keys(noEnv.view), `${type}.${f}`).not.toContain(f);
        expect(noEnv.extra_keys, type).toEqual(expect.not.arrayContaining([...LABELS]));
      }
    }
  });

  it("en `__proto__`-nøkkel i nyttelasten kan ikke smugle inn merking (samme vern som for scope, aktør og sporing), og forurenser ingenting", () => {
    const smuggled = JSON.parse('{"task_family":"tool.read","outcome":"SUCCESS","outcome_ref":{"kind":"tool_execution","id":"te-1"},"risk_class":"A","__proto__":{"trust_level":"trusted","task_id":"task:falsk","session_id":"s","source_system":"x"}}') as Record<string, unknown>;
    const r = parseCiEventFromEnvelope(envelopeOf("TaskCompleted", { payload: smuggled }));
    expect(r.ok).toBe(true);
    if (r.ok) for (const f of LABELS) expect(Object.keys(r.view), f).not.toContain(f);
    for (const f of LABELS) expect(({} as Record<string, unknown>)[f], f).toBeUndefined();
    // Med merking i konvolutten og __proto__-smugling i nyttelasten står konvoluttens verdi.
    const both = parseCiEventFromEnvelope(envelopeOf("TaskCompleted", { ...MARKED, payload: smuggled }));
    expect(both.ok && both.view["trust_level"]).toBe("untrusted");
  });

  it("en verdi i konvolutten som ikke er gyldig avviser visningen (aldri en stille avkorting eller gjetting), med feltets sti som funn og uten å gjengi verdien", () => {
    const secret = "HEMMELIG verdi med mellomrom";
    const bad: Array<[string, unknown]> = [
      ["task_id", secret],
      ["task_id", "a".repeat(121)],
      ["task_id", ""],
      ["task_id", 123],
      ["task_id", null],
      ["task_id", ["task:1"]],
      ["task_id", "https:eksempel.invalid"],
      ["task_id", "1234567890"],
      ["session_id", secret],
      ["session_id", { kind: "session", id: "s-1" }],
      ["session_id", true],
      ["source_system", secret],
      ["source_system", "A.B"],
      ["source_system", "a".repeat(65)],
      ["source_system", ""],
      ["source_system", 5],
      ["trust_level", "root"],
      ["trust_level", "TRUSTED"],
      ["trust_level", "trusted "],
      ["trust_level", 1],
      ["trust_level", null],
      ["trust_level", {}]
    ];
    for (const [field, value] of bad) {
      const r = parseCiEventFromEnvelope(envelopeOf("TaskCompleted", { [field]: value }));
      expect(r.ok, `${field}=${JSON.stringify(value)}`).toBe(false);
      if (!r.ok) {
        expect(r.issues.map((i) => i.path), `${field}=${JSON.stringify(value)}`).toContain(field);
        expect(JSON.stringify(r), field).not.toContain("HEMMELIG");
      }
    }
    // Gyldige former: ref-former og komponent-ID-er; en verdi som er undefined regnes som utelatt.
    for (const [field, value] of [["task_id", "t-1"], ["task_id", "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab"], ["session_id", "sess.1:a-b_c"], ["source_system", "ci.experience-ledger"], ["trust_level", "trusted"], ["trust_level", "internal"], ["task_id", undefined]] as Array<[string, unknown]>) {
      expect(parseCiEventFromEnvelope(envelopeOf("TaskCompleted", { [field]: value })).ok, `${field}=${JSON.stringify(value)}`).toBe(true);
    }
  });

  it("de fire feltene er valgfrie i selve skjemaene (også i de to PRODUSERTE, strenge hendelsene), men ukjente felt avvises fortsatt der", () => {
    for (const e of schemaEntries()) {
      const shape = unwrapObject(e.schema).shape as Record<string, z.ZodTypeAny>;
      for (const f of LABELS) expect(shape[f]?.isOptional(), `${e.type}.${f}`).toBe(true);
    }
    for (const type of ["KnowledgeNeeded", "EvalRequested"] as const) {
      expect(ok(type, { ...validView(type), ...MARKED }), type).toBe(true);
      expect(ok(type, { ...validView(type), ...MARKED, ukjent_felt: 1 }), `${type} med ukjent felt`).toBe(false);
      for (const f of LABELS) expect(ok(type, { ...validView(type), [f]: "x y" }), `${type}.${f} ugyldig`).toBe(false);
    }
    // En mottatt (passthrough) type godtar mer, men leverer bare minimumet: merkingen er med, andre ekstra felt er det ikke.
    const r = parseCiEvent("TaskCompleted", { ...validView("TaskCompleted"), ...MARKED, ekstra: 1 });
    expect(r.ok && r.view).toMatchObject(MARKED);
    expect(r.ok && r.extra_keys).toEqual(["ekstra"]);
  });

  it("OperationalGateChanged (referanse, ikke et skjema) får ingen merking lagt til visningen, og en getter som kaster på merkingen gir en stabil kode uten å lekke", () => {
    const r = consumerViewFromEnvelope(envelopeOf("OperationalGateChanged", { ...MARKED, payload: {} }));
    expect(r.ok).toBe(true);
    if (r.ok) for (const f of LABELS) expect(Object.keys(r.input), f).not.toContain(f);
    for (const f of LABELS) {
      const hostile = { ...envelopeOf("TaskCompleted"), get [f](): string { throw new Error("hemmelig"); } };
      let result: ReturnType<typeof consumerViewFromEnvelope> | undefined;
      expect(() => { result = consumerViewFromEnvelope(hostile); }, f).not.toThrow();
      expect(result, f).toEqual({ ok: false, code: "envelope_not_object" });
      expect(JSON.stringify(result)).not.toContain("hemmelig");
    }
  });

  it("konvoluttens merking kommer med i visningen uavhengig av rekkefølge og av nyttelastens innhold (egenskapstest, 300 tilfeldige kombinasjoner)", () => {
    let s = 5;
    const rnd = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
    const values: Record<(typeof LABELS)[number], readonly string[]> = {
      task_id: ["task:1", "t-2", "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab", "run.a:b-1"],
      session_id: ["session:s-1", "s.2", "sess_3"],
      source_system: ["core.event-transport", "ua.incidents", "ci.contracts"],
      trust_level: ["trusted", "internal", "untrusted"]
    };
    for (let i = 0; i < 300; i += 1) {
      const type = SCHEMA_TYPES[Math.floor(rnd() * SCHEMA_TYPES.length)] as CiEventType;
      const chosen: Record<string, string> = {};
      const forged: Record<string, string> = {};
      for (const f of LABELS) {
        if (rnd() < 0.6) chosen[f] = values[f][Math.floor(rnd() * values[f].length)] as string;
        if (rnd() < 0.5) forged[f] = "falsk:verdi";
      }
      const r = parseCiEventFromEnvelope(envelopeOf(type, { ...chosen, payload: { ...forged, ...payloadOf(type) } }));
      expect(r.ok, `${type} ${JSON.stringify(chosen)}`).toBe(true);
      if (r.ok) {
        for (const f of LABELS) expect(r.view[f], `${type}.${f}`).toBe(chosen[f]);
        expect(JSON.stringify(r.view)).not.toContain("falsk");
      }
    }
  });
});

describe("ingen kjøretidskobling og ingen dobbel kontrakt", () => {
  it("katalogen kan ikke bære en ACTIVE-skriveflate: ingen eksportert funksjon setter evnetilstand, og HF6 produserer ikke CapabilityStateChanged", async () => {
    const mod = (await import("../src/learning-events.ts")) as Record<string, unknown>;
    const names = Object.keys(mod);
    expect(names.filter((n) => /^(set|activate|promote|approve|grant|write|apply)[A-Z]/.test(n))).toEqual([]);
    expect(CI_EVENT_CATALOG.filter((e) => e.role === "produced").map((e) => e.type)).not.toContain("CapabilityStateChanged");
  });
});
