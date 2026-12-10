import { z } from "zod";
import {
  ActivationApprovalSchema, CAPABILITY_APPROVAL_MAX_CLOCK_SKEW_MS, CAPABILITY_APPROVAL_MAX_TTL_MS, CAPABILITY_DEPRECATION_REASONS, CAPABILITY_REF_FORMAT, CAPABILITY_SHA256_FORMAT, CAPABILITY_VERSION_FORMAT,
  ACTIVATION_REJECTION_REASONS, CapabilityActorRefSchema, isActivationRejectionReason, type ActivationApproval, type ActivationBinding, type ActivationVerdict, type CapabilityActivationClass, type CapabilityActorKind, type CapabilityEvidenceKind, type CapabilityOrigin,
  type CapabilityState
} from "@jarvis/contracts";
import { CapabilityRegistryError, type RegistryReason } from "./errors.ts";

/**
 * WP-EV18 K3: LIVSSYKLUSEN som ren kode. Kanttabellen DISCOVERED -> SANDBOX -> VERIFIED -> APPROVED -> ACTIVE og enhver ikke-terminal tilstand -> DEPRECATED (terminal: en ny versjon er en ny rad fra DISCOVERED), AKTØRMATRISEN og
 * BEVISKRAVET per kant. Tilstanden er per (skill, versjon). Databasen (migrasjon 284) håndhever de samme kantene, aktørene og beviskravene i en trigger (backstop); `edge_rule` i SQL og `assessEdge` her har en uttømmende paritetstest.
 *
 * AKTØRMATRISEN (leder-regel 3, trygg standard):
 *   - `discovery`, `evolution_pipeline` og `owner` oppretter en versjon (DISCOVERED) og tar DISCOVERED -> SANDBOX (bevis: kjøring uten produksjonscredential, `credential_scope` = none|sandbox);
 *   - `release_pipeline` og `owner` tar SANDBOX -> VERIFIED (bevis: eval-resultat mot `eval_suite_ref` med LIK digest);
 *   - APPROVED kun `owner`, alltid med en godkjenning fra aktiveringsautoriteten;
 *   - ACTIVE: `owner` (alltid signert godkjenning via porten; påkrevd for E2) eller `release_pipeline` (KUN E1, med canary-bevis);
 *   - DEPRECATED: `owner` eller `release_pipeline`;
 *   - `learning_projection` (HF6) kan ALDRI gjøre en overgang (kun `requestReview`); `system_seed` kun seed-overgangen (ingen -> ACTIVE, `origin = grandfathered`, én gang per skill).
 * E3-versjoner finnes kun som seedet baseline og er frosset: eneste overgang er avvikling, og kun av eieren.
 *
 * ET GODKJENNINGSKRAV er BUNDET: tenant, skill, versjon, spesifikasjonens hash og MÅLTILSTAND (APPROVED eller ACTIVE); engangsbruk (`UNIQUE (tenant_id, approval_ref)` i databasen), med utløp. Godkjenneren må være eieren, og være den samme som
 * aktøren (en pipeline kan ikke bære en annen persons godkjenning).
 */

export interface EdgeRule {
  readonly from: CapabilityState | null;
  readonly to: CapabilityState;
  readonly actors: readonly CapabilityActorKind[];
  readonly classes: readonly CapabilityActivationClass[];
  readonly evidence: CapabilityEvidenceKind;
  /** Kreves en godkjenning fra aktiveringsautoriteten for denne kanten? */
  readonly approval: boolean;
  /** Kun for en seedet (`grandfathered`) skill. */
  readonly seed_only: boolean;
}

/** Tilstandene en overgang til DEPRECATED kan starte fra: alle ikke-terminale. */
export const NON_TERMINAL_STATES: readonly CapabilityState[] = Object.freeze(["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE"] as const);

const REGISTRABLE: readonly CapabilityActivationClass[] = Object.freeze(["E1", "E2"] as const);
const ALL_CLASSES: readonly CapabilityActivationClass[] = Object.freeze(["E1", "E2", "E3"] as const);
const PIPELINES_AND_OWNER: readonly CapabilityActorKind[] = Object.freeze(["discovery", "evolution_pipeline", "owner"] as const);

const RULES: EdgeRule[] = [
  { from: null, to: "DISCOVERED", actors: PIPELINES_AND_OWNER, classes: REGISTRABLE, evidence: "registration", approval: false, seed_only: false },
  { from: null, to: "ACTIVE", actors: ["system_seed"], classes: ALL_CLASSES, evidence: "baseline", approval: false, seed_only: true },
  { from: "DISCOVERED", to: "SANDBOX", actors: PIPELINES_AND_OWNER, classes: REGISTRABLE, evidence: "sandbox_run", approval: false, seed_only: false },
  { from: "SANDBOX", to: "VERIFIED", actors: ["release_pipeline", "owner"], classes: REGISTRABLE, evidence: "eval_result", approval: false, seed_only: false },
  { from: "VERIFIED", to: "APPROVED", actors: ["owner"], classes: REGISTRABLE, evidence: "owner_approval", approval: true, seed_only: false },
  { from: "APPROVED", to: "ACTIVE", actors: ["owner"], classes: REGISTRABLE, evidence: "owner_approval", approval: true, seed_only: false },
  { from: "APPROVED", to: "ACTIVE", actors: ["release_pipeline"], classes: ["E1"], evidence: "canary", approval: false, seed_only: false },
  ...NON_TERMINAL_STATES.flatMap((from): EdgeRule[] => [
    { from, to: "DEPRECATED", actors: ["owner"], classes: from === "ACTIVE" ? ALL_CLASSES : REGISTRABLE, evidence: "deprecation", approval: false, seed_only: false },
    { from, to: "DEPRECATED", actors: ["release_pipeline"], classes: REGISTRABLE, evidence: "deprecation", approval: false, seed_only: false }
  ])
];

/** KANT- OG AKTØRTABELLEN. Alt som ikke står her er avvist. Rekkefølgen er stabil (SQL-funksjonen `capability_registry_edge_rule` speiler den). */
export const EDGE_RULES: readonly EdgeRule[] = Object.freeze(RULES);

/** Resultatet av en kantvurdering: den treffende regelen, eller en lukket årsak. */
export type EdgeAssessment = { readonly ok: true; readonly rule: EdgeRule } | { readonly ok: false; readonly reason: RegistryReason };

/**
 * Vurderer en overgang (struktur, aktør og klasse; ikke bevisene). Rekkefølgen av årsaker er fast og speilet i SQL:
 *   1. fra DEPRECATED eller fra == til -> `edge_illegal`;  2. `learning_projection` -> `learning_cannot_transition`;  3. ingen kant (fra, til) -> `edge_illegal`;
 *   4. `system_seed` utenfor (ingen -> ACTIVE) -> `seed_not_allowed`;  5. ingen regel for aktøren -> `actor_not_allowed`;  6. seed-regel uten `grandfathered` -> `seed_not_allowed`;
 *   7. klassen er ikke tillatt for aktøren: E3 -> `e3_frozen`, ellers `e2_requires_owner`.
 */
export function assessEdge(input: { from: CapabilityState | null; to: CapabilityState; actor: CapabilityActorKind; activation_class: CapabilityActivationClass; origin: CapabilityOrigin }): EdgeAssessment {
  const { from, to, actor } = input;
  if (from === "DEPRECATED" || from === to) return { ok: false, reason: "edge_illegal" };
  if (actor === "learning_projection") return { ok: false, reason: "learning_cannot_transition" };
  const rows = EDGE_RULES.filter((r) => r.from === from && r.to === to);
  if (rows.length === 0) return { ok: false, reason: "edge_illegal" };
  if (actor === "system_seed" && !(from === null && to === "ACTIVE")) return { ok: false, reason: "seed_not_allowed" };
  const rule = rows.find((r) => r.actors.includes(actor));
  if (rule === undefined) return { ok: false, reason: "actor_not_allowed" };
  if (rule.seed_only && input.origin !== "grandfathered") return { ok: false, reason: "seed_not_allowed" };
  if (!rule.classes.includes(input.activation_class)) return { ok: false, reason: input.activation_class === "E3" ? "e3_frozen" : "e2_requires_owner" };
  return { ok: true, rule };
}

/** Er (fra, til) en kant i det hele tatt (uavhengig av aktør og klasse)? */
export function isEdge(from: CapabilityState | null, to: CapabilityState): boolean {
  return EDGE_RULES.some((r) => r.from === from && r.to === to);
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Bevis (evidens) per kant
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const Ref = z.string().regex(CAPABILITY_REF_FORMAT);
const Sha256 = z.string().regex(CAPABILITY_SHA256_FORMAT);
const SuiteId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);
const Version = z.string().regex(CAPABILITY_VERSION_FORMAT);
const Iso = z.string().datetime();
/** Godkjenneren er alltid en PERSON (eieren): `user:<pseudonym>`, aldri en tjeneste. */
const OwnerRef = CapabilityActorRefSchema.refine((ref) => ref.startsWith("user:"), { message: "approver må være en person (user:)" });

/** Hver bevistype er `.strict()` og består kun av refs, enum, hash og tidsstempel (aldri fritekst). `credential_scope` kan aldri være produksjon. */
export const EvidenceSchemas = {
  registration: z.object({ kind: z.literal("registration"), source_ref: Ref }).strict(),
  baseline: z.object({ kind: z.literal("baseline"), baseline_digest: Sha256, catalog_ref: Ref }).strict(),
  sandbox_run: z.object({ kind: z.literal("sandbox_run"), run_ref: Ref, credential_scope: z.enum(["none", "sandbox"]) }).strict(),
  eval_result: z.object({ kind: z.literal("eval_result"), run_ref: Ref, suite_id: SuiteId, suite_digest: Sha256, result: z.enum(["pass", "fail"]) }).strict(),
  owner_approval: z.object({ kind: z.literal("owner_approval"), approval_ref: Ref, approver_ref: OwnerRef, issued_at: Iso, expires_at: Iso }).strict(),
  canary: z.object({ kind: z.literal("canary"), canary_ref: Ref, result: z.enum(["pass", "fail"]) }).strict(),
  deprecation: z.object({ kind: z.literal("deprecation"), reason_code: z.enum(CAPABILITY_DEPRECATION_REASONS), superseded_by: Version.optional() }).strict()
} as const satisfies Record<CapabilityEvidenceKind, z.ZodTypeAny>;

export type Evidence = { [K in CapabilityEvidenceKind]: z.infer<(typeof EvidenceSchemas)[K]> }[CapabilityEvidenceKind];

export interface EvidenceContext {
  /** Versjonens eval-suite (fra den uforanderlige spesifikasjonen), eller null. */
  readonly eval_suite: { readonly suite_id: string; readonly digest: string } | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validerer beviset en kant krever. Kaster en lukket årsak: `evidence_missing`, `evidence_kind_mismatch`, `evidence_invalid`, `sandbox_credential_scope` (en sandkasse-kjøring med produksjonscredential),
 * `eval_suite_required`, `eval_digest_mismatch` (resultatet gjelder en annen suite eller digest enn versjonens: ferdighetsdrift), `eval_failed` og `canary_failed`.
 */
export function validateEvidence(expected: CapabilityEvidenceKind, raw: unknown, context: EvidenceContext): Evidence {
  if (raw === undefined || raw === null) throw new CapabilityRegistryError("evidence_missing");
  if (!isPlainObject(raw)) throw new CapabilityRegistryError("evidence_invalid", "shape");
  if (raw["kind"] !== expected) throw new CapabilityRegistryError("evidence_kind_mismatch", expected);
  if (expected === "sandbox_run" && raw["credential_scope"] !== undefined && raw["credential_scope"] !== "none" && raw["credential_scope"] !== "sandbox") {
    throw new CapabilityRegistryError("sandbox_credential_scope");
  }
  const parsed = EvidenceSchemas[expected].safeParse(raw);
  if (!parsed.success) throw new CapabilityRegistryError("evidence_invalid", parsed.error.issues[0]?.path.map(String).join(".") || expected);
  const evidence = parsed.data as Evidence;
  if (evidence.kind === "eval_result") {
    if (context.eval_suite === null) throw new CapabilityRegistryError("eval_suite_required");
    if (evidence.suite_id !== context.eval_suite.suite_id || evidence.suite_digest !== context.eval_suite.digest) throw new CapabilityRegistryError("eval_digest_mismatch");
    if (evidence.result !== "pass") throw new CapabilityRegistryError("eval_failed");
  }
  if (evidence.kind === "canary" && evidence.result !== "pass") throw new CapabilityRegistryError("canary_failed");
  return evidence;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Godkjenning: sammenligner autoritetens svar mot den ventede bindingen (registeret stoler aldri på porten)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Svaret fra porten slik REGISTERET leser det (B-L1): samme strenge form som `ActivationVerdictSchema` (boolsk `ok`, ingen ekstra felt, en komplett godkjenning eller en årsak fra det lukkede ordforrådet), men `approver_kind` er en vilkårlig kort tekst
 * slik at `checkApproval` kan gi den PRESISE årsaken `approver_not_owner` (godkjenneren er ikke eieren) i stedet for en generell «misdannet». Parsingen gir en frisk kopi som leses én gang.
 */
export const PortVerdictSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), approval: ActivationApprovalSchema.extend({ approver_kind: z.string().max(64) }) }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(ACTIVATION_REJECTION_REASONS) }).strict()
]);
export type PortVerdict = z.infer<typeof PortVerdictSchema>;

/**
 * Sjekker en godkjenning mot det registeret VENTER. Hvert felt sammenlignes på nytt (en port som er feil eller kompromittert kan ikke smugle en godkjenning forbi). Rekkefølgen er fast: porten avviste -> `approval_rejected`;
 * ikke gyldig form -> `approval_malformed` (eller `approver_not_owner` når godkjenneren ikke er eier); feil tenant -> `tenant_mismatch`; annen skill, versjon, hash, måltilstand eller ref -> `approval_binding_mismatch`;
 * godkjenneren er ikke aktøren -> `approver_actor_mismatch`; levetid over taket -> `approval_malformed`; utstedt i fremtiden -> `approval_not_yet_valid`; utløpt -> `approval_expired`.
 * Engangsbruk (`approval_replayed`) avgjøres av databasen (`UNIQUE (tenant_id, approval_ref)`), ikke her.
 */
export function checkApproval(input: { verdict: ActivationVerdict | PortVerdict; expected: ActivationBinding; approvalRef: string; actorRef: string; now: Date }): ActivationApproval {
  const { verdict, expected, approvalRef, actorRef, now } = input;
  // `ok` må være den boolske `true` (en truthy streng som "false" er ikke en godkjenning), og portens egen årsak ekkoes aldri rått: kun ordet fra det lukkede ordforrådet (ellers `malformed`).
  if (verdict.ok !== true) throw new CapabilityRegistryError("approval_rejected", isActivationRejectionReason((verdict as { reason?: unknown }).reason) ? (verdict as { reason: string }).reason : "malformed");
  const parsed = ActivationApprovalSchema.safeParse(verdict.approval);
  if (!parsed.success) {
    // `approver_not_owner` kun når godkjenneren faktisk er oppgitt som noe annet enn eier; et manglende felt er en misdannet godkjenning.
    const given: unknown = typeof verdict.approval === "object" && verdict.approval !== null ? (verdict.approval as { approver_kind?: unknown }).approver_kind : undefined;
    const owner = given !== undefined && given !== "owner" && parsed.error.issues.some((i) => i.path[0] === "approver_kind");
    throw new CapabilityRegistryError(owner ? "approver_not_owner" : "approval_malformed", owner ? undefined : parsed.error.issues[0]?.path.map(String).join("."));
  }
  const approval = parsed.data;
  if (approval.binding.tenant_id !== expected.tenant_id) throw new CapabilityRegistryError("tenant_mismatch");
  for (const field of ["ev_capability_id", "version", "spec_hash", "target_state"] as const) {
    if (approval.binding[field] !== expected[field]) throw new CapabilityRegistryError("approval_binding_mismatch", field);
  }
  if (approval.approval_ref !== approvalRef) throw new CapabilityRegistryError("approval_binding_mismatch", "approval_ref");
  if (approval.approver_ref !== actorRef) throw new CapabilityRegistryError("approver_actor_mismatch");
  const issued = Date.parse(approval.issued_at);
  const expires = Date.parse(approval.expires_at);
  if (!(expires > issued) || expires - issued > CAPABILITY_APPROVAL_MAX_TTL_MS) throw new CapabilityRegistryError("approval_malformed", "ttl");
  if (issued > now.getTime() + CAPABILITY_APPROVAL_MAX_CLOCK_SKEW_MS) throw new CapabilityRegistryError("approval_not_yet_valid");
  if (expires <= now.getTime()) throw new CapabilityRegistryError("approval_expired");
  return approval;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Policy-referanser til hendelsen (kun refs: aldri innhold)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Referansene som forteller HVA som autoriserte overgangen (`CapabilityStateChanged.policy_refs`): godkjenning, eval-suite, sandkasse-kjøring, canary eller avviklingsgrunn. */
export function policyRefsFor(evidence: Evidence, approvalRef: string | null): string[] {
  const refs: string[] = [];
  if (approvalRef !== null) refs.push(`approval:${approvalRef}`);
  switch (evidence.kind) {
    case "sandbox_run": refs.push(`sandbox:${evidence.run_ref}`); break;
    case "eval_result": refs.push(`eval:${evidence.suite_id}`); break;
    case "canary": refs.push(`canary:${evidence.canary_ref}`); break;
    case "deprecation": refs.push(`reason:${evidence.reason_code}`); break;
    case "baseline": refs.push(`baseline:${evidence.catalog_ref}`); break;
    case "registration": refs.push(`source:${evidence.source_ref}`); break;
    case "owner_approval": break;
  }
  return refs;
}
