import {
  IMPLICIT_POLICY_VERSION,
  OWNER_DEFAULT_POLICY,
  approvalBindingRule,
  assessCrossEntity,
  authorityBearingRoles,
  isSafetySwitchAction,
  isSafetyTighteningAction,
  type ApprovalBinding,
  type AuthorityDecisionKind,
  type AuthorityPolicy,
  type AuthorityPolicyRecord,
  type AuthorityReason,
  type JsonValue,
  type MembershipLimits,
  type OrgRole
} from "@jarvis/contracts";

/**
 * WP-MC7 (HF3 MC-7, D-497) K4: AuthorityResolver - REN, deterministisk (ingen I/O, ingen klokke, ingen LLM). Gitt det de betrodde kodeveiene vet (tenant, hvem, rolle, handlingsklasse, verktøy/handling, parametere, autentiseringsstyrke,
 * delegasjon, policyen) gir den `{ decision: allow | require_approval_v2 | deny, reasons[], policy_version }`. Se docs/runbooks/WPMC7_AUTHORITY_V2.md.
 *
 * v2 er et OVERLEGG på dagens beslutning (SOVEREIGN/SCOPED, mandater, v1-godkjenning): `allow` betyr «v2 har ingen innvending» (dagens beslutning gjelder), `deny` nekter, `require_approval_v2` krever en signert v2-godkjenning. Unntaket
 * som UTVIDER: en policy kan eksplisitt gi en rolle klasse C-autoritet (`grants_class_c`). Fail closed: ukjent klasse/styrke, en uleselig policy og en ekstern tenant uten policy gir DENY; en delegat arver aldri eierautoritet (roller teller ikke).
 * Rekkefølgen av årsakene er FAST: policy -> kryss-enhet (PC-1) -> kun-lese -> klasse -> rolle -> styrke -> nedgradering -> binding.
 *
 * SIKKERHETSBRYTERE (fiks-runde 1, B-M2; fiks-runde 2 utvidet; `isSafetySwitchAction`: kill-switch-handlingene, selvgjenopprettingen, de direkte infra-bremsene og containment-familien): klassereglene (`class_denied_by_policy`, `role_not_permitted`, `policy_approval_only`, kontraktskravet og
 * klasse C-rollegrant) og policyfeilene (`policy_unreadable`, `no_policy_external_tenant`) hoppes over, så v2 aldri er STRENGERE enn v1 for en bryter (D-41; oppførselen er da identisk med v1/`off`). PC-1, `invalid_input` og kun-lese-rollen gjelder som før. Policyens styrkekrav
 * (`min_auth_strength`) gjelder for frigjøring og gjenoppretting, men IKKE for stramming (`isSafetyTighteningAction`: repoets bremseprinsipp, en bremse må virke selv med redusert autentisering; fiks-runde 2, dB-L3 b).
 */

export type TenantControl = "owner_sovereign" | "other";
export type ApprovalShape = "none" | "v1" | "v2";

export interface AuthorityResolveInput {
  readonly tenant_id: string;
  /** `owner_sovereign` = tenanten står i konfigurasjonens `owner_tenants`; `other` = alle andre (ekstern/ikke eierstyrt). Avgjort av koden, aldri av klienten. */
  readonly tenant_control: TenantControl;
  /** SAMME avgjørelse som `resolveAuthorityMode(...) === "SOVEREIGN"` (konfigurert eier, i owner_tenants, ikke delegert). */
  readonly sovereign: boolean;
  /** Identiteten handler på vegne av en person (`delegation_id` satt): arver aldri eierautoritet, og roller gir ingen rett. */
  readonly delegated: boolean;
  readonly auth_strength: unknown;
  readonly capability_class: unknown;
  readonly tool_id: string;
  readonly action: string;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  /** Forespørrerens EFFEKTIVE typede roller fra et brukbart medlemskap (tom liste når medlemskapet mangler/ikke er brukbart). Ukjente verdier filtreres bort. */
  readonly requester_roles: readonly string[];
  /** Gjeldende policyrad (høyeste versjon), eller `null` = ingen rad. */
  readonly policy: AuthorityPolicyRecord | null;
  /** En rad FINNES men kan ikke leses (feil format/kontrollsum): fail closed for klasse B-D. */
  readonly policy_unreadable: boolean;
  /** Formen på godkjenningen som fulgte med (kun versjonen er avgjort her; gyldigheten avgjøres av verifikatoren). */
  readonly approval_shape: ApprovalShape;
}

export interface AuthorityDecision {
  readonly decision: AuthorityDecisionKind;
  /** Ordnet liste (fast rekkefølge). Aldri tom. `allow`: én av `legacy_default`/`policy_role_grant`. */
  readonly reasons: readonly AuthorityReason[];
  /** Versjonen policyen som ble brukt har (0 = den implisitte kode-standarden for en eier-tenant uten rad). `null` = ingen policy var i spill (ekstern tenant uten rad og klasse A, uleselig policy, eller avslått før policy). */
  readonly policy_version: number | null;
  /** Policyen vurderingen ble gjort mot (samme øyeblikksbilde som godkjenningen verifiseres mot). `null` når `policy_version` er `null`. */
  readonly policy: AuthorityPolicy | null;
  /** `true` kun når en policy ga forespørrerens rolle klasse C-autoritet (`classes.C.authority = roles`): kalleren dropper mandatkravet. Gjelder `allow` OG `require_approval_v2` (en PC-1-handling i klasse C: godkjenningen er et ekstra krav, og klassereglene avgjør deretter), aldri `deny`. */
  readonly grants_class_c: boolean;
  /** PC-1: handlingen krysser en juridisk enhet. */
  readonly pc1: boolean;
  /** Mål-tenanten for en kryss-enhet-handling (ellers `null`). */
  readonly cross_entity_target: string | null;
  /** Forventet beløp/valuta/mål utledet av parametrene når en godkjenning er i spill (ellers `null`). Aldri fra klienten. */
  readonly binding: ApprovalBinding | null;
  /** Handlingen har en pengebinding (spend) eller er kryss-enhet: en godkjenning MÅ da bære bindingen. */
  readonly binding_required: boolean;
}

const STRENGTH_RANK: Readonly<Record<string, number>> = Object.freeze({ passive: 0, active: 1, signed: 2 });
const CLASSES: readonly string[] = ["A", "B", "C", "D"];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function strengthRank(value: unknown): number | undefined {
  return typeof value === "string" && Object.hasOwn(STRENGTH_RANK, value) ? STRENGTH_RANK[value] : undefined;
}

function outcome(decision: AuthorityDecisionKind, reasons: readonly AuthorityReason[], extra: Partial<Omit<AuthorityDecision, "decision" | "reasons">> = {}): AuthorityDecision {
  return {
    decision,
    reasons,
    policy_version: extra.policy_version ?? null,
    policy: extra.policy ?? null,
    grants_class_c: extra.grants_class_c ?? false,
    pc1: extra.pc1 ?? false,
    cross_entity_target: extra.cross_entity_target ?? null,
    binding: extra.binding ?? null,
    binding_required: extra.binding_required ?? false
  };
}

function invalidInput(input: AuthorityResolveInput): boolean {
  if (typeof input !== "object" || input === null) return true;
  if (!isNonEmptyString(input.tenant_id) || !isNonEmptyString(input.tool_id) || !isNonEmptyString(input.action)) return true;
  if (typeof input.capability_class !== "string" || !CLASSES.includes(input.capability_class)) return true;
  if (strengthRank(input.auth_strength) === undefined) return true;
  if (input.tenant_control !== "owner_sovereign" && input.tenant_control !== "other") return true;
  if (typeof input.sovereign !== "boolean" || typeof input.delegated !== "boolean" || typeof input.policy_unreadable !== "boolean") return true;
  if (input.approval_shape !== "none" && input.approval_shape !== "v1" && input.approval_shape !== "v2") return true;
  if (!Array.isArray(input.requester_roles)) return true;
  if (typeof input.parameters !== "object" || input.parameters === null || Array.isArray(input.parameters)) return true;
  // En delegat kan aldri være suveren (samme regel som `resolveAuthorityMode`): en inkonsistent input er ugyldig, aldri en stille korreksjon.
  if (input.sovereign && (input.delegated || input.tenant_control !== "owner_sovereign")) return true;
  return false;
}

function holdsRole(roles: readonly OrgRole[], allowed: readonly OrgRole[]): boolean {
  return roles.some((role) => allowed.includes(role));
}

/** Forespørrer-siden: se filhodet. Kaster aldri (ugyldig input er `deny` med `invalid_input`). */
export function resolveAuthority(input: AuthorityResolveInput): AuthorityDecision {
  if (invalidInput(input)) return outcome("deny", ["invalid_input"]);
  const cls = input.capability_class as "A" | "B" | "C" | "D";
  const reasons: AuthorityReason[] = [];
  // B-M2: en sikkerhetsbryter (kode-eid liste i kontraktene) hoppes over klasseregler og policyfeil. Avgjort av (verktøy, handling) alene, aldri av klienten.
  const safety = isSafetySwitchAction(input.tool_id, input.action);
  // Fiks-runde 2 (dB-L3 b): aktivering/stramming av en bremse nektes aldri av policyens styrkekrav (frigjøring og gjenoppretting følger det). En strammende handling er alltid også en sikkerhetsbryter.
  const tightening = isSafetyTighteningAction(input.tool_id, input.action);

  // 1. Policyen som gjelder. Klasse A leser aldri policyen (lesing styres av RLS/rom/medlemskap), så en uleselig policy eller en manglende policy stopper den ikke. En sikkerhetsbryter stoppes heller ikke av en policyfeil (ingen policy = ingen klasseregler å anvende).
  let effective: AuthorityPolicy | null = null;
  let version: number | null = null;
  if (input.policy_unreadable && cls !== "A") {
    if (!safety) reasons.push("policy_unreadable");
  } else if (input.policy !== null) {
    effective = input.policy.policy;
    version = input.policy.version;
  } else if (input.tenant_control === "owner_sovereign") {
    effective = OWNER_DEFAULT_POLICY;
    version = IMPLICIT_POLICY_VERSION;
  } else if (cls !== "A") {
    if (!safety) reasons.push("no_policy_external_tenant");
  }

  // 2. PC-1: krysser handlingen en juridisk enhet? Gjelder ALLE klasser og ALLE identiteter (også suveren eier).
  const cross = assessCrossEntity({ tool_id: input.tool_id, action: input.action, parameters: input.parameters, identity_tenant_id: input.tenant_id, extra_actions: effective?.cross_entity.extra_actions ?? [] });
  let pc1 = false;
  let crossTarget: string | null = null;
  let crossBinding: ApprovalBinding | null = null;
  if (cross.kind === "deny") {
    reasons.push(cross.code);
  } else if (cross.kind === "cross_entity") {
    pc1 = true;
    crossTarget = cross.target_tenant_id;
    crossBinding = cross.binding;
  }

  // 3. Klasseregler (B-D) mot policyen.
  const requireApproval: AuthorityReason[] = [];
  let grantsC = false;
  let contractMin: 1 | 2 = 1;
  if (effective !== null) {
    // B-M2: kontraktskravet (v2 påkrevd) er en klasseregel og gjelder ikke en sikkerhetsbryter.
    contractMin = safety ? 1 : effective.approval.contract_min;
    if (cls !== "A") {
      const rule = effective.classes[cls];
      const bearing = authorityBearingRoles(input.requester_roles);
      // Kun-lese-rollen kan aldri utføre klasse B+ (gjelder også en handling på vegne av personen).
      const readOnlyOnly = input.requester_roles.includes("viewer_auditor") && bearing.length === 0;
      // En delegat arver aldri eierautoritet: roller gir ingen rett (policyens rolleregel er aldri oppfylt).
      const grantRoles = input.delegated ? [] : bearing;
      if (readOnlyOnly) reasons.push("viewer_auditor_read_only");
      if (safety) {
        // B-M2: ingen klasseregler for en sikkerhetsbryter (verken avslag, rollekrav, `approval_only` eller rollegrant): legacy-regelverket avgjør. Styrkekravet under gjelder fortsatt, unntatt for stramming (`tightening`).
      } else if (rule.authority === "deny") {
        reasons.push("class_denied_by_policy");
      } else if (cls !== "D") {
        const roleRule = effective.classes[cls as "B" | "C"];
        if (roleRule.authority === "roles") {
          if (holdsRole(grantRoles, roleRule.roles)) {
            if (cls === "C") grantsC = true;
          } else if (!readOnlyOnly) {
            reasons.push("role_not_permitted");
          }
        }
      } else if (effective.classes.D.authority === "approval_only") {
        requireApproval.push("policy_approval_only");
      }
      const have = strengthRank(input.auth_strength) as number;
      const need = strengthRank(rule.min_auth_strength) as number;
      if (have < need && !tightening) reasons.push("auth_strength_insufficient");
    }
  }

  // 4. Godkjenningskontrakten. PC-1 og `approval_only` krever alltid v2; en tenant som krever kontraktversjon 2 krever v2 for klasse D som i dag trenger en godkjenning (ikke-suveren).
  if (pc1) requireApproval.unshift("pc1_cross_entity");
  if (cls === "D" && effective !== null && contractMin === 2 && !input.sovereign && requireApproval.length === 0) requireApproval.push("policy_requires_contract_v2");
  // En godkjenning MÅ bindes til en policyversjon: krever handlingen en godkjenning (PC-1 på en klasse A-handling) uten at noen policy gjelder (ekstern tenant uten rad), kan ingen gyldig godkjenning finnes: DENY.
  if (requireApproval.length > 0 && effective === null && !reasons.includes("policy_unreadable") && !reasons.includes("no_policy_external_tenant")) reasons.push("no_policy_external_tenant");
  const v1Forbidden = requireApproval.length > 0 || (cls === "D" && contractMin === 2);
  if (input.approval_shape === "v1" && v1Forbidden && (cls === "D" || pc1)) reasons.push("approval_downgrade");

  // 5. Binding (beløp/valuta/mål) utledes av parametrene KUN når en godkjenning er i spill.
  const approvalInPlay = requireApproval.length > 0 || (input.approval_shape === "v2" && cls === "D");
  let binding: ApprovalBinding | null = null;
  let bindingRequired = false;
  if (pc1) {
    bindingRequired = true;
    binding = crossBinding;
  } else {
    const rule = approvalBindingRule(input.tool_id, input.action);
    if (rule !== undefined && rule.kind === "spend") {
      bindingRequired = true;
      if (approvalInPlay) {
        binding = rule.extract(input.parameters);
        if (binding === null) reasons.push("binding_unavailable");
      }
    }
  }

  const common = { policy_version: version, policy: effective, pc1, cross_entity_target: crossTarget, binding_required: bindingRequired, binding: approvalInPlay || pc1 ? binding : null };
  if (reasons.length > 0) return outcome("deny", reasons, { ...common, grants_class_c: false });
  // `grants_class_c` følger også med et krav om godkjenning (B-M3: PC-1 på en klasse C-handling er et EKSTRA krav; klasseregelen, inkludert policyens rollegrant, avgjør deretter). Aldri sant for deny.
  if (requireApproval.length > 0) return outcome("require_approval_v2", requireApproval, { ...common, grants_class_c: grantsC });
  return outcome("allow", [grantsC ? "policy_role_grant" : "legacy_default"], { ...common, grants_class_c: grantsC });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Godkjenner-siden
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type ApproverDenialCode = "approver_role_not_permitted" | "approver_limit_missing" | "approver_limit_currency_mismatch" | "approver_limit_exceeded";

export interface ApproverAuthorityInput {
  /** Policyen godkjenningen vurderes mot (SAMME øyeblikksbilde som resolveren brukte). */
  readonly policy: AuthorityPolicy;
  /** Godkjennerens effektive typede roller fra et brukbart medlemskap. */
  readonly roles: readonly string[];
  /** Godkjennerens beløpsgrense (`null` = ingen grense satt). */
  readonly limits: MembershipLimits | null;
  /** FORVENTET binding utledet av parametrene (aldri fra godkjenningen). `null` = handlingen har ingen binding. */
  readonly binding: ApprovalBinding | null;
  /** PC-1: handlingen krysser en juridisk enhet. */
  readonly pc1: boolean;
}

export type ApproverAuthority =
  | { readonly ok: true; readonly distinct_device_required: boolean; readonly max_ttl_ms: number }
  | { readonly ok: false; readonly code: ApproverDenialCode };

/** Terskelreglene som gjelder beløpet: samme valuta og beløp >= terskelen. ALLE treffende regler må oppfylles. */
function matchingThresholds(policy: AuthorityPolicy, binding: ApprovalBinding | null): AuthorityPolicy["thresholds"] {
  if (binding === null || binding.amount === null || binding.currency === null) return [];
  const { amount, currency } = binding;
  return policy.thresholds.filter((threshold) => threshold.currency === currency && threshold.at_least_minor <= amount);
}

/**
 * WP-MC7b: kravene til godkjenningen utover rolle og grense: distinkt enhet og lengste levetid (policyskjemaet holder den innenfor det faste taket). ÉN kilde for verifikatoren (`resolveApprover`) og for det klienten får
 * (`approval_request`), så de aldri spriker.
 */
export function approvalRequirements(policy: AuthorityPolicy, binding: ApprovalBinding | null, pc1: boolean): { readonly distinct_device_required: boolean; readonly max_ttl_ms: number } {
  const distinctDevice =
    policy.approval.distinct_device_always || matchingThresholds(policy, binding).some((threshold) => threshold.require_distinct_device) || (pc1 && policy.cross_entity.require_distinct_device);
  return { distinct_device_required: distinctDevice, max_ttl_ms: policy.approval.max_ttl_ms };
}

/**
 * Godkjenner-siden av resolveren (rolle og grense, verifikasjonsrekkefølge trinn «rolle/grense»): godkjennerens roller MÅ gi myndighet i policyen (kun-lese-rollen og roller utenfor policyens liste gir aldri), og ÉN av rollene
 * MÅ oppfylle ALLE treffende terskelregler; beløpet MÅ være innenfor godkjennerens grense (valutaen lik; uten satt grense kun hvis policyen ikke krever en). Beløpet kommer fra den FORVENTEDE bindingen (parametrene), ikke fra godkjenningen.
 */
export function resolveApprover(input: ApproverAuthorityInput): ApproverAuthority {
  const bearing = authorityBearingRoles(input.roles);
  const thresholds = matchingThresholds(input.policy, input.binding);
  const roleOk = bearing.some((role) => input.policy.approval.approver_roles.includes(role) && thresholds.every((threshold) => threshold.approver_roles.includes(role)));
  if (!roleOk) return { ok: false, code: "approver_role_not_permitted" };

  const binding = input.binding;
  if (binding !== null && binding.amount !== null && binding.currency !== null) {
    const limits = input.limits;
    const limitMinor = limits?.approval_limit_minor;
    const limitCurrency = limits?.approval_currency;
    if (limitMinor === undefined || limitCurrency === undefined) {
      if (input.policy.approval.require_limit_for_amount) return { ok: false, code: "approver_limit_missing" };
    } else {
      if (limitCurrency !== binding.currency) return { ok: false, code: "approver_limit_currency_mismatch" };
      if (binding.amount > limitMinor) return { ok: false, code: "approver_limit_exceeded" };
    }
  }

  return { ok: true, ...approvalRequirements(input.policy, input.binding, input.pc1) };
}
