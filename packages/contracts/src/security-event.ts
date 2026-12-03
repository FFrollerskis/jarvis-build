import { z } from "zod";

/**
 * WP-MC13a (HF3 MC-13 del a, D-MC-30): kontrakten for Security Event Plane. DORMANT bak `JARVIS_MC_SECEVENTS` (eksakt `true`); uten flagget skrives ingen hendelse, leses ingen tabell og finnes ingen rute.
 *
 * Hva dette er: normaliserte, lukkede sikkerhetshendelser (hvem, hvilken enhet, hva, hvor risikabelt, hvorfor, fra hvilken produsent, når, korrelasjon) og varsler en deterministisk regelmotor utleder av dem.
 * Alt er LUKKEDE vokabularer: ingen fritekst, ingen navn, ingen hemmeligheter. En modell kan aldri skrive, endre eller undertrykke en hendelse eller et varsel; nedgradering av et varsel skjer kun via den vaktede
 * overgangen `open -> acknowledged -> resolved` med aktør og årsakskode (`SECURITY_ALERT_TRANSITIONS`). Hendelsene er PROJEKSJONER/tillegg til policy-journalen (migrasjon 108) og incident-livssyklusen (096-098), ikke et konkurrerende tredje system
 * (docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md).
 *
 * D-64: modell, regler, lager og policy er `JARVIS_CANONICAL` (Jarvis eier dem); kanalleverandør og mottakere er ekstern transport (`EXTERNAL`). Kontrakten importerer ingen leverandør.
 */

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Flagget som slår på Security Event Plane. Kun den EKSAKTE verdien `true` (ingen trim, ingen store bokstaver) slår på; usatt, tom og `false` er AV; ALT annet er en ugyldig verdi som stopper oppstarten. */
export const MC_SECEVENTS_ENV = "JARVIS_MC_SECEVENTS";

export type SecurityEventsFlagState = "on" | "off" | "invalid";

/** Ren tolkning av flaggverdien (ingen sideeffekt, aldri en kastet feil). `invalid` betyr at oppstarten skal nektes: en sikkerhetskontroll skal aldri stille bli AV på grunn av en skrivefeil (`TRUE`, `1`, ` true`). */
export function securityEventsFlagState(env: Readonly<Record<string, string | undefined>> = process.env): SecurityEventsFlagState {
  const raw = env[MC_SECEVENTS_ENV];
  if (raw === undefined || raw === "" || raw === "false") return "off";
  if (raw === "true") return "on";
  return "invalid";
}

/** Sann kun for den eksakte verdien `true`. */
export function securityEventsEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return securityEventsFlagState(env) === "on";
}

/** Kastes ved oppstart når flagget har en ugyldig verdi. Meldingen inneholder KUN en kode: aldri selve verdien (den kan være feilsatt hva som helst, også en hemmelighet). */
export class SecurityEventsFlagInvalidError extends Error {
  readonly code = "security_events_flag_invalid";
  constructor() {
    super("security_events_flag_invalid: JARVIS_MC_SECEVENTS har en ugyldig verdi (kun true, false, tom eller usatt er gyldig); verdien er ikke gjengitt");
    this.name = "SecurityEventsFlagInvalidError";
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede vokabularer
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const SECURITY_EVENT_SCHEMA_VERSION = 1 as const;

/**
 * `action` er den lukkede hendelsestypen (en rad eller underrad i HF3 §11.1-tabellen, pluss to hjelpetyper). Et nytt navn krever en kontraktendring OG en ny regel i motoren: en ukjent handling som likevel
 * dukker opp (for eksempel en rad skrevet av en nyere versjon) blir aldri ignorert, men et høy-alvor varsel (`unknown_event`).
 */
export const SECURITY_EVENT_ACTIONS = [
  "class_d.deny",
  "class_d.replay",
  "recovery.request",
  "passkey.enroll",
  "break_glass.start",
  "break_glass.end",
  "device.enroll",
  "device.revoke",
  "org.switch",
  "tenant.escape_attempt",
  "secret.resolution_anomaly",
  "finance.threshold",
  "finance.new_payee",
  "finance.cross_company",
  "auth.login_failed",
  "auth.step_up_failed",
  "audit.checkpoint_failure",
  /** HF3 §11.3: et avslag som gjentas i en rate-limit-klasse er et varselsignal og ikke bare en HTTP 403. Lages av `denySignal` (rate-limit-biblioteket). */
  "rate_limit.repeated_deny",
  /** Hjelpetype: lagres KUN av recorderen selv når flomvernet slår inn (aldri av en produsent). */
  "plane.flood",
  /** Hjelpetype: lagres KUN av recorderen selv når en eier anerkjenner et høyt/kritisk varsel som ennå ikke er levert (sporet: «sett» før kanalen leverte; leveringen fortsetter). */
  "plane.ack_undelivered"
] as const;
export const SecurityEventActionSchema = z.enum(SECURITY_EVENT_ACTIONS);
export type SecurityEventAction = z.infer<typeof SecurityEventActionSchema>;

/** Handlinger kun recorderen kan lage (en produsent som sender en av dem avvises: `reserved_action`). */
export const SECURITY_EVENT_RESERVED_ACTIONS: readonly SecurityEventAction[] = ["plane.flood", "plane.ack_undelivered"];

export const SECURITY_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export const SecurityRiskSchema = z.enum(SECURITY_RISK_LEVELS);
export type SecurityRisk = z.infer<typeof SecurityRiskSchema>;
/** Alvor på et varsel bruker samme skala som risiko. */
export type SecuritySeverity = SecurityRisk;

const RISK_RANK: Readonly<Record<SecurityRisk, number>> = { low: 0, medium: 1, high: 2, critical: 3 };
export function securityRiskRank(risk: SecurityRisk): number {
  return RISK_RANK[risk];
}
/** Den høyeste av to (alvor kan bare gå OPP når et varsel utvides). */
export function maxSecurityRisk(a: SecurityRisk, b: SecurityRisk): SecurityRisk {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

/**
 * `reason` er en LUKKET kodeliste (maskinkoder), aldri fritekst. En produsent som ikke finner en passende kode bruker `other` (og hendelsen er fortsatt gyldig); det finnes ingen vei for tekst fra en feil, en leverandør,
 * en modell eller en bruker inn i hendelsen.
 */
export const SECURITY_EVENT_REASONS = [
  "policy_denied",
  "nonce_replayed",
  "approval_missing",
  "approval_invalid",
  "approval_expired",
  "scope_mismatch",
  "membership_missing",
  "membership_inactive",
  "step_up_required",
  "step_up_failed",
  "credential_invalid",
  "rate_limited",
  "threshold_exceeded",
  "new_recipient",
  "cross_tenant",
  "unusual_frequency",
  "unusual_target",
  "device_new",
  "device_revoked_by_owner",
  "device_revoked_by_system",
  "recovery_requested",
  "passkey_added",
  "emergency_access",
  "checkpoint_missing",
  "checkpoint_invalid",
  "chain_broken",
  "verification_failed",
  "flood_suppressed",
  "tenant_mismatch",
  "secret_unavailable",
  "other"
] as const;
export const SecurityEventReasonSchema = z.enum(SECURITY_EVENT_REASONS);
export type SecurityEventReason = z.infer<typeof SecurityEventReasonSchema>;

/** `source` er en LUKKET liste over produsenter (hvilken kodevei som la hendelsen frem). `security_event_plane` er planet selv (flomvern, kanalsvikt). */
export const SECURITY_EVENT_SOURCES = [
  "policy_gateway",
  "device_authority",
  "org_session",
  "connection_registry",
  "secret_resolver",
  "finance_gateway",
  "identity_provider",
  "break_glass",
  "audit_verifier",
  "watchdog",
  "rate_limiter",
  "security_event_plane"
] as const;
export const SecurityEventSourceSchema = z.enum(SECURITY_EVENT_SOURCES);
export type SecurityEventSource = z.infer<typeof SecurityEventSourceSchema>;

export const SECURITY_ACTOR_KINDS = ["person", "system", "service"] as const;
export const SecurityActorKindSchema = z.enum(SECURITY_ACTOR_KINDS);
export type SecurityActorKind = z.infer<typeof SecurityActorKindSchema>;

/** Rate-limit-klassene (HF3 §11.3). Brukes både av rate-limit-biblioteket og som lukket detaljverdi på `rate_limit.repeated_deny`. */
export const SECURITY_RATE_LIMIT_CLASSES = ["class_d", "connection_creation", "org_switch", "passkey_enrollment", "recovery", "secret_sensitive"] as const;
export const SecurityRateLimitClassSchema = z.enum(SECURITY_RATE_LIMIT_CLASSES);
export type SecurityRateLimitClass = z.infer<typeof SecurityRateLimitClassSchema>;

/**
 * Typede MINIMUMSRESPONS-intensjoner (HF3 §11.1): hva en regel krever AT forbrukeren gjør. Motoren utfører ingenting selv; den gir intensjonene tilbake til produsenten/forbrukeren (og AlertSink-porten tar de to varslings-
 * intensjonene). En intensjon kan aldri fjernes av en modell: den er en del av varselets lagrede tilstand (kun utvidet, aldri redusert).
 *  - `rate_limit`: stram rate-limit-klassen for aktøren/nøkkelen. `notify_owner`: informer organisasjonens eier. `notify_security_channel`: send på den UAVHENGIGE kanalen (K6), utenfor org-tilkoblinger.
 *  - `pause_class_d`: pause klasse D for tenanten til en eier har sett på det. `preserve_evidence`: frys relevant bevis (ingen sletting/omskriving). `elevate_risk`: løft risikonivået (krev sterkere godkjenning/andre enhet).
 *  - `session_review`: gjennomgå aktive økter. `deny_scope_mismatch`: nekt oppslaget (hemmelighet utenfor omfang). `health_alert`: produksjonshelsevarsel (ingen stille degradering).
 */
export const MINIMUM_RESPONSE_INTENTS = [
  "rate_limit",
  "notify_owner",
  "notify_security_channel",
  "pause_class_d",
  "preserve_evidence",
  "elevate_risk",
  "session_review",
  "deny_scope_mismatch",
  "health_alert"
] as const;
export const MinimumResponseIntentSchema = z.enum(MINIMUM_RESPONSE_INTENTS);
export type MinimumResponseIntent = z.infer<typeof MinimumResponseIntentSchema>;

/** Intensjonene som utløser en VARSLING (AlertSink-porten). De øvrige er instrukser til forbrukeren og sendes aldri som melding. */
export const NOTIFICATION_INTENTS: readonly MinimumResponseIntent[] = ["notify_owner", "notify_security_channel"];
export function intentsRequireNotification(intents: readonly MinimumResponseIntent[]): boolean {
  return intents.some((i) => NOTIFICATION_INTENTS.includes(i));
}

/** Regel-ID-er (lukket). Ni av dem er radene i HF3 §11.1 (rad 4 har en underregel for innrullingsflom, rad 5 to), pluss §11.3 og fire hjelperegler (flom, varselstorm, ukjent hendelse, kanalsvikt). */
export const SECURITY_RULE_IDS = [
  "class_d_repeated_deny",
  "recovery_or_passkey",
  "break_glass",
  "device_change",
  "device_enrollment_burst",
  "org_switch_burst",
  "tenant_escape_attempt",
  "secret_resolution_anomaly",
  "finance_signal",
  "auth_failures",
  "audit_checkpoint_failure",
  "rate_limit_repeated_deny",
  "event_flood",
  "alert_storm",
  "unknown_event",
  "channel_failure"
] as const;
export const SecurityRuleIdSchema = z.enum(SECURITY_RULE_IDS);
export type SecurityRuleId = z.infer<typeof SecurityRuleIdSchema>;

export const SECURITY_ALERT_STATES = ["open", "acknowledged", "resolved"] as const;
export const SecurityAlertStateSchema = z.enum(SECURITY_ALERT_STATES);
export type SecurityAlertState = z.infer<typeof SecurityAlertStateSchema>;

/**
 * Den ENESTE lovlige tilstandsmaskinen for et varsel (speilet av databasetriggeren i migrasjon 164): lineær, ingen vei tilbake, ingen sletting. `acknowledged` og `resolved` krever aktør og årsakskode.
 */
export const SECURITY_ALERT_TRANSITIONS: readonly (readonly [SecurityAlertState, SecurityAlertState])[] = [
  ["open", "acknowledged"],
  ["acknowledged", "resolved"]
];
export function canTransitionSecurityAlert(from: SecurityAlertState, to: SecurityAlertState): boolean {
  return SECURITY_ALERT_TRANSITIONS.some(([a, b]) => a === from && b === to);
}

/** Årsakskoder for å anerkjenne/løse et varsel (lukket; aldri fritekst). */
export const SECURITY_ALERT_REASON_CODES = [
  "under_investigation",
  "reviewed_benign",
  "reviewed_confirmed",
  "mitigated",
  "false_positive",
  "accepted_risk",
  "duplicate",
  "test_event"
] as const;
export const SecurityAlertReasonCodeSchema = z.enum(SECURITY_ALERT_REASON_CODES);
export type SecurityAlertReasonCode = z.infer<typeof SecurityAlertReasonCodeSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Felt
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Ugjennomsiktig referanse (person-, enhets-, tenant- eller måls-id): kun trygge tegn, ingen mellomrom, ingen `@` (en e-postadresse er aldri en referanse), maks 100 tegn. Et NAVN er aldri en referanse. */
export const SECURITY_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const RefSchema = z.string().regex(SECURITY_REF_PATTERN);

/** Korrelasjons-id (sporings-, oppgave- eller forespørsels-id): som referanse, men inntil 128 tegn (en 32-tegns sporings-id og en UUID passer). */
export const SECURITY_CORRELATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * KJØRELENGDE-REGEL for ugjennomsiktige referanser (A-L4; presedens: MC5a `172_platform_secret_registry.sql`): en referanse kan ikke inneholde en sammenhengende rekke på 25 eller flere bokstaver/sifre, med unntak for en HEL 32-tegns hex-sporings-id
 * (en UUID har aldri en så lang rekke). Et høyentropi-token (64 hex, base64url, en passfrase uten skilletegn) er en lang rekke og kommer dermed aldri inn som en «referanse» i en append-only tabell. Skanneren (`scanForSecrets`) fanger kjente
 * tokenformer; denne regelen fanger resten. Databasen har samme regel som CHECK (migrasjon 164) på `actor_ref`, `device_ref`, `correlation_id`, `detail.target_ref` og `acknowledged_by_ref`/`resolved_by_ref`.
 */
export const SECURITY_OPAQUE_RUN_PATTERN = /[A-Za-z0-9]{25,}/;
const TRACE_ID_32_HEX = /^[0-9a-f]{32}$/;
export function securityRefRunLengthOk(value: string): boolean {
  return !SECURITY_OPAQUE_RUN_PATTERN.test(value) || TRACE_ID_32_HEX.test(value);
}
const OPAQUE_RUN_MESSAGE = "ref_run_too_long";
/** Person-/enhets-/måls-referanse med kjørelengde-regelen (tenant-id er en eksisterende nøkkel i `tenants`, ikke en fri referanse, og er uten regelen). */
const OpaqueRefSchema = RefSchema.refine(securityRefRunLengthOk, OPAQUE_RUN_MESSAGE);
const CorrelationIdSchema = z.string().regex(SECURITY_CORRELATION_PATTERN).refine(securityRefRunLengthOk, OPAQUE_RUN_MESSAGE);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SecurityEventIdSchema = z.string().regex(UUID_PATTERN);

const ISO_MILLIS_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Kanonisk tidspunkt: UTC, millisekund-presisjon, nøyaktig `Date.toISOString()`-formen (leksikografisk orden = kronologisk orden; grenseverdiene i motoren er millisekund-nøyaktige). */
export const SecurityInstantSchema = z
  .string()
  .regex(ISO_MILLIS_UTC)
  .refine((s) => {
    const t = Date.parse(s);
    return Number.isFinite(t) && new Date(t).toISOString() === s;
  }, "ikke_et_kanonisk_tidspunkt");

export const SecurityEventScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("org"), tenant_id: RefSchema }).strict(),
  z.object({ kind: z.literal("platform") }).strict()
]);
export type SecurityEventScope = z.infer<typeof SecurityEventScopeSchema>;

export const SecurityActorSchema = z.object({ kind: SecurityActorKindSchema, ref: OpaqueRefSchema }).strict();
export type SecurityActor = z.infer<typeof SecurityActorSchema>;

export const SECURITY_DETAIL_CHANNELS = ["web", "desktop", "mobile", "telegram", "voice", "api", "cli", "system"] as const;
export const SECURITY_DETAIL_TARGET_KINDS = ["tenant", "org", "connection", "secret", "device", "session", "approval", "payee", "checkpoint", "alert"] as const;

/**
 * Valgfri, KORT detalj med LUKKEDE nøkler og avgrensede verdier (tall, lukkede lister, trygge referanser). Ingen fritekst, ingen PII, ingen hemmeligheter. Alle verdier er `clipRedacted`-stabile (en test i @jarvis/core
 * beviser at skanneren ikke endrer dem). `.strict()`: en ukjent nøkkel er en feil, ikke et stille tillegg.
 */
export const SecurityEventDetailSchema = z
  .object({
    attempts: z.number().int().min(1).max(1_000_000).optional(),
    window_seconds: z.number().int().min(1).max(604_800).optional(),
    limit_class: SecurityRateLimitClassSchema.optional(),
    channel: z.enum(SECURITY_DETAIL_CHANNELS).optional(),
    target_kind: z.enum(SECURITY_DETAIL_TARGET_KINDS).optional(),
    target_ref: OpaqueRefSchema.optional(),
    suppressed_count: z.number().int().min(1).max(1_000_000_000).optional(),
    amount_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    device_kind: z.string().regex(/^[a-z][a-z0-9_]{0,29}$/).optional()
  })
  .strict();
export type SecurityEventDetail = z.infer<typeof SecurityEventDetailSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Hendelse
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Én normalisert sikkerhetshendelse. `.strict()`: ukjente felt avvises. `scope` er enten en organisasjon (`org`, med tenant-id: org = tenant, D-21) eller plattformen (`platform`; lagres i eierens systemtenant, ekte plattformplan
 * er MC9). `actor` er en referanse (aldri et navn). `event_id` er idempotensnøkkelen: samme id to ganger gir ÉN rad. `correlation_id` binder hendelsen til jobb/spor/forespørsel (regel 4).
 */
export const SecurityEventSchema = z
  .object({
    schema_version: z.literal(SECURITY_EVENT_SCHEMA_VERSION),
    event_id: SecurityEventIdSchema,
    scope: SecurityEventScopeSchema,
    actor: SecurityActorSchema,
    device_ref: OpaqueRefSchema.optional(),
    action: SecurityEventActionSchema,
    risk: SecurityRiskSchema,
    reason: SecurityEventReasonSchema,
    source: SecurityEventSourceSchema,
    occurred_at: SecurityInstantSchema,
    correlation_id: CorrelationIdSchema,
    detail: SecurityEventDetailSchema.optional()
  })
  .strict();
export type SecurityEvent = z.infer<typeof SecurityEventSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Varsel
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const SecurityAlertWindowSchema = z
  .object({ start: SecurityInstantSchema, end: SecurityInstantSchema })
  .strict()
  .refine((w) => w.start <= w.end, { message: "window_start_after_end" });
export type SecurityAlertWindow = z.infer<typeof SecurityAlertWindowSchema>;

/** Hvem som kan anerkjenne eller løse et varsel: KUN en person (en tjeneste eller et system kan aldri gjøre det: databasens CHECK på `acknowledged_by_kind`/`resolved_by_kind` har samme liste). */
export const SECURITY_ALERT_TRIAGE_ACTOR_KINDS = ["person"] as const;
const AlertActorStampSchema = z
  .object({ at: SecurityInstantSchema, by: z.object({ kind: z.enum(SECURITY_ALERT_TRIAGE_ACTOR_KINDS), ref: OpaqueRefSchema }).strict(), reason_code: SecurityAlertReasonCodeSchema })
  .strict();

/**
 * Et varsel avledet av én regel. `state` følger den lineære maskinen (`SECURITY_ALERT_TRANSITIONS`): `acknowledged` har `acknowledged`-stempelet (aktør, årsakskode), `resolved` har begge. `count` og `window.end` kan bare vokse,
 * `severity` og `minimum_response` kan bare utvides (en regel kan aldri senke et eksisterende varsel).
 */
export const SecurityAlertSchema = z
  .object({
    schema_version: z.literal(SECURITY_EVENT_SCHEMA_VERSION),
    alert_id: SecurityEventIdSchema,
    scope: SecurityEventScopeSchema,
    rule_id: SecurityRuleIdSchema,
    severity: SecurityRiskSchema,
    state: SecurityAlertStateSchema,
    first_event_id: SecurityEventIdSchema,
    count: z.number().int().min(1).max(1_000_000_000),
    window: SecurityAlertWindowSchema,
    minimum_response: z.array(MinimumResponseIntentSchema).min(1).max(MINIMUM_RESPONSE_INTENTS.length),
    created_at: SecurityInstantSchema,
    updated_at: SecurityInstantSchema,
    acknowledged: AlertActorStampSchema.optional(),
    resolved: AlertActorStampSchema.optional()
  })
  .strict()
  .superRefine((alert, ctx) => {
    if (new Set(alert.minimum_response).size !== alert.minimum_response.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["minimum_response"], message: "intents_not_unique" });
    const open = alert.state === "open" && alert.acknowledged === undefined && alert.resolved === undefined;
    const acknowledged = alert.state === "acknowledged" && alert.acknowledged !== undefined && alert.resolved === undefined;
    const resolved = alert.state === "resolved" && alert.acknowledged !== undefined && alert.resolved !== undefined;
    if (!open && !acknowledged && !resolved) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["state"], message: "state_stamp_mismatch" });
  });
export type SecurityAlert = z.infer<typeof SecurityAlertSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Klientsikre projeksjoner (ingen interne id-er)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Hendelse til en klient: kun lukkede verdier og tidspunkt. INGEN event-id, tenant-id, aktør-/enhetsreferanse, korrelasjons-id eller detalj. */
export const SecurityEventClientViewSchema = z
  .object({
    scope_kind: z.enum(["org", "platform"]),
    action: SecurityEventActionSchema,
    risk: SecurityRiskSchema,
    reason: SecurityEventReasonSchema,
    source: SecurityEventSourceSchema,
    occurred_at: SecurityInstantSchema
  })
  .strict();
export type SecurityEventClientView = z.infer<typeof SecurityEventClientViewSchema>;

export function securityEventClientView(event: SecurityEvent): SecurityEventClientView {
  return { scope_kind: event.scope.kind, action: event.action, risk: event.risk, reason: event.reason, source: event.source, occurred_at: event.occurred_at };
}

/**
 * Varsel til en klient. `alert_ref` er HÅNDTAKET klienten bruker for å anerkjenne/løse (den ugjennomsiktige varsel-id-en); INGEN tenant-id, første hendelse, aktørreferanse eller korrelasjons-id. Den som anerkjente vises kun
 * som tidspunkt og årsakskode (aldri hvem: en referanse til en person er intern).
 */
export const SecurityAlertClientViewSchema = z
  .object({
    alert_ref: SecurityEventIdSchema,
    scope_kind: z.enum(["org", "platform"]),
    rule_id: SecurityRuleIdSchema,
    severity: SecurityRiskSchema,
    state: SecurityAlertStateSchema,
    count: z.number().int().min(1),
    window: SecurityAlertWindowSchema,
    minimum_response: z.array(MinimumResponseIntentSchema),
    created_at: SecurityInstantSchema,
    updated_at: SecurityInstantSchema,
    acknowledged: z.object({ at: SecurityInstantSchema, reason_code: SecurityAlertReasonCodeSchema }).strict().optional(),
    resolved: z.object({ at: SecurityInstantSchema, reason_code: SecurityAlertReasonCodeSchema }).strict().optional()
  })
  .strict();
export type SecurityAlertClientView = z.infer<typeof SecurityAlertClientViewSchema>;

export function securityAlertClientView(alert: SecurityAlert): SecurityAlertClientView {
  return {
    alert_ref: alert.alert_id,
    scope_kind: alert.scope.kind,
    rule_id: alert.rule_id,
    severity: alert.severity,
    state: alert.state,
    count: alert.count,
    window: { start: alert.window.start, end: alert.window.end },
    minimum_response: [...alert.minimum_response],
    created_at: alert.created_at,
    updated_at: alert.updated_at,
    ...(alert.acknowledged === undefined ? {} : { acknowledged: { at: alert.acknowledged.at, reason_code: alert.acknowledged.reason_code } }),
    ...(alert.resolved === undefined ? {} : { resolved: { at: alert.resolved.at, reason_code: alert.resolved.reason_code } })
  };
}
