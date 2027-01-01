// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import {
  EMPIRE_APPROVAL_REF_MAX, EMPIRE_SET_TIER_ACTION, EMPIRE_TOOL_ID, applyOwnerTierChange, auditTierChangeDenied, previewOwnerTierChange, reconcileTier,
  type ConnectorCapabilityCatalog, type OwnerTierChange, type ReconcileResult, type Tier, type TierActor, type TierView
} from "@jarvis/empire-runtime";
import type { PolicyGateway } from "@jarvis/policy";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";

/**
 * WP-MCE1: sikkerhetsnivået til virksomheten i sesjonen. Tenant, person og kanal kommer UTELUKKENDE fra det verifiserte grantet (aldri fra kroppen).
 *
 * Eierens endring er KLASSE D gjennom det eksisterende løpet: signert enhet og eier-kanal (step-up), en UTTRYKKELIG signert godkjenning (også den suverene eieren: en endring av sikkerhetsnivå skjer aldri uten signatur, strengeste regel),
 * bundet til `parameters_hash` av {tenant_id, from_tier, to_tier, inventory_digest, tier_epoch}, og `PolicyGateway.authorize` (kill switch, frys, godkjenningsregisteret). Godkjenningen forbrukes først når endringen kan gjennomføres, og alt
 * kontrolleres på nytt i skrivingen. Nivået kan aldri settes under det levende gulvet, heller ikke med godkjenning.
 */
export interface EmpireTierRequest {
  readonly from_tier: Tier;
  readonly to_tier: Tier;
  readonly inventory_digest: string;
  readonly tier_epoch: number;
  readonly approval?: unknown;
}

export type EmpireChangeResult =
  | { readonly ok: true; readonly view: TierView }
  | { readonly ok: false; readonly status: 403 | 409; readonly error: "step_up_required" | "policy_denied" | "change_rejected"; readonly reason: string };

export interface EmpireTierServiceDeps {
  readonly pool: pg.Pool;
  readonly policy: Pick<PolicyGateway, "authorize">;
  readonly catalog: ConnectorCapabilityCatalog;
}

export function tierActorOf(identity: IdentityContext): TierActor {
  return { person_id: identity.person_id, source: "api", session_id: identity.session_id, device_id: identity.device_id };
}

const approvalNonce = (approval: unknown): string | undefined => {
  const nonce = (approval as { nonce?: unknown } | null)?.nonce;
  return typeof nonce === "string" && nonce.length > 0 ? nonce : undefined;
};

export class EmpireTierService {
  constructor(private readonly deps: EmpireTierServiceDeps) {}

  /** Avstemmer (tildeler eller hever ved behov) og returnerer visningen. */
  async read(identity: IdentityContext): Promise<ReconcileResult> {
    return reconcileTier(this.deps.pool, this.deps.catalog, identity.tenant_id, tierActorOf(identity));
  }

  async change(identity: IdentityContext, request: EmpireTierRequest): Promise<EmpireChangeResult> {
    const { pool, catalog, policy } = this.deps;
    const change: OwnerTierChange = { tenant_id: identity.tenant_id, from_tier: request.from_tier, to_tier: request.to_tier, inventory_digest: request.inventory_digest, tier_epoch: request.tier_epoch };
    const actor = tierActorOf(identity);
    const deny = async (status: 403 | 409, error: "step_up_required" | "policy_denied" | "change_rejected", reason: string): Promise<EmpireChangeResult> => {
      await auditTierChangeDenied(pool, identity.tenant_id, actor, reason, change);
      return { ok: false, status, error, reason };
    };

    const stepUp = ownerStepUpDenial(identity);
    if (stepUp !== undefined) return deny(403, "step_up_required", stepUp);
    if (request.approval === undefined) return deny(403, "policy_denied", "class_d_missing_approval");
    const nonce = approvalNonce(request.approval);
    if (nonce !== undefined && nonce.length > EMPIRE_APPROVAL_REF_MAX) return deny(403, "policy_denied", "approval_nonce_too_long");

    // En tvungen heving skjer FØR godkjenningen brukes: har gulvet steget siden eieren så nivået, er `from_tier` foreldet og ingenting brennes.
    await reconcileTier(pool, catalog, identity.tenant_id, actor);
    const rejection = await previewOwnerTierChange(pool, catalog, change);
    if (rejection !== null) return deny(rejection === "below_floor" ? 403 : 409, "change_rejected", rejection);

    const decision = await policy.authorize({
      identity,
      toolCall: {
        tool_id: EMPIRE_TOOL_ID,
        action: EMPIRE_SET_TIER_ACTION,
        capability_class: "D",
        parameters: { tenant_id: identity.tenant_id, from_tier: change.from_tier, to_tier: change.to_tier, inventory_digest: change.inventory_digest, tier_epoch: change.tier_epoch }
      },
      approval: request.approval,
      deferNonceConsumption: true
    });
    if (decision.decision !== "ALLOW") return deny(403, "policy_denied", decision.reason);
    // Fail closed: uten et utsatt forbruk og en engangs-ID finnes ingen godkjenning å binde endringen til.
    if (decision.commit === undefined || nonce === undefined) return deny(403, "policy_denied", "approval_not_consumed");
    const committed = await decision.commit();
    if (!committed.ok) return deny(403, "policy_denied", committed.reason);

    const applied = await applyOwnerTierChange(pool, catalog, change, actor, nonce);
    if (!applied.ok) return deny(409, "change_rejected", applied.rejection);
    return { ok: true, view: applied.view };
  }
}
