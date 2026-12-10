import {
  AUTHORITY_AUDIT_TYPES,
  approvalContractVersion,
  approvalV2StoredReason,
  assessCrossEntity,
  authorityAuditPayload,
  authorityResolveStoredReason,
  clientSafeAuthorityReason,
  isSafetySwitchAction,
  type ApprovalV2DenialCode,
  type AuthorityAuditType,
  type AuthorityPolicy,
  type AuthorityReason,
  type AuthoritySignal,
  type AuthoritySignalKind,
  type AuthoritySignalSink,
  type AuthorityV2Mode,
  type DeviceTrustPolicy,
  type IdentityContext,
  type JsonValue,
  type ToolCall
} from "@jarvis/contracts";
import type { AuthorityConfig, AuthorityMode } from "../authority.ts";
import type { AuthorizationRequest } from "../policy-gateway.ts";
import type { ApprovalConsumerV2, ApproverRegistryV2, AuthorityAuditEntry, AuthorityAuditWriter, AuthorityFacts, AuthorityFactsSource, SecondDeviceEvidenceVerifier } from "./ports.ts";
import { RepeatDetector } from "./repeat-detector.ts";
import { resolveAuthority, type AuthorityDecision, type ApprovalShape } from "./resolver.ts";
import { verifyApprovalV2, type ApprovalV2Check, type ApprovalV2Verified } from "./verifier.ts";

/**
 * WP-MC7 (HF3 MC-7, D-497) K6/K10/K11: INNGANGEN Policy Gateway bruker for authority v2 (`observe`/`enforce`; `off` = ingen gate konstrueres, og `PolicyGateway` kjører nøyaktig som main). Gaten henter faktaene (policy, forespørrerens roller),
 * kjører resolveren, og i `observe` KUN reviderer den («ville nektet»/«ville krevd godkjenning»; aldri en atferdsendring), mens den i `enforce` gir en avgjørelse: DENY (en lukket kode), «bruk v2-godkjenningsstien», eller «fortsett som før»
 * (med et klasse C-tillegg når policyen ga rollen det). Gaten kaster ALDRI ut av `evaluate`: en feil i faktakilden er DENY i `enforce` og en observasjon i `observe`. Revisjon og signaler er best-effort og kan aldri endre en avgjørelse.
 */

export interface ApprovalV2Context {
  readonly decision: AuthorityDecision;
  readonly policy: AuthorityPolicy;
  readonly policy_version: number;
  /** Årsaken til at godkjenning kreves (`pc1_cross_entity`, `policy_approval_only`, `policy_requires_contract_v2`) eller `null` når en framlagt v2-godkjenning bare skal verifiseres. */
  readonly require_reason: AuthorityReason | null;
}

export type AuthorityV2Verdict =
  | { readonly kind: "continue"; readonly grants_class_c: boolean }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "approval_v2"; readonly context: ApprovalV2Context };

export interface AuthorityV2GateOptions {
  /** `off` finnes ikke her: AV betyr at ingen gate konstrueres. */
  readonly mode: Exclude<AuthorityV2Mode, "off">;
  /** Eier-konfigurasjonen (samme objekt som `PolicyGateway.authority`). Uten den er ALLE tenants «other» (strengest). */
  readonly authority: AuthorityConfig | undefined;
  readonly facts: AuthorityFactsSource;
  readonly registry: ApproverRegistryV2;
  readonly consumer: ApprovalConsumerV2;
  readonly audit?: AuthorityAuditWriter | undefined;
  readonly signals?: AuthoritySignalSink | undefined;
  readonly secondDevice?: SecondDeviceEvidenceVerifier | undefined;
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
  /** «Gjentatte avslag»-signalet: høyst `threshold` treff pr `window_ms` pr (tenant, enhet/person) før `class_d_denials_repeated`. Standard 5 pr 10 minutter. */
  readonly repeat?: { readonly threshold: number; readonly window_ms: number } | undefined;
  readonly clock?: (() => Date) | undefined;
}

function approvalShapeOf(approval: unknown): ApprovalShape {
  if (approval === undefined) return "none";
  return approvalContractVersion(approval) === 2 ? "v2" : "v1";
}

export class AuthorityV2Gate {
  readonly mode: Exclude<AuthorityV2Mode, "off">;
  /** Tellere (kun lesing): feil i revisjon/signal og faktakilde. Ingen av dem har endret en avgjørelse. */
  private auditFailures = 0;
  private signalFailures = 0;
  private factFailures = 0;
  private readonly repeat: RepeatDetector;
  private readonly lastVersion = new Map<string, number>();
  private readonly clock: () => Date;

  constructor(private readonly options: AuthorityV2GateOptions) {
    this.mode = options.mode;
    this.clock = options.clock ?? (() => new Date());
    this.repeat = new RepeatDetector({ threshold: options.repeat?.threshold ?? 5, window_ms: options.repeat?.window_ms ?? 10 * 60_000 });
  }

  stats(): { audit_failures: number; signal_failures: number; fact_failures: number } {
    return { audit_failures: this.auditFailures, signal_failures: this.signalFailures, fact_failures: this.factFailures };
  }

  /** Forespørrer-siden (resolveren). Kaster aldri. */
  async evaluate(input: { request: AuthorizationRequest; identity: IdentityContext; toolCall: ToolCall; legacyMode: AuthorityMode }): Promise<AuthorityV2Verdict> {
    const { request, identity, toolCall } = input;
    const enforce = this.mode === "enforce";
    const cls = toolCall.capability_class;
    const config = this.options.authority;
    const tenantControl = config !== undefined && config.owner_tenants.includes(identity.tenant_id) ? "owner_sovereign" : "other";
    const shape = approvalShapeOf(request.approval);
    // B-M2: en sikkerhetsbryter (kill switch, selvgjenoppretting) nektes aldri av en policyfeil; legacy-regelverket avgjør. Klasse A har ingen klasseregler å hoppe over.
    const safety = cls !== "A" && isSafetySwitchAction(toolCall.tool_id, toolCall.action);

    // Fakta leses kun når de trengs: klasse A leser aldri policyen, med mindre en kryss-enhet-handling (PC-1) er i spill (da MÅ policyversjonen være den ekte).
    let facts: AuthorityFacts = { policy: null, policy_unreadable: false, requester_roles: [] };
    const preAssessment = assessCrossEntity({ tool_id: toolCall.tool_id, action: toolCall.action, parameters: toolCall.parameters, identity_tenant_id: identity.tenant_id });
    if (cls !== "A" || preAssessment.kind !== "none") {
      try {
        facts = await this.options.facts.load(identity.tenant_id, identity.person_id);
      } catch {
        this.factFailures += 1;
        // Fail closed: faktakilden kunne ikke leses. `enforce` nekter (unntatt en sikkerhetsbryter UTEN PC-1-relevant målnøkkel); `observe` observerer og lar dagens beslutning gjelde, og en sikkerhetsbryter uten målnøkkel i `enforce` gjør det samme (kun en observasjon: v2 kunne ikke vurdere
        // den, v1 avgjør). Fiks-runde 2 (dB-L1): en bryter MED en målnøkkel (`preAssessment.kind !== "none"`: en fremmed, ugyldig eller tvetydig mål-tenant) krever PC-1, som trenger policyens utvidelser og versjon; uten fakta nektes den lukket.
        if (enforce && (!safety || preAssessment.kind !== "none")) {
          await this.record(AUTHORITY_AUDIT_TYPES.denied, "DENY", request, identity, toolCall, authorityResolveStoredReason("policy_unreadable"), { stage: "resolve", policy_version: null, contract: shape, pc1: false, reasons: ["policy_unreadable"] });
          return { kind: "deny", reason: authorityResolveStoredReason("policy_unreadable") };
        }
        await this.record(AUTHORITY_AUDIT_TYPES.would_deny, "ALLOW", request, identity, toolCall, authorityResolveStoredReason("policy_unreadable"), { stage: "resolve", policy_version: null, contract: shape, pc1: false, reasons: ["policy_unreadable"] });
        return { kind: "continue", grants_class_c: false };
      }
    }

    const decision = resolveAuthority({
      tenant_id: identity.tenant_id,
      tenant_control: tenantControl,
      sovereign: input.legacyMode === "SOVEREIGN",
      delegated: identity.delegation_id !== undefined,
      auth_strength: identity.auth_strength,
      capability_class: cls,
      tool_id: toolCall.tool_id,
      action: toolCall.action,
      parameters: toolCall.parameters,
      requester_roles: facts.requester_roles,
      policy: facts.policy,
      policy_unreadable: facts.policy_unreadable,
      approval_shape: shape
    });
    if (decision.pc1) await this.signal("pc1_hit", identity, "pc1_cross_entity");
    if (facts.policy !== null) await this.noteVersion(identity, facts.policy.version);
    const common = { stage: "resolve" as const, policy_version: decision.policy_version, contract: shape, pc1: decision.pc1, reasons: decision.reasons as readonly string[] };
    // B-M2: en sikkerhetsbryter med en uleselig policyrad slipper gjennom (resolveren nekter den ikke), men revisjonen viser at v2 ikke kunne vurdere den (`authority.would_deny`, decision ALLOW).
    if (enforce && safety && facts.policy_unreadable) {
      await this.record(AUTHORITY_AUDIT_TYPES.would_deny, "ALLOW", request, identity, toolCall, authorityResolveStoredReason("policy_unreadable"), { stage: "resolve", policy_version: null, contract: shape, pc1: decision.pc1, reasons: ["policy_unreadable"] });
    }

    if (!enforce) {
      // OBSERVE: aldri en atferdsendring. Kun «ville nektet» og «ville krevd godkjenning» (ikke når en v2-godkjenning allerede er framlagt).
      if (decision.decision === "deny") await this.record(AUTHORITY_AUDIT_TYPES.would_deny, "ALLOW", request, identity, toolCall, authorityResolveStoredReason(decision.reasons[0] ?? "invalid_input"), common);
      else if (decision.decision === "require_approval_v2" && shape !== "v2") await this.record(AUTHORITY_AUDIT_TYPES.would_require_approval, "ALLOW", request, identity, toolCall, authorityResolveStoredReason(decision.reasons[0] ?? "pc1_cross_entity"), common);
      return { kind: "continue", grants_class_c: false };
    }

    if (decision.decision === "deny") {
      const reason = authorityResolveStoredReason(decision.reasons[0] ?? "invalid_input");
      await this.record(AUTHORITY_AUDIT_TYPES.denied, "DENY", request, identity, toolCall, reason, common);
      if (cls === "D" || decision.pc1) await this.denial(identity, decision.reasons[0] ?? "invalid_input");
      return { kind: "deny", reason };
    }
    if ((decision.decision === "require_approval_v2" || (shape === "v2" && cls === "D")) && decision.policy !== null && decision.policy_version !== null) {
      return {
        kind: "approval_v2",
        context: { decision, policy: decision.policy, policy_version: decision.policy_version, require_reason: decision.decision === "require_approval_v2" ? (decision.reasons[0] ?? null) : null }
      };
    }
    return { kind: "continue", grants_class_c: decision.grants_class_c };
  }

  /**
   * Forespørselen krever en v2-godkjenning, men ingen fulgte med: DENY med kravet som årsak. Dette er det NORMALE første steget i godkjenningsflyten (klienten får «godkjenning kreves», henter en godkjenning og prøver igjen), så det er KUN revisjon
   * (`authority.denied`, trinn `resolve`, kontrakt `none`): ingen «mistenkelig»-hendelse og ingen teller mot «gjentatte avslag». Kaster aldri; returnerer den lagrede årsaken.
   */
  async approvalRequired(request: AuthorizationRequest, identity: IdentityContext, toolCall: ToolCall, context: ApprovalV2Context): Promise<string> {
    const reason = authorityResolveStoredReason(context.require_reason ?? "policy_approval_only");
    await this.record(AUTHORITY_AUDIT_TYPES.denied, "DENY", request, identity, toolCall, reason, {
      stage: "resolve", policy_version: context.policy_version, contract: "none", pc1: context.decision.pc1, reasons: context.decision.reasons as readonly string[]
    });
    return reason;
  }

  /** Verifiserer en framlagt v2-godkjenning (steg 1-9). Kaster aldri: en feil i en port er DENY (`unknown_device`-klassen er aldri «ok»). Reviderer og signalerer avslaget. */
  async verifyApproval(request: AuthorizationRequest, identity: IdentityContext, toolCall: ToolCall, context: ApprovalV2Context): Promise<ApprovalV2Check> {
    let check: ApprovalV2Check;
    try {
      check = await verifyApprovalV2(
        request.approval,
        {
          tool_id: toolCall.tool_id,
          action: toolCall.action,
          parameters: toolCall.parameters as Readonly<Record<string, JsonValue>>,
          tenant_id: identity.tenant_id,
          person_id: identity.person_id,
          ...(request.digestExcludeParameters !== undefined ? { exclude_parameters: request.digestExcludeParameters } : {}),
          policy: context.policy,
          policy_version: context.policy_version,
          binding: context.decision.binding,
          pc1: context.decision.pc1
        },
        { registry: this.options.registry, secondDevice: this.options.secondDevice, trustPolicy: this.options.trustPolicy },
        this.clock()
      );
    } catch {
      // En port som kaster (databasefeil) er fail closed: uten fakta finnes ingen gyldig godkjenner.
      this.factFailures += 1;
      check = { valid: false, code: "unknown_device" };
    }
    if (!check.valid) await this.approvalDenied(request, identity, toolCall, context, "approval", check.code);
    return check;
  }

  /** Engangsforbruket (TOCTOU-sjekken er en del av porten). Kaster aldri: en feil er `nonce_store_error`. */
  async consumeApproval(
    verified: ApprovalV2Verified,
    request: AuthorizationRequest,
    identity: IdentityContext,
    toolCall: ToolCall,
    context: ApprovalV2Context
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: ApprovalV2DenialCode }> {
    let result: Awaited<ReturnType<ApprovalConsumerV2["consume"]>>;
    try {
      result = await this.options.consumer.consume({ approval: verified.approval, tenant_id: identity.tenant_id, approver_epoch: verified.approver_epoch, approver_key_fingerprint: verified.approver_key_fingerprint });
    } catch {
      result = { ok: false, code: "nonce_store_error" };
    }
    if (!result.ok) await this.approvalDenied(request, identity, toolCall, context, "consume", result.code);
    return result;
  }

  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Revisjon og signaler (best-effort)
  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private async approvalDenied(request: AuthorizationRequest, identity: IdentityContext, toolCall: ToolCall, context: ApprovalV2Context, stage: "approval" | "consume", code: ApprovalV2DenialCode): Promise<void> {
    const payload = { stage, policy_version: context.policy_version, contract: "v2" as const, pc1: context.decision.pc1, reasons: [code] };
    await this.record(AUTHORITY_AUDIT_TYPES.denied, "DENY", request, identity, toolCall, approvalV2StoredReason(code), payload);
    await this.denial(identity, code);
    if (code === "policy_version_mismatch" || code === "policy_version_changed") await this.signal("policy_version_changed", identity, code);
  }

  private async denial(identity: IdentityContext, code: string): Promise<void> {
    if (code === "nonce_already_used") await this.signal("approval_replay", identity, code);
    else await this.signal("approval_denied", identity, code);
    const count = this.repeat.hit(`${identity.tenant_id}|${identity.device_id}|${identity.person_id}`, this.clock().getTime());
    if (count !== null) await this.signal("class_d_denials_repeated", identity, "class_d_denials_repeated", count);
  }

  /** Policy-versjonsbytte (signalgrunnlag): versjonen for en tenant er en ANNEN enn forrige gang gaten så den. Kun i prosessens minne (høyst 4096 tenants, eldste byttes ut). */
  private async noteVersion(identity: IdentityContext, version: number): Promise<void> {
    const previous = this.lastVersion.get(identity.tenant_id);
    this.lastVersion.delete(identity.tenant_id);
    this.lastVersion.set(identity.tenant_id, version);
    while (this.lastVersion.size > 4_096) {
      const oldest = this.lastVersion.keys().next().value;
      if (oldest === undefined) break;
      this.lastVersion.delete(oldest);
    }
    if (previous !== undefined && previous !== version) await this.signal("policy_version_changed", identity, "policy_version_changed");
  }

  private async signal(kind: AuthoritySignalKind, identity: IdentityContext, code: string, count?: number): Promise<void> {
    const sink = this.options.signals;
    if (sink === undefined) return;
    const signal: AuthoritySignal = {
      kind, tenant_id: identity.tenant_id, at_ms: this.clock().getTime(), code: /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown",
      person_id: identity.person_id, device_id: identity.device_id, ...(count !== undefined ? { count } : {})
    };
    try {
      await sink.emit(signal);
    } catch {
      this.signalFailures += 1;
    }
  }

  private async record(
    type: AuthorityAuditType,
    decision: "ALLOW" | "DENY",
    request: AuthorizationRequest,
    identity: IdentityContext,
    toolCall: ToolCall,
    reason: string,
    payload: { stage: "resolve" | "approval" | "consume"; policy_version: number | null; contract: ApprovalShape; pc1: boolean; reasons: readonly string[] }
  ): Promise<void> {
    const writer = this.options.audit;
    if (writer === undefined) return;
    const entry: AuthorityAuditEntry = {
      type, decision, reason, tenant_id: identity.tenant_id, person_id: identity.person_id, session_id: identity.session_id, device_id: identity.device_id,
      tool_id: toolCall.tool_id, action: toolCall.action, capability_class: toolCall.capability_class,
      payload: authorityAuditPayload({ mode: this.mode, stage: payload.stage, cls: toolCall.capability_class, policy_version: payload.policy_version, contract: payload.contract, pc1: payload.pc1, reasons: payload.reasons }),
      ...(request.correlation?.task_id !== undefined ? { task_id: request.correlation.task_id } : {}),
      ...(request.correlation?.trace_id !== undefined ? { trace_id: request.correlation.trace_id } : {})
    };
    try {
      await writer.write(entry);
    } catch {
      this.auditFailures += 1;
    }
  }
}

/** Klientsikker årsak for en lagret avgjørelsesårsak (`authority_v2_<kode>` eller `class_d_v2_<kode>`): for flater som viser avslaget utenfor revisjonen. Ukjent = strengest. */
export function clientSafeStoredReason(stored: string): ReturnType<typeof clientSafeAuthorityReason> {
  const code = stored.replace(/^(?:authority_v2_|class_d_v2_)/, "");
  return clientSafeAuthorityReason(code);
}
