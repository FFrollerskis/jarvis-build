import { randomBytes } from "node:crypto";
import type pg from "pg";
import {
  COMPANY_LOCK_AUDIT_TYPES,
  ORG_ROLES_DAY1_ACTIVE,
  channelAllowedForDeviceKind,
  defaultSwitchMemorySpace,
  displayKindLabel,
  effectiveOrgRoles,
  isValidTenantIdInput,
  membershipUsabilityFromWindow,
  orgLifecycleCapabilities,
  switchRequiresStepUp,
  type CompanyLockDecision,
  type IdentityContext,
  type OrgRole,
  type OrgSwitchDenialCode,
  type SessionGrant,
  type StepUpBindingMode,
  type SwitchStepUpMode,
  type SwitchTargetOrg
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { ownerStepUpSatisfied, type CompanyLockService } from "./company-lock-service.ts";
import type { DeviceService } from "./device-service.ts";
import { DeviceTrustIssueDenied } from "./device-trust-gate.ts";
import { USABLE_MEMBERSHIP_SQL, type IdentityService } from "./identity-service.ts";
import { OrgSessionIssueDenied, type SessionGrantService, type VerifiedSessionGrant } from "./session-grant-service.ts";
import type { SessionService } from "./session-service.ts";
import { listAllTenantIds } from "./tenant-catalog.ts";

/**
 * WP-MC3 (HF3 MC-3, D-MC-19, §3.2, §9.4): org-sesjoner. `OrgSessionService` eier to ting, begge bak flagget `JARVIS_MC_ORG_SESSIONS` (api-ruter finnes kun da):
 *
 *  - `switchOrg`: en org-switch er en NY, server-utstedt `SessionGrant` for måltenanten (aldri en mutasjon av et eksisterende grants tenant). Identiteten kommer ALLTID fra kilde-grantet som kalleren allerede har verifisert (`resolveFromGrant`); kroppen bærer
 *    kun måltenanten (og forespørselen er selvkonsistent, ellers feiler den lukket). Alt skjer i ÉN transaksjon i MÅLTENANTEN (RLS): medlemskapet og organisasjonen leses, step-up-regelen avgjøres, SAMME enhetsnøkkel finnes i måltenanten, et NYTT samtalesegment startes og
 *    grantet utstedes (`SessionGrantService.issueOn` binder epoken og håndhever IdP-regelen). Et avslag skriver ingenting i måltenanten (kun `session.org_switch_denied` i KILDE-tenanten: en utenforstående kan aldri fylle en annen organisasjons revisjon). Kilde-grantet revokeres IKKE
 *    (brukeren kan ha begge åpne), og et avledet grant lever aldri lenger enn kilden (ingen forlengelse av det første enhetsbeviset via en kjede av switcher). Revisjonsradene bærer ÉN tilfeldig, delt `switch_ref` og ingenting avledet av en tenant-id.
 *  - `listMemberships`: kun organisasjoner der personen har et AKTIVT medlemskap innenfor vinduet og organisasjonen tar imot sesjoner, i en klientsikker form (ingen limits, registreringsnummer, andre medlemmer, IdP-felt eller interne id-er).
 *    Den nåværende organisasjonen står alltid først og avkortes aldri bort; avkorting er synlig (advarselen `mc_memberships_truncated`, kun kode og tall).
 *
 * Tenanten utledes ALDRI fra klienten: ingen header, slug eller kropp velger «nåværende» org.
 */

/**
 * En tilfeldig referanse for ÉN switch (16 hex = 64 bit fra `crypto.randomBytes`), delt av begge revisjonsradene (og avslagsraden) så de kan korreleres. ALDRI avledet av en tenant-id: en hash av id-en kunne en gjetter bekrefte mot revisjonen.
 * Fiks-runde 1 (MC4a B-I8): en referanse som består av 16 DESIMALSIFRE som i tillegg består Luhn (ca. 5,4e-5 pr referanse) blir redigert av hemmelighetsskannerens kortnummerregel (`secret-scan.ts`, kjører i `writeAudit`) til `[REDACTED:card_number]`, så revisjonen mistet
 * korrelasjonen og `wpmc3-fix1-switch-audit` flaket. Derfor trekkes det på nytt til referansen har minst ETT a-f-tegn (aldri et rent siffer-løp, som aldri kan treffe kortnummerregelen). Entropien synker med ca. 0,0008 bit (-log2(1 - (10/16)^16): 64 bit blir ca. 63,9992 bit); formen er fortsatt `^[0-9a-f]{16}$`.
 * `random` er injiserbar KUN så testen kan tvinge frem et Luhn-gyldig sifferløp deterministisk.
 */
export function newSwitchRef(random: (size: number) => Buffer = randomBytes): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const ref = random(8).toString("hex");
    if (/[a-f]/.test(ref)) return ref;
  }
  // Uoppnåelig med en ekte tilfeldighetskilde (sannsynlighet (10/16)^16 pr forsøk, 64 forsøk på rad); en defekt kilde gir en fast, gyldig form med a-f-tegn framfor en uendelig løkke.
  return `a${random(8).toString("hex").slice(1)}`;
}

const LIST_CONCURRENCY = 4;
const LIST_MAX = 100;
/** Katalogfunksjonen (`jarvis_list_all_tenant_ids`) gir aldri mer enn 1000 id-er: en full katalog kan ha kuttet bort medlemskap (synlig i loggen). */
const CATALOG_MAX = 1000;
const CANDIDATE_TTL_MS_DEFAULT = 5_000;
const CANDIDATE_MAX_ENTRIES_DEFAULT = 256;

export interface MembershipCandidateCacheOptions {
  /** Levetid i ms (standard 5000). Ugyldig verdi = standard. */
  ttlMs?: number;
  /** Høyeste antall personer (standard 256; eldste byttes ut). Ugyldig verdi = standard. */
  maxEntries?: number;
}

/**
 * En liten per-person cache over KANDIDAT-tenantene til medlemskapslisten (tenantene der personen har en medlemskapsrad, uansett status). Det finnes ingen person -> tenants-oppløsning i databasen (alle oppslag er tenant-skopet, og en ny `SECURITY DEFINER`
 * krever en egen beslutning), så en skanning av katalogen koster én transaksjon pr tenant i systemet; cachen sparer denne skanningen mellom kall i 5 sekunder.
 * Cachen er ALDRI autorisasjon: den inneholder bare tenant-id-er (ingen status, ingen roller), hver kandidat revalideres ferskt ved HVERT kall (brukbart medlemskap, organisasjonens tilstand), og `switch-org` bruker den aldri. Eneste effekt av en foreldet oppføring er at et NYTT
 * medlemskap ikke vises før den utløper (høyst 5 s); et revokert, utløpt eller arkivert medlemskap skjules alltid umiddelbart. Begrenset størrelse (eldste oppføring byttes ut), kun i minnet i én prosess.
 */
export class MembershipCandidateCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, { readonly at: number; readonly tenantIds: readonly string[] }>();

  constructor(options: MembershipCandidateCacheOptions = {}) {
    this.ttlMs = typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 1 ? options.ttlMs : CANDIDATE_TTL_MS_DEFAULT;
    this.maxEntries = typeof options.maxEntries === "number" && Number.isInteger(options.maxEntries) && options.maxEntries >= 1 ? options.maxEntries : CANDIDATE_MAX_ENTRIES_DEFAULT;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Kandidatene (en kopi) hvis oppføringen finnes og er yngre enn levetiden; ellers `undefined` (en utløpt oppføring fjernes). */
  get(personId: string, nowMs: number): string[] | undefined {
    const entry = this.entries.get(personId);
    if (entry === undefined) return undefined;
    if (nowMs - entry.at >= this.ttlMs) {
      this.entries.delete(personId);
      return undefined;
    }
    return [...entry.tenantIds];
  }

  /** Lagrer (erstatter) personens kandidater, fjerner utløpte oppføringer og bytter ut de eldste ved overskridelse av størrelsen. */
  set(personId: string, tenantIds: readonly string[], nowMs: number): void {
    this.entries.delete(personId);
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.at >= this.ttlMs) this.entries.delete(key);
    }
    this.entries.set(personId, { at: nowMs, tenantIds: [...tenantIds] });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export interface OrgSessionServiceDeps {
  pool: pg.Pool;
  devices: DeviceService;
  sessions: SessionService;
  identity: IdentityService;
  /** MÅ være konstruert med `orgSessions: true` (ellers utstedes ingen epoke-bundne grants, og switchen nekter). */
  grants: SessionGrantService;
  /** WP-S1: kun `enforce` nekter en kanal som ikke hører til måltenantens enhetstype (samme modus som `authorizeProvenDevice`); i `observe` (standard) skrives `identity.channel_binding_would_deny` i stedet. */
  channelBindingMode?: StepUpBindingMode | undefined;
  /** `JARVIS_MC_SWITCH_STEPUP` (`always` = step-up for HVER switch). */
  switchStepUp?: SwitchStepUpMode | undefined;
  /** Oppfyller kildeidentiteten step-up (signert enhetsøkt fra en eier-kanal)? Gis av api (`ownerStepUpDenial` i Tool Gateway, som core ikke kan importere). Fail closed: mangler eller kaster = ikke oppfylt. */
  stepUpSatisfied?: ((identity: IdentityContext) => boolean) | undefined;
  /** Mottaker av advarselen `mc_memberships_truncated` (kun kode og tall, aldri id-er). Standard: én JSON-linje på `console.warn`. En logger som kaster velter aldri listen. */
  log?: ((line: Record<string, unknown>) => void) | undefined;
  /** Cachen for medlemskapslistens kandidat-tenants (standard: 5 s, 256 personer). Injiserbar for test. */
  membershipCandidateCache?: MembershipCandidateCache | undefined;
  /**
   * WP-MC4b (flagget `JARVIS_MC_COMPANY_LOCK`): Company Lock for hendelsen `switch`. `enforce` nekter en switch måltenantens tier ikke tillater (ferskt step-up kreves: `step_up_required`; lås/nekt: `company_locked`, klienten får `switch_denied`); `observe` skriver kun `company_lock.would_deny`.
   * Uten tjeneste (flagget AV) er `switchOrg` NØYAKTIG som før (ingen ekstra lesing eller skriving).
   */
  companyLock?: CompanyLockService | undefined;
}

export interface OrgSwitchRequest {
  /** Kilde-identiteten og det VERIFISERTE kilde-grantet (`resolveFromGrant`): aldri fra kroppen. De MÅ være konsistente (tenant, person, enhet, sesjon, kanal, styrke), ellers kastes `OrgSwitchRequestInconsistent`. */
  identity: IdentityContext;
  grant: VerifiedSessionGrant;
  /** UBETRODD: kroppens `target_tenant_id`. Valideres her. */
  target_tenant_id: unknown;
}

export type OrgSwitchOutcome =
  | { ok: true; grant: SessionGrant; session_id: string; identity: IdentityContext; step_up_required: boolean }
  | { ok: false; code: OrgSwitchDenialCode };

export interface OrgMembershipListing {
  tenant_id: string;
  display_name: string;
  relation: "owner_controlled" | "external";
  roles: readonly OrgRole[];
  requires_step_up: boolean;
  org_state: string | null;
  current: boolean;
}

/** Feltene der `identity` og `grant` i en `OrgSwitchRequest` MÅ være like (begge kommer fra det samme verifiserte grantet i `resolveFromGrant`). */
const CONSISTENCY_FIELDS = ["tenant_id", "person_id", "device_id", "session_id", "channel", "auth_strength"] as const;

/**
 * Kastes av `switchOrg` FØR noe leses eller skrives når kilde-identiteten og kilde-grantet ikke er det samme beviset (en kallerfeil: i dag bygger kun ruten forespørselen, fra ett verifisert grant). Fail closed: en switch kan ikke skje på en identitet som
 * ikke er grantets egen, og avslagsraden ville ellers blitt skrevet i en tenant/person ingen har verifisert. Bærer kun feltnavnet (aldri verdier).
 */
export class OrgSwitchRequestInconsistent extends Error {
  constructor(readonly field: (typeof CONSISTENCY_FIELDS)[number]) {
    super(`org_switch_request_inconsistent: ${field}`);
    this.name = "OrgSwitchRequestInconsistent";
  }
}

function assertConsistentRequest(request: OrgSwitchRequest): void {
  for (const field of CONSISTENCY_FIELDS) {
    if (request.identity[field] !== request.grant[field]) throw new OrgSwitchRequestInconsistent(field);
  }
}

/** Kastes inne i måltenant-transaksjonen for å rulle ALT tilbake med en fast kode. */
class SwitchDenied extends Error {
  constructor(readonly code: OrgSwitchDenialCode, readonly audit: Record<string, unknown> = {}, readonly lock?: CompanyLockDecision) {
    super(`org_switch_denied: ${code}`);
    this.name = "SwitchDenied";
  }
}

const defaultWarn = (line: Record<string, unknown>): void => {
  console.warn(JSON.stringify(line));
};

export class OrgSessionService {
  private readonly candidates: MembershipCandidateCache;

  constructor(private readonly deps: OrgSessionServiceDeps) {
    this.candidates = deps.membershipCandidateCache ?? new MembershipCandidateCache();
  }

  private stepUpOk(identity: IdentityContext): boolean {
    try {
      return this.deps.stepUpSatisfied !== undefined && this.deps.stepUpSatisfied(identity) === true;
    } catch {
      return false;
    }
  }

  async switchOrg(request: OrgSwitchRequest, nowMs: number = Date.now()): Promise<OrgSwitchOutcome> {
    // Forespørselen må være selvkonsistent FØR noe annet (også før utløpssjekken og før enhver revisjon): en inkonsistent forespørsel er en kallerfeil, ikke et avslag.
    assertConsistentRequest(request);
    const source = request.identity;
    const targetRaw = request.target_tenant_id;
    const switchRef = newSwitchRef();
    try {
      // K5-rekkefølgen (fail closed): (1) kilde-beviset er ikke utløpt, (2) målet er en gyldig tenant-id (form, ingen kontrolltegn/ugyldig Unicode: aldri et unntak mot databasen), (3) målet er ikke nåværende tenant; så medlemskap, organisasjon, step-up og enhet i måltenanten.
      if (!(request.grant.expires_at_ms > nowMs)) throw new SwitchDenied("source_grant_expired");
      if (!isValidTenantIdInput(targetRaw)) throw new SwitchDenied("target_membership_missing");
      if (targetRaw === source.tenant_id) throw new SwitchDenied("same_tenant");
      return await this.switchInTarget(request, targetRaw, switchRef, nowMs);
    } catch (err) {
      if (!(err instanceof SwitchDenied)) throw err;
      // Revisjon av avslaget i KILDE-tenanten, i en egen transaksjon (alt i måltenanten er rullet tilbake). Fast kode + en tilfeldig referanse; aldri klientens tekst og aldri noe avledet av den oppgitte måltenanten.
      const lockService = this.deps.companyLock;
      await withTenantTransaction(this.deps.pool, source.tenant_id, async (client) => {
        const subject = { tenant_id: source.tenant_id, person_id: source.person_id, session_id: source.session_id, device_id: source.device_id };
        await writeAudit(client, subject, { type: "session.org_switch_denied", decision: "DENY", reason: err.code, payload: { switch_ref: switchRef, ...err.audit } });
        // WP-MC4b (kun med tjeneste): et avslag fra Company Lock har sin egen revisjonsrad (faste koder; aldri måltenantens id).
        if (lockService !== undefined && err.lock !== undefined) {
          await writeAudit(client, subject, { type: COMPANY_LOCK_AUDIT_TYPES.denied, decision: "DENY", reason: err.lock.reason, payload: { ...lockService.switchAuditPayload(err.lock), switch_ref: switchRef } });
        }
      });
      // WP-MC4b: opptelling av org-switch-avslag per (tenant, person) -> signalet `org_switch_denied_repeated` (kun med tjeneste; en feil her endrer aldri svaret).
      if (lockService !== undefined) await lockService.noteSwitchDenied(source.tenant_id, source.person_id, nowMs).catch(() => undefined);
      return { ok: false, code: err.code };
    }
  }

  private async switchInTarget(request: OrgSwitchRequest, target: string, switchRef: string, nowMs: number): Promise<OrgSwitchOutcome> {
    const source = request.identity;
    const person = source.person_id;
    const bindingMode = this.deps.channelBindingMode === "enforce" ? "enforce" : "observe";
    return withTenantTransaction(this.deps.pool, target, async (client) => {
      // 1. Medlemskap og organisasjon i måltenanten (ett oppslag; RLS = kun måltenantens rader). Personen leser kun SIN EGEN rad: en utenforstående får ingenting.
      const found = await client.query(
        `SELECT pt.status,
                (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started,
                (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired,
                t.kind, org.lifecycle_state, org.ownership_relation, org.security_tier, (org.tenant_id IS NOT NULL) AS has_profile
           FROM person_tenants pt
           JOIN tenants t ON t.tenant_id = pt.tenant_id
           LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id
          WHERE pt.person_id = $1 AND pt.tenant_id = $2`,
        [person, target]
      );
      const row = found.rows[0] as
        | { status: string; started: boolean; not_expired: boolean; kind: string; lifecycle_state: string | null; ownership_relation: string | null; security_tier: string | null; has_profile: boolean }
        | undefined;
      if (row === undefined) throw new SwitchDenied("target_membership_missing");
      const usability = membershipUsabilityFromWindow(row.status, row.started === true, row.not_expired === true);
      if (!usability.usable) throw new SwitchDenied("target_membership_unusable", { detail: usability.detail });
      if (row.has_profile === true && !orgLifecycleCapabilities(String(row.lifecycle_state)).sessions_allowed) throw new SwitchDenied("target_org_not_active", { detail: `org_${String(row.lifecycle_state).slice(0, 40)}` });

      // 2. Step-up-regelen (ren funksjon). Kravet røpes aldri for klienten utover `step_up_required`.
      const org: SwitchTargetOrg | null = row.has_profile === true ? { ownership_relation: row.ownership_relation, security_tier: row.security_tier } : null;
      const stepUpRequired = switchRequiresStepUp({ auth_strength: request.grant.auth_strength }, { status: row.status }, org, this.deps.switchStepUp ?? "default");
      if (stepUpRequired && !this.stepUpOk(source)) throw new SwitchDenied("step_up_required", { step_up: true });

      // 3. SAMME nøkkel i måltenanten: enheten som bevistes i kilden (nøkkelavtrykket i kilde-grantet) må være innrullert (og ikke tilbakekalt) for personen i måltenanten, under en annen `device_id`. Raden låses og avtrykket sammenlignes på nytt
      //    (som `authorizeProvenDevice`, D-131b: en samtidig rotasjon kan ikke smette imellom).
      const sourceFingerprint = request.grant.device_key_fingerprint;
      if (typeof sourceFingerprint !== "string" || sourceFingerprint.length === 0) throw new SwitchDenied("target_device_not_enrolled", { detail: "source_fingerprint_missing" });
      const candidate = await client.query(
        `SELECT device_id FROM devices
          WHERE tenant_id = $1 AND person_id = $2 AND revoked_at IS NULL AND public_key_pem IS NOT NULL
            AND encode(sha256(convert_to(public_key_pem, 'UTF8')), 'hex') = $3
          ORDER BY device_id LIMIT 1`,
        [target, person, sourceFingerprint]
      );
      const targetDevice = (candidate.rows[0] as { device_id: string } | undefined)?.device_id;
      if (targetDevice === undefined) throw new SwitchDenied("target_device_not_enrolled");
      const locked = await this.deps.devices.lockDeviceKeyOn(client, { tenant_id: target, person_id: person, device_id: targetDevice });
      if (locked === null || locked.fingerprint !== sourceFingerprint) throw new SwitchDenied("target_device_not_enrolled", { detail: "key_changed" });
      // WP-S1: kanalbinding mot enhetstypen fra SAMME låste lesing. `enforce` nekter; i `observe` (standard) fortsetter alt som før og «ville nektet» revideres under, som i `authorizeProvenDevice`.
      const bindingAllowed = channelAllowedForDeviceKind(locked.device_kind, source.channel);
      if (!bindingAllowed && bindingMode === "enforce") {
        throw new SwitchDenied("target_authorization_failed", { detail: "channel_not_allowed_for_device_kind" });
      }
      // WP-MC4b (kun med `companyLock`): måltenantens tier (Company Lock, hendelse `switch`). Et krav om ferskt step-up er det eksisterende `step_up_required` (eieren signerer på nytt); lås/nekt er `company_locked` (klienten får `switch_denied`). `observe` skriver kun `would_deny`.
      let lockStepUp = false;
      const companyLock = this.deps.companyLock;
      if (companyLock !== undefined) {
        const lock = await companyLock.evaluateSwitchOn(client, {
          tenant_id: target, person_id: person, device_id: targetDevice, source_auth_strength: String(request.grant.auth_strength), source_channel: source.channel, source_expires_at_ms: request.grant.expires_at_ms,
          step_up_satisfied: ownerStepUpSatisfied({ auth_strength: request.grant.auth_strength, channel: source.channel }) && this.stepUpOk(source)
        }, nowMs);
        if (lock.enforced) {
          if (lock.decision.decision === "step_up_required") throw new SwitchDenied("step_up_required", { step_up: true, company_lock: lock.decision.reason }, lock.decision);
          throw new SwitchDenied("company_locked", { company_lock: lock.decision.reason }, lock.decision);
        }
        lockStepUp = companyLock.mode === "enforce" && lock.thresholds.switch_requires_step_up;
      }

      // 4. Fast standard-memory space for måltenanten (aldri overført fra kilden) og den kanoniske person/tenant/enhet/space-sjekken (medlemskap v2).
      const space = defaultSwitchMemorySpace(row.kind);
      if (space === null) throw new SwitchDenied("target_authorization_failed", { detail: "no_default_space" });
      const check = await this.deps.identity.checkAuthorizationOn(client, { person_id: person, tenant_id: target, memory_space: space, device_id: targetDevice });
      if (!check.ok) throw new SwitchDenied("target_authorization_failed", { detail: check.detail ?? check.reason });

      // 5. NYTT segment i måltenanten + nytt grant (IdP-regelen og epoke-bindingen håndheves i `issueOn`). Utløpet kappes til kildens.
      const segment = await this.deps.sessions.startSegmentOn(client, { tenant_id: target, person_id: person, device_id: targetDevice }, source.channel);
      let issued;
      try {
        issued = await this.deps.grants.issueOn(
          client,
          {
            tenant_id: target, person_id: person, device_id: targetDevice, session_id: segment.session_id, memory_space: space, channel: source.channel,
            auth_strength: request.grant.auth_strength, device_key_fingerprint: locked.fingerprint, expires_cap_ms: request.grant.expires_at_ms, origin: "org_switch"
          },
          nowMs
        );
      } catch (err) {
        if (err instanceof OrgSessionIssueDenied) {
          // Hver fast detalj får sin EGEN revisjonskode (aldri den misvisende `target_membership_unusable` for noe som ikke gjelder medlemskapet).
          const code: OrgSwitchDenialCode =
            err.reason === "idp_degraded" ? "idp_degraded"
              : err.detail === "source_grant_expired" ? "source_grant_expired"
                : err.detail === "policy_version_unavailable" || err.detail === "policy_version_invalid" ? "policy_version_unavailable"
                  : "target_membership_unusable";
          throw new SwitchDenied(code, err.audit);
        }
        // WP-MC4a (kun med `JARVIS_MC_DEVICE_TRUST=enforce`: `issueOn` kaster kun da): måltenantens enhet har ikke den tilliten et grant med denne styrken krever (limited/revoked/mangler posture). Alt i måltenanten rulles tilbake; klienten får den
        // vanlige grove koden (`switch_denied`), og kilde-tenantens revisjonsrad `session.org_switch_denied` bærer den interne årsaken og faste koder (aldri noe klienten kan lese).
        if (err instanceof DeviceTrustIssueDenied) throw new SwitchDenied("target_authorization_failed", { detail: err.reason, ...err.audit });
        throw err;
      }
      // Fail closed: en grant-tjeneste uten org-binding (flagget AV der) ville utstedt et grant uten epoke: ALT rulles tilbake.
      if (issued.org_bound !== true) throw new Error("org_sessions_not_enabled_on_grants");

      // 5b. WP-S1 (observe): enhetstypen tillater ikke kanalen, men ingenting nektes; «ville nektet» står i måltenantens revisjon (som `authorizeProvenDevice`: samme type, grunn og felt), så eieren kan gjennomgå det før `enforce`.
      if (!bindingAllowed) {
        await writeAudit(
          client,
          { tenant_id: target, person_id: person, session_id: segment.session_id, device_id: targetDevice },
          { type: "identity.channel_binding_would_deny", decision: "ALLOW", reason: "channel_not_allowed_for_device_kind", payload: { mode: bindingMode, device_kind: displayKindLabel(locked.device_kind), channel: source.channel } }
        );
      }

      // 6. Revisjon på BEGGE sider i samme transaksjon (alt-eller-ingenting): måltenanten (innkommende) og kilde-tenanten (utgående). Ingen token, grant-id eller PII; kun faste felt og den tilfeldige, delte `switch_ref` (ingenting avledet av en tenant-id).
      // (Epoken står i den tilhørende `session.org_grant_issued`-raden som `issueOn` skriver i samme transaksjon; den gjentas ikke her.)
      const facts = { channel: source.channel, memory_space: space, expires_at_ms: issued.expires_at_ms, step_up_required: stepUpRequired || lockStepUp, new_segment: true };
      await writeAudit(client, { tenant_id: target, person_id: person, session_id: segment.session_id, device_id: targetDevice }, { type: "session.org_switch", decision: "ALLOW", payload: { direction: "in", switch_ref: switchRef, ...facts } });
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [source.tenant_id]);
      await writeAudit(client, { tenant_id: source.tenant_id, person_id: person, session_id: source.session_id, device_id: source.device_id }, { type: "session.org_switch", decision: "ALLOW", payload: { direction: "out", switch_ref: switchRef, ...facts } });
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [target]);

      const identity = this.deps.identity.buildContext({ person_id: person, tenant_id: target, memory_space: space, session_id: segment.session_id, device_id: targetDevice, channel: source.channel, auth_strength: request.grant.auth_strength });
      return {
        ok: true as const,
        grant: {
          grant_token: issued.grant_token,
          expires_at_ms: issued.expires_at_ms,
          session_id: segment.session_id,
          person_id: person,
          tenant_id: target,
          device_id: targetDevice,
          memory_space: space,
          channel: source.channel,
          auth_strength: request.grant.auth_strength
        },
        session_id: segment.session_id,
        identity,
        step_up_required: stepUpRequired || lockStepUp
      };
    });
  }

  private warnTruncated(reason: "catalog_full" | "list_capped", limit: number): void {
    try {
      (this.deps.log ?? defaultWarn)({ msg: "mc_memberships_truncated", reason, limit });
    } catch {
      // en logger som feiler skal aldri velte medlemskapslisten
    }
  }

  /**
   * K7: organisasjonene personen (fra det verifiserte grantet) har et brukbart medlemskap i. `person_tenants` har kun tenant-RLS (og ingen person -> tenants-oppløsning finnes), så hver KANDIDAT-tenant leses i sin EGEN transaksjon (kun personens egen rad, 4 om gangen);
   * kandidatene er katalogen (den smale katalogfunksjonen, maks 1000) ved en kald cache, ellers personens egne tenants fra de siste 5 sekundene (`MembershipCandidateCache`), alltid pluss den nåværende tenanten. Hver kandidat revalideres ferskt:
   * brukbart = SAMME fragment som resten av MC-2 (`USABLE_MEMBERSHIP_SQL`: aktiv, innenfor vinduet, org som tar imot sesjoner). Svaret har ingen limits, registreringsnummer, IdP-felt, andre medlemmer eller interne id-er utover det klienten trenger.
   * Den nåværende organisasjonen står ALLTID først (resten sortert på tenant-id) og avkortes aldri bort. Avkorting er synlig: full katalog (1000) og svartaket (100) gir advarselen `mc_memberships_truncated` (kode og tall, ingen id-er).
   */
  async listMemberships(identity: IdentityContext, nowMs: number = Date.now()): Promise<OrgMembershipListing[]> {
    const mode = this.deps.switchStepUp ?? "default";
    const cached = this.candidates.get(identity.person_id, nowMs);
    let candidates: string[];
    if (cached === undefined) {
      candidates = await listAllTenantIds(this.deps.pool, CATALOG_MAX, { quiet: true });
      if (candidates.length >= CATALOG_MAX) this.warnTruncated("catalog_full", CATALOG_MAX);
    } else {
      candidates = cached;
    }
    // Den nåværende organisasjonen er alltid kandidat (grantet er nettopp verifisert for den), selv om katalogen er kappet eller cachen ikke kjenner den.
    if (!candidates.includes(identity.tenant_id)) candidates.push(identity.tenant_id);

    const listings: OrgMembershipListing[] = [];
    const tenantsWithRow: string[] = [];
    for (let i = 0; i < candidates.length; i += LIST_CONCURRENCY) {
      const chunk = candidates.slice(i, i + LIST_CONCURRENCY);
      const rows = await Promise.all(
        chunk.map((tenantId) =>
          withTenantTransaction(this.deps.pool, tenantId, async (client) => {
            const result = await client.query(
              `SELECT pt.tenant_id, t.name, pt.role, pt.org_roles, org.lifecycle_state, org.ownership_relation, org.security_tier, (org.tenant_id IS NOT NULL) AS has_profile,
                      (${USABLE_MEMBERSHIP_SQL}) AS usable
                 FROM person_tenants pt
                 JOIN tenants t ON t.tenant_id = pt.tenant_id
                 LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id
                WHERE pt.person_id = $1 AND pt.tenant_id = $2`,
              [identity.person_id, tenantId]
            );
            return result.rows[0] as { tenant_id: string; name: string; role: string; org_roles: string[] | null; lifecycle_state: string | null; ownership_relation: string | null; security_tier: string | null; has_profile: boolean; usable: boolean } | undefined;
          })
        )
      );
      for (const row of rows) {
        if (row === undefined) continue;
        tenantsWithRow.push(row.tenant_id);
        if (row.usable !== true) continue;
        const org: SwitchTargetOrg | null = row.has_profile === true ? { ownership_relation: row.ownership_relation, security_tier: row.security_tier } : null;
        const day1 = effectiveOrgRoles({ role: row.role, org_roles: row.org_roles }).filter((role) => (ORG_ROLES_DAY1_ACTIVE as readonly string[]).includes(role));
        listings.push({
          tenant_id: row.tenant_id,
          display_name: row.name,
          // En tenant uten profil (personlig / fra før MC-2) er eierens egen; en ukjent relasjon behandles som ekstern (fail closed).
          relation: org === null || org.ownership_relation === "owner_controlled" ? "owner_controlled" : "external",
          roles: day1,
          requires_step_up: switchRequiresStepUp({ auth_strength: identity.auth_strength }, { status: "active" }, org, mode),
          org_state: row.has_profile === true ? row.lifecycle_state : null,
          current: row.tenant_id === identity.tenant_id
        });
      }
    }
    // Kun en SKANNING (kald cache) husker kandidatene: en treff fornyer aldri levetiden, så et nytt medlemskap vises senest etter 5 s.
    if (cached === undefined) this.candidates.set(identity.person_id, tenantsWithRow, nowMs);
    listings.sort((a, b) => (a.current !== b.current ? (a.current ? -1 : 1) : a.tenant_id < b.tenant_id ? -1 : a.tenant_id > b.tenant_id ? 1 : 0));
    if (listings.length > LIST_MAX) {
      this.warnTruncated("list_capped", LIST_MAX);
      return listings.slice(0, LIST_MAX);
    }
    return listings;
  }
}
