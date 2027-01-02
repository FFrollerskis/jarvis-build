import { randomUUID } from "node:crypto";
import {
  APPROVAL_V2_CONTRACT_VERSION,
  APPROVAL_V2_REASON_PREFIX,
  AUTHORITY_RESOLVE_REASON_PREFIX,
  IdentityContextSchema,
  ToolCallSchema,
  approvalV2StoredReason,
  hashApprovalParameters,
  requestDigest,
  type ApprovalRequestV2,
  type IdentityContext,
  type JsonValue,
  type ToolCall
} from "@jarvis/contracts";
import { verifyApproval } from "./approval-verifier.ts";
import { resolveAuthorityMode, type AuthorityConfig, type AuthorityMode, type OwnerControls } from "./authority.ts";
import { clientSafeStoredReason, type ApprovalV2Context, type AuthorityV2Gate } from "./authority-v2/gate.ts";
import { approvalRequirements } from "./authority-v2/resolver.ts";
import type { DeviceRegistry } from "./device-registry.ts";
import type { InfraExecutionGate } from "./infra-execution-gate.ts";
import { KillSwitch } from "./kill-switch.ts";
import type { NonceStore } from "./nonce-store.ts";
import { isSelfRecoveryAction } from "./owner-control-store.ts";

export type Decision = "ALLOW" | "DENY";

export interface AuthorizationResult {
  decision: Decision;
  /**
   * Maskinlesbar årsak - logges alltid til audit (journalen har den FULLE koden). Et avslag fra authority v2 (`authority_v2_*`, `class_d_v2_*`) leveres UTAD som en av de fem grove, klientsikre kodene (`AUTHORITY_CLIENT_REASONS`; fiks-runde 1, B-M1): den
   * fulle koden finnes kun i policy-journalen (`PolicyAuditEvent.reason`, slått opp med `decision_id`) og i `authority.*`-revisjonen. Alle andre årsaker er som før.
   */
  reason: string;
  /**
   * Remediering del 2 (JARVIS-051): satt KUN når kalleren ba om utsatt nonce-forbruk
   * (`deferNonceConsumption`) og en signert godkjenning ble verifisert. Kalleren MÅ
   * kalle den (og kreve `ok: true`) rett FØR den irreversible handlingen - etter at alle
   * andre porter (rate limit, frys, credential, preflight) har passert. En godkjenning
   * som feiler en ortogonal port brenner dermed ikke engangs-noncen.
   */
  commit?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * WP-K (D-471, JARVIS-054): ID-en til DENNE avgjørelsen (stemmer med `PolicyAuditEvent.decision_id`). Kalleren (Tool Gateway) skriver den inn i revisjonsraden handlingen førte til,
   * slik at «hvilken policy-avgjørelse tillot/stoppet dette» kan slås opp i begge retninger. Utelatt av eldre/falske policy-implementasjoner (valgfri).
   */
  decision_id?: string;
  /**
   * WP-K: settes (på dette objektet) når `commit()` AVVISER - nonce-forbruket som feiler er en NY avgjørelse (DENY) i journalen, og revisjonsraden refererer til den, ikke til den foreløpige ALLOW-en.
   * `commit()` sitt returformat er bevisst uendret.
   */
  commit_decision_id?: string;
  /**
   * WP-MC7b: satt KUN når avslaget er at en v2-godkjenning mangler (`enforce`): det kalleren skal få signert. Kalleren gir den videre kun til den innloggede forespørreren.
   */
  approval_request?: ApprovalRequestV2;
}

export interface AuthorizationRequest {
  identity: IdentityContext;
  toolCall: ToolCall;
  /** Kreves for klasse D. Ignoreres ikke for andre klasser hvis oppgitt, men er ikke påkrevd. */
  approval?: unknown;
  /** Utsett forbruk av godkjenningens nonce til kalleren kaller `commit()` (se `AuthorizationResult.commit`). */
  deferNonceConsumption?: boolean;
  /**
   * WP-K (D-471, JARVIS-054): oppgave-/spor-ID fra kalleren (jobb, planlagt kjøring, samtaletur). Følger avgjørelsen inn i `PolicyAuditEvent`, så et kall kan rekonstrueres på tvers av policy-
   * journal og revisjonsrader. Aldri en identitet: dette er korrelasjon, ikke autoritet - ingen avgjørelse leser feltene.
   */
  correlation?: { task_id?: string; trace_id?: string };
  /**
   * WP-MC7 (Authority v2, kun `observe`/`enforce`): verktøydefinisjonens per-definisjon-utelatte toppnivåfelt i `request_digest` (`ToolDefinition.digest_exclude_parameters`), så en godkjenning v2 bindes til SAMME digest som verktøy-ledgeren (T1).
   * Ignoreres uten authority v2. Aldri en identitet eller en autorisasjon: kun et grunnlag for digesten.
   */
  digestExcludeParameters?: readonly string[];
}

/** Audit-hendelse fra Policy Gateway. Append-only sink; ekstern lagring fra fase 2. */
export interface PolicyAuditEvent {
  at: string;
  /** WP-K (D-471, JARVIS-054): unik ID per avgjørelse (UUID) - nøkkelen revisjonsraden og policy-journalen deler. */
  decision_id: string;
  /** WP-K: korrelasjon fra kalleren (valgfri; se `AuthorizationRequest.correlation`). */
  task_id?: string;
  trace_id?: string;
  decision: Decision;
  reason: string;
  person_id: string;
  tenant_id: string;
  session_id: string;
  tool_id: string;
  action: string;
  capability_class: string;
}

export interface PolicyGatewayOptions {
  devices: DeviceRegistry;
  nonces: NonceStore;
  killSwitch: KillSwitch;
  /** Mandater for klasse C i fase 1: liste av "tool_id:action" som er eksplisitt tillatt. */
  mandates?: ReadonlySet<string>;
  /** v4.0: sovereign owner-modus. Uten config gjelder legacy-reglene uendret. */
  authority?: AuthorityConfig;
  /** v4.0: owner-kontroller (freeze/revoke) håndhevet i execution path. */
  controls?: OwnerControls;
  /**
   * D-104 (UA-5 Production Operations Control Plane v1): global infra-
   * eksekusjonsmodus (NORMAL/DEGRADED/PAUSED) - EN NY, SNEVRERE bryter enn
   * `killSwitch` (som forblir strengest/uendret, blokkerer ALT). Gjelder
   * KUN `toolCall.tool_id`-er i `infraToolIds` - alle andre verktøy er
   * 100% uendret av denne gaten. Uten begge feltene satt er oppførselen
   * BYTE-IDENTISK fra før D-104.
   */
  infraGate?: InfraExecutionGate;
  infraToolIds?: ReadonlySet<string>;
  /**
   * Varig revisjons-sink for hver avgjørelse. WP-K (D-471, JARVIS-053): en sink kan IKKE endre en avgjørelse - kaster den (eller et returnert løfte avvises), telles feilen (`auditStats().sink_failures`) og
   * avgjørelsen returneres uendret; returnerer den `false` (full kø = mottrykk) telles det som `sink_rejected`. Returtypen er bevisst `unknown` (som før: `void`-kompatible sinker som `events.push` er
   * fortsatt gyldige); kun `false` og et løfte tolkes. Se `PgPolicyAuditSink` (`@jarvis/core`) for den DB-baserte implementasjonen.
   */
  auditSink?: (event: PolicyAuditEvent) => unknown;
  /** WP-K: ID-fabrikk for avgjørelser (standard `crypto.randomUUID`). Kun for deterministiske tester. */
  newDecisionId?: () => string;
  /**
   * D-393 (JARVIS-053): øvre grense for den innebygde minne-journalen (`auditLog`) når INGEN `auditSink` er koblet til. Journalen var en
   * ubegrenset array i begge prosessene og vokste for hver eneste avgjørelse. Eldste hendelser forkastes først (ringbuffer); `auditDropped` teller dem.
   * Produksjon skal koble en varig `auditSink` - den innebygde journalen er kun for tester/nød og har aldri vært autoritativ.
   */
  maxInMemoryAudit?: number;
  clock?: () => Date;
  /**
   * WP-MC7 (HF3 MC-7, flagget `JARVIS_MC_AUTHORITY_V2`): authority v2-gaten (`observe`/`enforce`). UTEN den (flagget AV) kjører `authorize()` NØYAKTIG som før (ingen databaselesing, ingen ny kode i veien). `observe` reviderer kun «ville nektet»/«ville
   * krevd godkjenning»; `enforce` håndhever (nekter, krever en signert v2-godkjenning, PC-1). `main.ts`/`worker-main.ts` gir `authorityV2Runtime.policy` (tom uten flagget).
   */
  authorityV2?: AuthorityV2Gate | undefined;
}

/**
 * Deterministisk Policy Gateway (SECURITY_MODEL §4) - fase 1-skjelett.
 * ALLE verktøykall skal gjennom authorize(); rask bane hopper over LLM,
 * aldri over policyen. Ingen LLM brukes i sikkerhetsavgjørelser.
 */
export class PolicyGateway {
  private readonly devices: DeviceRegistry;
  private readonly nonces: NonceStore;
  private readonly killSwitch: KillSwitch;
  private readonly mandates: ReadonlySet<string>;
  private readonly auditSink: (event: PolicyAuditEvent) => unknown;
  private readonly clock: () => Date;
  private readonly newDecisionId: () => string;
  readonly auditLog: PolicyAuditEvent[] = [];
  /** D-393: antall hendelser som er forkastet fra `auditLog` fordi grensen var nådd. */
  auditDropped = 0;
  /** WP-K (JARVIS-053): hendelser en tilkoblet sink avviste (mottrykk: `false`) - avgjørelsen ble likevel levert uendret. */
  private auditSinkRejected = 0;
  /** WP-K (JARVIS-053): ganger en tilkoblet sink kastet/avviste - avgjørelsen ble likevel levert uendret. */
  private auditSinkFailures = 0;
  private lastSinkFailure: { at: string; message: string } | null = null;
  private lastSinkFailureLogAt = 0;
  private readonly opts: PolicyGatewayOptions;
  private readonly hasExternalSink: boolean;

  constructor(options: PolicyGatewayOptions) {
    this.opts = options;
    this.devices = options.devices;
    this.nonces = options.nonces;
    this.killSwitch = options.killSwitch;
    this.mandates = options.mandates ?? new Set();
    this.clock = options.clock ?? (() => new Date());
    this.newDecisionId = options.newDecisionId ?? randomUUID;
    this.hasExternalSink = options.auditSink !== undefined;
    const maxInMemory = Math.max(1, options.maxInMemoryAudit ?? 5_000);
    this.auditSink = options.auditSink ?? ((event) => {
      this.auditLog.push(event);
      if (this.auditLog.length > maxInMemory) {
        const overflow = this.auditLog.length - maxInMemory;
        this.auditLog.splice(0, overflow);
        this.auditDropped += overflow;
      }
    });
  }

  async authorize(request: AuthorizationRequest): Promise<AuthorizationResult> {
    // Kontraktvalidering først: ugyldig input er alltid DENY, aldri unntak videre opp.
    const identity = IdentityContextSchema.safeParse(request.identity);
    if (!identity.success) {
      return this.finish(request, "DENY", "invalid_identity_context");
    }
    const toolCall = ToolCallSchema.safeParse(request.toolCall);
    if (!toolCall.success) {
      return this.finish(request, "DENY", "invalid_tool_call");
    }

    // K1 (Sovereign graduation, D-164), UTVIDET D-166 (arkitekt-review
    // PR #93, funn B1): kill switch-sjekken bruker NÅ den AUTORITATIVE,
    // LIVE `isActiveDurable()`-spørringen (aldri den rene synkrone
    // `isActive()`) - se `KillSwitch` sitt filhode for hvorfor. Unntaket
    // fra "kill switch blokkerer ALT" er BEGRENSET til den delte,
    // navngitte `OWNER_CONTROLS_SELF_RECOVERY_ACTIONS`-mengden
    // (`get_control_state`/`deactivate_kill_switch`/`restore_credential` -
    // se `owner-control-store.ts` for FULL begrunnelse, inkl. hvorfor
    // `restore_credential` MÅ være i SAMME mengde som brukes her OG i
    // `ToolGateway.execute()` sin tilbakekalt-credential-sjekk: uten det
    // kunne en SAMTIDIG aktiv kill switch + tilbakekalt delt credential_ref
    // blitt et deadlock ingen kanonisk vei kunne bryte). Unntaket fjerner
    // KUN denne ene, tidlige DENY-en - resten av `authorize()` (identitet/
    // kontrakt/sovereign-autoritet/klasse-D-godkjenning) gjelder UENDRET
    // for disse handlingene, så en forfalsket eller ikke-eier-identitet
    // kan FORTSATT ikke deaktivere kill switchen eller gjenopprette en
    // tilbakekalt credential.
    //
    // D-174 (B2): SAMME utvidelse som `ToolGateway.execute()` sin
    // tilbakekalt-credential-sjekk (se der for full begrunnelse) - den
    // YTRE `executive.*`-proxyen for disse navngitte handlingene må
    // IKKE selv bli avslått av kill-switch-aktiv-sjekken FØR den når det
    // nestede, allerede trygge `owner_controls.*`-kallet.
    // D-176 (RETTET, BLOKKER B5): `executive` sine handlingsnavn er IKKE
    // identiske med `owner_controls` sine for LESING (`get_control_surface_
    // status` vs. `get_control_state`), OG `get_control_surface_status`
    // komponerer i tillegg `situations.get_pause_state`/`finance.
    // get_kill_switch` - se `isSelfRecoveryAction()` i owner-control-store.ts
    // for den eksplisitte per-(tool_id,action)-mappingen som ERSTATTER den
    // tidligere (feilaktige) antakelsen om identiske navn/kun to tool_id-er.
    const isKillSwitchSelfRecovery = isSelfRecoveryAction(toolCall.data.tool_id, toolCall.data.action);
    if (!isKillSwitchSelfRecovery && (await this.killSwitch.isActiveDurable())) {
      return this.finish(request, "DENY", "kill_switch_active");
    }
    // `owner_controls`-verktøyet selv kan ALDRI fryses ut av sin egen
    // frys-mekanisme (samme selvgjenopprettings-prinsipp som over) - uten
    // dette unntaket kunne en frys av "owner_controls" gjort
    // `unfreeze_connector` permanent utilgjengelig for AKKURAT den frysen.
    if (toolCall.data.tool_id !== "owner_controls" && (await this.opts?.controls?.isFrozenDurable(toolCall.data.tool_id))) {
      return this.finish(request, "DENY", "connector_frozen");
    }
    // D-104: infra-modus-gaten gjelder KUN registrerte infra-tool_id-er -
    // for alle andre tool_id-er (eller uten infraGate/infraToolIds
    // konfigurert i det hele tatt) er denne sjekken et strukturelt no-op.
    if (this.opts?.infraGate && this.opts?.infraToolIds?.has(toolCall.data.tool_id)) {
      // D-438: LIVE (delt) modus - samme begrunnelse som kill switch over; klasse A leser ikke databasen, lesefeil avslår mutasjon (fail-closed).
      const infraDeny = await this.opts.infraGate.checkDurable(toolCall.data.capability_class);
      if (infraDeny) {
        return this.finish(request, "DENY", infraDeny);
      }
    }
    // v4.0: A-D er risikoklasser. SOVEREIGN owner-modus gir autonom utførelse;
    // sikkerheten leveres av D-pipelinen (preflight/readback/evidens/recovery)
    // i Tool Gateway + owner-kontrollene over - ikke av approval-friksjon.
    const mode = resolveAuthorityMode(this.opts?.authority, identity.data);

    // WP-MC7: authority v2 (kun `observe`/`enforce`). Uten gate (flagget AV) er dette et strukturelt no-op: ingenting under kjører, og resten av `authorize()` er ordrett som før. `observe` gir alltid `continue` (kun revisjon); `enforce` kan nekte,
    // sende forespørselen til v2-godkjenningsstien (PC-1, `approval_only`, kontraktversjon 2) eller (klasse C) la en policy gi rollen autoritet.
    const authorityV2 = this.opts?.authorityV2;
    let v2GrantsClassC = false;
    /** Fiks-runde 1 (B-M3): for klasse A/B/C er en v2-godkjenning (PC-1) et EKSTRA krav, ikke en erstatning for klassereglene. Satt kun da. */
    let extraApproval: { gate: AuthorityV2Gate; context: ApprovalV2Context } | undefined;
    if (authorityV2 !== undefined) {
      const verdict = await authorityV2.evaluate({ request, identity: identity.data, toolCall: toolCall.data, legacyMode: mode });
      if (verdict.kind === "deny") return this.finish(request, "DENY", verdict.reason);
      if (verdict.kind === "approval_v2") {
        // Klasse D: godkjenningen ER autorisasjonen (som før). Klasse A/B/C (PC-1): klassereglene gjelder også (aktiv autentisering for B, mandat/rollegrant for C), og godkjenningen kreves i tillegg.
        if (toolCall.data.capability_class === "D") return this.authorizeApprovalV2(request, identity.data, toolCall.data, authorityV2, verdict.context);
        extraApproval = { gate: authorityV2, context: verdict.context };
        v2GrantsClassC = verdict.context.decision.grants_class_c;
      } else {
        v2GrantsClassC = verdict.grants_class_c;
      }
    }

    switch (toolCall.data.capability_class) {
      case "A":
      case "B":
      case "C": {
        const legacy = this.legacyClassDecision(toolCall.data.capability_class, toolCall.data, identity.data, mode, v2GrantsClassC);
        // Klassereglene avgjør FØRST (en godkjenning brennes aldri av en handling klassen likevel nekter); deretter kreves v2-godkjenningen (verifisert og forbrukt) for en PC-1-handling.
        if (extraApproval === undefined || legacy.decision === "DENY") return this.finish(request, legacy.decision, legacy.reason);
        return this.authorizeApprovalV2(request, identity.data, toolCall.data, extraApproval.gate, extraApproval.context);
      }
      case "D": {
        if (mode === "SOVEREIGN" && request.approval === undefined) {
          return this.finish(request, "ALLOW", "class_d_sovereign_authority");
        }
        // Approval-systemet beholdes: brukes for scoped tenants/delegater, og
        // valgfritt for owner når en approval faktisk sendes med.
        return this.authorizeClassD(request, toolCall.data);
      }
    }
  }

  /**
   * Klasse A-C etter legacy-reglene (ren og synkron, ingen revisjon): lesing, aktiv autentisering for B (suveren unntatt), mandat for C (suveren unntatt; i `enforce` kan en policy gi rollen autoritet). Samme regler som alltid; skilt ut så de kan vurderes FØR et
   * ekstra v2-godkjenningskrav (B-M3) uten å kopiere dem.
   */
  private legacyClassDecision(cls: "A" | "B" | "C", toolCall: ToolCall, identity: IdentityContext, mode: AuthorityMode, v2GrantsClassC: boolean): { decision: Decision; reason: string } {
    switch (cls) {
      case "A":
        return { decision: "ALLOW", reason: "class_a_read" };
      case "B": {
        if (identity.auth_strength === "passive" && mode !== "SOVEREIGN") {
          return { decision: "DENY", reason: "class_b_requires_active_auth" };
        }
        return { decision: "ALLOW", reason: "class_b_reversible_internal" };
      }
      case "C": {
        if (mode === "SOVEREIGN") {
          return { decision: "ALLOW", reason: "class_c_sovereign_authority" };
        }
        // WP-MC7 (kun `enforce`): policyen ga forespørrerens rolle eksplisitt klasse C-autoritet (`classes.C.authority = roles`): mandatkravet gjelder ikke da.
        if (v2GrantsClassC) {
          return { decision: "ALLOW", reason: "class_c_policy_role" };
        }
        const mandateKey = `${toolCall.tool_id}:${toolCall.action}`;
        if (!this.mandates.has(mandateKey)) {
          return { decision: "DENY", reason: "class_c_no_mandate" };
        }
        return { decision: "ALLOW", reason: "class_c_within_mandate" };
      }
    }
  }

  private async authorizeClassD(
    request: AuthorizationRequest,
    toolCall: ToolCall
  ): Promise<AuthorizationResult> {
    if (request.approval === undefined) {
      return this.finish(request, "DENY", "class_d_missing_approval");
    }
    const check = await verifyApproval(
      request.approval,
      {
        tool_id: toolCall.tool_id,
        action: toolCall.action,
        parameters: toolCall.parameters,
        tenant_id: request.identity.tenant_id,
        person_id: request.identity.person_id
      },
      this.devices,
      this.clock()
    );
    if (!check.valid) {
      return this.finish(request, "DENY", `class_d_${check.reason}`);
    }
    const approval = check.approval;
    // Alle kontroller OK - forbruk engangs-ID-en (replay-vern). Feil i lageret er
    // DENY (fail-closed): usikkerhet gir aldri ALLOW.
    const consume = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
      let firstUse: boolean;
      try {
        firstUse = await this.nonces.consume({
          nonce: approval.nonce,
          tenant_id: request.identity.tenant_id,
          tool_id: approval.tool_id,
          action: approval.action,
          parameters: toolCall.parameters,
          parameters_hash: approval.parameters_hash,
          requester_person_id: approval.person_id,
          approver_person_id: approval.approver_person_id,
          approving_device_id: approval.approving_device_id,
          issued_at: approval.issued_at,
          expires_at: approval.expires_at
        });
      } catch {
        return { ok: false, reason: "class_d_nonce_store_error" };
      }
      return firstUse ? { ok: true } : { ok: false, reason: "class_d_nonce_already_used" };
    };
    if (request.deferNonceConsumption === true) {
      const decided = this.finish(request, "ALLOW", "class_d_valid_signed_approval_pending_commit");
      const pending: AuthorizationResult = {
        ...decided,
        commit: async () => {
          const result = await consume();
          if (!result.ok) {
            // En feilet nonce-forbruk er en NY avgjørelse (DENY) i journalen - ID-en gjøres tilgjengelig så revisjonsraden refererer til den.
            const denied = this.finish(request, "DENY", result.reason);
            if (denied.decision_id !== undefined) pending.commit_decision_id = denied.decision_id;
          }
          return result;
        }
      };
      return pending;
    }
    const consumed = await consume();
    if (!consumed.ok) {
      return this.finish(request, "DENY", consumed.reason);
    }
    return this.finish(request, "ALLOW", "class_d_valid_signed_approval");
  }

  /**
   * WP-MC7 (kun `enforce`): godkjenningsstien for kontraktsversjon 2 (klasse D, PC-1 og `approval_only`). Samme form som `authorizeClassD` (verifiser -> forbruk, utsatt forbruk via `commit`), men med verifikator v2 og forbruk v2 (godkjennerens
   * medlemskap/epoke, enhetens tilstand og policyversjonen kontrolleres på nytt i SAMME setning som engangs-ID-en lagres). Hver avslagsårsak er `class_d_v2_<kode>`; mangler godkjenningen er årsaken `authority_v2_<kravet>`.
   */
  private async authorizeApprovalV2(
    request: AuthorizationRequest,
    identity: IdentityContext,
    toolCall: ToolCall,
    gate: AuthorityV2Gate,
    context: ApprovalV2Context
  ): Promise<AuthorizationResult> {
    if (request.approval === undefined) {
      const denied = this.finish(request, "DENY", await gate.approvalRequired(request, identity, toolCall, context));
      const approvalRequest = approvalRequestFor(request, identity, toolCall, context, denied.reason);
      return approvalRequest === undefined ? denied : { ...denied, approval_request: approvalRequest };
    }
    const check = await gate.verifyApproval(request, identity, toolCall, context);
    if (!check.valid) {
      return this.finish(request, "DENY", approvalV2StoredReason(check.code));
    }
    const consume = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const consumed = await gate.consumeApproval(check, request, identity, toolCall, context);
      return consumed.ok ? { ok: true } : { ok: false, reason: approvalV2StoredReason(consumed.code) };
    };
    if (request.deferNonceConsumption === true) {
      const decided = this.finish(request, "ALLOW", "class_d_v2_valid_signed_approval_pending_commit");
      const pending: AuthorizationResult = {
        ...decided,
        commit: async () => {
          const result = await consume();
          if (!result.ok) {
            // Journalen får den FULLE koden; den som kaller `commit()` (Tool Gateway -> klient og modell) får kun den grove, klientsikre (B-M1).
            const denied = this.finish(request, "DENY", result.reason);
            if (denied.decision_id !== undefined) pending.commit_decision_id = denied.decision_id;
            return { ok: false, reason: denied.reason };
          }
          return result;
        }
      };
      return pending;
    }
    const consumed = await consume();
    if (!consumed.ok) {
      return this.finish(request, "DENY", consumed.reason);
    }
    return this.finish(request, "ALLOW", "class_d_v2_valid_signed_approval");
  }

  private finish(request: AuthorizationRequest, decision: Decision, reason: string): AuthorizationResult {
    const decisionId = this.newDecisionId();
    const taskId = request.correlation?.task_id;
    const traceId = request.correlation?.trace_id;
    this.emit({
      at: this.clock().toISOString(),
      decision_id: decisionId,
      ...(typeof taskId === "string" && taskId.length > 0 ? { task_id: taskId } : {}),
      ...(typeof traceId === "string" && traceId.length > 0 ? { trace_id: traceId } : {}),
      decision,
      reason,
      person_id: request.identity?.person_id ?? "unknown",
      tenant_id: request.identity?.tenant_id ?? "unknown",
      session_id: request.identity?.session_id ?? "unknown",
      tool_id: request.toolCall?.tool_id ?? "unknown",
      action: request.toolCall?.action ?? "unknown",
      capability_class: request.toolCall?.capability_class ?? "unknown"
    });
    return { decision, reason: outwardDecisionReason(decision, reason), decision_id: decisionId };
  }

  /**
   * WP-K (D-471, JARVIS-053): levering til sinken er ALDRI en del av avgjørelsen. Alt som går galt (kastet feil, avvist løfte, `false` = full kø) telles og logges (strupet), men
   * endrer aldri `decision`/`reason` som kalleren får - en revisjonssvikt skal aldri gjøre et avslag til en feil eller en tillatelse til et avslag (og aldri omvendt).
   */
  private emit(event: PolicyAuditEvent): void {
    try {
      const outcome = this.auditSink(event);
      if (outcome === false) {
        this.auditSinkRejected += 1;
      } else if (typeof outcome === "object" && outcome !== null && typeof (outcome as PromiseLike<unknown>).then === "function") {
        (outcome as PromiseLike<unknown>).then(
          (value) => { if (value === false) this.auditSinkRejected += 1; },
          (err: unknown) => this.noteSinkFailure(err)
        );
      }
    } catch (err) {
      this.noteSinkFailure(err);
    }
  }

  /**
   * Feilhåndteringen selv kan ALDRI feile (review L1): den kalles fra `emit()`s `catch` (da ville et kast her fortsette ut av `authorize()` og gjøre en avgjørelse til en feil) og fra avvisningsbehandleren
   * til et sink-løfte (da ble et kast en ubehandlet avvisning som kan felle prosessen). Telleren økes først, utenfor `try`; alt annet (feiltekst fra et fiendtlig feilobjekt med kastende getter, en
   * injisert klokke, loggingen) er best-effort, og en feil der gir en fast, ufarlig etikett i stedet for et kast.
   */
  private noteSinkFailure(err: unknown): void {
    this.auditSinkFailures += 1;
    try {
      const message = describeSinkError(err);
      const at = this.clock().toISOString();
      this.lastSinkFailure = { at, message };
      // Strupet: høyst én loggline per minutt (en død sink skal ikke fylle loggen), uten hendelsesinnhold og uten fri feiltekst.
      const nowMs = Date.now();
      if (nowMs - this.lastSinkFailureLogAt >= 60_000) {
        this.lastSinkFailureLogAt = nowMs;
        console.error(JSON.stringify({ msg: "policy_audit_sink_failed", failures: this.auditSinkFailures, rejected: this.auditSinkRejected, error: message }));
      }
    } catch {
      this.lastSinkFailure = { at: new Date().toISOString(), message: "sink_failure_unreportable" };
    }
  }

  /**
   * WP-K (JARVIS-053): tellere for revisjonsleveransen (kun lesing, ingen hendelsesinnhold). `sink` er `external` når en `auditSink` er tilkoblet, ellers `memory` (ringbufferen - ikke varig).
   * `sink_failures`/`sink_rejected` > 0 betyr at avgjørelser er levert uten å være journalført (eieren ser det i Autoritet-senteret når DB-sinken er på).
   */
  auditStats(): PolicyAuditStats {
    return {
      sink: this.hasExternalSink ? "external" : "memory",
      in_memory: this.auditLog.length,
      dropped_in_memory: this.auditDropped,
      sink_failures: this.auditSinkFailures,
      sink_rejected: this.auditSinkRejected,
      last_failure_at: this.lastSinkFailure?.at ?? null,
      last_failure: this.lastSinkFailure?.message ?? null
    };
  }
}

/**
 * Fiks-runde 1 (B-M1): GRENSEN der en authority v2-avgjørelse forlater policy-laget. Policy-journalen (`PolicyAuditEvent.reason`) og `authority.*`-revisjonen beholder den FULLE interne koden (`authority_v2_<kode>`, `class_d_v2_<kode>`), mens `Decision.reason` (som når
 * Tool Gateway, API-svar og modellen) er en av de fem grove, klientsikre kodene (`AUTHORITY_CLIENT_REASONS`) for ALLE avslag som oppsto i authority v2. Ingen rolle, grense, medlemskapsstatus, enhetstillit, policyversjon, epoke eller hvilken binding som sviktet lekker dermed. Legacy-avslag (`class_d_*`
 * fra v1, `class_b_requires_active_auth`, ...) er uendret: de eksisterte før authority v2 og flagget AV/`observe` produserer aldri et v2-avslag.
 */
function outwardReason(reason: string): string {
  return reason.startsWith(AUTHORITY_RESOLVE_REASON_PREFIX) || reason.startsWith(APPROVAL_V2_REASON_PREFIX) ? clientSafeStoredReason(reason) : reason;
}

/**
 * Den SAMME grensen for en avgjørelse som vises utenfor revisjonen, fra `authorize()` eller LAGRET i policy-journalen (WP-WIRE1a): kun avslag grovkornes; tillatelser står som de er. Alt annet enn `ALLOW` regnes som avslag.
 */
export function outwardDecisionReason(decision: Decision, reason: string): string {
  return decision === "ALLOW" ? reason : outwardReason(reason);
}

/**
 * WP-MC7b: det som skal signeres (samme funksjoner som verifikatoren bruker, og samme `binding` fra den lukkede ekstraktoren). Parametre uten en digest (ikke ren JSON) kan aldri få en gyldig godkjenning: da gis ingen gjenstand.
 */
function approvalRequestFor(
  request: AuthorizationRequest, identity: IdentityContext, toolCall: ToolCall, context: ApprovalV2Context, reason: string
): ApprovalRequestV2 | undefined {
  const parameters = toolCall.parameters as Record<string, JsonValue>;
  let request_digest: string;
  try {
    request_digest = requestDigest({
      tool_id: toolCall.tool_id, action: toolCall.action, parameters, tenant_id: identity.tenant_id, person_id: identity.person_id,
      ...(request.digestExcludeParameters !== undefined ? { exclude_parameters: request.digestExcludeParameters } : {})
    });
  } catch {
    return undefined;
  }
  const binding = context.decision.binding;
  return {
    contract_version: APPROVAL_V2_CONTRACT_VERSION,
    tool_id: toolCall.tool_id,
    action: toolCall.action,
    parameters_hash: hashApprovalParameters(parameters),
    request_digest,
    tenant_id: identity.tenant_id,
    person_id: identity.person_id,
    policy_version: context.policy_version,
    amount: binding?.amount ?? null,
    currency: binding?.currency ?? null,
    target: binding?.target ?? null,
    ...approvalRequirements(context.policy, binding, context.decision.pc1),
    reason
  };
}

/**
 * Kort, SIKKER etikett for en sink-feil (vises i loggen og i Autoritet-senteret): feilkoden (pg SQLSTATE/errno) hvis den finnes, ellers selve meldingen KUN hvis den er en maskinkode
 * (`[a-z0-9_:.-]`, f.eks. `policy_audit_queue_full`), ellers feilnavnet. Fri feiltekst (kan sitere data/tilkoblingsdetaljer) vises aldri.
 */
function describeSinkError(err: unknown): string {
  if (err === null || typeof err !== "object") return "non_error_rejection";
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof e.code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(e.code) ? e.code : undefined;
  const name = typeof e.name === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(e.name) ? e.name : "Error";
  if (code !== undefined) return `${name}:${code}`;
  if (typeof e.message === "string" && /^[a-z0-9_:.-]{1,80}$/.test(e.message)) return e.message;
  return name;
}

export interface PolicyAuditStats {
  sink: "memory" | "external";
  in_memory: number;
  dropped_in_memory: number;
  sink_failures: number;
  sink_rejected: number;
  last_failure_at: string | null;
  last_failure: string | null;
}
