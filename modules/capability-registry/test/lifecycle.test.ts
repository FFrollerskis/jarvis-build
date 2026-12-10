import { describe, expect, it } from "vitest";
import {
  ACTIVATION_REJECTION_REASONS, ActivationVerdictSchema, CAPABILITY_ACTOR_KINDS, CAPABILITY_ACTIVATION_CLASSES, CAPABILITY_ORIGINS, CAPABILITY_POLICY_REF_FORMAT, CAPABILITY_STATES, isActivationRejectionReason, type ActivationBinding,
  type ActivationVerdict, type CapabilityActivationClass, type CapabilityActorKind, type CapabilityEvidenceKind, type CapabilityOrigin, type CapabilityState
} from "@jarvis/contracts";
import { CapabilityRegistryError, type RegistryReason } from "../src/errors.ts";
import { assessEdge, checkApproval, EDGE_RULES, EvidenceSchemas, isEdge, NON_TERMINAL_STATES, policyRefsFor, validateEvidence, type Evidence } from "../src/lifecycle.ts";

/**
 * WP-EV18 K3: livssyklusens RENE regler. Orakelet under er skrevet UAVHENGIG av `EDGE_RULES` (en eksplisitt, menneskeleselig tabell fra reglene i lederens ordre), og sammenlignes mot `assessEdge` for HVER kombinasjon av
 * (fra, til, aktør, klasse, origin): 7 x 6 x 6 x 3 x 3 = 2268. Databasen har sin egen paritetstest mot samme `assessEdge`.
 */
type From = CapabilityState | null;
const FROMS: readonly From[] = [null, ...CAPABILITY_STATES];

const LEGAL: ReadonlySet<string> = new Set([
  "none>DISCOVERED", "none>ACTIVE", "DISCOVERED>SANDBOX", "SANDBOX>VERIFIED", "VERIFIED>APPROVED", "APPROVED>ACTIVE",
  "DISCOVERED>DEPRECATED", "SANDBOX>DEPRECATED", "VERIFIED>DEPRECATED", "APPROVED>DEPRECATED", "ACTIVE>DEPRECATED"
]);

/** Aktørene (og klassene de kan bruke) per kant, slik reglene lyder. `null` = kanten har ingen vanlig aktør (kun seed). */
function actorsFor(edge: string): ReadonlyArray<{ actor: CapabilityActorKind; classes: readonly CapabilityActivationClass[] }> {
  switch (edge) {
    case "none>DISCOVERED":
    case "DISCOVERED>SANDBOX":
      return ["discovery", "evolution_pipeline", "owner"].map((actor) => ({ actor: actor as CapabilityActorKind, classes: ["E1", "E2"] }));
    case "SANDBOX>VERIFIED":
      return ["release_pipeline", "owner"].map((actor) => ({ actor: actor as CapabilityActorKind, classes: ["E1", "E2"] }));
    case "VERIFIED>APPROVED":
      return [{ actor: "owner", classes: ["E1", "E2"] }];
    case "APPROVED>ACTIVE":
      return [{ actor: "owner", classes: ["E1", "E2"] }, { actor: "release_pipeline", classes: ["E1"] }];
    case "ACTIVE>DEPRECATED":
      return [{ actor: "owner", classes: ["E1", "E2", "E3"] }, { actor: "release_pipeline", classes: ["E1", "E2"] }];
    case "none>ACTIVE":
      return [];
    default:
      return [{ actor: "owner", classes: ["E1", "E2"] }, { actor: "release_pipeline", classes: ["E1", "E2"] }];
  }
}

type Outcome = "OK" | RegistryReason;

function oracle(from: From, to: CapabilityState, actor: CapabilityActorKind, cls: CapabilityActivationClass, origin: CapabilityOrigin): Outcome {
  if (from === "DEPRECATED" || from === to) return "edge_illegal";
  if (actor === "learning_projection") return "learning_cannot_transition";
  const edge = `${from ?? "none"}>${to}`;
  if (!LEGAL.has(edge)) return "edge_illegal";
  if (actor === "system_seed") {
    if (edge !== "none>ACTIVE") return "seed_not_allowed";
    return origin === "grandfathered" ? "OK" : "seed_not_allowed";
  }
  const row = actorsFor(edge).find((a) => a.actor === actor);
  if (row === undefined) return "actor_not_allowed";
  if (!row.classes.includes(cls)) return cls === "E3" ? "e3_frozen" : "e2_requires_owner";
  return "OK";
}

describe("assessEdge: uttømmende mot et uavhengig orakel", () => {
  it("stemmer for HVER kombinasjon (2268)", () => {
    let n = 0;
    const mismatches: string[] = [];
    for (const from of FROMS) {
      for (const to of CAPABILITY_STATES) {
        for (const actor of CAPABILITY_ACTOR_KINDS) {
          for (const cls of CAPABILITY_ACTIVATION_CLASSES) {
            for (const origin of CAPABILITY_ORIGINS) {
              n += 1;
              const got = assessEdge({ from, to, actor, activation_class: cls, origin });
              const want = oracle(from, to, actor, cls, origin);
              const have: Outcome = got.ok ? "OK" : got.reason;
              if (have !== want) mismatches.push(`${from ?? "none"}>${to} ${actor} ${cls} ${origin}: ${have} != ${want}`);
            }
          }
        }
      }
    }
    expect(n).toBe(2268);
    expect(mismatches).toEqual([]);
  });

  it("tillater nøyaktig disse (fra, til)-kantene, og isEdge sier det samme", () => {
    const edges = new Set<string>();
    for (const from of FROMS) for (const to of CAPABILITY_STATES) if (isEdge(from, to)) edges.add(`${from ?? "none"}>${to}`);
    expect([...edges].sort()).toEqual([...LEGAL].sort());
  });

  it("DEPRECATED er terminal og alle ikke-terminale tilstander kan avvikles", () => {
    expect(NON_TERMINAL_STATES).toEqual(["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE"]);
    for (const from of NON_TERMINAL_STATES) expect(isEdge(from, "DEPRECATED")).toBe(true);
    for (const to of CAPABILITY_STATES) expect(isEdge("DEPRECATED", to)).toBe(false);
  });

  it("læring kan aldri flytte en tilstand, uansett kant, klasse og origin", () => {
    for (const from of FROMS) {
      for (const to of CAPABILITY_STATES) {
        for (const cls of CAPABILITY_ACTIVATION_CLASSES) {
          for (const origin of CAPABILITY_ORIGINS) {
            const r = assessEdge({ from, to, actor: "learning_projection", activation_class: cls, origin });
            expect(r.ok).toBe(false);
          }
        }
      }
    }
  });

  it("seed-aktøren kan bare (ingen -> ACTIVE) på en grandfathered skill; E3 er tillatt kun der", () => {
    const ok = assessEdge({ from: null, to: "ACTIVE", actor: "system_seed", activation_class: "E3", origin: "grandfathered" });
    expect(ok.ok).toBe(true);
    for (const origin of ["discovered", "manual"] as const) {
      expect(assessEdge({ from: null, to: "ACTIVE", actor: "system_seed", activation_class: "E1", origin })).toEqual({ ok: false, reason: "seed_not_allowed" });
    }
    for (const actor of CAPABILITY_ACTOR_KINDS.filter((a) => a !== "system_seed" && a !== "learning_projection")) {
      expect(assessEdge({ from: null, to: "ACTIVE", actor, activation_class: "E1", origin: "grandfathered" })).toEqual({ ok: false, reason: "actor_not_allowed" });
    }
  });

  it("en pipeline kan aldri signere: APPROVED og eierens ACTIVE krever en godkjenning, og kun eier kan godkjenne", () => {
    const approval = EDGE_RULES.filter((r) => r.approval).map((r) => `${r.from}>${r.to}:${r.actors.join(",")}`);
    expect(approval).toEqual(["VERIFIED>APPROVED:owner", "APPROVED>ACTIVE:owner"]);
    for (const actor of CAPABILITY_ACTOR_KINDS.filter((a) => a !== "owner")) {
      const r = assessEdge({ from: "VERIFIED", to: "APPROVED", actor, activation_class: "E1", origin: "discovered" });
      expect(r.ok).toBe(false);
    }
  });

  it("hver regel har et bevis og en kant: tabellen har ingen overlappende (fra, til, aktør)", () => {
    const seen = new Set<string>();
    for (const rule of EDGE_RULES) {
      for (const actor of rule.actors) {
        const k = `${rule.from ?? "none"}>${rule.to}:${actor}`;
        expect(seen.has(k)).toBe(false);
        seen.add(k);
      }
    }
  });

  it("tabellen er frosset (kan ikke endres ved kjøring)", () => {
    expect(Object.isFrozen(EDGE_RULES)).toBe(true);
    expect(() => (EDGE_RULES as unknown as unknown[]).push({})).toThrow();
  });
});

// -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Bevis
// -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const SUITE = { suite_id: "golden-suite", digest: "a".repeat(64) };
const VALID: Record<CapabilityEvidenceKind, Record<string, unknown>> = {
  registration: { kind: "registration", source_ref: "radar.item-1" },
  baseline: { kind: "baseline", baseline_digest: "b".repeat(64), catalog_ref: "catalog.v1" },
  sandbox_run: { kind: "sandbox_run", run_ref: "run.1", credential_scope: "sandbox" },
  eval_result: { kind: "eval_result", run_ref: "evalrun.1", suite_id: SUITE.suite_id, suite_digest: SUITE.digest, result: "pass" },
  owner_approval: { kind: "owner_approval", approval_ref: "appr.1", approver_ref: "user:owner-1", issued_at: "2026-12-01T10:00:00.000Z", expires_at: "2026-12-01T10:03:00.000Z" },
  canary: { kind: "canary", canary_ref: "canary.1", result: "pass" },
  deprecation: { kind: "deprecation", reason_code: "owner_decision" }
};
const KINDS = Object.keys(VALID) as CapabilityEvidenceKind[];

function reasonOf(fn: () => unknown): { reason: RegistryReason; detail: string | null } {
  try {
    fn();
  } catch (error) {
    if (error instanceof CapabilityRegistryError) return { reason: error.reason, detail: error.detail };
    throw error;
  }
  throw new Error("forventet en avvisning");
}

describe("validateEvidence", () => {
  const ctx = { eval_suite: SUITE };

  it("hver kant krever nøyaktig sin bevistype, og et gyldig bevis passerer", () => {
    for (const rule of EDGE_RULES) {
      const ok = validateEvidence(rule.evidence, VALID[rule.evidence], ctx);
      expect(ok.kind).toBe(rule.evidence);
    }
    const required = new Set(EDGE_RULES.map((r) => r.evidence));
    expect([...required].sort()).toEqual([...KINDS].sort());
  });

  it("alle andre bevistyper avvises som `evidence_kind_mismatch`", () => {
    for (const expected of KINDS) {
      for (const given of KINDS.filter((k) => k !== expected)) {
        expect(reasonOf(() => validateEvidence(expected, VALID[given], ctx)).reason).toBe("evidence_kind_mismatch");
      }
    }
  });

  it("manglende bevis og feil form avvises", () => {
    for (const kind of KINDS) {
      expect(reasonOf(() => validateEvidence(kind, undefined, ctx)).reason).toBe("evidence_missing");
      expect(reasonOf(() => validateEvidence(kind, null, ctx)).reason).toBe("evidence_missing");
      for (const bad of ["text", 5, true, [], [VALID[kind]]]) expect(reasonOf(() => validateEvidence(kind, bad, ctx)).reason).toBe("evidence_invalid");
    }
  });

  it("er strengt: ukjente felt (fritekst), manglende felt og feil format avvises for hver type", () => {
    for (const kind of KINDS) {
      expect(reasonOf(() => validateEvidence(kind, { ...VALID[kind], note: "free text" }, ctx)).reason).toBe("evidence_invalid");
      for (const field of Object.keys(VALID[kind]).filter((f) => f !== "kind" && f !== "superseded_by")) {
        const missing = { ...VALID[kind] };
        delete missing[field];
        expect(reasonOf(() => validateEvidence(kind, missing, ctx)).reason).toBe("evidence_invalid");
        const bad = { ...VALID[kind], [field]: 42 };
        // (en ukjent `credential_scope` er alltid `sandbox_credential_scope`: fail-closed med den mest spesifikke årsaken)
        expect(reasonOf(() => validateEvidence(kind, bad, ctx)).reason).toBe(kind === "sandbox_run" && field === "credential_scope" ? "sandbox_credential_scope" : "evidence_invalid");
      }
    }
  });

  it("referanser har et låst alfabet (ingen mellomrom, ingen kontrolltegn, høyst 100 tegn)", () => {
    for (const ref of ["has space", "new\nline", "x".repeat(101), "", "-leading", "semi;colon", "quote'"]) {
      expect(reasonOf(() => validateEvidence("registration", { kind: "registration", source_ref: ref }, ctx)).reason).toBe("evidence_invalid");
    }
    expect(validateEvidence("registration", { kind: "registration", source_ref: "a".repeat(100) }, ctx).kind).toBe("registration");
  });

  it("sandkasse-kjøring: credential_scope er `none` eller `sandbox`; produksjon har egen årsak", () => {
    for (const scope of ["none", "sandbox"]) expect(validateEvidence("sandbox_run", { ...VALID["sandbox_run"], credential_scope: scope }, ctx).kind).toBe("sandbox_run");
    for (const scope of ["production", "prod", "live", "owner", "all"]) expect(reasonOf(() => validateEvidence("sandbox_run", { ...VALID["sandbox_run"], credential_scope: scope }, ctx)).reason).toBe("sandbox_credential_scope");
    expect(reasonOf(() => validateEvidence("sandbox_run", { kind: "sandbox_run", run_ref: "run.1" }, ctx)).reason).toBe("evidence_invalid");
  });

  it("eval-resultat: samme suite og digest, og bestått", () => {
    expect(reasonOf(() => validateEvidence("eval_result", VALID["eval_result"], { eval_suite: null })).reason).toBe("eval_suite_required");
    expect(reasonOf(() => validateEvidence("eval_result", { ...VALID["eval_result"], suite_digest: "c".repeat(64) }, ctx)).reason).toBe("eval_digest_mismatch");
    expect(reasonOf(() => validateEvidence("eval_result", { ...VALID["eval_result"], suite_id: "other" }, ctx)).reason).toBe("eval_digest_mismatch");
    expect(reasonOf(() => validateEvidence("eval_result", { ...VALID["eval_result"], result: "fail" }, ctx)).reason).toBe("eval_failed");
    expect(reasonOf(() => validateEvidence("eval_result", { ...VALID["eval_result"], result: "skip" }, ctx)).reason).toBe("evidence_invalid");
    expect(reasonOf(() => validateEvidence("eval_result", { ...VALID["eval_result"], suite_digest: "ABC" }, ctx)).reason).toBe("evidence_invalid");
  });

  it("canary må bestå", () => {
    expect(reasonOf(() => validateEvidence("canary", { ...VALID["canary"], result: "fail" }, ctx)).reason).toBe("canary_failed");
    expect(reasonOf(() => validateEvidence("canary", { ...VALID["canary"], result: "unknown" }, ctx)).reason).toBe("evidence_invalid");
  });

  it("avvikling har et lukket årsaksvokabular og en valgfri, gyldig `superseded_by`", () => {
    for (const reason of ["superseded", "owner_decision", "drift_detected", "eval_regression", "recalled", "policy_change", "tool_removed"]) {
      expect(validateEvidence("deprecation", { kind: "deprecation", reason_code: reason }, ctx).kind).toBe("deprecation");
    }
    expect(reasonOf(() => validateEvidence("deprecation", { kind: "deprecation", reason_code: "other" }, ctx)).reason).toBe("evidence_invalid");
    expect(validateEvidence("deprecation", { kind: "deprecation", reason_code: "superseded", superseded_by: "2.0.0" }, ctx)).toEqual({ kind: "deprecation", reason_code: "superseded", superseded_by: "2.0.0" });
    expect(reasonOf(() => validateEvidence("deprecation", { kind: "deprecation", reason_code: "superseded", superseded_by: "v2" }, ctx)).reason).toBe("evidence_invalid");
  });

  it("owner_approval krever en `user:`-godkjenner og ISO-tidspunkter", () => {
    expect(reasonOf(() => validateEvidence("owner_approval", { ...VALID["owner_approval"], approver_ref: "service:x" }, ctx)).reason).toBe("evidence_invalid");
    expect(reasonOf(() => validateEvidence("owner_approval", { ...VALID["owner_approval"], issued_at: "yesterday" }, ctx)).reason).toBe("evidence_invalid");
  });

  it("hver bevistype har et strengt skjema (ingen passthrough)", () => {
    for (const kind of KINDS) {
      const parsed = EvidenceSchemas[kind].safeParse({ ...VALID[kind], extra: "x" });
      expect(parsed.success).toBe(false);
    }
  });

  it("er en ren funksjon: muterer ikke inndata og returnerer en kopi", () => {
    const input = { ...VALID["canary"] };
    const frozen = Object.freeze(input);
    const out = validateEvidence("canary", frozen, ctx);
    expect(out).toEqual(VALID["canary"]);
    expect(out).not.toBe(frozen);
  });
});

// -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Godkjenning
// -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("checkApproval: hvert felt sammenlignes på nytt", () => {
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  const expected: ActivationBinding = { tenant_id: "tenant-a", ev_capability_id: "cap_" + "a".repeat(24), version: "1.0.0", spec_hash: "d".repeat(64), target_state: "APPROVED" };
  const good = (over: Record<string, unknown> = {}, binding: Partial<ActivationBinding> = {}): ActivationVerdict =>
    ({ ok: true, approval: { approval_ref: "appr.1", binding: { ...expected, ...binding }, approver_kind: "owner", approver_ref: "user:owner-1", issued_at: "2026-12-01T09:59:00.000Z", expires_at: "2026-12-01T10:02:00.000Z", ...over } }) as ActivationVerdict;
  const run = (verdict: ActivationVerdict, over: { approvalRef?: string; actorRef?: string; now?: Date; expected?: ActivationBinding } = {}) =>
    checkApproval({ verdict, expected: over.expected ?? expected, approvalRef: over.approvalRef ?? "appr.1", actorRef: over.actorRef ?? "user:owner-1", now: over.now ?? NOW });

  it("godtar en gyldig godkjenning og returnerer den validerte formen", () => {
    expect(run(good()).approver_ref).toBe("user:owner-1");
  });

  it("autoritetens avvisning bærer sin årsak", () => {
    for (const reason of ["unknown_ref", "invalid_signature", "revoked", "malformed", "unavailable"] as const) {
      expect(reasonOf(() => run({ ok: false, reason }))).toEqual({ reason: "approval_rejected", detail: reason });
    }
  });

  it("B-L1: `ok` må være den boolske `true`: en sann streng (\"false\", \"true\"), et tall eller manglende felt er ikke en godkjenning, selv med en gyldig godkjenning ved siden av", () => {
    const approval = (good() as { approval: unknown }).approval;
    for (const ok of ["false", "true", "yes", 1, 2, {}, [], null, undefined]) {
      expect(reasonOf(() => run({ ok, approval } as never)), String(ok)).toEqual({ reason: "approval_rejected", detail: "malformed" });
    }
    expect(reasonOf(() => run({ approval } as never))).toEqual({ reason: "approval_rejected", detail: "malformed" });
    expect(run({ ok: true, approval } as never).approval_ref).toBe("appr.1");
  });

  it("B-L1: portens egen årsak ekkoes aldri: kun ord fra det lukkede ordforrådet, ellers `malformed`", () => {
    for (const reason of ["free text", "token ghp_abc", "", undefined, 7, null, {}, "REVOKED", "revoked "]) {
      expect(reasonOf(() => run({ ok: false, reason } as never)), String(reason)).toEqual({ reason: "approval_rejected", detail: "malformed" });
    }
    expect(reasonOf(() => run({ ok: false } as never))).toEqual({ reason: "approval_rejected", detail: "malformed" });
  });

  it("feil form avvises; en godkjenner som ikke er eier har egen årsak", () => {
    expect(reasonOf(() => run(good({ approval_ref: "" }))).reason).toBe("approval_malformed");
    expect(reasonOf(() => run(good({ approver_kind: "service" }))).reason).toBe("approver_not_owner");
    expect(reasonOf(() => run(good({ approver_ref: "owner-1" }))).reason).toBe("approval_malformed");
    expect(reasonOf(() => run(good({ issued_at: "now" }))).reason).toBe("approval_malformed");
    expect(reasonOf(() => run({ ok: true, approval: { approval_ref: "appr.1" } } as never)).reason).toBe("approval_malformed");
    expect(reasonOf(() => run(good({ extra: 1 }))).reason).toBe("approval_malformed");
  });

  it("feil tenant gir `tenant_mismatch`, før noe annet felt", () => {
    expect(reasonOf(() => run(good({}, { tenant_id: "tenant-b", version: "9.9.9" }))).reason).toBe("tenant_mismatch");
  });

  it.each([
    ["ev_capability_id", { ev_capability_id: "cap_" + "b".repeat(24) }],
    ["version", { version: "1.0.1" }],
    ["spec_hash", { spec_hash: "e".repeat(64) }],
    ["target_state", { target_state: "ACTIVE" as const }]
  ] as const)("feil %s gir `approval_binding_mismatch`", (field, binding) => {
    expect(reasonOf(() => run(good({}, binding)))).toEqual({ reason: "approval_binding_mismatch", detail: field });
  });

  it("en annen godkjenningsref enn forespurt avvises", () => {
    expect(reasonOf(() => run(good(), { approvalRef: "appr.2" }))).toEqual({ reason: "approval_binding_mismatch", detail: "approval_ref" });
  });

  it("godkjenneren må være aktøren", () => {
    expect(reasonOf(() => run(good(), { actorRef: "user:someone-else" })).reason).toBe("approver_actor_mismatch");
    expect(reasonOf(() => run(good(), { actorRef: "service:release-1" })).reason).toBe("approver_actor_mismatch");
  });

  it("levetid: positiv og høyst 5 minutter", () => {
    expect(reasonOf(() => run(good({ issued_at: "2026-12-01T09:59:00.000Z", expires_at: "2026-12-01T09:59:00.000Z" }))).detail).toBe("ttl");
    expect(reasonOf(() => run(good({ issued_at: "2026-12-01T09:59:00.000Z", expires_at: "2026-12-01T09:58:00.000Z" }))).detail).toBe("ttl");
    expect(run(good({ issued_at: "2026-12-01T09:57:00.000Z", expires_at: "2026-12-01T10:02:00.000Z" })).approval_ref).toBe("appr.1");
    expect(reasonOf(() => run(good({ issued_at: "2026-12-01T09:57:00.000Z", expires_at: "2026-12-01T10:02:00.001Z" }))).detail).toBe("ttl");
  });

  it("ikke gyldig ennå: utstedt mer enn 30 sekunder frem i tid", () => {
    expect(run(good({ issued_at: "2026-12-01T10:00:30.000Z", expires_at: "2026-12-01T10:03:00.000Z" })).approval_ref).toBe("appr.1");
    expect(reasonOf(() => run(good({ issued_at: "2026-12-01T10:00:30.001Z", expires_at: "2026-12-01T10:03:00.000Z" }))).reason).toBe("approval_not_yet_valid");
  });

  it("utløpt: utløpstidspunktet er eksklusivt", () => {
    expect(run(good({ issued_at: "2026-12-01T09:59:00.000Z", expires_at: "2026-12-01T10:00:00.001Z" })).approval_ref).toBe("appr.1");
    expect(reasonOf(() => run(good({ issued_at: "2026-12-01T09:58:00.000Z", expires_at: "2026-12-01T10:00:00.000Z" }))).reason).toBe("approval_expired");
    expect(reasonOf(() => run(good(), { now: new Date("2026-12-01T10:02:00.000Z") })).reason).toBe("approval_expired");
  });
});

describe("ActivationVerdictSchema (kontrakten): portsvaret er strengt, og ordforrådet for avslag er lukket", () => {
  const binding = { tenant_id: "tenant-a", ev_capability_id: "cap_" + "a".repeat(24), version: "1.0.0", spec_hash: "d".repeat(64), target_state: "APPROVED" };
  const approval = { approval_ref: "appr.1", binding, approver_kind: "owner", approver_ref: "user:owner-1", issued_at: "2026-12-01T09:59:00.000Z", expires_at: "2026-12-01T10:02:00.000Z" };
  const ok = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ok: true, approval, ...over });

  it("godtar nøyaktig to former: en komplett godkjenning, og et avslag med en årsak fra det lukkede ordforrådet", () => {
    expect(ActivationVerdictSchema.safeParse(ok()).success).toBe(true);
    for (const reason of ACTIVATION_REJECTION_REASONS) {
      expect(ActivationVerdictSchema.safeParse({ ok: false, reason }).success, reason).toBe(true);
      expect(isActivationRejectionReason(reason), reason).toBe(true);
    }
    expect([...ACTIVATION_REJECTION_REASONS]).toEqual(["unknown_ref", "invalid_signature", "revoked", "malformed", "unavailable"]);
  });

  it.each([
    ["ok som strengen \"false\" med en gyldig godkjenning", ok({ ok: "false" })],
    ["ok som strengen \"true\"", ok({ ok: "true" })],
    ["ok som tall", ok({ ok: 1 })],
    ["ekstra felt på svaret", ok({ extra: 1 })],
    ["ekstra felt i godkjenningen", ok({ approval: { ...approval, scope: "all" } })],
    ["ekstra felt i bindingen", ok({ approval: { ...approval, binding: { ...binding, extra: 1 } } })],
    ["godkjenner som ikke er eier", ok({ approval: { ...approval, approver_kind: "service" } })],
    ["manglende godkjenning", { ok: true }],
    ["avslag uten årsak", { ok: false }],
    ["avslag med en fritekst-årsak", { ok: false, reason: "free text from the port" }],
    ["avslag med en årsak i feil kasus", { ok: false, reason: "REVOKED" }],
    ["avslag med ekstra felt", { ok: false, reason: "revoked", extra: true }],
    ["avslag med en godkjenning ved siden av", { ok: false, reason: "revoked", approval }],
    ["tomt objekt", {}],
    ["null", null],
    ["undefined", undefined],
    ["en liste", []]
  ])("avviser %s", (_name, value) => {
    expect(ActivationVerdictSchema.safeParse(value).success).toBe(false);
  });

  it("isActivationRejectionReason er en ekte typevakt (kun strenger fra ordforrådet)", () => {
    for (const bad of ["", "free text", "REVOKED", null, undefined, 7, {}, ["revoked"]]) expect(isActivationRejectionReason(bad), String(bad)).toBe(false);
  });
});

describe("policyRefsFor: kun refs i `kategori:ref`-format", () => {
  const cases: Array<[CapabilityEvidenceKind, string | null, string[]]> = [
    ["registration", null, ["source:radar.item-1"]],
    ["baseline", null, ["baseline:catalog.v1"]],
    ["sandbox_run", null, ["sandbox:run.1"]],
    ["eval_result", null, ["eval:golden-suite"]],
    ["owner_approval", "appr.1", ["approval:appr.1"]],
    ["canary", null, ["canary:canary.1"]],
    ["deprecation", null, ["reason:owner_decision"]]
  ];
  it.each(cases)("%s", (kind, approvalRef, refs) => {
    const evidence = EvidenceSchemas[kind].parse(VALID[kind]) as Evidence;
    const out = policyRefsFor(evidence, approvalRef);
    expect(out).toEqual(refs);
    for (const r of out) expect(r).toMatch(CAPABILITY_POLICY_REF_FORMAT);
  });

  it("en godkjenning kommer alltid først", () => {
    const evidence = EvidenceSchemas["canary"].parse(VALID["canary"]) as Evidence;
    expect(policyRefsFor(evidence, "appr.9")).toEqual(["approval:appr.9", "canary:canary.1"]);
  });
});
