import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  RECOVERY_AUDIT_TYPES,
  RECOVERY_RATE_DEFAULTS,
  coolingOffSeconds,
  confirmWindowSeconds,
  evaluateRecoveryRateLimits,
  hashRecoveryCancelToken,
  hashRecoveryConfirmToken,
  isRecoveryKind,
  isStoredId,
  isValidTenantIdInput,
  membershipUsabilityFromWindow,
  newRecoveryCancelToken,
  newRecoveryConfirmToken,
  orgLifecycleCapabilities,
  recoveryAuditPayload,
  recoveryLifetimeSeconds,
  recoveryRateScope,
  recoverySignalOf,
  renderRecoveryMessage,
  type DeviceTrustSignal,
  type RecoveryContactSource,
  type RecoveryInitiationChannel,
  type RecoveryKind,
  type RecoveryNotificationPurpose,
  type RecoveryNotificationRole,
  type RecoveryRateCode,
  type RecoveryRateLimits,
  type RecoveryRecipient,
  type RecoveryRecipientResult,
  type RecoverySignalKind,
  type RecoverySignalSink,
  type RecoveryState,
  type RecoveryVerificationStep
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit, type AuditSubject } from "./audit-writer.ts";
import { CONFIRMATION_IN_FLIGHT_SQL } from "./confirmation-store.ts";
import type { RecoveryNotifier } from "./recovery-notifier.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, DV6, K5/K8/K9, D-MC-14, §4): RECOVERY-tjenesten (runtime-banen). Starter, varsler, nedkjøler, bekrefter, avbryter og utløper en recovery; godkjenning og fullføring er ADMIN-banen (`RecoveryAdminService`, ops-CLI): runtime-rollen kan aldri skrive en godkjenning,
 * aktivere succession eller utstede en innrullingsbillett. Alt er DORMANT bak `JARVIS_MC_RECOVERY` (flagget AV: ingen instans og ingen rute). Tilstandsmaskinen håndheves av databasetriggeren (migrasjon 167); denne klassen er den eneste skriveren og følger de samme kantene.
 *
 * FIKS-RUNDE 1 (A-HIGH-1/B-H1, uavhengig bevist av to reviewere): en UAUTENTISERT start (`POST /recovery/request`; subjektet identifiseres kun av klartekst en angriper kan kjenne) nedgraderer og utløper ALDRI noe ved start. Den oppretter raden, varsler subjektets uavhengige kontakt med TO engangskoder (avbryt og BEKREFT;
 * kun hashene lagres) og venter. Først når kontaktinnehaveren bekrefter (`confirmWithToken`) skjer `recovery_started` (nedgradering av subjektets enheter og utløp av ventende bekreftelser) i SAMME transaksjon som bekreftelsen; en ubekreftet start utløper ved `confirm_deadline` uten å ha rørt noe, og kan aldri gå til
 * godkjenning (kontrakt OG databasetrigger). En operatør-, succession- og autentisert (>= `active`, `trusted` enhet; ruten krever det, fiks-runde 2, A-M2) start nedgraderer ved start, men på SAMME transaksjon som raden: «åpen recovery» leses FØR noe signal (`already_open` rører ingenting), og et signal som feiler ruller raden tilbake (aldri en åpen rad uten nedgraderingen den lover).
 * HVERT forsøk lagres som et tikk (også `already_open`, rategrense, ukjent subjekt og ingen kontakt) i et avgrenset teller-lager med HMAC-nøkler (aldri en rå IP eller id): subjekt, kilde og pause teller alle utfall, mens tenant-taket kun teller utfall mot ekte subjekter (fiks-runde 2, A-M1: ukjente id-er og nektelser teller ikke, så en tredjepart ikke kan tømme tenantens kvote);
 * operatør og succession er unntatt grensene, så en angriper aldri kan sperre en nødstart. Det autentiserte avbruddet (`cancelBySubject`) er FJERNET: en `limited` enhets passive grant kunne avbryte offerets legitime recovery; avbrudd skjer med engangskoden (uavhengig kanal), av operatøren (CLI) eller av eieren.
 *
 * FAIL CLOSED: en varsling som ikke kan leveres er ALDRI stille (`blocked_notification`, forløpet går ikke videre); en `notifying`-rad som står igjen (prosessen døde midt i utsendelsen) blokkeres av `tick()`. Ingen svar er et orakel for kontoens eksistens: forespørselen svarer det samme uansett utfall (ruten
 * pakker det; tjenesten gir koden til den som har lov å vite den). Token og kontakt gjengis aldri i logg, revisjon eller signal.
 */

/** En `notifying`-rad som står lenger enn dette blokkeres (utfallet av utsendelsen er ukjent; aldri stille). 15 min: mange mottakere x to forsøk x 10 s kan overstige de gamle fem minuttene. */
export const RECOVERY_NOTIFY_STALE_MS = 15 * 60_000;
export const RECOVERY_REQUESTED_STALE_MS = 60_000;
/** Teller-lageret ryddes for rader eldre enn dette (lengre enn det lengste vinduet, subjektkvotens 24 timer). */
export const RECOVERY_ATTEMPT_RETENTION_HOURS = 25;
/** `jarvis_list_all_tenant_ids` gir aldri mer enn dette: en full katalog kan ha kuttet bort tenanter (synlig i `tick()`-resultatet). */
export const RECOVERY_TICK_CATALOG_CAP = 1000;

export type RecoveryRequestDenial =
  | "input_invalid" | "membership_unusable" | "no_contact" | "already_open" | "signal_failed" | "cooling_off_invalid" | "confirm_window_invalid" | RecoveryRateCode;

export type RecoveryRequestOutcome =
  | { readonly ok: true; readonly recovery_id: string; readonly kind: RecoveryKind; readonly state: RecoveryState }
  | { readonly ok: false; readonly code: RecoveryRequestDenial };

export interface RecoveryRequestInput {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly kind: RecoveryKind;
  readonly via: RecoveryInitiationChannel;
  /** Kildesesjonens id eller IP: avledes med HMAC (serverhemmelighet) sammen med tenanten (`source_ref`); aldri lagret eller logget i klartekst. */
  readonly source?: string | undefined;
}

/** Utfører etterarbeid (varsler) ETTER at kalleren har fått utfallet: ruten gir en bakgrunnsløper; uten den (ops-CLI, test) kjøres arbeidet inline. Aldri en feil ut (arbeidet fanger selv). */
export type RecoveryDeferred = (task: () => Promise<unknown>) => void;

/** Kroppen til `confirmWithToken` og `cancelWithToken`: koden er en engangshemmelighet (`unknown`: valideres av tjenesten), `defer` (valgfri) flytter varslene om utfallet ut av svaret (A-L1). */
export interface RecoveryTokenInput {
  readonly tenant_id: string;
  readonly recovery_id: string;
  readonly token: unknown;
  readonly defer?: RecoveryDeferred | undefined;
}

/**
 * MC-4a-porten recovery bruker: `recovery_started` på kallerens EKSISTERENDE transaksjon (`DeviceTrustService.handleOn`). Nedgraderingen og raden committer eller ruller tilbake SAMMEN. Et signal som feiler kaster; ingenting er endret.
 */
export interface RecoveryTrustSignals {
  handleOn(client: pg.PoolClient, signal: DeviceTrustSignal): Promise<unknown>;
}

export interface RecoveryServiceOptions {
  readonly pool: pg.Pool;
  readonly notifier: RecoveryNotifier;
  readonly contacts: RecoveryContactSource;
  /** MC-4a: `recovery_started` nedgraderer subjektets enheter (`limited`). Produksjon: `DeviceTrustService`. */
  readonly trustSignals: RecoveryTrustSignals;
  readonly signals?: RecoverySignalSink | undefined;
  /** Konfigurert nedkjøling i sekunder (null/udefinert = standard). Gulvet håndheves (kontrakt + database). */
  readonly coolingOffS?: number | null | undefined;
  /** Konfigurert bekreftelsesfrist i sekunder for en uautentisert start (null/udefinert = standard 24 t; gulv 1 t, tak 7 døgn). */
  readonly confirmWindowS?: number | null | undefined;
  readonly limits?: RecoveryRateLimits | undefined;
  /** Serverhemmeligheten (minst 32 tegn) som `source_ref` og subjektreferansen avledes med (HMAC). Udefinert = en tilfeldig nøkkel per instans (tellerne nullstilles ved omstart). */
  readonly sourceKey?: string | undefined;
  /** Injisert klokke (ms) for rategrenser og utløp i test. Standard: databasens klokke. */
  readonly clock?: (() => number) | undefined;
}

interface RequestRow {
  recovery_id: string;
  person_id: string;
  kind: RecoveryKind;
  state: RecoveryState;
  initiated_via: RecoveryInitiationChannel;
  requested_at_ms: string | number;
}

const MEMBER_SQL = `SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired, org.lifecycle_state, (org.tenant_id IS NOT NULL) AS has_profile
  FROM person_tenants pt LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id WHERE pt.person_id = $1 AND pt.tenant_id = $2`;
const HAS_CONTACT_SQL = "SELECT 1 FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active' LIMIT 1";
const OPEN_SQL = `SELECT recovery_id, initiated_via, (contact_confirmed_at IS NOT NULL) AS confirmed FROM recovery_requests
  WHERE tenant_id = $1 AND person_id = $2 AND state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved') LIMIT 1`;
/**
 * Utfallene som teller mot TENANT-taket (fiks-runde 2, A-M1): forsøk mot ekte, brukbare subjekter. `membership_unusable` (ukjent eller ubrukbar person) og `rate_limited` (en nektelse er selv ingen start) teller IKKE: en tredjepart kunne ellers tømme tenantens uautentiserte kvote med ukjente
 * person-id-er (en kjent tenant-slug er nok) eller med nektede forsøk, og dermed sperre ALL uautentisert selvbetjening i tenanten så lenge angrepet pågikk. Tikkene lagres likevel (kilde-, subjekt- og pausetellerne ser dem), men i en EGEN kategori for `record_cap` (se `RECORD_ATTEMPT_SQL`).
 */
const TENANT_COUNTED_OUTCOMES_SQL = "('started', 'already_open', 'no_contact', 'signal_failed')";
/**
 * Rategrunnlaget fra teller-lageret, for KLASSEN (`via`) forsøket tilhører: kilde teller ALLE utfall fra kilden; tenanten kun de tellende utfallene (`TENANT_COUNTED_OUTCOMES_SQL`).
 * WP-SECFIX6 (R12): SUBJEKT-kvoten og pausen teller (a) STARTEDE forsøk fra enhver kilde og (b) alle utfall fra SAMME kilde som dette forsøket (`$6`). Et nektet forsøk fra en ANNEN kilde bruker dermed aldri opp subjektets egen kvote eller setter dets pause;
 * det telles kun mot den kildens egne grenser (kilde-grensen og kilde-andelen av subjektkvoten). `IS NOT DISTINCT FROM`: forsøk uten kjent kilde (`null`) regnes som samme (ukjente) kilde.
 */
const RATE_SQL = `WITH ref AS (SELECT COALESCE(to_timestamp($1::double precision / 1000.0), clock_timestamp()) AS at)
SELECT (SELECT count(*)::int FROM recovery_attempts a, ref WHERE a.tenant_id = $2 AND a.via = $3 AND a.subject_ref = $4 AND (a.outcome = 'started' OR a.source_ref IS NOT DISTINCT FROM $6) AND a.at > ref.at - make_interval(secs => $5::int)) AS subject_recent,
       (SELECT count(*)::int FROM recovery_attempts a, ref WHERE a.tenant_id = $2 AND a.via = $3 AND a.source_ref = $6 AND a.at > ref.at - make_interval(secs => $7::int)) AS source_recent,
       (SELECT count(*)::int FROM recovery_attempts a, ref WHERE a.tenant_id = $2 AND a.via = $3 AND a.outcome IN ${TENANT_COUNTED_OUTCOMES_SQL} AND a.at > ref.at - make_interval(secs => $8::int)) AS tenant_recent,
       (SELECT EXTRACT(EPOCH FROM (ref.at - max(a.at)))::double precision FROM recovery_attempts a, ref WHERE a.tenant_id = $2 AND a.via = $3 AND a.subject_ref = $4 AND (a.outcome = 'started' OR a.source_ref IS NOT DISTINCT FROM $6) GROUP BY ref.at) AS since_last`;
/**
 * Et teller-tikk. Lagres kun for en KJENT tenant og kun så lenge tenantens rader for klassen OG KATEGORIEN i vinduet er under `record_cap` (lageret vokser aldri uten tak av angriperstyrt input). Kategoriene er de tellende utfallene (`TENANT_COUNTED_OUTCOMES_SQL`) og resten (`membership_unusable`, `rate_limited`):
 * hver har sitt eget tak, så en flom av ukjente person-id-er aldri kan fylle lageret slik at tikkene subjekt-, kilde-, tenant- og pausegrensene hviler på ikke lenger lagres (da ville en angriper først mettet lageret og så gått forbi kvotene). Et mettet tellende lager er alltid også tenant-taket (standard: `record_cap` 120 mot `per_tenant.max` 60).
 * Tidspunktet er databasens klokke (`$9` = den injiserte klokken i test: lesing og skriving av teller-lageret følger samme «nå»).
 */
const RECORD_ATTEMPT_SQL = `WITH ref AS (SELECT COALESCE(to_timestamp($9::double precision / 1000.0), clock_timestamp()) AS at)
INSERT INTO recovery_attempts (tenant_id, attempt_id, at, via, subject_ref, source_ref, outcome)
  SELECT $1, $2, ref.at, $3, $4, $5, $6 FROM ref
   WHERE EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id = $1)
     AND (SELECT count(*) FROM recovery_attempts a WHERE a.tenant_id = $1 AND a.via = $3 AND (a.outcome IN ${TENANT_COUNTED_OUTCOMES_SQL}) = ($6::text IN ${TENANT_COUNTED_OUTCOMES_SQL}) AND a.at > ref.at - make_interval(secs => $7::int)) < $8::int`;
/** Enhetens tillit for en autentisert start (`deviceTrusted`): kun en `trusted`, ikke tilbakekalt enhet som tilhører personen. */
const DEVICE_TRUST_SQL = "SELECT trust_state FROM devices WHERE tenant_id = $1 AND device_id = $2 AND person_id = $3 AND revoked_at IS NULL";
const PRUNE_ATTEMPTS_SQL = `DELETE FROM recovery_attempts WHERE tenant_id = $1 AND at < clock_timestamp() - make_interval(hours => ${RECOVERY_ATTEMPT_RETENTION_HOURS})`;
const EXPIRE_CONFIRMATIONS_SQL = `UPDATE action_confirmations SET status = 'expired' WHERE tenant_id = $1 AND person_id = $2 AND ((status IN ('pending', 'approved') AND consumed_at IS NULL) OR (${CONFIRMATION_IN_FLIGHT_SQL}))`;
const INSERT_REQUEST_SQL = `INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, source_ref, cooling_off_s, expires_at, confirm_deadline, correlation, last_reason_code, succession_trigger, proof_kind, proof_ref)
  VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8::int), CASE WHEN $5 = 'unauthenticated_web' THEN clock_timestamp() + make_interval(secs => $13::int) ELSE NULL END, $9, 'requested', $10, $11, $12)`;
/** En autentisert/operatør-/succession-start avløser en UBEKREFTET uautentisert forespørsel (som aldri har rørt en enhet): en angriper kan ikke holde «én åpen» og dermed sperre en nødstart. */
const SUPERSEDE_SQL = `UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'superseded_by_authenticated'
  WHERE tenant_id = $1 AND person_id = $2 AND initiated_via = 'unauthenticated_web' AND contact_confirmed_at IS NULL AND state IN ('requested', 'notifying', 'cooling_off') RETURNING recovery_id, kind`;
const ROW_SQL = "SELECT recovery_id, person_id, kind, state, initiated_via, (EXTRACT(EPOCH FROM requested_at) * 1000)::bigint AS requested_at_ms FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2";
const STEPS_SQL = "ARRAY(SELECT DISTINCT s FROM unnest(verification_steps || $3::text[]) AS s)";
const OPEN_STATES_SQL = "('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')";

const newRecoveryId = (): string => `rec-${randomUUID()}`;
const newAttemptId = (): string => `att-${randomUUID()}`;

/** Kastes inni transaksjonen når nedgraderingen feiler: hele transaksjonen ruller tilbake (ingen rad uten nedgradering). */
class TrustSignalFailed extends Error {
  constructor() {
    super("recovery_trust_signal_failed");
    this.name = "TrustSignalFailed";
  }
}

/** Et enkelt glidende vindu (kun i prosessen): plattformgrensen for uautentiserte starter som faktisk sender varsler. */
class SlidingCounter {
  private stamps: number[] = [];

  count(nowMs: number, windowMs: number): number {
    this.stamps = this.stamps.filter((t) => t > nowMs - windowMs);
    return this.stamps.length;
  }

  add(nowMs: number, cap: number): void {
    this.stamps.push(nowMs);
    if (this.stamps.length > cap * 2) this.stamps = this.stamps.slice(-cap * 2);
  }
}

export class RecoveryService {
  private readonly limits: RecoveryRateLimits;
  private readonly sourceKey: Buffer;
  private readonly platformCounter = new SlidingCounter();
  private signalFailures = 0;

  constructor(private readonly options: RecoveryServiceOptions) {
    this.limits = options.limits ?? RECOVERY_RATE_DEFAULTS;
    this.sourceKey = options.sourceKey !== undefined && options.sourceKey.length >= 32 ? Buffer.from(options.sourceKey, "utf8") : randomBytes(32);
  }

  /** Tellere (kun lesing): feil i signalmottakeren. Ingen av dem har endret en avgjørelse. */
  stats(): { signal_failures: number } {
    return { signal_failures: this.signalFailures };
  }

  /**
   * Minstekravet til enhetens tillit for en AUTENTISERT start (fiks-runde 2, A-M2; ruten sjekker i tillegg at styrken er over `passive`): enheten grantet tilhører er `trusted`, ikke tilbakekalt og eid av personen. En `limited` enhet (en tapt eller stjålet enhet etter en recovery) har fortsatt lov til å holde et passivt
   * lesegrant (MC-4a), men kan ikke starte en recovery som nedgraderer ALLE subjektets enheter. En ukjent enhet er aldri `trusted` (fail closed). En databasefeil kastes (ruten svarer da det faste 202-svaret, som for enhver intern feil).
   */
  async deviceTrusted(tenantId: string, personId: string, deviceId: string): Promise<boolean> {
    if (!isValidTenantIdInput(tenantId) || !isStoredId(personId) || !isStoredId(deviceId)) return false;
    return withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const row = (await client.query(DEVICE_TRUST_SQL, [tenantId, deviceId, personId])).rows[0] as { trust_state: unknown } | undefined;
      return row !== undefined && row.trust_state === "trusted";
    });
  }

  /**
   * Etterarbeidet (varslene om en bekreftelse eller et avbrudd) etter at utfallet er avgjort. Fiks-runde 2, A-L1: ruten sender `defer` (bakgrunn), så en treg transport aldri gjør svaret til en RIKTIG kode målbart tregere enn svaret til en gal kode (en feil kode sender aldri noe).
   * Uten `defer` (ops-CLI og test) kjøres arbeidet inline og er ferdig når kallet returnerer.
   */
  private async afterwards(defer: RecoveryDeferred | undefined, task: () => Promise<unknown>): Promise<void> {
    if (defer === undefined) {
      await task();
      return;
    }
    defer(task);
  }

  private nowMsOrNull(): number | null {
    if (this.options.clock === undefined) return null;
    const now = this.options.clock() as unknown;
    return typeof now === "number" && Number.isFinite(now) ? now : null;
  }

  /** HMAC (SHA-256, hex) av en verdi i et eget domene og sammen med tenanten: `source_ref` og subjektreferansen. Aldri reverserbar fra databasen alene. */
  private ref(domain: "source" | "subject", tenantId: string, value: string): string {
    return createHmac("sha256", this.sourceKey).update(`${domain}${String.fromCharCode(31)}${tenantId}${String.fromCharCode(31)}${value}`, "utf8").digest("hex");
  }

  async emit(kind: RecoverySignalKind, tenantId: string, code: string, extra: { recovery_id?: string; person_id?: string; count?: number } = {}): Promise<void> {
    const sink = this.options.signals;
    if (sink === undefined) return;
    try {
      await sink.emit(recoverySignalOf(kind, tenantId, code, Date.now(), extra));
    } catch {
      this.signalFailures += 1;
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // request
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Starter en recovery: (1) leser medlemskap, kontakt, åpen recovery og rategrunnlag (en lesetransaksjon), (2) avgjør FØR noe skrives (`already_open` og rategrenser rører ingenting), (3) oppretter raden; en autentisert start nedgraderer subjektets enheter og utløper ventende bekreftelser på SAMME transaksjon (feiler det,
   * ruller raden tilbake), en uautentisert start rører ingen enhet. Varslingen er `advance` (et eget steg, så en forespørsel ikke venter på nettverket). `succession` startes aldri her (kun `SuccessionService`).
   */
  async request(input: RecoveryRequestInput): Promise<RecoveryRequestOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || !isStoredId(input.person_id) || !isRecoveryKind(input.kind) || input.kind === "succession") return { ok: false, code: "input_invalid" };
    return this.createRequest(input, input.kind);
  }

  /**
   * Delt av `request` og `SuccessionService`: samme sjekker, samme trinn; kind-spesifikke krav (succession) er kalleren sitt ansvar FØR dette. Nedkjølingen for en succession velges per start (`extra.cooling_off_s`; null = standard 72 t; gulv 24 t) og er
   * IKKE det samme som den konfigurerte nedkjølingen for vanlig recovery (`JARVIS_MC_RECOVERY_COOLING_OFF_S`, 1 t til 30 døgn): en kort konfigurasjon for vanlig recovery skal aldri gjøre en succession umulig, og aldri forkorte den.
   */
  async createRequest(input: RecoveryRequestInput, kind: RecoveryKind, extra?: { readonly succession?: { readonly trigger: string; readonly proof_kind: string; readonly proof_ref: string }; readonly cooling_off_s?: number | null }): Promise<RecoveryRequestOutcome> {
    const { tenant_id: tenantId, person_id: personId, via } = input;
    const scope = recoveryRateScope(via, kind);
    const unauthenticated = via === "unauthenticated_web";
    const sourceRef = input.source === undefined || input.source === "" ? null : this.ref("source", tenantId, input.source);
    const subjectRef = this.ref("subject", tenantId, personId);
    const cooling = coolingOffSeconds(kind, kind === "succession" ? (extra?.cooling_off_s ?? null) : (this.options.coolingOffS ?? null));
    if (!cooling.ok) return { ok: false, code: "cooling_off_invalid" };
    const confirm = confirmWindowSeconds(this.options.confirmWindowS ?? null);
    if (!confirm.ok) return { ok: false, code: "confirm_window_invalid" };
    const limits = this.limits;

    const checks = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const member = (await client.query(MEMBER_SQL, [personId, tenantId])).rows[0] as { status: string; started: boolean; not_expired: boolean; lifecycle_state: string | null; has_profile: boolean } | undefined;
      const usable = member !== undefined && membershipUsabilityFromWindow(member.status, member.started === true, member.not_expired === true).usable
        && (member.has_profile !== true || orgLifecycleCapabilities(String(member.lifecycle_state)).sessions_allowed);
      const hasContact = (await client.query(HAS_CONTACT_SQL, [tenantId, personId])).rowCount === 1;
      const open = (await client.query(OPEN_SQL, [tenantId, personId])).rows[0] as { recovery_id: string; initiated_via: RecoveryInitiationChannel; confirmed: boolean } | undefined;
      const rate = scope.exempt
        ? null
        : (await client.query(RATE_SQL, [this.nowMsOrNull(), tenantId, via, subjectRef, limits.per_subject.window_s, sourceRef, limits.per_source.window_s, limits.per_tenant.window_s])).rows[0] as { subject_recent: number; source_recent: number; tenant_recent: number; since_last: number | null };
      return { usable, hasContact, open, rate };
    });

    /**
     * Teller forsøket (alle utfall; unntatt operatør/succession) og skriver en eventuell revisjonsrad, i én transaksjon. En feil her endrer aldri svaret. Revisjonsraden for et AVVIST forsøk skrives kun når tikket faktisk ble lagret (lageret er avgrenset av `record_cap`):
     * en uautentisert flom kan aldri få `audit_events` til å vokse uten tak (tellerne og signalet viser fortsatt flommen). Unntatte starter (operatør/succession) har ingen tikk og revideres alltid (lavt volum, manuelt).
     */
    const record = async (outcome: "already_open" | "rate_limited" | "no_contact" | "membership_unusable" | "signal_failed", audit?: { readonly type: string; readonly reason: string }): Promise<void> => {
      if (scope.exempt && audit === undefined) return;
      await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        let stored = scope.exempt;
        if (!scope.exempt && (via === "unauthenticated_web" || via === "authenticated_session")) {
          stored = ((await client.query(RECORD_ATTEMPT_SQL, [tenantId, newAttemptId(), via, subjectRef, sourceRef, outcome, limits.per_tenant.window_s, limits.per_tenant.record_cap, this.nowMsOrNull()])).rowCount ?? 0) === 1;
        }
        if (audit !== undefined && stored) {
          await writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: audit.type, decision: "DENY", reason: audit.reason, payload: recoveryAuditPayload({ kind, state: "requested", via, code: audit.reason }) });
        }
      }).catch(() => undefined);
    };

    if (!checks.usable) {
      await record("membership_unusable");
      return { ok: false, code: "membership_unusable" };
    }
    // Rategrensene FØR alt annet arbeid (også før kontaktkontrollen): en flom mot personer uten kontakt skal nektes av kvoten, ikke løpe fritt som `no_contact`. Alle utfall er et tikk (men tenant-taket teller kun utfall mot ekte subjekter: `TENANT_COUNTED_OUTCOMES_SQL`).
    if (!scope.exempt && checks.rate !== null) {
      const nowMs = this.nowMsOrNull() ?? Date.now();
      const verdict = evaluateRecoveryRateLimits(
        {
          subject_recent: Number(checks.rate.subject_recent), source_recent: Number(checks.rate.source_recent), tenant_recent: Number(checks.rate.tenant_recent),
          platform_recent: scope.platform ? this.platformCounter.count(nowMs, limits.platform.window_s * 1000) : 0,
          seconds_since_last_subject_attempt: checks.rate.since_last === null || checks.rate.since_last === undefined ? null : Number(checks.rate.since_last)
        },
        limits, scope
      );
      if (!verdict.ok) {
        await record("rate_limited", { type: RECOVERY_AUDIT_TYPES.rate_limited, reason: verdict.code });
        await this.emit("recovery_rate_limited", tenantId, verdict.code, { person_id: personId });
        return { ok: false, code: verdict.code };
      }
    }
    // En uautentisert forespørsel krever en AKTIV, testet kontakt: uten den finnes ingen uavhengig vei for bekreftelse og avbrudd. Uten kontakt må recoveryen startes fra en autentisert sesjon eller av operatøren.
    if (unauthenticated && !checks.hasContact) {
      await record("no_contact");
      return { ok: false, code: "no_contact" };
    }
    // «Åpen recovery» avgjøres FØR noe skrives eller signaleres: en forespørsel som avvises som `already_open` rører INGENTING (A-HIGH-1). Unntak: en ubekreftet uautentisert forespørsel (har aldri rørt en enhet) avløses av en operatør-/succession-/autentisert start.
    const supersede = !unauthenticated && checks.open !== undefined && checks.open.initiated_via === "unauthenticated_web" && !checks.open.confirmed;
    if (checks.open !== undefined && !supersede) {
      await record("already_open", { type: RECOVERY_AUDIT_TYPES.blocked, reason: "already_open" });
      await this.emit("recovery_conflict", tenantId, "already_open", { person_id: personId });
      return { ok: false, code: "already_open" };
    }

    const recoveryId = newRecoveryId();
    const correlation = `corr-${randomUUID()}`;
    let superseded: Array<{ recovery_id: string; kind: RecoveryKind }> = [];
    try {
      superseded = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const replaced = supersede ? ((await client.query(SUPERSEDE_SQL, [tenantId, personId])).rows as Array<{ recovery_id: string; kind: RecoveryKind }>) : [];
        for (const row of replaced) {
          await writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.cancelled, decision: "ALLOW", reason: "superseded_by_authenticated", payload: recoveryAuditPayload({ kind: row.kind, state: "cancelled", code: "superseded_by_authenticated", recovery_id: row.recovery_id }) });
        }
        if (!unauthenticated) {
          // Subjektets enheter nedgraderes på SAMME transaksjon som raden: feiler det, rulles alt tilbake (aldri en åpen recovery uten nedgradering, og aldri en nedgradering uten recovery).
          try {
            await this.options.trustSignals.handleOn(client, { kind: "recovery_started", tenant_id: tenantId, scope: { kind: "person", person_id: personId }, correlation });
          } catch {
            throw new TrustSignalFailed();
          }
          // Ventende (og godkjente, ubrukte) klasse D-bekreftelser for subjektet utløper med en fast årsak: en kompromittert sesjon kan ikke la en gammel godkjenning gå gjennom mens en recovery pågår.
          await client.query(EXPIRE_CONFIRMATIONS_SQL, [tenantId, personId]);
        }
        await client.query(INSERT_REQUEST_SQL, [
          tenantId, recoveryId, personId, kind, via, sourceRef, cooling.seconds, recoveryLifetimeSeconds(kind, cooling.seconds), correlation,
          extra?.succession?.trigger ?? null, extra?.succession?.proof_kind ?? null, extra?.succession?.proof_ref ?? null, confirm.seconds
        ]);
        await writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.requested, decision: "ALLOW", reason: "requested", payload: recoveryAuditPayload({ kind, state: "requested", via, recovery_id: recoveryId }) });
        if (!scope.exempt) await client.query(RECORD_ATTEMPT_SQL, [tenantId, newAttemptId(), via, subjectRef, sourceRef, "started", limits.per_tenant.window_s, limits.per_tenant.record_cap, this.nowMsOrNull()]);
        return replaced;
      });
    } catch (err) {
      if (err instanceof TrustSignalFailed) {
        await record("signal_failed");
        await this.emit("recovery_blocked_notification", tenantId, "signal_failed", { person_id: personId });
        return { ok: false, code: "signal_failed" };
      }
      if ((err as { code?: string }).code === "23505") {
        await record("already_open", { type: RECOVERY_AUDIT_TYPES.blocked, reason: "already_open" });
        await this.emit("recovery_conflict", tenantId, "already_open", { person_id: personId });
        return { ok: false, code: "already_open" };
      }
      throw err;
    }
    if (unauthenticated) this.platformCounter.add(this.nowMsOrNull() ?? Date.now(), limits.platform.max);
    for (const row of superseded) {
      await this.emit("recovery_cancelled", tenantId, "superseded_by_authenticated", { recovery_id: row.recovery_id, person_id: personId });
      await this.notifyEvent(tenantId, row.recovery_id, personId, row.kind, "cancelled");
    }
    await this.emit(kind === "succession" ? "succession_started" : "recovery_started", tenantId, kind === "succession" ? "succession_started" : "recovery_started", { recovery_id: recoveryId, person_id: personId });
    return { ok: true, recovery_id: recoveryId, kind, state: "requested" };
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // advance: varsling og nedkjøling
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Løser mottakerne for en recovery: plattformen (påkrevd), subjektets kontakt (valgfri) og de andre org-eierne (valgfri). */
  async plan(tenantId: string, personId: string): Promise<{ platform: RecoveryRecipientResult; subject: RecoveryRecipientResult; owners: readonly RecoveryRecipientResult[] }> {
    const contacts = this.options.contacts;
    const safe = async (read: () => Promise<RecoveryRecipientResult>): Promise<RecoveryRecipientResult> => {
      try {
        return await read();
      } catch {
        return { status: "unavailable", code: "contact_unavailable" };
      }
    };
    const platform = await safe(() => contacts.platform());
    const subject = await safe(() => contacts.forPerson(tenantId, personId, "subject"));
    let owners: readonly RecoveryRecipientResult[];
    try {
      owners = await contacts.orgOwners(tenantId, personId);
    } catch {
      owners = [{ status: "unavailable", code: "contact_unavailable" }];
    }
    return { platform, subject, owners };
  }

  /**
   * Varsler og starter nedkjølingen: `requested -> notifying` (engangstokenenes hasher settes; køen av varsler skrives), utsendelsen, så `cooling_off` (alle levert; databasen setter sluttiden fra sin klokke) eller `blocked_notification` (minst én feilet, eller plattformmottakeren finnes ikke).
   * En UAUTENTISERT start får i tillegg en bekreftelseskode (kun subjektets kontakt får den, sammen med avbryt-koden) og krever at subjektets melding er levert; for en succession er subjektets melding forsøkt men ikke blokkerende (et dødt nummer skal ikke gjøre en nødarv umulig), men minst én eier-varsling (en annen eiers
   * eller subjektets egen: subjektet er selv en eier) må være levert i tillegg til plattformen.
   * Idempotent: kun en `requested`-rad flyttes. Kodene vises KUN i meldingen til subjektets egen kontakt og holdes ellers ikke noe sted.
   */
  async advance(tenantId: string, recoveryId: string): Promise<{ readonly ok: true; readonly state: RecoveryState } | { readonly ok: false; readonly code: "not_found" | "not_requested" }> {
    if (!isValidTenantIdInput(tenantId)) return { ok: false, code: "not_found" };
    const row = await this.load(tenantId, recoveryId);
    if (row === null) return { ok: false, code: "not_found" };
    if (row.state !== "requested") return { ok: false, code: "not_requested" };
    const plan = await this.plan(tenantId, row.person_id);
    const unauthenticated = row.initiated_via === "unauthenticated_web";
    const succession = row.kind === "succession";
    const token = newRecoveryCancelToken();
    const tokenHash = hashRecoveryCancelToken(token) as string;
    const confirmToken = unauthenticated ? newRecoveryConfirmToken() : null;
    const confirmHash = confirmToken === null ? null : (hashRecoveryConfirmToken(confirmToken) as string);
    const purpose: RecoveryNotificationPurpose = succession ? "succession_requested" : "requested";

    // Køen: platform (påkrevd) først, så subjektet, så org-eierne. `unavailable` er en feilet rad (aldri hoppet over); `none` for subjekt/eiere er ingen rad.
    interface Planned { role: RecoveryNotificationRole; result: RecoveryRecipientResult }
    const planned: Planned[] = [];
    if (plan.platform.status === "found") planned.push({ role: "platform", result: plan.platform });
    if (plan.subject.status !== "none") planned.push({ role: "subject", result: plan.subject });
    for (const owner of plan.owners) if (owner.status !== "none") planned.push({ role: "org_owner", result: owner });
    const platformKind = plan.platform.status === "found" ? plan.platform.recipient.kind : "sms";

    const claimed = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query(
        "UPDATE recovery_requests SET state = 'notifying', cancel_token_hash = $3, confirm_token_hash = $4, last_reason_code = 'notifications_queued' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'requested'",
        [tenantId, recoveryId, tokenHash, confirmHash]
      );
      if ((moved.rowCount ?? 0) !== 1) return false;
      let seq = 0;
      for (const item of planned) {
        seq += 1;
        const recipient = item.result.status === "found" ? item.result.recipient : null;
        await client.query(
          "INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, contact_ref, channel_kind, purpose) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [tenantId, recoveryId, seq, item.role, recipient?.contact_id ?? null, recipient?.kind ?? platformKind, purpose]
        );
      }
      return true;
    });
    if (!claimed) return { ok: false, code: "not_requested" };

    if (plan.platform.status !== "found") {
      // Plattformmottakeren er påkrevd: uten den finnes ingen uavhengig varsling. Aldri stille.
      return this.block(tenantId, recoveryId, row, plan.platform.status === "none" ? "no_recipient" : "notification_failed");
    }
    // En uautentisert start MÅ kunne bekreftes av kontaktinnehaveren: uten en funnet subjektkontakt finnes ingen vei videre (fail closed).
    if (unauthenticated && plan.subject.status === "none") return this.block(tenantId, recoveryId, row, "no_recipient");

    const occurredAt = new Date().toISOString();
    const delivered: RecoveryNotificationRole[] = [];
    let failed = 0;
    let seq = 0;
    for (const item of planned) {
      seq += 1;
      let outcome: string | null = null;
      if (item.result.status !== "found") {
        outcome = item.result.status === "unavailable" ? sanitizeCode(item.result.code) : "no_recipient";
      } else {
        let text: string;
        try {
          text = renderRecoveryMessage({
            purpose, role: item.role, kind: row.kind, recovery_id: recoveryId, tenant_id: tenantId, occurred_at: occurredAt,
            ...(item.role === "subject" ? { cancel_token: token, ...(confirmToken !== null ? { confirm_token: confirmToken } : {}) } : {})
          });
        } catch {
          outcome = "message_invalid";
          text = "";
        }
        if (outcome === null) {
          const result = await this.options.notifier.deliver(item.result.recipient as RecoveryRecipient, text);
          outcome = result.ok ? null : result.code;
        }
      }
      if (outcome === null) delivered.push(item.role);
      // Subjektets melding for en succession er forsøkt men ikke blokkerende.
      else if (!(succession && item.role === "subject")) failed += 1;
      await withTenantTransaction(this.options.pool, tenantId, (client) =>
        client.query("UPDATE recovery_notifications SET state = $4, outcome_code = $5 WHERE tenant_id = $1 AND recovery_id = $2 AND seq = $3 AND state = 'queued'", [tenantId, recoveryId, seq, outcome === null ? "sent" : "failed", outcome])
      );
    }
    // En succession krever i tillegg til plattformen minst én levert eier-varsling (en annen eiers eller subjektets egen: subjektet er selv en eier).
    const deliveredOwnerSide = delivered.filter((role) => role === "org_owner" || role === "subject").length;
    if (failed > 0 || delivered.length === 0 || (succession && deliveredOwnerSide === 0)) return this.block(tenantId, recoveryId, row, "notification_failed");
    const steps: RecoveryVerificationStep[] = ["platform_notified", ...(delivered.includes("org_owner") ? (["org_owner_notified"] as const) : []), ...(delivered.includes("subject") ? (["subject_contact_notified"] as const) : [])];
    return withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query(
        `UPDATE recovery_requests SET state = 'cooling_off', verification_steps = ${STEPS_SQL}, last_reason_code = 'notifications_delivered' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'notifying'`,
        [tenantId, recoveryId, steps]
      );
      if ((moved.rowCount ?? 0) !== 1) return { ok: false as const, code: "not_requested" as const };
      const subject: AuditSubject = { tenant_id: tenantId, person_id: row.person_id };
      await writeAudit(client, subject, { type: RECOVERY_AUDIT_TYPES.notified, decision: "ALLOW", reason: "notifications_delivered", payload: { ...recoveryAuditPayload({ kind: row.kind, state: "cooling_off", recovery_id: recoveryId, steps }), sent: delivered.length } });
      await writeAudit(client, subject, { type: RECOVERY_AUDIT_TYPES.cooling_off, decision: "ALLOW", reason: "notifications_delivered", payload: recoveryAuditPayload({ kind: row.kind, state: "cooling_off", recovery_id: recoveryId, steps }) });
      return { ok: true as const, state: "cooling_off" as const };
    });
  }

  private async block(tenantId: string, recoveryId: string, row: RequestRow, reason: "no_recipient" | "notification_failed") {
    await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query("UPDATE recovery_requests SET state = 'blocked_notification', last_reason_code = $3 WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'notifying'", [tenantId, recoveryId, reason]);
      if ((moved.rowCount ?? 0) === 1) {
        await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason, payload: recoveryAuditPayload({ kind: row.kind, state: "blocked_notification", code: reason, recovery_id: recoveryId }) });
      }
    });
    await this.emit("recovery_blocked_notification", tenantId, reason, { recovery_id: recoveryId, person_id: row.person_id });
    return { ok: true as const, state: "blocked_notification" as const };
  }

  /** `request` + `advance` (CLI og test). */
  async requestAndAdvance(input: RecoveryRequestInput): Promise<RecoveryRequestOutcome> {
    const out = await this.request(input);
    if (!out.ok) return out;
    const advanced = await this.advance(input.tenant_id, out.recovery_id);
    return { ok: true, recovery_id: out.recovery_id, kind: out.kind, state: advanced.ok ? advanced.state : out.state };
  }

  private async load(tenantId: string, recoveryId: string): Promise<RequestRow | null> {
    return withTenantTransaction(this.options.pool, tenantId, async (client) => ((await client.query(ROW_SQL, [tenantId, recoveryId])).rows[0] as RequestRow | undefined) ?? null);
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // bekreftelse (kun en uautentisert start)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Kontaktinnehaveren bekrefter en UAUTENTISERT start («ja, det var meg») med bekreftelseskoden fra varselet. Først NÅ skjer `recovery_started`: subjektets enheter nedgraderes og ventende klasse D-bekreftelser utløper, i SAMME transaksjon som `contact_confirmed_at` settes (databasens klokke). Feiler nedgraderingen,
   * ruller alt tilbake og forespørselen står ubekreftet (aldri en bekreftet recovery uten nedgraderingen den lover). Koden sammenlignes som SHA-256 i databasen; en ukjent kode, en brukt kode (allerede bekreftet), en kode for en annen recovery eller tenant, en terminal eller utløpt forespørsel og en autentisert start gir det SAMME svaret (`ok: false`, ingen orakel).
   */
  async confirmWithToken(input: RecoveryTokenInput): Promise<{ readonly ok: boolean }> {
    const hash = hashRecoveryConfirmToken(input.token);
    if (hash === null || !isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string" || !/^rec-[0-9a-f-]{36}$/.test(input.recovery_id)) return { ok: false };
    const tenantId = input.tenant_id;
    let confirmed: { recovery_id: string; person_id: string; kind: RecoveryKind } | null;
    try {
      confirmed = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const result = await client.query(
          `UPDATE recovery_requests SET contact_confirmed_at = clock_timestamp(), last_reason_code = 'contact_confirmed', verification_steps = ${STEPS_SQL}
            WHERE tenant_id = $1 AND recovery_id = $2 AND confirm_token_hash = $4 AND initiated_via = 'unauthenticated_web' AND contact_confirmed_at IS NULL
              AND state IN ('notifying', 'cooling_off') AND clock_timestamp() < confirm_deadline
            RETURNING recovery_id, person_id, kind`,
          [tenantId, input.recovery_id, ["contact_confirmed"], hash]
        );
        const row = result.rows[0] as { recovery_id: string; person_id: string; kind: RecoveryKind } | undefined;
        if (row === undefined) return null;
        const correlation = `corr-${randomUUID()}`;
        try {
          await this.options.trustSignals.handleOn(client, { kind: "recovery_started", tenant_id: tenantId, scope: { kind: "person", person_id: row.person_id }, correlation });
        } catch {
          throw new TrustSignalFailed();
        }
        await client.query(EXPIRE_CONFIRMATIONS_SQL, [tenantId, row.person_id]);
        await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_confirmed, decision: "ALLOW", reason: "contact_confirmed", payload: recoveryAuditPayload({ kind: row.kind, state: "cooling_off", code: "contact_confirmed", recovery_id: row.recovery_id }) });
        return row;
      });
    } catch (err) {
      if (err instanceof TrustSignalFailed) await this.emit("recovery_blocked_notification", tenantId, "signal_failed");
      return { ok: false };
    }
    if (confirmed === null) return { ok: false };
    const done = confirmed;
    await this.emit("recovery_confirmed", tenantId, "contact_confirmed", { recovery_id: done.recovery_id, person_id: done.person_id });
    await this.afterwards(input.defer, () => this.notifyEvent(tenantId, done.recovery_id, done.person_id, done.kind, "confirmed"));
    return { ok: true };
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // avbrudd
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Avbrudd med engangs-token (varselet til subjektets kontakt, uavhengig kanal). Tokenet sammenlignes som SHA-256 i databasen; et brukt token, et feil token og en ikke-åpen recovery gir det SAMME svaret (`ok: false`, ingen orakel). Tokenet er brukt opp ved første vellykkede avbrudd
   * (`cancel_token_used_at`), så et replay finner ingen åpen rad. Dette, operatøren (CLI) og eieren er de ENE avbruddsveiene (det autentiserte avbruddet er fjernet, A-MEDIUM-1/B-M4).
   */
  async cancelWithToken(input: RecoveryTokenInput): Promise<{ readonly ok: boolean }> {
    const hash = hashRecoveryCancelToken(input.token);
    if (hash === null || !isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string" || !/^rec-[0-9a-f-]{36}$/.test(input.recovery_id)) return { ok: false };
    return this.cancelWhere(input.tenant_id, "recovery_id = $2 AND cancel_token_hash = $3 AND cancel_token_used_at IS NULL", [input.recovery_id, hash], "cancelled_by_token", true, input.defer);
  }

  private async cancelWhere(tenantId: string, where: string, params: readonly unknown[], reason: "cancelled_by_token", markTokenUsed = false, defer?: RecoveryDeferred): Promise<{ ok: boolean }> {
    if (!isValidTenantIdInput(tenantId)) return { ok: false };
    const cancelled = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const result = await client.query(
        `UPDATE recovery_requests SET state = 'cancelled', last_reason_code = '${reason}'${markTokenUsed ? ", cancel_token_used_at = clock_timestamp()" : ""}
          WHERE tenant_id = $1 AND ${where} AND state IN ${OPEN_STATES_SQL}
          RETURNING recovery_id, person_id, kind`,
        [tenantId, ...params]
      );
      const row = result.rows[0] as { recovery_id: string; person_id: string; kind: RecoveryKind } | undefined;
      if (row === undefined) return null;
      await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.cancelled, decision: "ALLOW", reason, payload: recoveryAuditPayload({ kind: row.kind, state: "cancelled", code: reason, recovery_id: row.recovery_id }) });
      return row;
    });
    if (cancelled === null) return { ok: false };
    await this.emit("recovery_cancelled", tenantId, reason, { recovery_id: cancelled.recovery_id, person_id: cancelled.person_id });
    await this.afterwards(defer, () => this.notifyEvent(tenantId, cancelled.recovery_id, cancelled.person_id, cancelled.kind, "cancelled"));
    return { ok: true };
  }

  /** Varsler om en hendelse (bekreftet, avbrutt, godkjent, fullført) til plattformen og org-eierne (og subjektet). Best effort: en feil her endrer aldri tilstanden, men er synlig (en feilet rad og revisjon). Aldri et token. */
  async notifyEvent(tenantId: string, recoveryId: string, personId: string, kind: RecoveryKind, purpose: RecoveryNotificationPurpose): Promise<void> {
    try {
      const plan = await this.plan(tenantId, personId);
      const targets: Array<{ role: RecoveryNotificationRole; result: RecoveryRecipientResult }> = [];
      if (plan.platform.status === "found") targets.push({ role: "platform", result: plan.platform });
      if (plan.subject.status === "found") targets.push({ role: "subject", result: plan.subject });
      for (const owner of plan.owners) if (owner.status === "found") targets.push({ role: "org_owner", result: owner });
      const occurredAt = new Date().toISOString();
      let sent = 0;
      let failed = 0;
      for (const target of targets) {
        if (target.result.status !== "found") continue;
        const result = await this.options.notifier.deliver(target.result.recipient, renderRecoveryMessage({ purpose, role: target.role, kind, recovery_id: recoveryId, tenant_id: tenantId, occurred_at: occurredAt }));
        if (result.ok) sent += 1;
        else failed += 1;
      }
      await withTenantTransaction(this.options.pool, tenantId, (client) =>
        writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.notified, decision: failed === 0 ? "ALLOW" : "DENY", reason: failed === 0 ? "notifications_delivered" : "notification_failed", payload: { ...recoveryAuditPayload({ kind, state: "unknown", recovery_id: recoveryId }), purpose, sent, failed } })
      );
    } catch {
      // Best effort: en feil her er aldri en grunn til å endre en tilstand som allerede er skrevet.
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // tick
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Fremdriften som ikke utløses av en forespørsel (kjøres av en periodisk jobb, ca. hvert minutt; idempotent og trygg å kjøre parallelt): (1) en `requested`-rad som står (prosessen døde før varslingen) varsles, (2) en `notifying`-rad eldre enn 15 min blokkeres (utfallet av utsendelsen er ukjent: aldri stille),
   * (3) en `cooling_off`-rad hvis nedkjøling er utløpt (databasens klokke) går til `awaiting_approval` (en uautentisert start kun når kontaktinnehaveren har bekreftet), (4) en åpen rad hvis levetid er utløpt blir `expired`, og en UBEKREFTET uautentisert start utløper når bekreftelsesfristen er nådd (ingen enhet har vært rørt),
   * (5) teller-lageret ryddes. Tenantene kommer fra katalogen (`jarvis_list_all_tenant_ids`, høyst 1000: `catalog_capped` viser at taket er nådd); hver tenant behandles i sin egen transaksjon (RLS).
   */
  async tick(): Promise<{ readonly advanced: number; readonly blocked: number; readonly awaiting_approval: number; readonly expired: number; readonly unconfirmed_expired: number; readonly attempts_pruned: number; readonly tenants: number; readonly catalog_capped: boolean }> {
    const catalog = await this.options.pool.query<{ tenant_id: string }>("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [RECOVERY_TICK_CATALOG_CAP]);
    const summary = { advanced: 0, blocked: 0, awaiting_approval: 0, expired: 0, unconfirmed_expired: 0, attempts_pruned: 0, tenants: catalog.rows.length, catalog_capped: catalog.rows.length >= RECOVERY_TICK_CATALOG_CAP };
    for (const { tenant_id: tenantId } of catalog.rows) {
      const work = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const pending = (await client.query(
          `SELECT recovery_id, person_id, kind, state, (EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::bigint AS idle_ms, (cooling_off_until IS NOT NULL AND cooling_off_until <= clock_timestamp()) AS cooled,
                  (expires_at <= clock_timestamp()) AS lapsed, (initiated_via = 'unauthenticated_web' AND contact_confirmed_at IS NULL) AS unconfirmed,
                  (initiated_via = 'unauthenticated_web' AND contact_confirmed_at IS NULL AND confirm_deadline <= clock_timestamp()) AS unconfirmed_lapsed
             FROM recovery_requests WHERE tenant_id = $1 AND state IN ('requested', 'notifying', 'cooling_off') ORDER BY requested_at LIMIT 200`, [tenantId]
        )).rows as Array<{ recovery_id: string; person_id: string; kind: RecoveryKind; state: RecoveryState; idle_ms: string | number; cooled: boolean; lapsed: boolean; unconfirmed: boolean; unconfirmed_lapsed: boolean }>;
        const approvalPending = (await client.query(
          "SELECT recovery_id, person_id, kind, state FROM recovery_requests WHERE tenant_id = $1 AND state IN ('awaiting_approval', 'approved') AND expires_at <= clock_timestamp() LIMIT 200", [tenantId]
        )).rows as Array<{ recovery_id: string; person_id: string; kind: RecoveryKind; state: RecoveryState }>;
        const pruned = await client.query(PRUNE_ATTEMPTS_SQL, [tenantId]);
        return { pending, approvalPending, pruned: pruned.rowCount ?? 0 };
      });
      summary.attempts_pruned += work.pruned;
      for (const item of work.approvalPending) if (await this.expireRow(tenantId, item.recovery_id, item.person_id, item.kind, "expired")) summary.expired += 1;
      for (const item of work.pending) {
        if (item.lapsed) {
          if (await this.expireRow(tenantId, item.recovery_id, item.person_id, item.kind, "expired")) summary.expired += 1;
        } else if (item.unconfirmed_lapsed) {
          if (await this.expireRow(tenantId, item.recovery_id, item.person_id, item.kind, "unconfirmed_expired")) summary.unconfirmed_expired += 1;
        } else if (item.state === "requested" && Number(item.idle_ms) >= RECOVERY_REQUESTED_STALE_MS) {
          await this.advance(tenantId, item.recovery_id).catch(() => undefined);
          summary.advanced += 1;
        } else if (item.state === "notifying" && Number(item.idle_ms) >= RECOVERY_NOTIFY_STALE_MS) {
          const blocked = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
            const moved = await client.query("UPDATE recovery_requests SET state = 'blocked_notification', last_reason_code = 'notification_failed' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'notifying'", [tenantId, item.recovery_id]);
            if ((moved.rowCount ?? 0) !== 1) return false;
            await writeAudit(client, { tenant_id: tenantId, person_id: item.person_id }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason: "notification_failed", payload: recoveryAuditPayload({ kind: item.kind, state: "blocked_notification", code: "notification_failed", recovery_id: item.recovery_id }) });
            return true;
          });
          if (blocked) {
            summary.blocked += 1;
            await this.emit("recovery_blocked_notification", tenantId, "notification_failed", { recovery_id: item.recovery_id, person_id: item.person_id });
          }
        } else if (item.state === "cooling_off" && item.cooled && !item.unconfirmed) {
          const moved = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
            const result = await client.query(
              `UPDATE recovery_requests SET state = 'awaiting_approval', verification_steps = ${STEPS_SQL}, last_reason_code = 'cooling_off_elapsed'
                WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'cooling_off' AND cooling_off_until <= clock_timestamp() AND (initiated_via <> 'unauthenticated_web' OR contact_confirmed_at IS NOT NULL)`,
              [tenantId, item.recovery_id, ["cooling_off_elapsed"]]
            );
            if ((result.rowCount ?? 0) !== 1) return false;
            await writeAudit(client, { tenant_id: tenantId, person_id: item.person_id }, { type: RECOVERY_AUDIT_TYPES.awaiting_approval, decision: "ALLOW", reason: "cooling_off_elapsed", payload: recoveryAuditPayload({ kind: item.kind, state: "awaiting_approval", recovery_id: item.recovery_id }) });
            return true;
          });
          if (moved) summary.awaiting_approval += 1;
        }
      }
    }
    return summary;
  }

  private async expireRow(tenantId: string, recoveryId: string, personId: string, kind: RecoveryKind, reason: "expired" | "unconfirmed_expired"): Promise<boolean> {
    const expired = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query(
        `UPDATE recovery_requests SET state = 'expired', last_reason_code = '${reason}'
          WHERE tenant_id = $1 AND recovery_id = $2 AND state IN ${OPEN_STATES_SQL}
            AND (expires_at <= clock_timestamp() OR (initiated_via = 'unauthenticated_web' AND contact_confirmed_at IS NULL AND confirm_deadline <= clock_timestamp()))`,
        [tenantId, recoveryId]
      );
      if ((moved.rowCount ?? 0) !== 1) return false;
      await writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.expired, decision: "ALLOW", reason: "expired", payload: recoveryAuditPayload({ kind, state: "expired", code: reason, recovery_id: recoveryId }) });
      return true;
    });
    if (expired) await this.emit("recovery_expired", tenantId, reason, { recovery_id: recoveryId, person_id: personId });
    return expired;
  }
}

/** En kode fra en kilde (kontaktfeil) i lukket form for `outcome_code` (`^[a-z][a-z0-9_]{1,60}$`); alt annet er `notification_failed`. */
function sanitizeCode(code: unknown): string {
  return typeof code === "string" && /^[a-z][a-z0-9_]{1,60}$/.test(code) ? code : "notification_failed";
}
