/**
 * WP-MC4b (HF3 MC-4 del b, DV6/LG7, D-MC-14, §4, §11.2, K5-K9): RECOVERY. REN logikk (ingen I/O, ingen leverandør, ingen SDK, ingen klokke): den LUKKEDE tilstandsmaskinen for en recovery (tapt enhet, ny passnøkkel, kontogjenoppretting; succession er samme maskin med strengere krav), nedkjølingens
 * gulv, rategrensene, engangs-tokenet for avbrudd, de faste varselmalene og de lukkede kodelistene for revisjon og signaler, pluss PORTENE (kontaktkilde, signalmottaker, IdP-passnøkkel) som kjernen og ops-CLI-en bruker. D-64: tilstandsmaskinen, nedkjølingen og godkjenningsreglene er `JARVIS_CANONICAL`; varslingen går over
 * de EKSISTERENDE MC-13a-transportene (SMS, Telegram) uten ny leverandør; selve IdP-passnøkkelen er `EXTERNAL` bak `IdentityRecoveryPort` (kun port og en fake; ingen leverandør-SDK). Alt er DORMANT bak flagget `JARVIS_MC_RECOVERY` (`off` standard; `on`).
 *
 * Databasen håndhever den samme maskinen (triggeren `jarvis_recovery_requests_guard`, migrasjon 167): lovlige kanter, terminale rader uforanderlige, nedkjølingens sluttid fra DATABASENS klokke, godkjenning krever ekte godkjenningsrader og fullføring krever en fullføringshandling. Denne filen er
 * KODENS utgave av det samme (en test sammenligner dem for hvert av de 10 x 10 tilstandsparene). Se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md.
 */
import { createHash, randomBytes } from "node:crypto";
import { MC_MEMBERSHIP_V2_ENV } from "./organization.ts";
import { MC_DEVICE_TRUST_ENV, isStoredId } from "./device-trust.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg og konfigurasjon (K11)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ÉN miljøvariabel for recovery og succession. Leses ÉN gang per prosess (api og worker). */
export const MC_RECOVERY_ENV = "JARVIS_MC_RECOVERY";
/** Valgfri: nedkjølingens varighet i sekunder (heltall; aldri under gulvet; ukjent/for lav verdi er en OPPSTARTSFEIL). */
export const MC_RECOVERY_COOLING_OFF_ENV = "JARVIS_MC_RECOVERY_COOLING_OFF_S";
/** Valgfri: fristen (sekunder) en UAUTENTISERT start har på seg til kontaktinnehaveren bekrefter, ellers utløper forløpet uten å ha rørt noen enhet (heltall mellom gulvet og taket; ukjent/utenfor området er en OPPSTARTSFEIL). */
export const MC_RECOVERY_CONFIRM_WINDOW_ENV = "JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S";
/** Bekreftelsesfristen: standard 24 t, gulv 1 t, tak 7 døgn (databasen har samme tak som CHECK). */
export const RECOVERY_CONFIRM_WINDOW_DEFAULT_S = 86_400;
export const RECOVERY_CONFIRM_WINDOW_FLOOR_S = 3_600;
export const RECOVERY_CONFIRM_WINDOW_MAX_S = 604_800;

export const RECOVERY_MODES = ["off", "on"] as const;
export type RecoveryMode = (typeof RECOVERY_MODES)[number];

/** EKSAKT streng: kun `on` slår på. Usatt og tom streng (compose sender tom streng for en usatt variabel) er `off`. En ukjent verdi er en OPPSTARTSFEIL (`recoveryConfigProblems`), aldri en stille `off`. */
export function recoveryMode(env: Env = process.env): RecoveryMode {
  return env[MC_RECOVERY_ENV] === "on" ? "on" : "off";
}

export type RecoveryConfigProblem = "recovery_mode_invalid" | "recovery_requires_membership_v2" | "recovery_requires_device_trust" | "recovery_cooling_off_invalid" | "recovery_confirm_window_invalid" | "recovery_source_key_invalid";
/** Valgfri: serverhemmeligheten (minst 32 tegn) som `source_ref` og subjektreferansen i forsøkslageret avledes med (HMAC). Usatt = en tilfeldig nøkkel per prosess (tellerne nullstilles ved omstart). */
export const MC_RECOVERY_SOURCE_KEY_ENV = "JARVIS_RECOVERY_SOURCE_KEY";

/**
 * Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). Meldingene bærer aldri verdien. AV: kun selve verdien kontrolleres. PÅ krever medlemskap v2 (en recovery gjelder en organisasjonskontekst) og device trust (`observe` eller `enforce`: `recovery_started` skal nedgradere
 * enhetene), og en valgfri nedkjølingsvarighet må være et heltall minst lik gulvet for en vanlig recovery (succession har sitt eget, høyere gulv og lengre standard).
 */
export function recoveryConfigProblems(env: Env = process.env): readonly RecoveryConfigProblem[] {
  const raw: unknown = env[MC_RECOVERY_ENV];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "on") return ["recovery_mode_invalid"];
  const problems: RecoveryConfigProblem[] = [];
  if (env[MC_MEMBERSHIP_V2_ENV] !== "true") problems.push("recovery_requires_membership_v2");
  const trust = env[MC_DEVICE_TRUST_ENV];
  if (trust !== "observe" && trust !== "enforce") problems.push("recovery_requires_device_trust");
  const cooling = env[MC_RECOVERY_COOLING_OFF_ENV];
  if (cooling !== undefined && cooling !== "") {
    if (!/^[0-9]{1,9}$/.test(cooling)) problems.push("recovery_cooling_off_invalid");
    else {
      const seconds = Number(cooling);
      if (seconds < RECOVERY_COOLING_OFF_FLOOR_S || seconds > RECOVERY_COOLING_OFF_MAX_S) problems.push("recovery_cooling_off_invalid");
    }
  }
  const confirm = env[MC_RECOVERY_CONFIRM_WINDOW_ENV];
  if (confirm !== undefined && confirm !== "") {
    if (!/^[0-9]{1,9}$/.test(confirm)) problems.push("recovery_confirm_window_invalid");
    else if (Number(confirm) < RECOVERY_CONFIRM_WINDOW_FLOOR_S || Number(confirm) > RECOVERY_CONFIRM_WINDOW_MAX_S) problems.push("recovery_confirm_window_invalid");
  }
  const sourceKey = env[MC_RECOVERY_SOURCE_KEY_ENV];
  if (sourceKey !== undefined && sourceKey !== "" && !/^[\x21-\x7e]{32,200}$/.test(sourceKey)) problems.push("recovery_source_key_invalid");
  return problems;
}

/** Den konfigurerte bekreftelsesfristen (null = standard). Kun gyldig etter at `recoveryConfigProblems` er tom. */
export function configuredConfirmWindowS(env: Env = process.env): number | null {
  const raw = env[MC_RECOVERY_CONFIRM_WINDOW_ENV];
  return raw === undefined || raw === "" || !/^[0-9]{1,9}$/.test(raw) ? null : Number(raw);
}

/** Bekreftelsesfristen for en uautentisert start: `configured` (null = standard) klemmes aldri; utenfor gulv/tak avvises (aldri en stille endring). */
export function confirmWindowSeconds(configured: number | null): { readonly ok: true; readonly seconds: number } | { readonly ok: false } {
  if (configured === null) return { ok: true, seconds: RECOVERY_CONFIRM_WINDOW_DEFAULT_S };
  if (!Number.isSafeInteger(configured) || configured < RECOVERY_CONFIRM_WINDOW_FLOOR_S || configured > RECOVERY_CONFIRM_WINDOW_MAX_S) return { ok: false };
  return { ok: true, seconds: configured };
}

/** Den konfigurerte nedkjølingen (null = standard). Kun gyldig etter at `recoveryConfigProblems` er tom. */
export function configuredCoolingOffS(env: Env = process.env): number | null {
  const raw = env[MC_RECOVERY_COOLING_OFF_ENV];
  return raw === undefined || raw === "" || !/^[0-9]{1,9}$/.test(raw) ? null : Number(raw);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede lister
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Hva som gjenopprettes. `succession` er den strengere nødarven (LG7): samme maskin, flere krav (se `succession.ts`). */
export const RECOVERY_KINDS = ["lost_device", "new_passkey", "account_recovery", "succession"] as const;
export type RecoveryKind = (typeof RECOVERY_KINDS)[number];
/** Kindene en person selv kan starte (aldri `succession`: den er en tjeneste + ops-CLI, ingen rute). */
export const SELF_SERVICE_RECOVERY_KINDS = ["lost_device", "new_passkey", "account_recovery"] as const;
export type SelfServiceRecoveryKind = (typeof SELF_SERVICE_RECOVERY_KINDS)[number];

export function isRecoveryKind(value: unknown): value is RecoveryKind {
  return typeof value === "string" && (RECOVERY_KINDS as readonly string[]).includes(value);
}
export function isSelfServiceRecoveryKind(value: unknown): value is SelfServiceRecoveryKind {
  return typeof value === "string" && (SELF_SERVICE_RECOVERY_KINDS as readonly string[]).includes(value);
}

export const RECOVERY_STATES = ["requested", "notifying", "cooling_off", "awaiting_approval", "approved", "completed", "denied", "cancelled", "expired", "blocked_notification"] as const;
export type RecoveryState = (typeof RECOVERY_STATES)[number];

/** Åpne tilstander: en person har høyst ÉN åpen recovery (partiell unik indeks i databasen). */
export const RECOVERY_OPEN_STATES = ["requested", "notifying", "cooling_off", "awaiting_approval", "approved"] as const;
export const RECOVERY_TERMINAL_STATES = ["completed", "denied", "cancelled", "expired", "blocked_notification"] as const;

export function isRecoveryOpenState(value: unknown): boolean {
  return typeof value === "string" && (RECOVERY_OPEN_STATES as readonly string[]).includes(value);
}

/** Kanalen en recovery ble startet fra (`initiated_via`). Kun en autentisert sesjon og en operatør (NAS-CLI) kan starte for en person uten registrert kontakt; en uautentisert forespørsel krever en aktiv, testet kontakt (så eieren alltid kan varsles og avbryte). */
export const RECOVERY_INITIATION_CHANNELS = ["authenticated_session", "unauthenticated_web", "operator_cli"] as const;
export type RecoveryInitiationChannel = (typeof RECOVERY_INITIATION_CHANNELS)[number];

/** Verifiseringsstegene (lukket liste; `recovery_requests.verification_steps` kan kun vokse). */
export const RECOVERY_VERIFICATION_STEPS = [
  "subject_contact_notified", "org_owner_notified", "platform_notified", "contact_confirmed", "cooling_off_elapsed", "approval_recorded", "custodian_quorum", "identity_proof_recorded", "completion_executed"
] as const;
export type RecoveryVerificationStep = (typeof RECOVERY_VERIFICATION_STEPS)[number];

export const RECOVERY_COMPLETION_ACTIONS = ["issue_enrollment_ticket", "reset_passkey", "issue_ticket_and_reset_passkey", "grant_succession_capabilities"] as const;
export type RecoveryCompletionAction = (typeof RECOVERY_COMPLETION_ACTIONS)[number];
export const RECOVERY_COMPLETION_RESULTS = ["ok", "ticket_failed", "idp_unavailable", "idp_failed", "membership_changed"] as const;
export type RecoveryCompletionResult = (typeof RECOVERY_COMPLETION_RESULTS)[number];

/**
 * Årsakskodene på en recovery (`last_reason_code`; aldri fritekst). Fiks-runde 1: `contact_confirmed` (kontaktinnehaveren bekreftet en uautentisert start), `unconfirmed_expired` (ubekreftet innen fristen) og `superseded_by_authenticated`
 * (en operatør-, succession- eller autentisert start avløste en ubekreftet uautentisert forespørsel). `cancelled_by_subject` er beholdt som kode (eldre rader og revisjon), men ingen kodevei skriver den lenger: det autentiserte avbruddet er fjernet.
 */
export const RECOVERY_REASON_CODES = [
  "requested", "notifications_queued", "notifications_delivered", "notification_failed", "no_recipient", "contact_confirmed", "cooling_off_elapsed", "approved", "completed", "cancelled_by_subject", "cancelled_by_token", "cancelled_by_owner",
  "superseded_by_authenticated", "denied_by_owner", "denied_by_policy", "expired", "unconfirmed_expired", "membership_changed", "stale_request"
] as const;
export type RecoveryReasonCode = (typeof RECOVERY_REASON_CODES)[number];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tilstandsmaskinen (K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Lovlige kanter. HVER åpen tilstand kan også avbrytes, avslås og utløpe; terminale tilstander har ingen utgående kanter. Samme tabell som databasetriggeren. */
export const RECOVERY_TRANSITIONS: Readonly<Record<RecoveryState, readonly RecoveryState[]>> = Object.freeze({
  requested: Object.freeze(["notifying", "cancelled", "denied", "expired"] as const),
  notifying: Object.freeze(["cooling_off", "blocked_notification", "cancelled", "denied", "expired"] as const),
  cooling_off: Object.freeze(["awaiting_approval", "cancelled", "denied", "expired"] as const),
  awaiting_approval: Object.freeze(["approved", "cancelled", "denied", "expired"] as const),
  approved: Object.freeze(["completed", "cancelled", "denied", "expired"] as const),
  completed: Object.freeze([] as const),
  denied: Object.freeze([] as const),
  cancelled: Object.freeze([] as const),
  expired: Object.freeze([] as const),
  blocked_notification: Object.freeze([] as const)
});

export type RecoveryEdgeCode = "unknown_state" | "terminal_state" | "same_state" | "illegal_transition";

/** Er `from -> to` en lovlig KANT? (Forutsetningene per målets tilstand er `evaluateRecoveryTransition`.) */
export function recoveryTransition(from: unknown, to: unknown): { readonly ok: true } | { readonly ok: false; readonly code: RecoveryEdgeCode } {
  if (!(RECOVERY_STATES as readonly string[]).includes(from as string) || !(RECOVERY_STATES as readonly string[]).includes(to as string)) return { ok: false, code: "unknown_state" };
  const source = from as RecoveryState;
  const target = to as RecoveryState;
  if ((RECOVERY_TERMINAL_STATES as readonly string[]).includes(source)) return { ok: false, code: "terminal_state" };
  if (source === target) return { ok: false, code: "same_state" };
  return RECOVERY_TRANSITIONS[source].includes(target) ? { ok: true } : { ok: false, code: "illegal_transition" };
}

export type RecoveryTransitionCode = RecoveryEdgeCode | "expiry_not_reached" | "notifications_not_delivered" | "cooling_off_not_elapsed" | "contact_not_confirmed" | "approvals_insufficient" | "completion_incomplete";

/**
 * Varslene om opprettelsen (`requested`/`succession_requested`) slik databasetriggeren teller dem. `undelivered` = rader som IKKE er levert (kø eller feilet) UNNTATT subjektets rad for en succession (forsøkt, ikke blokkerende:
 * et dødt nummer skal ikke gjøre en nødarv umulig). Plattformrad og (uautentisert start) subjektrad MÅ være levert; en succession krever minst ÉN levert eier-varsling i tillegg til plattformen: en annen eiers rad ELLER subjektets (subjektet er selv en eier; en eneeier uten
 * levert kontakt kan altså ikke arves etter før kontakten er rettet: aldri en nødarv som ingen eier har fått vite om).
 */
export interface RecoveryNotificationFacts {
  readonly undelivered: number;
  readonly platform_delivered: number;
  readonly subject_delivered: number;
  readonly owner_delivered: number;
}

export interface RecoveryTransitionFacts {
  readonly from: RecoveryState;
  readonly to: RecoveryState;
  readonly kind: RecoveryKind;
  /** Kanalen forløpet ble startet fra: en `unauthenticated_web`-start må BEKREFTES av kontaktinnehaveren før `awaiting_approval`, og utløper uten bekreftelse ved `confirm_deadline_ms`. */
  readonly via: RecoveryInitiationChannel;
  readonly contact_confirmed: boolean;
  readonly confirm_deadline_ms: number | null;
  readonly now_ms: number;
  readonly expires_at_ms: number;
  readonly cooling_off_until_ms: number | null;
  readonly notifications: RecoveryNotificationFacts;
  /** Godkjenningsrader: antall `approve`, antall `deny`, og antall `approve` fra en annen kategori enn custodian (kun relevant for succession). */
  readonly approvals: { readonly approve: number; readonly deny: number; readonly non_custodian_approve: number };
  readonly completion: { readonly action: RecoveryCompletionAction | null; readonly result: RecoveryCompletionResult | null };
}

/** Antall godkjenninger en recovery trenger (`succession` krever minst to distinkte custodians). */
export function approvalsNeeded(kind: RecoveryKind): number {
  return kind === "succession" ? 2 : 1;
}

/**
 * Kanten OG forutsetningene (samme regler som databasetriggeren): utløp når utløpstidspunktet er nådd, ELLER (en uautentisert start som aldri ble bekreftet) når bekreftelsesfristen er nådd; `cooling_off` kun når varslene er levert (ingen i kø/feilet unntatt en
 * succession-subjektrad, plattformraden levert, for en uautentisert start også subjektraden og for en succession minst én levert eier-/subjektrad); `awaiting_approval` kun når nedkjølingen er utløpt (`>=`) og (uautentisert start) kontaktinnehaveren har bekreftet;
 * `approved` kun med nok godkjenninger, ingen avslag og (succession) kun custodians; `completed` kun med en fullføringshandling og resultatet `ok`. Ugyldige tall nekter (fail closed).
 */
export function evaluateRecoveryTransition(facts: RecoveryTransitionFacts): { readonly ok: true } | { readonly ok: false; readonly code: RecoveryTransitionCode } {
  const edge = recoveryTransition(facts.from, facts.to);
  if (!edge.ok) return edge;
  if (!Number.isFinite(facts.now_ms) || !Number.isFinite(facts.expires_at_ms)) return { ok: false, code: "illegal_transition" };
  const unauthenticated = facts.via === "unauthenticated_web";
  switch (facts.to) {
    case "expired": {
      const lapsed = facts.now_ms >= facts.expires_at_ms;
      const unconfirmedLapsed = unauthenticated && !facts.contact_confirmed && facts.confirm_deadline_ms !== null && Number.isFinite(facts.confirm_deadline_ms) && facts.now_ms >= facts.confirm_deadline_ms;
      return lapsed || unconfirmedLapsed ? { ok: true } : { ok: false, code: "expiry_not_reached" };
    }
    case "cooling_off": {
      const n = facts.notifications;
      const delivered = n.undelivered === 0 && n.platform_delivered > 0 && (!unauthenticated || n.subject_delivered > 0) && (facts.kind !== "succession" || n.owner_delivered + n.subject_delivered > 0);
      return delivered ? { ok: true } : { ok: false, code: "notifications_not_delivered" };
    }
    case "awaiting_approval": {
      if (!(facts.cooling_off_until_ms !== null && Number.isFinite(facts.cooling_off_until_ms) && facts.now_ms >= facts.cooling_off_until_ms)) return { ok: false, code: "cooling_off_not_elapsed" };
      return !unauthenticated || facts.contact_confirmed ? { ok: true } : { ok: false, code: "contact_not_confirmed" };
    }
    case "approved": {
      const needed = approvalsNeeded(facts.kind);
      const enough = facts.approvals.approve >= needed && facts.approvals.deny === 0 && (facts.kind !== "succession" || facts.approvals.non_custodian_approve === 0);
      return enough ? { ok: true } : { ok: false, code: "approvals_insufficient" };
    }
    case "completed":
      return facts.completion.action !== null && facts.completion.result === "ok" ? { ok: true } : { ok: false, code: "completion_incomplete" };
    default:
      return { ok: true };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Nedkjøling og levetid (K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Gulvet er STRUKTURELT (også en CHECK i databasen): en vanlig recovery har minst 1 time, en succession minst 24 timer. Appen kan velge lengre, aldri kortere. */
export const RECOVERY_COOLING_OFF_FLOOR_S = 3_600;
export const SUCCESSION_COOLING_OFF_FLOOR_S = 86_400;
export const RECOVERY_COOLING_OFF_DEFAULT_S = 86_400;
export const SUCCESSION_COOLING_OFF_DEFAULT_S = 259_200;
export const RECOVERY_COOLING_OFF_MAX_S = 2_592_000;
/** Vinduet for godkjenning ETTER nedkjølingen (kravets levetid = nedkjøling + dette vinduet; databasen tillater høyst 60 døgn). */
export const RECOVERY_APPROVAL_WINDOW_S = 7 * 86_400;
export const SUCCESSION_APPROVAL_WINDOW_S = 14 * 86_400;
export const RECOVERY_MAX_LIFETIME_S = 5_184_000;

export type CoolingOffCode = "cooling_off_invalid" | "cooling_off_below_floor" | "cooling_off_above_max";

/** Nedkjølingen for en kind: `configured` (null = standard) klemmes aldri; under gulvet eller over taket avvises (aldri en stille heving). */
export function coolingOffSeconds(kind: RecoveryKind, configured: number | null): { readonly ok: true; readonly seconds: number } | { readonly ok: false; readonly code: CoolingOffCode } {
  const succession = kind === "succession";
  if (configured === null) return { ok: true, seconds: succession ? SUCCESSION_COOLING_OFF_DEFAULT_S : RECOVERY_COOLING_OFF_DEFAULT_S };
  if (!Number.isSafeInteger(configured)) return { ok: false, code: "cooling_off_invalid" };
  if (configured < (succession ? SUCCESSION_COOLING_OFF_FLOOR_S : RECOVERY_COOLING_OFF_FLOOR_S)) return { ok: false, code: "cooling_off_below_floor" };
  if (configured > RECOVERY_COOLING_OFF_MAX_S) return { ok: false, code: "cooling_off_above_max" };
  return { ok: true, seconds: configured };
}

/** Kravets levetid i sekunder: nedkjøling + godkjenningsvindu (aldri over databasens tak). */
export function recoveryLifetimeSeconds(kind: RecoveryKind, coolingOffS: number): number {
  return Math.min(RECOVERY_MAX_LIFETIME_S, coolingOffS + (kind === "succession" ? SUCCESSION_APPROVAL_WINDOW_S : RECOVERY_APPROVAL_WINDOW_S));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Rategrenser (K5 ii, K9)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Fiks-runde 1 (A-HIGH-1/B-H1, B-M1, A-L6): HVERT forsøk lagres som et tikk (også `already_open`, `rate_limited`, ukjent subjekt og ingen kontakt) i et avgrenset teller-lager (`recovery_attempts`), og grensene gjelder per KLASSE:
 *  - uautentisert start: subjekt (3/24 t; kun uautentiserte forsøk), kilde (5/t), tenant (60/t: SMS-kostnad og varselflom), plattform (120/t, kun i prosessen) og gulv-pause (600 s);
 *  - autentisert sesjon: kilde (5/t per sesjon) og gulv-pause; ingen subjektkvote (kvoten kan ikke brennes av en uautentisert part);
 *  - operatør (`operator_cli`) og succession: UNNTATT alle grenser (en angriper kan aldri sperre en nødstart; revisjon beholdes).
 * Fiks-runde 2 (A-M1): subjekt, kilde og pause teller ALLE utfall, men TENANT-taket kun utfall mot ekte, brukbare subjekter (`started`, `already_open`, `no_contact`, `signal_failed`): `membership_unusable` (ukjent person) og `rate_limited` teller ikke, så en tredjepart ikke kan tømme tenantens kvote med ukjente id-er.
 * WP-SECFIX6 (R12): SUBJEKT-kvoten og pausen teller STARTEDE forsøk fra enhver kilde og alle utfall fra SAMME kilde som forsøket; et nektet forsøk fra en ANNEN kilde bruker aldri opp subjektets egen kvote eller setter dets pause (det telles mot den kildens egne grenser). Kilde-grensen og tenant-taket er uendret.
 * `record_cap` er det høyeste antallet rader lageret beholder per tenant, klasse og KATEGORI (de tellende utfallene, og resten) i `window_s`: når taket for en kategori er nådd lagres forsøket ikke lenger, så lageret aldri vokser uten tak av angriperstyrt input og en flom av ukjente id-er aldri kan mette lageret for de tellende tikkene.
 */
export interface RecoveryRateLimits {
  /** Uautentiserte forsøk per subjekt i vinduet: startede forsøk fra enhver kilde og alle utfall (også `already_open` og avslått) fra SAMME kilde som forsøket (WP-SECFIX6, R12). */
  readonly per_subject: { readonly max: number; readonly window_s: number };
  /** Forsøk per kilde (HMAC av kildesesjon eller IP, sammen med tenanten), for hver klasse for seg. */
  readonly per_source: { readonly max: number; readonly window_s: number };
  /** Uautentiserte forsøk mot ekte subjekter per tenant i vinduet (ukjente personer og nektede forsøk teller ikke, A-M1). `record_cap` gjelder per kategori (se over). */
  readonly per_tenant: { readonly max: number; readonly window_s: number; readonly record_cap: number };
  /** Uautentiserte starter som faktisk sender varsler, hele plattformen, i vinduet (teller i prosessen: nullstilles ved omstart). */
  readonly platform: { readonly max: number; readonly window_s: number };
  /** Gulv-pause mellom to forsøk for samme subjekt og klasse (en recovery kan ikke startes i en løkke). */
  readonly floor_pause_s: number;
}

export const RECOVERY_RATE_DEFAULTS: RecoveryRateLimits = Object.freeze({
  per_subject: Object.freeze({ max: 3, window_s: 86_400 }),
  per_source: Object.freeze({ max: 5, window_s: 3_600 }),
  per_tenant: Object.freeze({ max: 60, window_s: 3_600, record_cap: 120 }),
  platform: Object.freeze({ max: 120, window_s: 3_600 }),
  floor_pause_s: 600
});

/** Hvilke grenser som gjelder en start (`exempt` = ingen; operatør og succession kan aldri sperres av en uautentisert part). */
export interface RecoveryRateScope {
  readonly exempt: boolean;
  readonly subject: boolean;
  readonly source: boolean;
  readonly tenant: boolean;
  readonly platform: boolean;
  readonly pause: boolean;
}

export function recoveryRateScope(via: RecoveryInitiationChannel, kind: RecoveryKind): RecoveryRateScope {
  if (kind === "succession" || via === "operator_cli") return { exempt: true, subject: false, source: false, tenant: false, platform: false, pause: false };
  if (via === "unauthenticated_web") return { exempt: false, subject: true, source: true, tenant: true, platform: true, pause: true };
  return { exempt: false, subject: false, source: true, tenant: false, platform: false, pause: true };
}

export interface RecoveryRateFacts {
  /** Uautentiserte forsøk for subjektet i vinduet: startede fra enhver kilde og alle utfall fra forsøkets egen kilde (WP-SECFIX6, R12). */
  readonly subject_recent: number;
  /** Forsøk av SAMME klasse fra samme kilde i vinduet. */
  readonly source_recent: number;
  /** Uautentiserte forsøk mot ekte subjekter i tenanten i vinduet (utfallene `started`, `already_open`, `no_contact`, `signal_failed`; A-M1). */
  readonly tenant_recent: number;
  /** Uautentiserte starter som sendte varsler, hele plattformen, i vinduet. */
  readonly platform_recent: number;
  /** Sekunder siden subjektets forrige forsøk av SAMME klasse; `null` = ingen. */
  readonly seconds_since_last_subject_attempt: number | null;
}

export type RecoveryRateCode = "recovery_pause" | "recovery_subject_rate_limited" | "recovery_source_rate_limited" | "recovery_tenant_rate_limited" | "recovery_platform_rate_limited";

/**
 * Grensene er nådd ved LIK ELLER OVER (`>=`); pausen gjelder til `floor_pause_s` er gått (strengt under er pause). Ugyldig input nekter (fail closed). Rekkefølge: pause, subjekt, kilde, tenant, plattform. `scope` (standard: en uautentisert start)
 * bestemmer hvilke grenser som gjelder; en unntatt start (`exempt`) er aldri begrenset.
 */
export function evaluateRecoveryRateLimits(
  facts: RecoveryRateFacts,
  limits: RecoveryRateLimits = RECOVERY_RATE_DEFAULTS,
  scope: RecoveryRateScope = recoveryRateScope("unauthenticated_web", "lost_device")
): { readonly ok: true } | { readonly ok: false; readonly code: RecoveryRateCode } {
  if (scope.exempt) return { ok: true };
  const countOk = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!countOk(facts.subject_recent) || !countOk(facts.source_recent) || !countOk(facts.tenant_recent) || !countOk(facts.platform_recent)) return { ok: false, code: "recovery_subject_rate_limited" };
  if (scope.pause && facts.seconds_since_last_subject_attempt !== null && (!Number.isFinite(facts.seconds_since_last_subject_attempt) || facts.seconds_since_last_subject_attempt < limits.floor_pause_s)) return { ok: false, code: "recovery_pause" };
  if (scope.subject && facts.subject_recent >= limits.per_subject.max) return { ok: false, code: "recovery_subject_rate_limited" };
  if (scope.source && facts.source_recent >= limits.per_source.max) return { ok: false, code: "recovery_source_rate_limited" };
  if (scope.tenant && facts.tenant_recent >= limits.per_tenant.max) return { ok: false, code: "recovery_tenant_rate_limited" };
  if (scope.platform && facts.platform_recent >= limits.platform.max) return { ok: false, code: "recovery_platform_rate_limited" };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Engangs-token for avbrudd (K5 iv)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const RECOVERY_CANCEL_TOKEN_RE = /^rct_[0-9a-f]{48}$/;

/** Et nytt, uforutsigbart engangs-token (192 bit). Vises KUN i varselet til subjektets kontakt; databasen lagrer kun hashen; ALDRI i logg, revisjon eller signal. */
export function newRecoveryCancelToken(): string {
  return `rct_${randomBytes(24).toString("hex")}`;
}

/** SHA-256 (hex) av tokenet: det eneste som lagres. Et ugyldig token gir `null` (kalleren avviser uten å røre databasen). */
export function hashRecoveryCancelToken(token: unknown): string | null {
  return typeof token === "string" && RECOVERY_CANCEL_TOKEN_RE.test(token) ? createHash("sha256").update(token, "utf8").digest("hex") : null;
}

/**
 * Fiks-runde 1 (A-HIGH-1/B-H1): BEKREFTELSESKODEN for en uautentisert start (192 bit, eget prefiks). Den går KUN til subjektets uavhengige kontakt (sammen med avbryt-koden); først når innehaveren sender den inn
 * (`POST /recovery/confirm`) skjer `recovery_started` (nedgradering av subjektets enheter). Databasen lagrer kun hashen. En avbryt-kode kan aldri brukes som bekreftelse og omvendt (ulikt prefiks og ulik kolonne).
 */
export const RECOVERY_CONFIRM_TOKEN_RE = /^rcf_[0-9a-f]{48}$/;

export function newRecoveryConfirmToken(): string {
  return `rcf_${randomBytes(24).toString("hex")}`;
}

/** SHA-256 (hex) av bekreftelseskoden: det eneste som lagres. Et ugyldig token gir `null` (kalleren avviser uten å røre databasen). */
export function hashRecoveryConfirmToken(token: unknown): string | null {
  return typeof token === "string" && RECOVERY_CONFIRM_TOKEN_RE.test(token) ? createHash("sha256").update(token, "utf8").digest("hex") : null;
}

/** Tokenet/koden som gjengis i en feilsøking: aldri selve verdien. */
export const REDACTED_TOKEN = "[redacted]";

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Varsling (K6): mottakere, roller og faste maler
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const RECOVERY_NOTIFICATION_ROLES = ["subject", "org_owner", "platform"] as const;
export type RecoveryNotificationRole = (typeof RECOVERY_NOTIFICATION_ROLES)[number];
export const RECOVERY_NOTIFICATION_PURPOSES = ["requested", "confirmed", "cancelled", "approved", "completed", "succession_requested"] as const;
export type RecoveryNotificationPurpose = (typeof RECOVERY_NOTIFICATION_PURPOSES)[number];
export const RECOVERY_CHANNEL_KINDS = ["sms", "telegram"] as const;
export type RecoveryChannelKind = (typeof RECOVERY_CHANNEL_KINDS)[number];

const PURPOSE_LABEL: Readonly<Record<RecoveryNotificationPurpose, string>> = Object.freeze({
  requested: "STARTET", confirmed: "BEKREFTET", cancelled: "AVBRUTT", approved: "GODKJENT", completed: "FULLFORT", succession_requested: "ARV STARTET"
});
const RECOVERY_ID_RE = /^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MESSAGE_TENANT_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;

export class RecoveryMessageError extends Error {
  readonly code = "message_invalid";
  constructor() {
    super("recovery_message_invalid");
    this.name = "RecoveryMessageError";
  }
}

export interface RecoveryMessageInput {
  readonly purpose: RecoveryNotificationPurpose;
  readonly role: RecoveryNotificationRole;
  readonly kind: RecoveryKind;
  readonly recovery_id: string;
  readonly tenant_id: string;
  /** Tidspunktet (UTC, `...Z`). */
  readonly occurred_at: string;
  /** KUN til subjektets egen kontakt og kun for `requested`/`succession_requested`; aldri til en annen mottaker. */
  readonly cancel_token?: string | undefined;
  /** KUN til subjektets egen kontakt og kun for `requested` (en uautentisert start): koden innehaveren bekrefter med («er det deg?»). Aldri for `succession_requested` og aldri til en annen mottaker. */
  readonly confirm_token?: string | undefined;
}

/** De 12 første hex-tegnene av sha256 over recovery-id-en: en sporingsreferanse eieren kan slå opp ved å hashe id-en (aldri id-en selv til plattform-/eiermottakere). */
export function recoveryRef(recoveryId: string): string {
  return createHash("sha256").update(recoveryId, "utf8").digest("hex").slice(0, 12);
}

/**
 * Den FASTE malen (ren ASCII, én linje, ingen detaljer): plattform- og eiermottakere får `JARVIS GJENOPPRETTING; <HENDELSE>; type: <kind>; tid: <UTC>; ref: <12 hex>` (aldri tenant, person, enhet eller kontakt). Subjektet får KUN ved opprettelse (`requested`/`succession_requested`)
 * også organisasjonen, recovery-id-en og engangskoden for avbrudd (`avbryt-kode`), slik at de kan avbryte uten å logge inn. En ugyldig form (id, tidspunkt, token, tenant) kaster `RecoveryMessageError`: aldri en melding med rå verdier.
 */
export function renderRecoveryMessage(input: RecoveryMessageInput): string {
  if (typeof input !== "object" || input === null) throw new RecoveryMessageError();
  if (!(RECOVERY_NOTIFICATION_PURPOSES as readonly string[]).includes(input.purpose) || !(RECOVERY_NOTIFICATION_ROLES as readonly string[]).includes(input.role) || !isRecoveryKind(input.kind)) throw new RecoveryMessageError();
  if (typeof input.recovery_id !== "string" || !RECOVERY_ID_RE.test(input.recovery_id)) throw new RecoveryMessageError();
  const match = typeof input.occurred_at === "string" ? INSTANT_RE.exec(input.occurred_at) : null;
  if (match === null || Number.isNaN(Date.parse(input.occurred_at))) throw new RecoveryMessageError();
  const time = `${input.occurred_at.slice(0, 19)}Z`;
  const head = `JARVIS GJENOPPRETTING; ${PURPOSE_LABEL[input.purpose]}; type: ${input.kind}`;
  const withToken = input.role === "subject" && (input.purpose === "requested" || input.purpose === "succession_requested");
  if (!withToken) {
    if (input.cancel_token !== undefined || input.confirm_token !== undefined) throw new RecoveryMessageError();
    return `${head}; tid: ${time}; ref: ${recoveryRef(input.recovery_id)}`;
  }
  if (typeof input.cancel_token !== "string" || !RECOVERY_CANCEL_TOKEN_RE.test(input.cancel_token)) throw new RecoveryMessageError();
  if (typeof input.tenant_id !== "string" || !MESSAGE_TENANT_RE.test(input.tenant_id)) throw new RecoveryMessageError();
  if (input.confirm_token === undefined) return `${head}; org: ${input.tenant_id}; ref: ${input.recovery_id}; avbryt-kode: ${input.cancel_token}; tid: ${time}; ikke deg? avbryt na`;
  // Bekreftelseskoden er kun for en uautentisert start (`requested`): en succession har ingen bekreftelse.
  if (input.purpose !== "requested" || typeof input.confirm_token !== "string" || !RECOVERY_CONFIRM_TOKEN_RE.test(input.confirm_token)) throw new RecoveryMessageError();
  return `${head}; org: ${input.tenant_id}; ref: ${input.recovery_id}; bekreft-kode: ${input.confirm_token}; avbryt-kode: ${input.cancel_token}; tid: ${time}; er det deg? bekreft; ikke deg? avbryt na`;
}

/** Testmeldingen til en ny kontakt (bekreftelseskoden er en engangskode, aldri gjenbrukt): fast mal. */
export const RECOVERY_CONTACT_TEST_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;
export function renderRecoveryContactTestMessage(code: string): string {
  if (typeof code !== "string" || !RECOVERY_CONTACT_TEST_CODE_RE.test(code)) throw new RecoveryMessageError();
  return `JARVIS TEST av gjenopprettingskontakt; bekreftelseskode: ${code}`;
}

/**
 * Meldingen til den GAMLE kontakten når en kontakt byttes (med engangskode for å avbryte byttet). Fiks-runde 1 (A-MEDIUM-2/B-M2): meldingen bærer organisasjonen og kontakt-id-en, slik at koden kan innløses uten innlogging
 * (`POST /recovery/contact/cancel { tenant_id, contact_id, token }` eller `ops/nas/recovery.sh contact-cancel-change`).
 */
export function renderRecoveryContactChangeMessage(input: { readonly occurred_at: string; readonly cancel_token: string; readonly contact_id: string; readonly tenant_id: string }): string {
  const match = typeof input.occurred_at === "string" ? INSTANT_RE.exec(input.occurred_at) : null;
  if (match === null || Number.isNaN(Date.parse(input.occurred_at))) throw new RecoveryMessageError();
  if (typeof input.cancel_token !== "string" || !RECOVERY_CANCEL_TOKEN_RE.test(input.cancel_token)) throw new RecoveryMessageError();
  if (typeof input.contact_id !== "string" || !RECOVERY_CONTACT_ID_RE.test(input.contact_id)) throw new RecoveryMessageError();
  if (typeof input.tenant_id !== "string" || !MESSAGE_TENANT_RE.test(input.tenant_id)) throw new RecoveryMessageError();
  return `JARVIS GJENOPPRETTING; KONTAKT ENDRES; org: ${input.tenant_id}; ref: ${input.contact_id}; avbryt-kode: ${input.cancel_token}; tid: ${input.occurred_at.slice(0, 19)}Z; ikke deg? avbryt na`;
}

export const RECOVERY_CONTACT_ID_RE = /^rcn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kontaktens tilstandsmaskin (K6)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const RECOVERY_CONTACT_STATES = ["pending_test", "pending_change", "active", "superseded", "removed"] as const;
export type RecoveryContactState = (typeof RECOVERY_CONTACT_STATES)[number];
/** En kontakt kan bytte plass med en ny først etter 24 timer (databasens klokke) OG en bekreftet test; den GAMLE kontakten varsles og kan avbryte. */
export const RECOVERY_CONTACT_CHANGE_COOLING_OFF_S = 86_400;

export const RECOVERY_CONTACT_TRANSITIONS: Readonly<Record<RecoveryContactState, readonly RecoveryContactState[]>> = Object.freeze({
  pending_test: Object.freeze(["active", "removed"] as const),
  pending_change: Object.freeze(["active", "removed"] as const),
  active: Object.freeze(["superseded", "removed"] as const),
  superseded: Object.freeze([] as const),
  removed: Object.freeze([] as const)
});

export function recoveryContactTransition(from: unknown, to: unknown): { readonly ok: true } | { readonly ok: false; readonly code: "unknown_state" | "illegal_transition" } {
  if (!(RECOVERY_CONTACT_STATES as readonly string[]).includes(from as string) || !(RECOVERY_CONTACT_STATES as readonly string[]).includes(to as string)) return { ok: false, code: "unknown_state" };
  return RECOVERY_CONTACT_TRANSITIONS[from as RecoveryContactState].includes(to as RecoveryContactState) ? { ok: true } : { ok: false, code: "illegal_transition" };
}

/** Peker mot hemmelighetsleverandøren (aldri verdien). Samme mønstre som databasens CHECK. */
export const RECOVERY_SECRET_PATH_RE = /^\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}(\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63})*)?$/;
export const RECOVERY_SECRET_KEY_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
/**
 * Fiks-runde 1 (B-L1/A-INFO/A-L7): kontaktpekerens nøkkelnavn er AVLEDET av (tenant, person) og håndheves likt av databasens CHECK og leseren: `RECOVERY_CONTACT_` + de 16 første tegnene (store heksadesimale) av SHA-256 over `tenant_id || 0x1f || person_id`
 * (plass 0). To tenanter eller to personer kan dermed aldri dele en nøkkel, og en peker i databasen kan aldri lese en annen hemmelighet enn den som hører til nøyaktig dette subjektet. Eieren legger verdien i hemmelighetsleverandøren under dette navnet
 * (`ops/nas/recovery.sh contact-add` skriver det ut).
 *
 * PLASSENE (1 til 9): ett navn per person ville latt den gamle og den nye kontakten under et BYTTE peke på samme verdi (leseren er flat til MC9: `secret_path` ignoreres), så den gamle kontakten kunne aldri varsles om byttet. Plass `n > 0` tar med `|| 0x1f || n` i hashen:
 * samme binding til (tenant, person), men en egen hemmelighet per samtidig kontakt (aktiv + ventende bytte). Databasen godtar plass 0 til 9; `contact-add` velger den første plassen som ikke er i bruk og skriver ut navnet.
 */
export const RECOVERY_CONTACT_SECRET_KEY_RE = /^RECOVERY_CONTACT_[0-9A-F]{16}$/;
export const RECOVERY_CONTACT_KEY_SLOTS = 10;
/** Skilletegnet i avledningen (0x1f, «unit separator»). */
const CONTACT_KEY_SEPARATOR = String.fromCharCode(31);
/**
 * Fiks-runde 2 (B-INFO a): avledningen er INJEKTIV kun når hverken tenant eller person inneholder skilletegnet: ellers ga (tenant, `A`, plass 1) og (tenant, `A` 0x1f `1`, plass 0) samme hash (en annen persons navn). En tenant-id eller person-id med 0x1f har ingen avledet nøkkel (avledningen kaster, og
 * `isRecoveryContactSecretKeyFor` og databasens CHECK avviser den); ingen ekte id har det, så ingen eksisterende nøkkel endres.
 */
export function recoveryContactIdentityValid(tenantId: unknown, personId: unknown): boolean {
  return typeof tenantId === "string" && typeof personId === "string" && !tenantId.includes(CONTACT_KEY_SEPARATOR) && !personId.includes(CONTACT_KEY_SEPARATOR);
}
export function recoveryContactSecretKey(tenantId: string, personId: string, slot = 0): string {
  if (!recoveryContactIdentityValid(tenantId, personId)) throw new RangeError("recovery_contact_identity_invalid");
  const us = CONTACT_KEY_SEPARATOR;
  const input = slot === 0 ? `${tenantId}${us}${personId}` : `${tenantId}${us}${personId}${us}${slot}`;
  return `RECOVERY_CONTACT_${createHash("sha256").update(input, "utf8").digest("hex").slice(0, 16).toUpperCase()}`;
}
/** ALLE avledede navn for (tenant, person), plass 0 til 9 (i rekkefølge). Kaster for en id med skilletegnet (se `recoveryContactIdentityValid`). */
export function recoveryContactSecretKeys(tenantId: string, personId: string): readonly string[] {
  return Array.from({ length: RECOVERY_CONTACT_KEY_SLOTS }, (_unused, slot) => recoveryContactSecretKey(tenantId, personId, slot));
}
/** Hører dette nøkkelnavnet til nøyaktig (tenant, person)? Leserens og tjenestenes siste sperre (databasens CHECK gjør det samme). En id med skilletegnet eier aldri en nøkkel. */
export function isRecoveryContactSecretKeyFor(tenantId: unknown, personId: unknown, key: unknown): boolean {
  return typeof tenantId === "string" && typeof personId === "string" && recoveryContactIdentityValid(tenantId, personId) && typeof key === "string" && RECOVERY_CONTACT_SECRET_KEY_RE.test(key) && recoveryContactSecretKeys(tenantId, personId).includes(key);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Revisjon og signaler (K8, K12)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const RECOVERY_AUDIT_TYPES = Object.freeze({
  requested: "recovery.requested",
  contact_confirmed: "recovery.contact_confirmed",
  notified: "recovery.notified",
  cooling_off: "recovery.cooling_off",
  awaiting_approval: "recovery.awaiting_approval",
  cancelled: "recovery.cancelled",
  denied: "recovery.denied",
  approved: "recovery.approved",
  completed: "recovery.completed",
  blocked: "recovery.blocked",
  expired: "recovery.expired",
  rate_limited: "recovery.rate_limited",
  contact_changed: "recovery_contact.changed",
  contact_activated: "recovery_contact.activated",
  contact_change_cancelled: "recovery_contact.change_cancelled"
});

/** Hendelsene recovery sender til `RecoverySignalSink` (K8). Kun faste koder og id-er; aldri token, mottaker eller innhold. */
export const RECOVERY_SIGNAL_KINDS = [
  "recovery_started", "recovery_confirmed", "recovery_cancelled", "recovery_denied", "recovery_completed", "recovery_expired", "recovery_blocked_notification", "recovery_rate_limited", "recovery_conflict", "recovery_approval_recorded",
  "contact_changed", "contact_change_cancelled", "succession_started", "succession_completed", "succession_simulated"
] as const;
export type RecoverySignalKind = (typeof RECOVERY_SIGNAL_KINDS)[number];

export interface RecoverySignal {
  readonly kind: RecoverySignalKind;
  readonly tenant_id: string;
  readonly at_ms: number;
  /** Fast kode (`^[a-z0-9_]{1,64}$`; ellers `unknown`). Aldri fritekst. */
  readonly code: string;
  readonly recovery_id?: string;
  readonly person_id?: string;
  readonly count?: number;
}

/** Mottakeren av recovery-signaler (K8). Ingen avhengighet til MC-13a: produksjon er en strukturert loggline (kun id-er og faste koder). En feil her kan aldri endre en avgjørelse (kalleren fanger og teller). */
export interface RecoverySignalSink {
  emit(signal: RecoverySignal): void | Promise<void>;
}

/** Et signal i lukket form: ukjent kode blir `unknown`, aldri en rå verdi. */
export function recoverySignalOf(kind: RecoverySignalKind, tenantId: string, code: string, atMs: number, extra: { recovery_id?: string; person_id?: string; count?: number } = {}): RecoverySignal {
  return {
    kind, tenant_id: tenantId, at_ms: atMs, code: /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown",
    ...(extra.recovery_id !== undefined && RECOVERY_ID_RE.test(extra.recovery_id) ? { recovery_id: extra.recovery_id } : {}),
    ...(extra.person_id !== undefined && isStoredId(extra.person_id) ? { person_id: extra.person_id } : {}),
    ...(extra.count !== undefined && Number.isSafeInteger(extra.count) ? { count: extra.count } : {})
  };
}

/** Nyttelasten i en recovery-revisjonsrad: KUN faste koder og id-er (aldri token, kontakt, mottaker, kildesesjon eller IP). Ukjent verdi blir `unknown`. */
export function recoveryAuditPayload(input: { readonly kind: unknown; readonly state: unknown; readonly via?: unknown; readonly code?: unknown; readonly recovery_id?: unknown; readonly steps?: unknown }): Record<string, unknown> {
  return {
    kind: isRecoveryKind(input.kind) ? input.kind : "unknown",
    state: (RECOVERY_STATES as readonly string[]).includes(input.state as string) ? input.state : "unknown",
    ...(input.via !== undefined ? { via: (RECOVERY_INITIATION_CHANNELS as readonly string[]).includes(input.via as string) ? input.via : "unknown" } : {}),
    ...(input.code !== undefined ? { code: typeof input.code === "string" && /^[a-z0-9_]{1,64}$/.test(input.code) ? input.code : "unknown" } : {}),
    ...(input.recovery_id !== undefined ? { recovery_id: typeof input.recovery_id === "string" && RECOVERY_ID_RE.test(input.recovery_id) ? input.recovery_id : "unknown" } : {}),
    ...(input.steps !== undefined ? { steps: Array.isArray(input.steps) ? input.steps.filter((s): s is RecoveryVerificationStep => (RECOVERY_VERIFICATION_STEPS as readonly string[]).includes(s as string)) : [] } : {})
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Porter (K5 v, K6)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** En mottaker av et recovery-varsel. `address` er en `RedactedValue` (telefonnummer/chat-id; gjengis aldri) og `reveal()` kalles kun i selve utsendelsen. Generisk her for at kontrakten ikke avhenger av MC-13a-klassen. */
export interface RecoveryRecipient {
  readonly role: RecoveryNotificationRole;
  /** `recovery_contacts.contact_id` for en per-person-kontakt; `null` for plattformmottakeren. */
  readonly contact_id: string | null;
  readonly kind: RecoveryChannelKind;
  readonly address: { reveal(): string };
}

export type RecoveryRecipientResult =
  | { readonly status: "found"; readonly recipient: RecoveryRecipient }
  | { readonly status: "none" }
  | { readonly status: "unavailable"; readonly code: string };

/**
 * Kilden til mottakere (K6). Produksjon: plattformmottakeren fra miljø/hemmelighetsleverandør (samme som MC-13a) og per-person-kontakter fra `recovery_contacts` (kun en PEKER i databasen; verdien leses fra hemmelighetsleverandøren ved utsendelse). Kaster aldri: en feil er
 * `unavailable` (en mottaker som ikke kan løses er en leveringsfeil, aldri stillhet).
 */
export interface RecoveryContactSource {
  platform(): Promise<RecoveryRecipientResult>;
  forPerson(tenantId: string, personId: string, role: Exclude<RecoveryNotificationRole, "platform">): Promise<RecoveryRecipientResult>;
  /** Alle org-eiernes kontakter (rolle `org_owner`; subjektet selv er aldri med). En eier uten kontakt hoppes over (ikke en feil). */
  orgOwners(tenantId: string, excludePersonId: string): Promise<readonly RecoveryRecipientResult[]>;
}

/** IdP-passnøkkel-resetten (EXTERNAL, D-64): kun en port og en fake. Ingen leverandør-SDK; den ekte adapteren er DEFERRED (BLOCKED_EXTERNAL: IdP-valg og -konto er en eierhandling). */
export interface IdentityRecoveryRequest {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly recovery_id: string;
}
export type IdentityRecoveryResult = { readonly ok: true } | { readonly ok: false; readonly code: "idp_unavailable" | "idp_failed" };
export interface IdentityRecoveryPort {
  resetPasskey(request: IdentityRecoveryRequest): Promise<IdentityRecoveryResult>;
}
