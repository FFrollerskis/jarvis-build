import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import {
  DEVICE_TRUST_AUDIT_TYPES,
  SESSION_GRANT_TTL_MS,
  channelAllowedForDeviceKind,
  derivedGrantExpiryMs,
  evaluateOrgSessionBinding,
  evaluatePolicyVersionBinding,
  isValidPolicyVersion,
  newSessionDecision,
  normalizePortTimeoutMs,
  readPortWithTimeout,
  resolveIdpHealthState,
  type AuthStrength,
  type Channel,
  type CurrentMembershipFacts,
  type IdpHealthSource,
  type MemorySpace,
  type PolicyVersionSource,
  type SessionGrantDenialReason,
  type StepUpBindingMode
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { fingerprintPem, revokeGrantsForDeviceOn } from "./device-service.ts";
import type { CompanyLockService } from "./company-lock-service.ts";
import { TrustAuditDedupe, checkTrustOnIssue, postureEvidenceAggSql, trustCheck, writeTrustObservation, type DeviceTrustGate } from "./device-trust-gate.ts";

/**
 * D-131 (uavhengig arkitektkontroll av PR #79, funn 1): den server-side
 * eieren av `session_grants` - det AVGRENSEDE, REVOKERBARE autorisasjonsbeviset
 * som erstatter «rå `session_id` = autentisert enhet».
 *
 * Se `packages/contracts/src/session-grant.ts` for hvorfor en samtale-ID
 * strukturelt ikke KAN være et autorisasjonsbevis, og migrasjon 053 for
 * datamodellen. Denne klassen fatter ALDRI et autorisasjonsvedtak selv - den
 * lagrer et vedtak `ChannelSessionAuthority`/`VoiceSessionAuthority` allerede
 * har fattet via de kanoniske primitivene, og den håndhever at vedtaket
 * fortsatt gjelder hver gang beviset presenteres.
 */

/** Alt som skal til for å lagre et allerede fattet vedtak. */
export interface SessionGrantIssueInput {
  tenant_id: string;
  person_id: string;
  device_id: string;
  session_id: string;
  memory_space: MemorySpace;
  channel: Channel;
  auth_strength: AuthStrength;
  /**
   * D-131b (uavhengig arkitektkontroll av PR #79, HEAD 72c4d0e - TOCTOU-funn):
   * fingerprinten kalleren SELV nettopp låste (`FOR UPDATE`) og verifiserte
   * i SAMME transaksjon mot den fingerprinten `DeviceService.verifyChallenge()`
   * faktisk beviste besittelse over - se `device-authority.ts`. `issueOn()`
   * leser IKKE lenger `devices` selv: en egen, uavhengig lesing HER var
   * nettopp TOCTOU-hullet (utstedt mot nøkkelen slik den sto PÅ DETTE
   * SENERE tidspunktet, ikke den som ble bevist).
   */
  device_key_fingerprint: string;
  /**
   * WP-MC3 (kun med `orgSessions`; ignorert ellers): et AVLEDET grant (org-switch) kan aldri leve lenger enn kilde-grantet: utløpet er `min(nå + levetid, expires_cap_ms)`, og et tak som allerede er passert nekter utstedelsen. Uten dette kunne en
   * kjede av switcher forlenge det første enhetsbeviset i det uendelige uten at enheten signerte på nytt.
   */
  expires_cap_ms?: number;
  /** WP-MC3 (kun med `orgSessions`): hvordan grantet oppsto, til revisjonsraden (`device_proof` = standard, `org_switch`). */
  origin?: "device_proof" | "org_switch";
}

export interface IssuedSessionGrant {
  grant_token: string;
  expires_at_ms: number;
  /** WP-MC3: finnes KUN med `orgSessions` (utstedt med org-binding); main sin form er uendret uten flagget. `org_bound` er `true` når grantet er bundet til en medlemskapsepoke (kallere som ikke eier epoke-tokenet sjekker det). */
  org_bound?: true;
  membership_epoch?: number;
  policy_version?: number | null;
}

/** Et grant som ER verifisert gyldig NÅ. Aldri konstruerbart fra klientdata. */
export interface VerifiedSessionGrant {
  tenant_id: string;
  person_id: string;
  device_id: string;
  session_id: string;
  memory_space: MemorySpace;
  channel: Channel;
  auth_strength: AuthStrength;
  expires_at_ms: number;
  /**
   * WP-MC3: de tre feltene under finnes KUN med `orgSessions` (flagget PÅ). `membership_epoch`/`policy_version` kun når grantet bærer dem (utstedt med flagget PÅ). `device_key_fingerprint` er hashen av nøkkelen som ble bevist (ingen hemmelighet; trengs av
   * org-switch for å finne SAMME nøkkel i måltenanten). Med flagget AV har objektet nøyaktig main sine åtte felt.
   */
  membership_epoch?: number;
  policy_version?: number;
  device_key_fingerprint?: string;
}

/**
 * WP-MC3: utstedelsen er nektet FØR noe er skrevet (kastes fra `issueOn` med `orgSessions`). `reason` er den GROVE koden klienten kan få (`unknown_membership` for alt som gjelder medlemskap/organisasjon/policy, som i MC-2: ingen lekkasje om hvorfor),
 * `detail` er den faste detaljen som kun går til revisjonsraden. Kalleren (`authorizeProvenDevice`, org-switch) ruller transaksjonen tilbake og reviderer avslaget i en egen transaksjon.
 */
export class OrgSessionIssueDenied extends Error {
  constructor(readonly reason: "unknown_membership" | "idp_degraded", readonly detail: string, readonly audit: Record<string, unknown> = {}) {
    super(`org_session_issue_denied: ${reason}`);
    this.name = "OrgSessionIssueDenied";
  }
}

/**
 * WP-MC3: medlemskapet og organisasjonens tilstand slik databasen sier det NÅ, i ÉN setning (status, vindu, epoke og tilstand fra SAMME øyeblikksbilde). Det er det som gjør at epoken som lagres er den som GJALDT da statusen og vinduet ble vurdert: en
 * endring som kommer etterpå gir et grant som `verify` nekter umiddelbart (fail-safe), aldri et grant bundet til en NYERE epoke enn den som ble validert. Ingen radlås: `SELECT ... FOR SHARE` krever UPDATE-rettighet på tabellen, og runtime-rollen har
 * bevisst kun SELECT/INSERT på `person_tenants` (MC-2; ingen ny rettighet i MC-3). Ingen rad = `exists: false`.
 */
export async function readMembershipFactsOn(client: pg.PoolClient, personId: string, tenantId: string): Promise<CurrentMembershipFacts> {
  const result = await client.query(
    `SELECT pt.status,
            (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started,
            (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired,
            pt.membership_epoch,
            o.lifecycle_state
       FROM person_tenants pt
       LEFT JOIN organizations o ON o.tenant_id = pt.tenant_id
      WHERE pt.person_id = $1 AND pt.tenant_id = $2`,
    [personId, tenantId]
  );
  const row = result.rows[0] as { status: string; started: boolean; not_expired: boolean; membership_epoch: string; lifecycle_state: string | null } | undefined;
  if (row === undefined) return { exists: false, status: null, started: false, not_expired: false, membership_epoch: null, lifecycle_state: null };
  return { exists: true, status: row.status, started: row.started === true, not_expired: row.not_expired === true, membership_epoch: Number(row.membership_epoch), lifecycle_state: row.lifecycle_state };
}

export type SessionGrantVerification =
  | { ok: true; grant: VerifiedSessionGrant }
  | { ok: false; reason: SessionGrantDenialReason };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Databasen holder KUN denne hashen (`session_grants.grant_id`), aldri tokenet.
 * En lekket backup/replika gir derfor ingen brukbar autoritet - nøyaktig samme
 * resonnement som for innrullerings-billettene.
 */
export function grantIdFromToken(token: string): string {
  return sha256Hex(token);
}

/**
 * WP-MC3 (kun med flagget PÅ): main sin verify-setning + grantets binding (`bound_*`) og det databasen sier NÅ om medlemskapet og organisasjonen, i ÉN setning (ett øyeblikksbilde, ett oppslag). `member_started`/`member_not_expired` regnes på databasens
 * klokke (`now()`, samme kilde som `IdentityService.checkAuthorizationOn` i MC-2): et utløp skjer uten at noen rad endres, og epoken alene ville ikke sett det.
 */
const VERIFY_ORG_SQL = `SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength,
                g.device_key_fingerprint, g.revoked_at,
                (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms,
                d.public_key_pem, d.device_kind,
                g.membership_epoch AS bound_epoch, g.policy_version AS bound_policy_version,
                (pt.person_id IS NOT NULL) AS member_exists, pt.status AS member_status,
                (pt.valid_from IS NULL OR pt.valid_from <= now()) AS member_started,
                (pt.valid_to IS NULL OR pt.valid_to > now()) AS member_not_expired,
                pt.membership_epoch AS current_epoch, o.lifecycle_state AS org_state
           FROM session_grants g
           LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id
           LEFT JOIN person_tenants pt ON pt.person_id = g.person_id AND pt.tenant_id = g.tenant_id
           LEFT JOIN organizations o ON o.tenant_id = g.tenant_id
          WHERE g.grant_id = $1`;

/**
 * WP-MC4a (kun med `deviceTrust`): de to setningene over + enhetens tillit (`trust_state`, hvor typen kom fra) og lagret posture-evidens (ÉN jsonb-liste), i SAMME setning (ett øyeblikksbilde, ett oppslag; verify tar ingen radlås). Eneste forskjell fra
 * setningene over er de tre ekstra kolonnene rett etter `d.device_kind` (en test låser det); uten `deviceTrust` kjører de uendrede setningene over.
 */
const TRUST_COLUMNS = `d.trust_state, d.device_kind_source, ${postureEvidenceAggSql("g.tenant_id", "g.device_id")} AS posture_evidence`;
const VERIFY_TRUST_SQL = `SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength,
                g.device_key_fingerprint, g.revoked_at,
                (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms,
                d.public_key_pem, d.device_kind, ${TRUST_COLUMNS}
           FROM session_grants g
           LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id
          WHERE g.grant_id = $1`;
const VERIFY_ORG_TRUST_SQL = `SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength,
                g.device_key_fingerprint, g.revoked_at,
                (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms,
                d.public_key_pem, d.device_kind, ${TRUST_COLUMNS},
                g.membership_epoch AS bound_epoch, g.policy_version AS bound_policy_version,
                (pt.person_id IS NOT NULL) AS member_exists, pt.status AS member_status,
                (pt.valid_from IS NULL OR pt.valid_from <= now()) AS member_started,
                (pt.valid_to IS NULL OR pt.valid_to > now()) AS member_not_expired,
                pt.membership_epoch AS current_epoch, o.lifecycle_state AS org_state
           FROM session_grants g
           LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id
           LEFT JOIN person_tenants pt ON pt.person_id = g.person_id AND pt.tenant_id = g.tenant_id
           LEFT JOIN organizations o ON o.tenant_id = g.tenant_id
          WHERE g.grant_id = $1`;

export interface SessionGrantServiceOptions {
  /**
   * WP-S1 (JARVIS-111): DYBDEFORSVAR for kanalbindingen. Utstedelsen (`authorizeProvenDevice`) er den primære håndhevelsen; i `enforce` sjekker `verify()` i tillegg at grantets kanal fortsatt hører til enhetens type
   * SLIK DEN STÅR NÅ, så et grant utstedt før `enforce` ble slått på (eller før en typeendring) ikke lever ut levetiden sin med en kanal serveren ikke lenger tillater. Kun den eksakte verdien `enforce` nekter; i
   * `observe` (standard) er `verify()` uendret.
   */
  channelBindingMode?: StepUpBindingMode;
  /**
   * WP-MC3 (HF3 MC-3): `true` = org-sesjoner (flagget `JARVIS_MC_ORG_SESSIONS`): `issueOn` binder grantet til medlemskapets epoke (og `policy_version` når en kilde finnes), nekter ikke-brukbart medlemskap/organisasjon og nye høyrisiko-sesjoner under en
   * degradert IdP, og `verify` sammenligner epoken med nåværende. KUN den eksakte verdien `true`; alt annet = main (nøyaktig de gamle SQL-setningene, ingen databaselesing ekstra). `main.ts` gir `orgSessionsRuntime.grants`.
   */
  orgSessions?: boolean | undefined;
  /** WP-MC3 K8: IdP-tilstanden (port; standard `healthy`). Leses kun med `orgSessions`, kun ved utstedelse. Wiring mot en ekte helsekilde er `DEFERRED` (docs/runbooks/WPMC3_ORG_SESSIONS.md). */
  idpHealth?: IdpHealthSource | undefined;
  /** WP-MC3 K4: den gjeldende authority-policyens versjon per tenant (MC-7 implementerer). Uten kilde lagres `policy_version` aldri, og et grant som bærer en versjon nektes (kan ikke verifiseres). */
  policyVersion?: PolicyVersionSource | undefined;
  /**
   * WP-MC3 fiks-runde 1: tidsgrense (ms) for portene som leses INNE I en åpen transaksjon (IdP-helse og policyversjon ved utstedelse, policyversjon i `verify`). En port som ikke svarer innen fristen regnes som utilgjengelig (fail closed:
   * IdP = `degraded_long`, policy = `policy_version_unavailable`/`grant_policy_version_changed`), så den aldri kan holde transaksjonen, enhetslåsen og forbindelsen åpne. Standard `PORT_TIMEOUT_DEFAULT_MS` (250 ms), kappet til `PORT_TIMEOUT_MAX_MS`.
   */
  portTimeoutMs?: number | undefined;
  /**
   * WP-MC4a (HF3 MC-4 del a, flagget `JARVIS_MC_DEVICE_TRUST`): `observe`/`enforce`-gaten (`DeviceTrustService`). Utstedelsen (`issueOn`) og `verify` vurderer enhetens tillit (`trusted`/`limited`/`revoked` + posture-evidens) mot grantets styrke. `enforce` nekter
   * (internt `device_trust_limited`/`device_trust_revoked`/`device_posture_missing`/`device_posture_stale`; klienten får `reauthorization_required`), `observe` skriver kun `device.trust_would_deny`. UTEN gate (flagget AV) kjører utstedelsen og `verify` med
   * NØYAKTIG de gamle setningene (ingen ekstra lesing, ingen ny SQL). `main.ts` gir `deviceTrustRuntime.grants` (tom uten flagget).
   */
  deviceTrust?: DeviceTrustGate | undefined;
  /**
   * WP-MC4b (HF3 MC-4 del b, flagget `JARVIS_MC_COMPANY_LOCK`, krever `orgSessions`): Company Lock. `issueOn` vurderer en NY org-sesjon (hendelse `open`) og `verify` inaktivitets-, alders- og risikolåsen (hendelse `resume`/`request`) mot organisasjonens `security_tier`;
   * `enforce` nekter (`verify`: `grant_company_locked`/`grant_company_step_up`, klienten får `reauthorization_required`; `issueOn` kaster `CompanyLockIssueDenied`), `observe` skriver kun `company_lock.would_deny`. UTEN tjeneste (flagget AV) kjører utstedelsen og `verify` med NØYAKTIG de
   * gamle setningene (ingen ekstra lesing, ingen skriving). `main.ts` gir `companyLockRuntime.grants` (tom uten flagget).
   */
  companyLock?: CompanyLockService | undefined;
}

export class SessionGrantService {
  private readonly orgSessions: boolean;
  private readonly portTimeoutMs: number;
  private readonly trustDedupe = new TrustAuditDedupe();

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: SessionGrantServiceOptions = {}
  ) {
    this.orgSessions = options.orgSessions === true;
    this.portTimeoutMs = normalizePortTimeoutMs(options.portTimeoutMs);
  }

  /**
   * `policy_version` for en NY utstedelse: kilden (hvis konfigurert) sin versjon for tenanten, ellers `null`. Kilden leses med tidsgrense. FAIL CLOSED med faste revisjonskoder (aldri en rå databasefeil, aldri fritekst): en kilde som kaster eller ikke
   * svarer innen fristen = `policy_version_unavailable`; en versjon utenfor 1..2147483647 (int4-kolonnen) = `policy_version_invalid`. Begge er `OrgSessionIssueDenied("unknown_membership")` med detaljen i `audit` (som havner i revisjonen), og begge skjer FØR noe skrives.
   */
  private async policyVersionForIssue(tenantId: string): Promise<number | null> {
    const source = this.options.policyVersion;
    if (source === undefined) return null;
    let version: number | null;
    try {
      version = await readPortWithTimeout(() => source.current(tenantId), this.portTimeoutMs);
    } catch {
      throw new OrgSessionIssueDenied("unknown_membership", "policy_version_unavailable", { detail: "policy_version_unavailable" });
    }
    if (version === null) return null;
    if (!isValidPolicyVersion(version)) throw new OrgSessionIssueDenied("unknown_membership", "policy_version_invalid", { detail: "policy_version_invalid" });
    return version;
  }

  /**
   * WP-MC3 (flagg PÅ): utstedelsen med org-binding. Rekkefølge (alt FØR noe skrives, så et avslag aldri etterlater en rad): (1) IdP-regelen (ingen nye høyrisiko-sesjoner under en degradert IdP), (2) utløpstaket for avledede grants,
   * (3) medlemskap og organisasjon leses i ÉN setning i SAMME transaksjon som INSERT-en, og må være brukbare (samme avgjørelse som `verify`), (4) policyversjonen. Først da skrives grantet med epoken som GJALDT i det øyeblikksbildet.
   */
  private async issueOrgBoundOn(client: pg.PoolClient, input: SessionGrantIssueInput, nowMs: number): Promise<IssuedSessionGrant> {
    // IdP-porten leses med tidsgrense: en kilde som henger kan ikke holde denne transaksjonen (og enhetens radlås) åpen; ingen svar innen fristen = `degraded_long` (fail closed).
    const idp = await resolveIdpHealthState(this.options.idpHealth, this.portTimeoutMs);
    const decision = newSessionDecision(input.auth_strength, idp.state);
    if (!decision.allowed) throw new OrgSessionIssueDenied("idp_degraded", decision.code, { detail: decision.code, idp_state: idp.state, fail_closed: idp.fail_closed });
    if (input.expires_cap_ms !== undefined && !(input.expires_cap_ms > nowMs)) throw new OrgSessionIssueDenied("unknown_membership", "source_grant_expired", { detail: "source_grant_expired" });

    const facts = await readMembershipFactsOn(client, input.person_id, input.tenant_id);
    // Samme avgjørelse som `verify`: et grant bundet til DEN epoken som nå gjelder er gyldig hvis medlemskapet er brukbart og organisasjonen tar imot sesjoner.
    const verdict = evaluateOrgSessionBinding({ membership_epoch: facts.membership_epoch ?? 0, policy_version: null }, facts);
    if (!verdict.ok || facts.membership_epoch === null) {
      const detail = !verdict.ok ? (verdict.reason === "grant_org_not_active" ? `org_${String(facts.lifecycle_state).slice(0, 40)}` : verdict.detail) : "epoch_invalid";
      throw new OrgSessionIssueDenied("unknown_membership", detail, { detail });
    }
    const policyVersion = await this.policyVersionForIssue(input.tenant_id);
    // WP-MC4b (kun med `companyLock`; et avledet grant fra org-switch vurderes av `switchOrg`, ikke her): en NY org-sesjon (hendelse `open`) mot organisasjonens tier, FØR noe skrives.
    if (this.options.companyLock !== undefined && input.origin !== "org_switch") {
      await this.options.companyLock.checkOpenOn(client, { tenant_id: input.tenant_id, person_id: input.person_id, device_id: input.device_id, session_id: input.session_id, auth_strength: input.auth_strength, channel: input.channel }, nowMs);
    }

    // 256 bits entropi. Tokenet vises kun her og i svaret til klienten.
    const token = `grt_${randomBytes(32).toString("base64url")}`;
    const expiresAtMs = derivedGrantExpiryMs(nowMs, SESSION_GRANT_TTL_MS, input.expires_cap_ms);
    await client.query(
      `INSERT INTO session_grants
         (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel,
          auth_strength, device_key_fingerprint, issued_at, expires_at, membership_epoch, policy_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0), to_timestamp($11 / 1000.0), $12, $13)`,
      [
        grantIdFromToken(token), input.tenant_id, input.person_id, input.device_id, input.session_id, input.memory_space, input.channel,
        input.auth_strength, input.device_key_fingerprint, nowMs, expiresAtMs, facts.membership_epoch, policyVersion
      ]
    );
    const subject = { tenant_id: input.tenant_id, person_id: input.person_id, session_id: input.session_id, device_id: input.device_id };
    // Uendret rad (samme type og nyttelast som main): eksisterende lesere av `session_grant.issued` ser ingen forskjell.
    await writeAudit(client, subject, { type: "session_grant.issued", decision: "ALLOW", payload: { channel: input.channel, memory_space: input.memory_space, expires_at_ms: expiresAtMs } });
    // K10: org-bindingen som egen rad (faste felt; ALDRI token, grant-id, nøkkelavtrykk eller andre hemmeligheter).
    await writeAudit(client, subject, {
      type: "session.org_grant_issued",
      decision: "ALLOW",
      payload: { channel: input.channel, memory_space: input.memory_space, expires_at_ms: expiresAtMs, membership_epoch: facts.membership_epoch, policy_version: policyVersion, idp_state: idp.state, origin: input.origin ?? "device_proof" }
    });
    return { grant_token: token, expires_at_ms: expiresAtMs, org_bound: true, membership_epoch: facts.membership_epoch, policy_version: policyVersion };
  }

  /**
   * Utsteder et grant PÅ EN EKSISTERENDE TRANSAKSJONSKLIENT.
   *
   * Kun `...On(client, ...)`-formen finnes med vilje: et grant skal ALDRI
   * kunne bli commitet uten sesjonsraden og audit-raden det hører til (og
   * omvendt). Kalleren eier transaksjonen, slik at et avslag hvor som helst i
   * autorisasjonen ruller ALT tilbake.
   *
   * D-131b (uavhengig arkitektkontroll av PR #79, HEAD 72c4d0e - TOCTOU-funn):
   * `input.device_key_fingerprint` MÅ komme fra en lås+lesing kalleren nettopp
   * gjorde i SAMME transaksjon (`DeviceService.lockDeviceKeyOn()`), sammenlignet
   * mot fingerprinten `verifyChallenge()` faktisk beviste. Denne metoden leser
   * IKKE `devices` selv lenger - det var nettopp den andre, senere, uavhengige
   * lesingen som lot en rotasjon i vinduet mellom bevis og utstedelse smette
   * imellom. Kalleren er ansvarlig for å ALDRI kalle denne uten en gyldig,
   * fersk låst fingerprint - `authorizeProvenDevice()` er den ENESTE kalleren.
   */
  async issueOn(
    client: pg.PoolClient,
    input: SessionGrantIssueInput,
    nowMs: number = Date.now()
  ): Promise<IssuedSessionGrant> {
    // WP-MC4a (kun med `deviceTrust`; ellers INGEN ekstra lesing og ingen ny SQL): enhetens tillit vurderes FØR noe skrives, på samme transaksjon og under radlåsen kalleren allerede har tatt (`lockDeviceKeyOn`). `enforce` kaster
    // `DeviceTrustIssueDenied` (kalleren ruller tilbake og reviderer); `observe` skriver `device.trust_would_deny` og fortsetter.
    const trustGate = this.options.deviceTrust;
    if (trustGate !== undefined) {
      await checkTrustOnIssue(
        client,
        trustGate,
        { tenant_id: input.tenant_id, person_id: input.person_id, device_id: input.device_id, session_id: input.session_id, auth_strength: input.auth_strength, surface: input.origin === "org_switch" ? "switch" : "issue" },
        nowMs
      );
    }
    // WP-MC3: med flagget AV kjører koden under NØYAKTIG som main (samme INSERT, ingen ekstra lesing).
    if (this.orgSessions) return this.issueOrgBoundOn(client, input, nowMs);
    // 256 bits entropi. Tokenet vises kun her og i svaret til klienten.
    const token = `grt_${randomBytes(32).toString("base64url")}`;
    const expiresAtMs = nowMs + SESSION_GRANT_TTL_MS;
    await client.query(
      `INSERT INTO session_grants
         (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel,
          auth_strength, device_key_fingerprint, issued_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0), to_timestamp($11 / 1000.0))`,
      [
        grantIdFromToken(token),
        input.tenant_id,
        input.person_id,
        input.device_id,
        input.session_id,
        input.memory_space,
        input.channel,
        input.auth_strength,
        input.device_key_fingerprint,
        nowMs,
        expiresAtMs
      ]
    );
    await writeAudit(
      client,
      {
        tenant_id: input.tenant_id,
        person_id: input.person_id,
        session_id: input.session_id,
        device_id: input.device_id
      },
      {
        type: "session_grant.issued",
        decision: "ALLOW",
        // ALDRI tokenet, og aldri hashen av det: audit skal dokumentere
        // vedtaket, ikke gjøre det gjenbrukbart for en logg-leser.
        payload: { channel: input.channel, memory_space: input.memory_space, expires_at_ms: expiresAtMs }
      }
    );
    return { grant_token: token, expires_at_ms: expiresAtMs };
  }

  /**
   * Verifiserer et FRAMLAGT grant-token - kalles ved HVERT `/chat`/`/brief`.
   *
   * Klienten sender KUN tokenet: ingen `tenant_id`, `person_id`, `device_id`,
   * `memory_space`, `channel` eller `auth_strength`. Alle disse LESES ut av
   * grant-raden, så det finnes ikke lenger noe identitetsbærende felt en klient
   * kan påstå. Tenanten slås opp med den smale SECURITY DEFINER-funksjonen
   * (migrasjon 053) fordi `session_grants` har `FORCE ROW LEVEL SECURITY` og
   * RLS-konteksten må settes FØR raden kan leses - funksjonen returnerer kun
   * `tenant_id` og avgjør ingenting om gyldighet.
   *
   * `nowMs` er eksplisitt: en tidsavhengig sikkerhetsgrense som leser klokka
   * selv kan ikke testes deterministisk (samme begrunnelse som
   * `voiceAuthorityFromGrant`).
   */
  /**
   * WP-SECFIX20: `passive` = en ren statuslesing (talegatewayens revalidering). Samme nektelser (og samme revisjon av dem), men ingen sideeffekt av et JA: «sist brukt» oppdateres ikke (en åpen mikrofon skal ikke holde en sesjon
   * aktiv for bedriftslåsen) og ingen observe-rader skrives.
   */
  async verify(rawToken: unknown, nowMs: number = Date.now(), options: { passive?: boolean } = {}): Promise<SessionGrantVerification> {
    if (typeof rawToken !== "string" || rawToken.length === 0) {
      return { ok: false, reason: "grant_malformed" };
    }
    const grantId = grantIdFromToken(rawToken);

    const tenantLookup = await this.pool.query<{ tenant_id: string | null }>(
      "SELECT jarvis_session_grant_tenant($1) AS tenant_id",
      [grantId]
    );
    const tenantId = tenantLookup.rows[0]?.tenant_id ?? null;
    if (!tenantId) {
      return { ok: false, reason: "grant_not_found" };
    }

    return withTenantTransaction(this.pool, tenantId, async (client) => {
      // WP-MC4a: med `deviceTrust` leses i tillegg enhetens tillit og posture-evidens i SAMME setning (de to trust-variantene over). Uten gate kjører de gamle setningene uendret (ordrett under).
      const trustGate = this.options.deviceTrust;
      // WP-MC3: med flagget PÅ leses medlemskapet og organisasjonen i SAMME setning (ett øyeblikksbilde; fail closed: en feil her kaster og gir aldri `ok`). AV kjører main sin setning uendret (ordrett under).
      const result = trustGate !== undefined
        ? await client.query(this.orgSessions ? VERIFY_ORG_TRUST_SQL : VERIFY_TRUST_SQL, [grantId])
        : this.orgSessions
        ? await client.query(VERIFY_ORG_SQL, [grantId])
        : await client.query(
        `SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength,
                g.device_key_fingerprint, g.revoked_at,
                (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms,
                d.public_key_pem, d.device_kind
           FROM session_grants g
           LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id
          WHERE g.grant_id = $1`,
        [grantId]
      );
      const row = result.rows[0] as
        | {
            person_id: string;
            device_id: string;
            session_id: string;
            memory_space: MemorySpace;
            channel: Channel;
            auth_strength: AuthStrength;
            device_key_fingerprint: string;
            revoked_at: Date | null;
            expires_at_ms: string;
            public_key_pem: string | null;
            device_kind: string | null;
            // WP-MC3 (kun med flagget PÅ; setningen over leverer dem)
            bound_epoch?: string | null;
            bound_policy_version?: number | null;
            member_exists?: boolean;
            member_status?: string | null;
            member_started?: boolean;
            member_not_expired?: boolean;
            current_epoch?: string | null;
            org_state?: string | null;
            // WP-MC4a (kun med `deviceTrust`; setningene over leverer dem)
            trust_state?: unknown;
            device_kind_source?: unknown;
            posture_evidence?: unknown;
          }
        | undefined;
      // Kan skje hvis `jarvis_session_grant_tenant()` fant en rad som RLS
      // deretter ikke slipper gjennom - behandles som «finnes ikke».
      if (!row) {
        return { ok: false, reason: "grant_not_found" } as const;
      }

      const deny = async (reason: SessionGrantDenialReason, detail?: string): Promise<SessionGrantVerification> => {
        await writeAudit(
          client,
          {
            tenant_id: tenantId,
            person_id: row.person_id,
            session_id: row.session_id,
            device_id: row.device_id
          },
          // WP-MC3: `detail` (fast kode, aldri klientens verdier) finnes kun for org-grunnene med flagget PÅ; alle eldre avslag har nøyaktig main sin rad.
          { type: "session_grant.denied", decision: "DENY", reason, ...(detail !== undefined ? { payload: { detail } } : {}) }
        );
        return { ok: false, reason };
      };

      if (row.revoked_at !== null) {
        return deny("grant_revoked");
      }
      const expiresAtMs = Number(row.expires_at_ms);
      if (expiresAtMs <= nowMs) {
        return deny("grant_expired");
      }
      // DEN STRUKTURELLE TILBAKEKALLINGEN reviewen etterlyste: nøkkelen som ble
      // bevist ved utstedelse må fortsatt være NØYAKTIG den som står registrert.
      // NULL = tilbakekalt enhet; en annen hash = rotert nøkkel. Begge dreper
      // alle utestående grants for enheten uten noen opprydningsjobb.
      if (!row.public_key_pem || fingerprintPem(row.public_key_pem) !== row.device_key_fingerprint) {
        return deny("device_authority_revoked");
      }
      // WP-S1: dybdeforsvar (kun `enforce`): grantets kanal MÅ fortsatt høre til enhetens type slik den står nå. Fail-closed for en type som ikke er i den lukkede listen.
      if (this.options.channelBindingMode === "enforce" && !channelAllowedForDeviceKind(row.device_kind, row.channel)) {
        return deny("channel_not_allowed_for_device_kind");
      }
      // WP-MC4a (kun med `deviceTrust`): enhetens tillit slik den står NÅ (ett øyeblikksbilde fra setningen over) mot grantets styrke. Et grant utstedt FØR en nedgradering (eller før `enforce`) lever dermed ikke ut levetiden sin med mer tillit
      // enn enheten har. Fail closed: manglende/ukjente fakta er `revoked`. `enforce` nekter (`device.trust_denied` + den vanlige `session_grant.denied`); `observe` skriver kun `device.trust_would_deny` (høyst én gang pr vindu pr enhet/klasse/årsak).
      if (trustGate !== undefined) {
        const check = trustCheck(trustGate, { state: row.trust_state, device_kind_source: row.device_kind_source, evidence: row.posture_evidence }, row.auth_strength, nowMs, "verify");
        if (!check.allowed) {
          const subject = { tenant_id: tenantId, person_id: row.person_id, session_id: row.session_id, device_id: row.device_id };
          if (trustGate.mode === "enforce") {
            await writeAudit(client, subject, { type: DEVICE_TRUST_AUDIT_TYPES.denied, decision: "DENY", reason: check.reason, payload: check.payload });
            return deny(check.reason);
          }
          if (options.passive !== true && this.trustDedupe.shouldWrite(`${tenantId}|${row.device_id}|${check.cls}|${check.reason}`, nowMs)) {
            // Fiks-runde 1 (B-L2): best effort i et savepoint (observe endrer aldri svaret, heller ikke når revisjonsskrivingen feiler).
            await writeTrustObservation(client, subject, { type: DEVICE_TRUST_AUDIT_TYPES.would_deny, decision: "ALLOW", reason: check.reason, payload: check.payload });
          }
        }
      }

      const base = {
        tenant_id: tenantId,
        person_id: row.person_id,
        device_id: row.device_id,
        session_id: row.session_id,
        memory_space: row.memory_space,
        channel: row.channel,
        auth_strength: row.auth_strength,
        expires_at_ms: expiresAtMs
      };
      if (!this.orgSessions) return { ok: true, grant: base } as const;

      // WP-MC3 (flagg PÅ): et grant UTEN epoke (utstedt før eller med flagget AV) og uten policyversjon valideres som før. Et grant MED epoke er bundet til medlemskapet det ble utstedt for.
      const boundEpoch = row.bound_epoch === null || row.bound_epoch === undefined ? null : Number(row.bound_epoch);
      const boundPolicy = row.bound_policy_version === null || row.bound_policy_version === undefined ? null : Number(row.bound_policy_version);
      if (boundEpoch !== null) {
        const verdict = evaluateOrgSessionBinding(
          { membership_epoch: boundEpoch, policy_version: boundPolicy },
          {
            exists: row.member_exists === true,
            status: row.member_status ?? null,
            started: row.member_started === true,
            not_expired: row.member_not_expired === true,
            membership_epoch: row.current_epoch === null || row.current_epoch === undefined ? null : Number(row.current_epoch),
            lifecycle_state: row.org_state ?? null
          }
        );
        if (!verdict.ok) return deny(verdict.reason, verdict.detail);
      }
      if (boundPolicy !== null) {
        const source = this.options.policyVersion;
        let current: number | null | "unavailable" | undefined;
        if (source === undefined) {
          current = undefined;
        } else {
          try {
            // Med tidsgrense (samme som ved utstedelse): en kilde som henger kan ikke holde denne transaksjonen og forbindelsen; ingen svar innen fristen = utilgjengelig (nektet).
            current = await readPortWithTimeout(() => source.current(tenantId), this.portTimeoutMs);
          } catch {
            current = "unavailable";
          }
        }
        const policy = evaluatePolicyVersionBinding(boundPolicy, current);
        if (!policy.ok) return deny(policy.reason, current === undefined ? "policy_source_missing" : current === "unavailable" ? "policy_source_unavailable" : "policy_version_mismatch");
      }
      // WP-MC4b (kun med `companyLock`): Company Lock er den SISTE porten (medlemskap, organisasjon og policyversjon avgjør først). `enforce` nekter og rører ikke «sist brukt» (en låst sesjon forblir låst); `observe` reviderer og slipper gjennom.
      const lock = this.options.companyLock;
      if (lock !== undefined) {
        const outcome = await lock.checkVerifyOn(client, {
          grant_id: grantId, tenant_id: tenantId, person_id: row.person_id, device_id: row.device_id, session_id: row.session_id, auth_strength: row.auth_strength, channel: row.channel, expires_at_ms: expiresAtMs
        }, nowMs, { passive: options.passive === true });
        if (!outcome.allowed) return deny(outcome.reason, outcome.detail);
      }
      return {
        ok: true,
        grant: {
          ...base,
          ...(boundEpoch !== null ? { membership_epoch: boundEpoch } : {}),
          ...(boundPolicy !== null ? { policy_version: boundPolicy } : {}),
          device_key_fingerprint: row.device_key_fingerprint
        }
      } as const;
    });
  }

  /**
   * Eksplisitt tilbakekalling av alle utestående grants for én enhet. Kalles
   * ved nøkkelrotasjon (`DeviceEnrollmentService`) i SAMME transaksjon som
   * rotasjonen, slik at det aldri finnes et øyeblikk der den gamle nøkkelens
   * grants og den nye nøkkelen eksisterer samtidig.
   *
   * Fingerprint-sjekken i `verify()` ville uansett ha avvist dem - dette gjør
   * tilbakekallingen SYNLIG og reviderbar i stedet for bare implisitt.
   */
  async revokeForDeviceOn(
    client: pg.PoolClient,
    tenantId: string,
    deviceId: string,
    nowMs: number = Date.now()
  ): Promise<number> {
    return revokeGrantsForDeviceOn(client, tenantId, deviceId, nowMs);
  }
}
