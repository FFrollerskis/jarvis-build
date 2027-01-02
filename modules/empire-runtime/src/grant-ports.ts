import { generateKeyPairSync, sign, verify } from "node:crypto";
import { assertEd25519PublicKeyPem, fingerprintPem, trustCheck, withTenantTransaction } from "@jarvis/core";
import type { EntityState, EntityStateSource, EpochReading, EpochScope, EpochSource, GrantVerifier, ReplayEntry, ReplayGuard, ReplayVerdict } from "@jarvis/empire";
import { readComposition } from "./composition.ts";
import { EmpireDenied, type EmpireDenialReason, type EmpireServiceDeps } from "./grant-context.ts";
import { countLifecycleEvents, entityDenial, hasRestrictedFinance, readEntityFacts, readPolicyVersionSum } from "./grant-eligibility.ts";
import type { Presenter } from "./grant-presenter.ts";
import { createEntityStateSource } from "./state-source.ts";
import { reconcileTier, type TierActor } from "./store.ts";

/**
 * WP-MCE2: DB-implementasjonene av verifikatorens porter. Alle avledes av autoritative rader (ingen ny sannhetskilde, ingen cache), alle feiler lukket, og en virksomhet leses kun etter bestått medlemskapssjekk.
 * En port som avviser en forespørsel noterer den presise grunnen i `cause`, så tjenesten kan føre den i revisjonen; klienten får uansett bare en generisk avvisning.
 */
export interface DenialCause {
  reason?: EmpireDenialReason;
}

function refuse(cause: DenialCause, reason: EmpireDenialReason): never {
  cause.reason = reason;
  throw new EmpireDenied(reason);
}

export interface IssuerKey {
  sign(bytes: Uint8Array): string;
  verify(bytes: Uint8Array, signature: string): boolean;
}

/** Prosessflyktig utstedernøkkel (Ed25519). Privatnøkkelen finnes kun i denne lukkingen: aldri lagret, logget, eksportert eller i miljøet. En omstart ugyldiggjør alle grants (de lever høyst 5 minutter). */
export function createIssuerKey(): IssuerKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return Object.freeze({
    sign: (bytes: Uint8Array): string => sign(null, bytes, privateKey).toString("base64"),
    verify: (bytes: Uint8Array, signature: string): boolean => {
      try {
        return verify(null, bytes, publicKey, Buffer.from(signature, "base64"));
      } catch {
        return false;
      }
    }
  });
}

/** Besittelsesbeviset verifiseres mot enhetens nøkkel SLIK DEN STÅR NÅ: den må ha samme avtrykk som grantet bærer og være en Ed25519-nøkkel (som innrulleringen krever); alt annet er et nei. */
export function createGrantVerifier(issuer: IssuerKey, presenter: Presenter): GrantVerifier {
  return {
    verifyGrantSignature: ({ signing_bytes, signature }) => issuer.verify(signing_bytes, signature),
    verifyPossession: ({ device_key_id, signing_bytes, signature }) => {
      if (fingerprintPem(presenter.public_key_pem) !== device_key_id) return false;
      try {
        return verify(null, signing_bytes, assertEd25519PublicKeyPem(presenter.public_key_pem), Buffer.from(signature, "base64"));
      } catch {
        return false;
      }
    }
  };
}

const actorOf = (presenter: Presenter, deps: EmpireServiceDeps, taskId: string | undefined): TierActor => ({
  person_id: presenter.person_id,
  source: deps.source ?? "api",
  session_id: presenter.conversation_id,
  device_id: presenter.device_id,
  ...(taskId !== undefined ? { task_id: taskId } : {})
});

interface PortScope {
  readonly deps: EmpireServiceDeps;
  readonly presenter: Presenter;
  readonly cause: DenialCause;
  readonly taskId: string | undefined;
}

/** Enhetens og sesjonsgrantets tilstand NÅ, i hjemtenanten: monotone fakta som dreper et grant uansett epoker. */
async function readRevocations({ deps, presenter, cause }: PortScope, scope: EpochScope, nowMs: number): Promise<{ device_key_revoked: boolean; session_revoked: boolean }> {
  return withTenantTransaction(deps.pool, deps.home_tenant_id, async (client) => {
    const devices = await client.query<{ public_key_pem: string | null; trust_state: string; revoked_at: Date | null }>(
      "SELECT public_key_pem, trust_state, revoked_at FROM devices WHERE tenant_id = $1 AND device_id = $2 AND person_id = $3",
      [deps.home_tenant_id, presenter.device_id, presenter.person_id]
    );
    const device = devices.rows[0];
    const sessions = await client.query<{ revoked_at: Date | null; expires_at_ms: string }>(
      "SELECT revoked_at, floor(EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms FROM session_grants WHERE tenant_id = $1 AND grant_id = $2 AND person_id = $3 AND device_id = $4",
      [deps.home_tenant_id, scope.session_id, presenter.person_id, presenter.device_id]
    );
    const session = sessions.rows[0];
    const device_key_revoked = device === undefined || device.revoked_at !== null || device.public_key_pem === null || device.trust_state !== "trusted" || fingerprintPem(device.public_key_pem) !== scope.device_key_id;
    const session_revoked = session === undefined || session.revoked_at !== null || !(Number(session.expires_at_ms) > nowMs);
    // Samme gate som presentatørkontrollen (WP-MC4a), så en posture-endring etter den slår ut før grantet skrives eller godtas. Et tilbakekalt grunnlag beholder sin egen grunn (og sikkerhetshendelse); kun `enforce` nekter her, `observe` noteres av presentatørkontrollen.
    const gate = deps.deviceTrust;
    if (!device_key_revoked && !session_revoked && gate?.mode === "enforce") {
      const facts = await gate.readFactsOn(client, { tenant_id: deps.home_tenant_id, device_id: presenter.device_id });
      if (!trustCheck(gate, facts, presenter.auth_strength, nowMs, "verify").allowed) refuse(cause, "device_not_trusted");
    }
    return { device_key_revoked, session_revoked };
  });
}

/**
 * De fire epokene som summer av autoritative, monotone tellere (se migrasjonene): medlemskap = `person_tenants.membership_epoch`, tier = `entity_security_tiers.tier_epoch` (etter avstemming: en ventende heving
 * teller umiddelbart), policy = nyeste authority- og lock-policyversjon, empire = `composition_epoch` + antall livssyklushendelser.
 */
export function createEpochSource(scopeDeps: PortScope): EpochSource {
  const { deps, presenter, cause, taskId } = scopeDeps;
  return {
    async read(scope: EpochScope): Promise<EpochReading> {
      if (scope.user_id !== presenter.person_id || scope.session_id !== presenter.session_grant_id) refuse(cause, "session_mismatch");
      const composition = await readComposition(deps.pool, deps.home_tenant_id, presenter.person_id);
      if (composition === null || composition.empire_id !== scope.empire_id) refuse(cause, "empire_missing");
      let membership = 0;
      let tier = 0;
      let policy = 0;
      let lifecycle = 0;
      const restricted: string[] = [];
      for (const entityId of scope.entity_ids) {
        const facts = await readEntityFacts(deps.pool, presenter.person_id, entityId);
        // Medlemskapet FØRST, så profil og eierforhold: uten dem leses (og avstemmes) ingenting. En suspendert virksomhet avvises av verifikatoren og utstedelsen.
        const denial = entityDenial(facts);
        if (denial !== undefined && denial !== "entity_not_active") refuse(cause, denial);
        membership += facts.membership_epoch;
        const { view } = await reconcileTier(deps.pool, deps.catalog, entityId, actorOf(presenter, deps, taskId));
        if (!view.resolved || view.stored === null || view.inputs === null) refuse(cause, "tier_unresolved");
        tier += view.stored.tier_epoch;
        policy += await readPolicyVersionSum(deps.pool, entityId);
        lifecycle += await countLifecycleEvents(deps.pool, entityId);
        if (hasRestrictedFinance(view.inputs)) restricted.push(entityId);
      }
      const revoked = await readRevocations(scopeDeps, scope, (deps.now ?? Date.now)());
      return {
        epochs: { membership_epoch: membership, policy_epoch: policy, tier_epoch: tier, empire_epoch: composition.composition_epoch + lifecycle },
        device_key_revoked: revoked.device_key_revoked,
        session_revoked: revoked.session_revoked,
        // Ingen autoritativ risikoeskaleringskilde finnes ennå: aldri et påfunnet tidspunkt.
        risk_void_before_ms: null,
        restricted_finance_entity_ids: restricted
      };
    }
  };
}

/** Levende entitetstilstand. Medlemskap og empire-medlemskap avgjøres her; resten (avstemt nivå og inventar) leveres av kilden fra del a. En utelatt virksomhet gir `entity_unresolved`. */
export function createGrantEntitySource(scopeDeps: PortScope): EntityStateSource {
  const { deps, presenter, cause, taskId } = scopeDeps;
  const tiers = createEntityStateSource({ pool: deps.pool, catalog: deps.catalog, actor: actorOf(presenter, deps, taskId) });
  return {
    async statesOf(entityIds: readonly string[]): Promise<ReadonlyMap<string, EntityState>> {
      const composition = await readComposition(deps.pool, deps.home_tenant_id, presenter.person_id);
      const active = new Set((composition?.entries ?? []).map((entry) => entry.entity_id));
      const allowed: string[] = [];
      for (const entityId of entityIds) {
        if (!active.has(entityId)) {
          cause.reason ??= "not_in_empire";
          continue;
        }
        const facts = await readEntityFacts(deps.pool, presenter.person_id, entityId);
        const denial = entityDenial(facts);
        // `entity_not_active` overlates til verifikatoren (livssyklusen i tilstanden); alt annet utelates.
        if (denial !== undefined && denial !== "entity_not_active") {
          cause.reason ??= denial;
          continue;
        }
        allowed.push(entityId);
      }
      return tiers.statesOf(allowed);
    }
  };
}

/**
 * Atomisk engangsbruk: ÉN `UPDATE ... WHERE consumed_at IS NULL AND revoked_at IS NULL` på den lagrede posten, bundet til personen og sesjonsgrantet. To samtidige verifikasjoner av samme `jti` gir nøyaktig én `fresh`.
 * Ukjent eller tilbakekalt `jti` nekter (kaster), aldri «fresh».
 */
export function createReplayGuard(scopeDeps: PortScope): ReplayGuard {
  const { deps, presenter, cause } = scopeDeps;
  return {
    async consume(entry: ReplayEntry, nowMs: number): Promise<ReplayVerdict> {
      return withTenantTransaction(deps.pool, deps.home_tenant_id, async (client) => {
        const updated = await client.query(
          `UPDATE empire_sessions SET consumed_at = to_timestamp($5 / 1000.0)
            WHERE tenant_id = $1 AND jti = $2 AND person_id = $3 AND session_grant_id = $4 AND consumed_at IS NULL AND revoked_at IS NULL`,
          [deps.home_tenant_id, entry.jti, presenter.person_id, presenter.session_grant_id, nowMs]
        );
        if (updated.rowCount === 1) return "fresh";
        const existing = await client.query<{ consumed_at: Date | null; revoked_at: Date | null }>(
          "SELECT consumed_at, revoked_at FROM empire_sessions WHERE tenant_id = $1 AND jti = $2 AND person_id = $3",
          [deps.home_tenant_id, entry.jti, presenter.person_id]
        );
        const row = existing.rows[0];
        if (row !== undefined && row.consumed_at !== null) return "replayed";
        return refuse(cause, row !== undefined && row.revoked_at !== null ? "grant_revoked" : "grant_unknown");
      });
    }
  };
}
