import { randomBytes } from "node:crypto";
import { withTenantTransaction } from "@jarvis/core";
import {
  EMPIRE_GRANT_MAX_ENTITIES,
  EMPIRE_GRANT_MAX_TTL_MS,
  EMPIRE_GRANT_SCHEMA_VERSION,
  EmpireGrantSchema,
  IdentifierSchema,
  JtiSchema,
  canonicalizeEntities,
  computeEntitySetHash,
  empireGrantSigningBytes,
  verifyEmpireGrant,
  type EmpireGrant,
  type EmpireGrantPayload,
  type EmpireSecurityEvent,
  type EntityLifecycle,
  type PossessionProof,
  type Tier
} from "@jarvis/empire";
import { closeCompositionEntry, insertCompositionEntry, readComposition } from "./composition.ts";
import {
  EMPIRE_GRANT_AUDIT_TYPES,
  EmpireDenied,
  auditDenial,
  auditEmpire,
  deny,
  type AuditSubjectFields,
  type EmpireAuditEntry,
  type EmpireCaller,
  type EmpireDenialReason,
  type EmpireServiceDeps
} from "./grant-context.ts";
import { entityDenial, grantRole, hasRestrictedFinance, readEntityFacts } from "./grant-eligibility.ts";
import { createEpochSource, createGrantEntitySource, createGrantVerifier, createIssuerKey, createReplayGuard, type DenialCause, type IssuerKey } from "./grant-ports.ts";
import { requirePresenter, type Presenter, type PresenterRequirements } from "./grant-presenter.ts";
import { readTierView, reconcileTier, type TierView } from "./store.ts";

/**
 * WP-MCE2 (HF4 MC-Empire del b): tjenesten for eierens empire og EmpireGrant. DORMANT: ingen kode i apps konstruerer den ennå, og uten empire-flagget skal den aldri konstrueres (ingen tabell leses eller skrives).
 *
 * Et grant er et KORTLEVD NAVIGASJONSBEVIS (høyst 5 minutter, én gang): aldri en identitet, aldri en verktøy-, database- eller sesjonsautorisasjon. Arbeid i en virksomhet krever fortsatt org-switch med egen sesjon.
 * Utstedernøkkelen lever kun i denne instansen. Alle avvisninger er deterministisk kode, fail closed, og revideres i hjemtenanten; `reason` skal aldri videre til en klient.
 */

/** Sikkerhetshendelsen slik den gis videre (uten sesjonsgrant- og nøkkelidentifikatorer, så ingen mottaker kan logge dem). */
export interface EmpireSecurityNotice {
  readonly kind: EmpireSecurityEvent["kind"];
  readonly reason: EmpireSecurityEvent["reason"];
  readonly claims_verified: boolean;
  readonly jti?: string;
  readonly user_id?: string;
  readonly empire_id?: string;
}

export interface EmpireDenialResult {
  readonly ok: false;
  readonly reason: EmpireDenialReason;
  readonly security_event?: EmpireSecurityNotice;
}

export type CompositionOutcome = { readonly ok: true; readonly empire_id: string; readonly changed: boolean } | EmpireDenialResult;

export interface ListedEntity {
  readonly entity_id: string;
  readonly added_at: string;
  readonly eligible: boolean;
  readonly blocked_by: "membership_inactive" | "not_a_business" | "external_entity" | "entity_not_active" | "tier_unresolved" | "tier_not_grantable" | null;
  readonly lifecycle: EntityLifecycle | null;
  readonly tier: Tier | null;
  readonly raise_pending: boolean;
  readonly restricted_finance: boolean;
}

export type ListOutcome = { readonly ok: true; readonly empire_id: string | null; readonly composition_epoch: number; readonly entities: readonly ListedEntity[] } | EmpireDenialResult;

export type IssueOutcome = { readonly ok: true; readonly grant: EmpireGrant } | EmpireDenialResult;

export interface OverviewEntity {
  readonly entity_id: string;
  readonly role: string;
  readonly tier: Tier;
  readonly restricted_finance: boolean;
}

export type NavigateOutcome =
  | { readonly ok: true; readonly overview: { readonly empire_id: string; readonly tier: Tier; readonly entities: readonly OverviewEntity[] }; readonly grant: EmpireGrant }
  | EmpireDenialResult;

export type RevokeOutcome = { readonly ok: true; readonly revoked: number } | EmpireDenialResult;

export interface EmpireService {
  addEntity(caller: EmpireCaller, input: { readonly entity_id: unknown }): Promise<CompositionOutcome>;
  removeEntity(caller: EmpireCaller, input: { readonly entity_id: unknown }): Promise<CompositionOutcome>;
  list(caller: EmpireCaller): Promise<ListOutcome>;
  issueGrant(caller: EmpireCaller, input: { readonly entity_ids: unknown }): Promise<IssueOutcome>;
  navigate(caller: EmpireCaller, input: { readonly grant: unknown; readonly proof: unknown }): Promise<NavigateOutcome>;
  revokeGrants(caller: EmpireCaller, input?: { readonly jti?: unknown }): Promise<RevokeOutcome>;
}

const CHANGE_REQUIREMENTS: PresenterRequirements = { killSwitch: true, stepUp: true, trustedDevice: true };
const LIST_REQUIREMENTS: PresenterRequirements = { killSwitch: false, stepUp: false, trustedDevice: true };
// Tilbakekall er en innstramming: den virker også under nødbremsen og fra en enhet med redusert tillit (en tilbakekalt enhet har uansett ingen gyldig sesjon).
const REVOKE_REQUIREMENTS: PresenterRequirements = { killSwitch: false, stepUp: false, trustedDevice: false };

const entityId = (value: unknown): string => {
  const parsed = IdentifierSchema.safeParse(value);
  return parsed.success ? parsed.data : deny("invalid_request");
};

function entityIdList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > EMPIRE_GRANT_MAX_ENTITIES) deny("invalid_request");
  const ids = (value as unknown[]).map(entityId);
  if (new Set(ids).size !== ids.length) deny("invalid_request");
  return [...ids].sort();
}

interface Evaluated {
  readonly entity_id: string;
  readonly role: string;
  readonly tier: Tier;
  readonly restricted_finance: boolean;
}

interface Issued {
  readonly grant: EmpireGrant;
  readonly evaluated: readonly Evaluated[];
}

const notice = (event: EmpireSecurityEvent): EmpireSecurityNotice => ({
  kind: event.kind,
  reason: event.reason,
  claims_verified: event.claims_verified,
  ...(event.claims_verified && event.jti !== undefined ? { jti: event.jti } : {}),
  ...(event.claims_verified && event.user_id !== undefined ? { user_id: event.user_id } : {}),
  ...(event.claims_verified && event.empire_id !== undefined ? { empire_id: event.empire_id } : {})
});

/**
 * Et tilbakekalt sesjonsgrant eller en tilbakekalt enhet som viser et grant: samme sikkerhetshendelse som verifikatoren gir når tilbakekallet skjer midt i en navigasjon. Grantets påstander tilskrives kun med gyldig
 * utstedersignatur; noe som ikke er et grant gir ingen hendelse.
 */
function revokedUse(issuer: IssuerKey, grant: unknown, reason: "session_revoked" | "device_revoked"): EmpireSecurityEvent | undefined {
  // Billig størrelsesgrense før skjemaet (som i verifikatoren): skjemaet leser hvert element selv om listen er for lang.
  const entities = typeof grant === "object" && grant !== null ? (grant as { entities?: unknown }).entities : undefined;
  if (Array.isArray(entities) && entities.length > EMPIRE_GRANT_MAX_ENTITIES) return undefined;
  const parsed = EmpireGrantSchema.safeParse(grant);
  if (!parsed.success) return undefined;
  const { signature, ...payload } = parsed.data;
  if (!issuer.verify(empireGrantSigningBytes(payload), signature)) return { kind: "revoked_credential_used", reason, claims_verified: false };
  return { kind: "revoked_credential_used", reason, claims_verified: true, jti: payload.jti, user_id: payload.user_id, empire_id: payload.empire_id, grant_session_id: payload.session_id, grant_device_key_id: payload.device_key_id };
}

/** `task_id` lagres og revideres kun når den er en identifikator (aldri fritekst); en annen verdi avvises før noe gjøres. */
const validTaskId = (caller: EmpireCaller): boolean => caller.task_id === undefined || IdentifierSchema.safeParse(caller.task_id).success;

export function createEmpireService(deps: EmpireServiceDeps): EmpireService {
  const issuer = createIssuerKey();
  const home = deps.home_tenant_id;
  const source = deps.source ?? "api";
  const now = deps.now ?? Date.now;

  const subjectOf = (caller: EmpireCaller, presenter: Presenter | undefined): AuditSubjectFields => ({
    person_id: presenter?.person_id ?? caller.identity.person_id,
    session_id: presenter?.conversation_id ?? caller.identity.session_id,
    device_id: presenter?.device_id ?? caller.identity.device_id,
    ...(caller.task_id !== undefined && validTaskId(caller) ? { task_id: caller.task_id } : {})
  });

  /** Én vei ut for alle avslag: revideres (best innsats) og gis videre uten detaljer. En uventet feil er et avslag (`unavailable`), aldri et bestått. */
  const guarded = async <T>(caller: EmpireCaller, auditType: string, action: string, run: (state: { presenter?: Presenter; cause: DenialCause; event?: EmpireSecurityEvent }) => Promise<T>): Promise<T | EmpireDenialResult> => {
    const state: { presenter?: Presenter; cause: DenialCause; event?: EmpireSecurityEvent } = { cause: {} };
    try {
      if (!validTaskId(caller)) deny("invalid_request");
      return await run(state);
    } catch (err) {
      const reason: EmpireDenialReason = state.cause.reason ?? (err instanceof EmpireDenied ? err.reason : "unavailable");
      if (reason === "unavailable") console.error(JSON.stringify({ msg: "empire_unavailable", action }));
      const security = state.event === undefined ? undefined : notice(state.event);
      const entries: EmpireAuditEntry[] = [{ type: auditType, decision: "DENY", reason, action }];
      if (security !== undefined) {
        entries.push({
          type: EMPIRE_GRANT_AUDIT_TYPES.security_event,
          decision: "DENY",
          reason: security.reason,
          action: security.kind,
          payload: { claims_verified: security.claims_verified, ...(security.jti !== undefined ? { jti: security.jti } : {}), ...(security.empire_id !== undefined ? { empire_id: security.empire_id } : {}) }
        });
      }
      await auditDenial(deps, subjectOf(caller, state.presenter), entries);
      return { ok: false, reason, ...(security !== undefined ? { security_event: security } : {}) };
    }
  };

  /** Alt som skal til for ÉN virksomhet, lest på nytt: medlemskap FØRST, så profil, eierforhold, livssyklus og avstemt nivå. */
  async function evaluate(presenter: Presenter, id: string, taskId: string | undefined): Promise<Evaluated> {
    const facts = await readEntityFacts(deps.pool, presenter.person_id, id);
    const denial = entityDenial(facts);
    if (denial !== undefined) deny(denial);
    const { view } = await reconcileTier(deps.pool, deps.catalog, id, {
      person_id: presenter.person_id,
      source,
      session_id: presenter.conversation_id,
      device_id: presenter.device_id,
      ...(taskId !== undefined ? { task_id: taskId } : {})
    });
    if (!view.resolved || view.stored === null || view.effective_tier === null || view.inputs === null) deny("tier_unresolved");
    if (view.lifecycle !== "active") deny("entity_not_active");
    return { entity_id: id, role: grantRole(facts), tier: view.effective_tier, restricted_finance: hasRestrictedFinance(view.inputs) };
  }

  /**
   * Utstedelsen. Rekkefølgen er ufravikelig: (1) alle virksomhetene er med i eierens empire, (2) epokene leses FØRST (alt som endres etterpå gjør grantet foreldet ved neste verifikasjon),
   * (3) hver virksomhet vurderes på nytt etter øyeblikksbildet, (4) samme nivå og aldri T4, (5) signering og engangsposten skrives sammen med revisjonen. Ingen stille filtrering: ett avslag gir ingen grant.
   * `expectedEmpireEpoch` (rotasjonen) er epoken det forbrukte beviset ble godkjent med: har den flyttet seg siden (f.eks. «tilbakekall alle» eller en endret sammensetning), gis det ikke noe nytt bevis.
   */
  async function issueCore(presenter: Presenter, ids: readonly string[], taskId: string | undefined, cause: DenialCause, expectedEmpireEpoch?: number): Promise<Issued> {
    const composition = await readComposition(deps.pool, home, presenter.person_id);
    if (composition === null) deny("empire_missing");
    const inEmpire = new Set(composition.entries.map((entry) => entry.entity_id));
    if (ids.some((id) => !inEmpire.has(id))) deny("not_in_empire");

    const reading = await createEpochSource({ deps, presenter, cause, taskId }).read({
      user_id: presenter.person_id,
      session_id: presenter.session_grant_id,
      device_key_id: presenter.device_key_fingerprint,
      empire_id: composition.empire_id,
      entity_ids: ids
    });
    if (reading.device_key_revoked) deny("device_revoked");
    if (reading.session_revoked) deny("session_revoked");
    if (expectedEmpireEpoch !== undefined && reading.epochs.empire_epoch !== expectedEmpireEpoch) deny("stale_empire_epoch");

    // Sammensetningen leses på nytt ETTER epoke-øyeblikksbildet: en fjerning mellom de to lesingene er allerede med i bildets epoke og ville ellers blitt stående i grantet.
    const current = await readComposition(deps.pool, home, presenter.person_id);
    const stillIn = new Set((current?.entries ?? []).map((entry) => entry.entity_id));
    if (ids.some((id) => !stillIn.has(id))) deny("not_in_empire");

    const evaluated: Evaluated[] = [];
    for (const id of ids) evaluated.push(await evaluate(presenter, id, taskId));
    const tiers = new Set(evaluated.map((entry) => entry.tier));
    if (tiers.has("T4")) deny("tier_not_grantable");
    if (tiers.size !== 1) deny("tier_mixed");
    const tier = (evaluated[0] as Evaluated).tier;

    const entities = canonicalizeEntities(evaluated.map((entry) => ({ entity_id: entry.entity_id, role: entry.role })));
    const issuedAt = now();
    // Et grant lever aldri lenger enn sesjonsgrantet det utstedes fra.
    const expiresAt = Math.min(issuedAt + EMPIRE_GRANT_MAX_TTL_MS, presenter.session_expires_at_ms);
    if (!(expiresAt > issuedAt)) deny("session_expired");
    const payload: EmpireGrantPayload = {
      schema_version: EMPIRE_GRANT_SCHEMA_VERSION,
      jti: randomBytes(32).toString("base64url"),
      user_id: presenter.person_id,
      session_id: presenter.session_grant_id,
      device_key_id: presenter.device_key_fingerprint,
      empire_id: composition.empire_id,
      entities: [...entities],
      tier,
      membership_epoch: reading.epochs.membership_epoch,
      policy_epoch: reading.epochs.policy_epoch,
      tier_epoch: reading.epochs.tier_epoch,
      empire_epoch: reading.epochs.empire_epoch,
      auth_strength: presenter.auth_strength,
      issued_at: new Date(issuedAt).toISOString(),
      expires_at: new Date(expiresAt).toISOString(),
      entity_set_hash: computeEntitySetHash(entities)
    };
    const grant: EmpireGrant = { ...payload, signature: issuer.sign(empireGrantSigningBytes(payload)) };

    await withTenantTransaction(deps.pool, home, async (client) => {
      await client.query(
        `INSERT INTO empire_sessions
           (jti, tenant_id, person_id, empire_id, session_grant_id, device_id, device_key_fingerprint, entity_set_hash, tier, membership_epoch, policy_epoch, tier_epoch, empire_epoch, source, task_id, issued_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          grant.jti, home, presenter.person_id, grant.empire_id, presenter.session_grant_id, presenter.device_id, presenter.device_key_fingerprint, grant.entity_set_hash, grant.tier,
          grant.membership_epoch, grant.policy_epoch, grant.tier_epoch, grant.empire_epoch, source, taskId ?? null, grant.issued_at, grant.expires_at
        ]
      );
      await auditEmpire(client, deps, { person_id: presenter.person_id, session_id: presenter.conversation_id, device_id: presenter.device_id, ...(taskId !== undefined ? { task_id: taskId } : {}) }, {
        type: EMPIRE_GRANT_AUDIT_TYPES.grant_issued,
        decision: "ALLOW",
        reason: "eligible",
        action: "issue",
        payload: { jti: grant.jti, empire_id: grant.empire_id, tier: grant.tier, entity_ids: evaluated.map((entry) => entry.entity_id), entity_set_hash: grant.entity_set_hash, expires_at: grant.expires_at }
      });
    });
    return { grant, evaluated };
  }

  async function listEntry(presenter: Presenter, id: string, addedAt: string): Promise<ListedEntity> {
    const blank = { entity_id: id, added_at: addedAt, eligible: false, lifecycle: null, tier: null, raise_pending: false, restricted_finance: false } as const;
    const facts = await readEntityFacts(deps.pool, presenter.person_id, id);
    // Medlemskapet først, så profil og eierforhold: uten dem leses ingenting annet i virksomheten.
    const denial = entityDenial(facts);
    if (denial !== undefined && denial !== "entity_not_active") return { ...blank, blocked_by: denial };
    // Kun lesing: et ikke tildelt nivå vises som gulvet det ville fått (utstedelsen tildeler), aldri lavere.
    const view: TierView = await readTierView(deps.pool, deps.catalog, id);
    const tier = view.effective_tier ?? view.floor;
    const blockedBy = denial ?? (!view.resolved ? "tier_unresolved" : tier === "T4" ? "tier_not_grantable" : null);
    return {
      ...blank,
      eligible: blockedBy === null,
      blocked_by: blockedBy,
      lifecycle: view.lifecycle,
      tier,
      raise_pending: view.raise_pending,
      restricted_finance: view.inputs !== null && hasRestrictedFinance(view.inputs)
    };
  }

  return Object.freeze({
    addEntity: (caller: EmpireCaller, input: { readonly entity_id: unknown }) =>
      guarded<CompositionOutcome>(caller, EMPIRE_GRANT_AUDIT_TYPES.composition_denied, "add_entity", async (state) => {
        const presenter = (state.presenter = await requirePresenter(deps, caller, CHANGE_REQUIREMENTS, now()));
        const id = entityId(input.entity_id);
        // Medlemskap, organisasjonsprofil, eierforhold og livssyklus må stemme også ved innmelding (nivået avgjøres først ved utstedelse).
        const denial = entityDenial(await readEntityFacts(deps.pool, presenter.person_id, id));
        if (denial !== undefined) deny(denial);
        const { empire_id, added } = await insertCompositionEntry(deps, presenter, id, caller.task_id);
        return { ok: true, empire_id, changed: added };
      }),

    removeEntity: (caller: EmpireCaller, input: { readonly entity_id: unknown }) =>
      guarded<CompositionOutcome>(caller, EMPIRE_GRANT_AUDIT_TYPES.composition_denied, "remove_entity", async (state) => {
        const presenter = (state.presenter = await requirePresenter(deps, caller, CHANGE_REQUIREMENTS, now()));
        const id = entityId(input.entity_id);
        const { empire_id } = await closeCompositionEntry(deps, presenter, id, caller.task_id);
        return { ok: true, empire_id, changed: true };
      }),

    list: (caller: EmpireCaller) =>
      guarded<ListOutcome>(caller, EMPIRE_GRANT_AUDIT_TYPES.composition_denied, "list", async (state) => {
        const presenter = (state.presenter = await requirePresenter(deps, caller, LIST_REQUIREMENTS, now()));
        const composition = await readComposition(deps.pool, home, presenter.person_id);
        if (composition === null) return { ok: true, empire_id: null, composition_epoch: 0, entities: [] };
        const entities: ListedEntity[] = [];
        for (const entry of composition.entries) entities.push(await listEntry(presenter, entry.entity_id, entry.added_at));
        return { ok: true, empire_id: composition.empire_id, composition_epoch: composition.composition_epoch, entities };
      }),

    issueGrant: (caller: EmpireCaller, input: { readonly entity_ids: unknown }) =>
      guarded<IssueOutcome>(caller, EMPIRE_GRANT_AUDIT_TYPES.grant_denied, "issue", async (state) => {
        const presenter = (state.presenter = await requirePresenter(deps, caller, CHANGE_REQUIREMENTS, now()));
        const { grant } = await issueCore(presenter, entityIdList(input.entity_ids), caller.task_id, state.cause);
        return { ok: true, grant };
      }),

    navigate: (caller: EmpireCaller, input: { readonly grant: unknown; readonly proof: unknown }) =>
      guarded<NavigateOutcome>(caller, EMPIRE_GRANT_AUDIT_TYPES.navigation_denied, "navigate", async (state) => {
        try {
          const presenter = (state.presenter = await requirePresenter(deps, caller, CHANGE_REQUIREMENTS, now()));
          const scope = { deps, presenter, cause: state.cause, taskId: caller.task_id };
          const verification = await verifyEmpireGrant(input.grant, {
            now_ms: now(),
            // Presentatøren kommer fra transportens sesjon og enhetsrad, aldri fra grantet.
            presenter: { session_id: presenter.session_grant_id, device_key_id: presenter.device_key_fingerprint, proof: input.proof as PossessionProof },
            verifier: createGrantVerifier(issuer, presenter),
            epochs: createEpochSource(scope),
            entities: createGrantEntitySource(scope),
            replay: createReplayGuard(scope)
          });
          if (!verification.ok) {
            if (verification.security_event !== undefined) state.event = verification.security_event;
            return deny(verification.reason);
          }
          // Rotasjon: hele kontrollen kjøres på nytt (kallerens tilstand og hver virksomhet) før et nytt grant gis. Feiler den, gis verken oversikt eller grant; det brukte grantet forblir brukt.
          state.cause = {};
          const fresh = (state.presenter = await requirePresenter(deps, caller, CHANGE_REQUIREMENTS, now()));
          const rotated = await issueCore(fresh, verification.proof.entities.map((entity) => entity.entity_id), caller.task_id, state.cause, verification.proof.epochs.empire_epoch);
          await withTenantTransaction(deps.pool, home, (client) =>
            auditEmpire(client, deps, subjectOf(caller, fresh), {
              type: EMPIRE_GRANT_AUDIT_TYPES.navigated,
              decision: "ALLOW",
              reason: "verified",
              action: "navigate",
              payload: { jti: verification.proof.jti, rotated_jti: rotated.grant.jti, empire_id: verification.proof.empire_id, tier: verification.proof.tier }
            })
          );
          return {
            ok: true,
            overview: { empire_id: rotated.grant.empire_id, tier: rotated.grant.tier, entities: rotated.evaluated },
            grant: rotated.grant
          };
        } catch (err) {
          // Verifikatoren fører sin egen hendelse; tilbakekall som stoppes før eller etter den, føres her.
          if (state.event === undefined && err instanceof EmpireDenied && (err.reason === "session_revoked" || err.reason === "device_revoked")) {
            const event = revokedUse(issuer, input.grant, err.reason);
            if (event !== undefined) state.event = event;
          }
          throw err;
        }
      }),

    revokeGrants: (caller: EmpireCaller, input: { readonly jti?: unknown } = {}) =>
      guarded<RevokeOutcome>(caller, EMPIRE_GRANT_AUDIT_TYPES.grant_denied, "revoke", async (state) => {
        const presenter = (state.presenter = await requirePresenter(deps, caller, REVOKE_REQUIREMENTS, now()));
        let jti: string | null = null;
        if (input.jti !== undefined) {
          const parsed = JtiSchema.safeParse(input.jti);
          jti = parsed.success ? parsed.data : deny("invalid_request");
        }
        const revoked = await withTenantTransaction(deps.pool, home, async (client) => {
          // HVERT tilbakekall (ett jti eller alle) øker empire-epoken i SAMME transaksjon, også når ingen rad treffes: et forbrukt bevis kan ha en rotasjon i gang, og etterfølgeren (eller en samtidig utstedelse) ble til før tilbakekallet og blir foreldet. Prisen: eierens andre ubrukte bevis blir også foreldet og må hentes på nytt.
          await client.query("UPDATE empires SET composition_epoch = composition_epoch + 1 WHERE tenant_id = $1 AND person_id = $2", [home, presenter.person_id]);
          const result = await client.query(
            `UPDATE empire_sessions SET revoked_at = clock_timestamp(), revoked_by = $2
              WHERE tenant_id = $1 AND person_id = $2 AND revoked_at IS NULL AND consumed_at IS NULL AND ($3::text IS NULL OR jti = $3)`,
            [home, presenter.person_id, jti]
          );
          await auditEmpire(client, deps, subjectOf(caller, presenter), {
            type: EMPIRE_GRANT_AUDIT_TYPES.grants_revoked,
            decision: "ALLOW",
            reason: "owner_revocation",
            action: "revoke",
            payload: { count: result.rowCount ?? 0, ...(jti !== null ? { jti } : {}) }
          });
          return result.rowCount ?? 0;
        });
        return { ok: true, revoked };
      })
  });
}
