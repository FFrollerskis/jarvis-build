import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { withTenantTransaction, writeAudit, type DeviceTrustGate } from "@jarvis/core";
import type { VerifyDenyReason } from "@jarvis/empire";
import type { ConnectorCapabilityCatalog } from "./inventory.ts";

/**
 * WP-MCE2: porter, typer, avslagskoder og revisjon som tjenesten for empire-sammensetning og EmpireGrant deler. Alle beslutninger er deterministisk kode; en port kan kun STRAMME INN.
 * `reason` er for revisjon og intern bruk og skal aldri videre til en klient (den generiske avvisningen hører til transportlaget).
 */

/** PORT: eierautoritet og nødbrems. Kobles i apps til de eksisterende mekanismene; et kast regnes som et avslag (nødbremsen: som AKTIV). */
export interface EmpireAuthority {
  /** `true` KUN når personen er eieren, tenanten er eierens egen og ingen delegering ligger bak. */
  isOwner(identity: IdentityContext): boolean;
  /** `undefined` = step-up er oppfylt. Tjenesten krever ALLTID `signed` på en eierkanal i tillegg, så porten kan kun legge til krav. */
  stepUpDenial(identity: Pick<IdentityContext, "auth_strength" | "channel">): string | undefined;
  killSwitchActive(): boolean | Promise<boolean>;
}

export interface EmpireCaller {
  /** Identiteten transporten har autentisert (utledet av sesjonsgrantet, aldri fra klientens nyttelast). */
  readonly identity: IdentityContext;
  /** `session_grants.grant_id` (SHA-256 av bærer-tokenet): sesjonsgrantet kallet faktisk kom med. */
  readonly session_grant_id: string;
  readonly task_id?: string;
}

export interface EmpireServiceDeps {
  readonly pool: pg.Pool;
  readonly catalog: ConnectorCapabilityCatalog;
  readonly authority: EmpireAuthority;
  /** Eierens hjemtenant: empiren og grant-postene bor der, og kallerens sesjon må være der. */
  readonly home_tenant_id: string;
  /** Hvor kallet kommer fra (radenes `source`). */
  readonly source?: "api" | "cli";
  /** Klokke i millisekunder (tester). Standard `Date.now`. */
  readonly now?: () => number;
  /**
   * PORT (WP-MC4a): enhetstilliten, SAMME gate som `SessionGrantService` får. Utelatt gjelder enhetsradens tilstand (kun `trusted`) og tilbakekallet. Satt, vurderes i tillegg posture og minimumsversjoner hver gang
   * enhetsnøkkelen brukes (`enforce` nekter, `observe` noterer). Del c skal gi samme instans som `SessionGrantService` har.
   */
  readonly deviceTrust?: DeviceTrustGate | undefined;
}

/** Avslagskoder tjenesten selv setter (verifikatorens egne koder kommer i tillegg). */
export const EMPIRE_DENIAL_REASONS = Object.freeze([
  "invalid_request",
  "kill_switch_active",
  "not_home_tenant",
  "session_invalid",
  "session_mismatch",
  "session_revoked",
  "session_expired",
  "not_owner",
  "step_up_required",
  "device_revoked",
  "device_not_trusted",
  "device_key_rotated",
  "home_membership_inactive",
  "empire_missing",
  "empire_full",
  "not_in_empire",
  "membership_inactive",
  "not_a_business",
  "external_entity",
  "entity_not_active",
  "tier_unresolved",
  "tier_not_grantable",
  "tier_mixed",
  "grant_revoked",
  "grant_unknown",
  "unavailable"
] as const);
export type EmpireDenialReason = (typeof EMPIRE_DENIAL_REASONS)[number] | VerifyDenyReason;

export class EmpireDenied extends Error {
  constructor(readonly reason: EmpireDenialReason) {
    super(`empire_denied: ${reason}`);
    this.name = "EmpireDenied";
  }
}

export function deny(reason: EmpireDenialReason): never {
  throw new EmpireDenied(reason);
}

export const EMPIRE_GRANT_AUDIT_TYPES = Object.freeze({
  composition_changed: "empire.composition_changed",
  composition_denied: "empire.composition_denied",
  grant_issued: "empire.grant_issued",
  grant_denied: "empire.grant_denied",
  navigated: "empire.navigated",
  navigation_denied: "empire.navigation_denied",
  security_event: "empire.security_event",
  grants_revoked: "empire.grants_revoked"
} as const);

export interface AuditSubjectFields {
  readonly person_id: string;
  readonly session_id?: string;
  readonly device_id?: string;
  readonly task_id?: string;
}

export interface EmpireAuditEntry {
  readonly type: string;
  readonly decision: "ALLOW" | "DENY";
  readonly reason: string;
  readonly action: string;
  readonly payload?: Record<string, unknown>;
}

/** Revisjon i hjemtenanten (samme transaksjon som skrivingen den dokumenterer). Aldri nøkler, signaturer, tokens eller nøkkelavtrykk i nyttelasten. */
export async function auditEmpire(client: pg.PoolClient, deps: EmpireServiceDeps, subject: AuditSubjectFields, entry: EmpireAuditEntry): Promise<void> {
  await writeAudit(
    client,
    {
      tenant_id: deps.home_tenant_id,
      person_id: subject.person_id,
      ...(subject.session_id !== undefined ? { session_id: subject.session_id } : {}),
      ...(subject.device_id !== undefined ? { device_id: subject.device_id } : {})
    },
    {
      type: entry.type,
      decision: entry.decision,
      reason: entry.reason,
      tool_id: "empire",
      action: entry.action,
      payload: { source: deps.source ?? "api", ...(entry.payload ?? {}) },
      ...(subject.task_id !== undefined ? { task_id: subject.task_id } : {})
    }
  );
}

/** Revisjon av et avslag: best innsats i egen transaksjon (en feil her endrer aldri avslaget). */
export async function auditDenial(deps: EmpireServiceDeps, subject: AuditSubjectFields, entries: readonly EmpireAuditEntry[]): Promise<void> {
  try {
    await withTenantTransaction(deps.pool, deps.home_tenant_id, async (client) => {
      for (const entry of entries) await auditEmpire(client, deps, subject, entry);
    });
  } catch {
    console.error(JSON.stringify({ msg: "empire_denial_audit_failed" }));
  }
}
