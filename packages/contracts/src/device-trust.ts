/**
 * WP-MC4a (HF3 MC-4 del a, D-497): DEVICE TRUST. REN logikk (ingen I/O, ingen leverandør, ingen SDK): en enhet har en tillitstilstand (`trusted` / `limited` / `revoked`), og en høyrisiko-handling krever posture-evidence
 * (hva serveren vet om enheten: app-/OS-versjon, hvordan den ble innrullert, ev. plattformattestering). Alt her er DORMANT bak flagget `JARVIS_MC_DEVICE_TRUST` (`off` standard; `observe` skriver revisjon uten atferdsendring;
 * `enforce` nekter). Device trust er Jarvis-kanonisk (D-64: `JARVIS_CANONICAL`); posture-KILDER (MDM, plattformattestering) kommer inn bak porten `DevicePostureSource` og er `EXTERNAL`/`DEFERRED`.
 *
 * Fail closed overalt: en ukjent tilstand, klasse eller kilde gir aldri mer tillit enn en kjent, og ugyldig input gir en avvisning - aldri en stille korreksjon. `revoked` er terminal (ny innrulling krever en ny nøkkel).
 * Se docs/runbooks/WPMC4A_DEVICE_TRUST.md.
 */
import { z } from "zod";
import { deviceKindSourceIsVerified } from "./device-kind.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg og konfigurasjon (K8)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ÉN ny miljøvariabel for hele pakken. Leses ÉN gang per prosess (`apps/api/src/device-trust-wiring.ts`; api og worker). */
export const MC_DEVICE_TRUST_ENV = "JARVIS_MC_DEVICE_TRUST";

export const DEVICE_TRUST_MODES = ["off", "observe", "enforce"] as const;
export type DeviceTrustMode = (typeof DEVICE_TRUST_MODES)[number];

/**
 * Modusen fra miljøet. EKSAKT streng (ingen trim, ingen store/små bokstaver): `observe` og `enforce` slår på; usatt og tom streng (compose sender tom streng for en usatt variabel) er `off`. En ukjent verdi gir også `off` HER, men
 * er en OPPSTARTSFEIL: kalleren MÅ først sjekke `deviceTrustConfigProblems` (api og worker nekter å starte; kun koden i meldingen, aldri verdien). Derfor kan en skrivefeil aldri ende som en stille `off` eller en stille `enforce`.
 */
export function deviceTrustMode(env: Env = process.env): DeviceTrustMode {
  const raw = env[MC_DEVICE_TRUST_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type DeviceTrustConfigProblem = "device_trust_mode_invalid";

/** Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). Meldingene bærer aldri verdien. */
export function deviceTrustConfigProblems(env: Env = process.env): readonly DeviceTrustConfigProblem[] {
  const raw: unknown = env[MC_DEVICE_TRUST_ENV];
  if (raw === undefined || raw === "" || raw === "off" || raw === "observe" || raw === "enforce") return [];
  return ["device_trust_mode_invalid"];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede lister (K2/K3)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Handlingsklassene A-D (Policy Gateway). Samme verdier som `OrgActionClass`; egen type her slik at device trust ikke avhenger av org-sesjoner. */
export const ACTION_RISK_CLASSES = ["A", "B", "C", "D"] as const;
export const ActionRiskClassSchema = z.enum(ACTION_RISK_CLASSES);
export type ActionRiskClass = z.infer<typeof ActionRiskClassSchema>;

export const DEVICE_TRUST_STATES = ["trusted", "limited", "revoked"] as const;
export const DeviceTrustStateSchema = z.enum(DEVICE_TRUST_STATES);
export type DeviceTrustState = z.infer<typeof DeviceTrustStateSchema>;

export function isDeviceTrustState(value: unknown): value is DeviceTrustState {
  return typeof value === "string" && (DEVICE_TRUST_STATES as readonly string[]).includes(value);
}

/** Hvem/hva bestemte tilstanden (`devices.trust_state_source`). `default` = ny enhet; `migration` = bakfylling (163); `revocation` = nøkkelen ble tilbakekalt (synkronisert av databasevakten). */
export const DEVICE_TRUST_SOURCES = ["default", "migration", "owner", "posture_policy", "signal", "revocation"] as const;
export const DeviceTrustSourceSchema = z.enum(DEVICE_TRUST_SOURCES);
export type DeviceTrustSource = z.infer<typeof DeviceTrustSourceSchema>;

/** Lukket kodeliste (`devices.trust_reason_code`): aldri fritekst. Hver kode hører til nøyaktig kildene i `DEVICE_TRUST_SOURCE_REASONS`. */
export const DEVICE_TRUST_REASON_CODES = [
  "initial_enrollment",
  "backfill_active",
  "backfill_revoked",
  "owner_downgraded",
  "owner_restored",
  "owner_revoked",
  "app_version_below_minimum",
  "os_version_below_minimum",
  "posture_restored",
  "recovery_started",
  "login_anomaly",
  "stepup_anomaly",
  "org_tamper_suspected",
  "key_revoked",
  "legacy_null_key",
  "revoke_all"
] as const;
export const DeviceTrustReasonCodeSchema = z.enum(DEVICE_TRUST_REASON_CODES);
export type DeviceTrustReasonCode = z.infer<typeof DeviceTrustReasonCodeSchema>;

/**
 * Gyldige (kilde, årsak)-par. Speiles av CHECK-en `devices_trust_triple_ck` i migrasjon 163 (en databasetest går gjennom ALLE kombinasjoner). `revoked` nås KUN ved at nøkkelen tilbakekalles (`revoked_at`): kilden er da alltid `revocation`
 * (også når det var eieren som ba om det: `owner_revoked`); kilden `owner` gjelder kun nedgradering og gjenoppretting.
 */
export const DEVICE_TRUST_SOURCE_REASONS: Readonly<Record<DeviceTrustSource, readonly DeviceTrustReasonCode[]>> = Object.freeze({
  default: Object.freeze(["initial_enrollment"] as const),
  migration: Object.freeze(["backfill_active", "backfill_revoked"] as const),
  owner: Object.freeze(["owner_downgraded", "owner_restored"] as const),
  posture_policy: Object.freeze(["app_version_below_minimum", "os_version_below_minimum", "posture_restored"] as const),
  signal: Object.freeze(["recovery_started", "login_anomaly", "stepup_anomaly", "org_tamper_suspected"] as const),
  revocation: Object.freeze(["key_revoked", "legacy_null_key", "owner_revoked", "revoke_all"] as const)
});

/** Hvilken TILSTAND hver årsak forklarer (en årsak beskriver alltid den nåværende tilstanden). Speilet av samme CHECK. */
export const DEVICE_TRUST_REASON_STATE: Readonly<Record<DeviceTrustReasonCode, DeviceTrustState>> = Object.freeze({
  initial_enrollment: "trusted",
  backfill_active: "trusted",
  owner_restored: "trusted",
  posture_restored: "trusted",
  owner_downgraded: "limited",
  app_version_below_minimum: "limited",
  os_version_below_minimum: "limited",
  recovery_started: "limited",
  login_anomaly: "limited",
  stepup_anomaly: "limited",
  org_tamper_suspected: "limited",
  backfill_revoked: "revoked",
  key_revoked: "revoked",
  legacy_null_key: "revoked",
  owner_revoked: "revoked",
  revoke_all: "revoked"
});

export function isValidTrustSourceReason(source: unknown, reason: unknown): boolean {
  if (typeof source !== "string" || typeof reason !== "string") return false;
  const reasons = Object.hasOwn(DEVICE_TRUST_SOURCE_REASONS, source) ? DEVICE_TRUST_SOURCE_REASONS[source as DeviceTrustSource] : undefined;
  return reasons !== undefined && (reasons as readonly string[]).includes(reason);
}

/** Årsakene klienten aldri får se (`SessionGrantDenialReason`/`DeviceAuthorityDenialReason` bærer dem internt; klienten får `reauthorization_required`, se `clientSafeGrantReason`). */
export const DEVICE_TRUST_DENIAL_REASONS = ["device_trust_limited", "device_trust_revoked", "device_posture_missing", "device_posture_stale"] as const;
export const DeviceTrustDenialReasonSchema = z.enum(DEVICE_TRUST_DENIAL_REASONS);
export type DeviceTrustDenialReason = z.infer<typeof DeviceTrustDenialReasonSchema>;

export function isDeviceTrustDenialReason(value: unknown): value is DeviceTrustDenialReason {
  return typeof value === "string" && (DEVICE_TRUST_DENIAL_REASONS as readonly string[]).includes(value);
}

/** Faste revisjonstyper (K9). Aldri token, nøkkel, PII eller fritekst i nyttelasten. */
export const DEVICE_TRUST_AUDIT_TYPES = Object.freeze({
  changed: "device.trust_changed",
  would_deny: "device.trust_would_deny",
  denied: "device.trust_denied",
  posture_recorded: "device.posture_recorded",
  devices_revoked_all: "owner_controls.devices_revoked_all"
} as const);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Posture-evidence (K2/K7)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const POSTURE_EVIDENCE_KINDS = ["app_version", "os_version", "attestation", "enrollment_method", "last_seen"] as const;
export const PostureEvidenceKindSchema = z.enum(POSTURE_EVIDENCE_KINDS);
export type PostureEvidenceKind = z.infer<typeof PostureEvidenceKindSchema>;

/** Hvem som står bak evidensen. Rangert: attestert er sterkere enn server-observert, som er sterkere enn klient-oppgitt (en klient kan lyve om seg selv). Attestert er IKKE klient-oppgitt. */
export const POSTURE_SOURCES = ["client_reported", "server_observed", "attested"] as const;
export const PostureSourceSchema = z.enum(POSTURE_SOURCES);
export type PostureSource = z.infer<typeof PostureSourceSchema>;

export const POSTURE_SOURCE_RANK: Readonly<Record<PostureSource, number>> = Object.freeze({ client_reported: 1, server_observed: 2, attested: 3 });

/** Hvilke kilder som kan levere hvilken evidens (speilet av CHECK-ene i migrasjon 163). En klient kan KUN oppgi versjoner; innrullingsmåte og sist sett kommer fra serveren; en attestering kommer kun fra en attestert kilde. */
export const POSTURE_KIND_SOURCES: Readonly<Record<PostureEvidenceKind, readonly PostureSource[]>> = Object.freeze({
  app_version: Object.freeze(["client_reported", "server_observed", "attested"] as const),
  os_version: Object.freeze(["client_reported", "server_observed", "attested"] as const),
  attestation: Object.freeze(["attested"] as const),
  enrollment_method: Object.freeze(["server_observed"] as const),
  last_seen: Object.freeze(["server_observed"] as const)
});

/** Evidens en autentisert enhet selv kan rapportere (`client_reported`, lav tillit alene). */
export const CLIENT_REPORTABLE_KINDS: readonly PostureEvidenceKind[] = Object.freeze(["app_version", "os_version"] as const);

export const OS_FAMILIES = ["ios", "ipados", "macos", "watchos", "windows", "linux", "android", "other"] as const;
export type OsFamily = (typeof OS_FAMILIES)[number];
export const ATTESTATION_VALUES = ["passed", "failed"] as const;
export const ENROLLMENT_METHOD_VALUES = ["enrollment_ticket", "trusted_provisioning", "device_proof"] as const;
export const LAST_SEEN_VALUE = "seen";

/** Verdien er KORT og VALIDERT per evidenstype (ingen fritekst, ingen PII): punktdelt tall (maks fire deler à maks seks sifre), `familie:versjon`, eller et ord fra en lukket liste. Alle uttrykk er forankret og lineære. */
const VERSION_BODY = "[0-9]{1,6}(?:\\.[0-9]{1,6}){0,3}";
const APP_VERSION_RE = new RegExp(`^${VERSION_BODY}$`);
const OS_VERSION_RE = new RegExp(`^(${OS_FAMILIES.join("|")}):(${VERSION_BODY})$`);
/** Øvre lengde på en evidensverdi (kolonnen er `text`; CHECK-en i 163 har samme tak). */
export const POSTURE_VALUE_MAX_LENGTH = 40;

export function validatePostureValue(kind: unknown, value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > POSTURE_VALUE_MAX_LENGTH) return false;
  switch (kind) {
    case "app_version": return APP_VERSION_RE.test(value);
    case "os_version": return OS_VERSION_RE.test(value);
    case "attestation": return (ATTESTATION_VALUES as readonly string[]).includes(value);
    case "enrollment_method": return (ENROLLMENT_METHOD_VALUES as readonly string[]).includes(value);
    case "last_seen": return value === LAST_SEEN_VALUE;
    default: return false;
  }
}

/** Er (evidenstype, kilde) et lovlig par? Ukjent verdi = nei. */
export function isValidPostureKindSource(kind: unknown, source: unknown): boolean {
  if (typeof kind !== "string" || typeof source !== "string" || !Object.hasOwn(POSTURE_KIND_SOURCES, kind)) return false;
  return (POSTURE_KIND_SOURCES[kind as PostureEvidenceKind] as readonly string[]).includes(source);
}

/** `DevicePostureEvidence` (K3): én observasjon om en enhet. Tidsstempler er epoch-ms; evidensen gjelder så lenge `expires_at_ms > now` (utløpsøyeblikket selv er utløpt). */
export const DevicePostureEvidenceSchema = z
  .object({
    evidence_kind: PostureEvidenceKindSchema,
    value: z.string().min(1).max(POSTURE_VALUE_MAX_LENGTH),
    source: PostureSourceSchema,
    observed_at_ms: z.number().int().nonnegative(),
    expires_at_ms: z.number().int().positive()
  })
  .strict()
  .superRefine((evidence, ctx) => {
    if (!validatePostureValue(evidence.evidence_kind, evidence.value)) ctx.addIssue({ code: "custom", message: "posture_value_invalid", path: ["value"] });
    if (!isValidPostureKindSource(evidence.evidence_kind, evidence.source)) ctx.addIssue({ code: "custom", message: "posture_source_not_allowed_for_kind", path: ["source"] });
    if (evidence.expires_at_ms <= evidence.observed_at_ms) ctx.addIssue({ code: "custom", message: "posture_expiry_not_after_observation", path: ["expires_at_ms"] });
  });
export type DevicePostureEvidence = z.infer<typeof DevicePostureEvidenceSchema>;

/** Rapporten en autentisert enhet kan sende (`client_reported`): kun versjonene, minst én. Ukjente felt avvises. */
export const DevicePostureReportSchema = z
  .object({
    app_version: z.string().max(POSTURE_VALUE_MAX_LENGTH).optional(),
    os_version: z.string().max(POSTURE_VALUE_MAX_LENGTH).optional()
  })
  .strict()
  .superRefine((report, ctx) => {
    if (report.app_version === undefined && report.os_version === undefined) ctx.addIssue({ code: "custom", message: "posture_report_empty" });
    if (report.app_version !== undefined && !validatePostureValue("app_version", report.app_version)) ctx.addIssue({ code: "custom", message: "posture_value_invalid", path: ["app_version"] });
    if (report.os_version !== undefined && !validatePostureValue("os_version", report.os_version)) ctx.addIssue({ code: "custom", message: "posture_value_invalid", path: ["os_version"] });
  });
export type DevicePostureReport = z.infer<typeof DevicePostureReportSchema>;

/** Sammenligner to punktdelte versjoner tallvis (manglende deler = 0). `null` hvis en av dem ikke er en gyldig versjon. */
export function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
  if (typeof a !== "string" || typeof b !== "string" || !APP_VERSION_RE.test(a) || !APP_VERSION_RE.test(b)) return null;
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Policy (K3/K4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type PostureMissingDecision = "allow_limited" | "deny";

export interface DeviceTrustPolicy {
  /** Evidens som MÅ finnes (og være fersk) for en handlingsklasse. Tom liste = ingen posture-krav for klassen. */
  readonly required_evidence: Readonly<Record<ActionRiskClass, readonly PostureEvidenceKind[]>>;
  /** Svakeste kilde som oppfyller kravet for klassen (klient-oppgitt alene er lav tillit). */
  readonly min_source: Readonly<Record<ActionRiskClass, PostureSource>>;
  /** Utfallet når påkrevd evidens mangler eller er utløpt. */
  readonly on_missing: Readonly<Record<ActionRiskClass, PostureMissingDecision>>;
  /** Konfigurert minimum (punktdelt versjon): fersk evidens UNDER minimum gir `limited` (regel b). `null` = ingen regel. */
  readonly min_app_version: string | null;
  readonly min_os_version: Readonly<Partial<Record<OsFamily, string>>>;
  /** Levetid (ms) for evidens som lagres (utløpet settes ved innsetting). */
  readonly evidence_ttl_ms: Readonly<Record<PostureEvidenceKind, number>>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Standard: C og D krever innrullingsmåte fra en server-kilde (utledet av `devices.device_kind_source`, se `deriveEnrollmentEvidence`: kun en eier-bekreftet type teller). Mangler den er klasse C `allow_limited` og klasse D `deny`.
 * Ingen minimumsversjoner er konfigurert (kilden for dem er `DEFERRED`: ÉN ny miljøvariabel er tillatt i pakken, og den er flagget). A og B har ingen posture-krav (lesing og reversible interne handlinger kreves kun `trusted`).
 */
export const DEFAULT_DEVICE_TRUST_POLICY: DeviceTrustPolicy = Object.freeze({
  required_evidence: Object.freeze({ A: Object.freeze([]), B: Object.freeze([]), C: Object.freeze(["enrollment_method"] as const), D: Object.freeze(["enrollment_method"] as const) }),
  min_source: Object.freeze({ A: "client_reported", B: "client_reported", C: "server_observed", D: "server_observed" } as const),
  on_missing: Object.freeze({ A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" } as const),
  min_app_version: null,
  min_os_version: Object.freeze({}),
  evidence_ttl_ms: Object.freeze({ app_version: 7 * DAY_MS, os_version: 7 * DAY_MS, attestation: DAY_MS, enrollment_method: 365 * DAY_MS, last_seen: DAY_MS })
});

const KINDS_BY_CLASS = z.object({ A: z.array(PostureEvidenceKindSchema).max(5), B: z.array(PostureEvidenceKindSchema).max(5), C: z.array(PostureEvidenceKindSchema).max(5), D: z.array(PostureEvidenceKindSchema).max(5) }).strict();
const SOURCE_BY_CLASS = z.object({ A: PostureSourceSchema, B: PostureSourceSchema, C: PostureSourceSchema, D: PostureSourceSchema }).strict();
const MISSING_BY_CLASS = z.object({ A: z.enum(["allow_limited", "deny"]), B: z.enum(["allow_limited", "deny"]), C: z.enum(["allow_limited", "deny"]), D: z.enum(["allow_limited", "deny"]) }).strict();
const VERSION_FIELD = z.string().regex(APP_VERSION_RE);
const TTL_FIELD = z.number().int().min(60_000).max(366 * DAY_MS);
export const DeviceTrustPolicySchema = z
  .object({
    required_evidence: KINDS_BY_CLASS,
    min_source: SOURCE_BY_CLASS,
    on_missing: MISSING_BY_CLASS,
    min_app_version: VERSION_FIELD.nullable(),
    min_os_version: z.object(Object.fromEntries(OS_FAMILIES.map((f) => [f, VERSION_FIELD.optional()])) as Record<OsFamily, z.ZodOptional<z.ZodString>>).strict(),
    evidence_ttl_ms: z.object({ app_version: TTL_FIELD, os_version: TTL_FIELD, attestation: TTL_FIELD, enrollment_method: TTL_FIELD, last_seen: TTL_FIELD }).strict()
  })
  .strict();

export class DeviceTrustPolicyInvalid extends Error {
  constructor() {
    super("device_trust_policy_invalid");
    this.name = "DeviceTrustPolicyInvalid";
  }
}

/** Validerer en policy fra en ubetrodd kilde (fail closed: kaster `DeviceTrustPolicyInvalid` uten å røpe verdier). En klasse kan ikke kreve evidens som kilden ikke kan levere (f.eks. `attestation` krever `attested`). */
export function parseDeviceTrustPolicy(raw: unknown): DeviceTrustPolicy {
  const parsed = DeviceTrustPolicySchema.safeParse(raw);
  if (!parsed.success) throw new DeviceTrustPolicyInvalid();
  const policy = parsed.data as unknown as DeviceTrustPolicy;
  for (const cls of ACTION_RISK_CLASSES) {
    for (const kind of policy.required_evidence[cls]) {
      const providers = POSTURE_KIND_SOURCES[kind];
      if (!providers.some((s) => POSTURE_SOURCE_RANK[s] >= POSTURE_SOURCE_RANK[policy.min_source[cls]])) throw new DeviceTrustPolicyInvalid();
    }
  }
  return policy;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Utledet evidens og evaluering (K3)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Utløpet til utledet evidens: aldri (innrullingsmåten er en egenskap ved enheten, ikke en måling som foreldes). */
const DERIVED_EXPIRY_MS = Number.MAX_SAFE_INTEGER;

/**
 * Innrullingsmåten er server-observert evidens som LEDES AV `devices.device_kind_source` (ingen lagring, ingen klientsamarbeid): en type bestemt av en eier-handling (`enrollment_ticket`) eller av server-kode (`trusted_provisioning`)
 * er verifisert; `legacy_label` (utledet av en gammel, klient-oppgitt etikett) og `unclassified` er det IKKE, og gir ingen evidens. Ukjent kilde = ingen evidens (fail closed).
 */
export function deriveEnrollmentEvidence(deviceKindSource: unknown): DevicePostureEvidence | null {
  if (!deviceKindSourceIsVerified(deviceKindSource)) return null;
  const value = deviceKindSource === "enrollment_ticket" ? "enrollment_ticket" : "trusted_provisioning";
  return { evidence_kind: "enrollment_method", value, source: "server_observed", observed_at_ms: 0, expires_at_ms: DERIVED_EXPIRY_MS };
}

/** Lagret evidens + utledet innrullingsmåte (ett sted, så alle konsumenter ser samme sett). Elementer som ikke er gyldig evidens ignoreres (kan aldri oppfylle et krav). */
export function assembleDeviceEvidence(stored: unknown, deviceKindSource: unknown): DevicePostureEvidence[] {
  const out: DevicePostureEvidence[] = [];
  if (Array.isArray(stored)) {
    for (const item of stored as unknown[]) {
      const parsed = DevicePostureEvidenceSchema.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
  }
  const derived = deriveEnrollmentEvidence(deviceKindSource);
  if (derived !== null) out.push(derived);
  return out;
}

export type DeviceTrustDecision = "allow" | "allow_limited" | "deny";

export interface DeviceTrustEvaluationInput {
  readonly state: unknown;
  readonly evidence: unknown;
  /** Epoch-ms. Ikke et endelig tall = all evidens regnes som utløpt (fail closed). */
  readonly now: number;
  readonly requiredFor: unknown;
  readonly policy: DeviceTrustPolicy;
}

export interface DeviceTrustEvaluation {
  readonly decision: DeviceTrustDecision;
  /** INTERN årsak (revisjon). Klienten får aldri denne (`reauthorization_required`). `null` kun når utfallet er `allow`. */
  readonly reason: DeviceTrustDenialReason | null;
  readonly posture: { readonly missing: readonly PostureEvidenceKind[]; readonly stale: readonly PostureEvidenceKind[]; readonly below_minimum: boolean };
}

/**
 * Tilstand x klasse (UTEN posture): `trusted` har full tillit; `limited` er kun lesing (klasse A er `allow_limited`; B, C og D nektes I TABELLEN; eier-initiert gjenoppretting er ikke en
 * handlingsklasse, men en eier-handling på enheten); `revoked` nektes alltid. Tabellen leses rad for rad av `wpmc4a-device-trust.test.ts` (håndskrevet), og er den eneste kilden: MC-7 forbruker den.
 * ÆRLIG (N-L1, fiks-runde 2): tabellen håndheves i utstedelse, `verify`, org-switch og `device_proof`-innrulling. `approverFor` (signering av klasse D-godkjenninger og bildeopplasting) leser den IKKE før MC-7 (`JARVIS_MC_AUTHORITY_V2`): en `limited` enhet kan til da fortsatt signere dem (PARTIAL).
 * Mistenker du en eier-rolle-enhet: tilbakekall den, ikke bare nedgrader den.
 */
export const DEVICE_TRUST_CLASS_TABLE: Readonly<Record<DeviceTrustState, Readonly<Record<ActionRiskClass, { readonly decision: DeviceTrustDecision; readonly reason: DeviceTrustDenialReason | null }>>>> = Object.freeze({
  trusted: Object.freeze({
    A: Object.freeze({ decision: "allow", reason: null }),
    B: Object.freeze({ decision: "allow", reason: null }),
    C: Object.freeze({ decision: "allow", reason: null }),
    D: Object.freeze({ decision: "allow", reason: null })
  } as const),
  limited: Object.freeze({
    A: Object.freeze({ decision: "allow_limited", reason: "device_trust_limited" }),
    B: Object.freeze({ decision: "deny", reason: "device_trust_limited" }),
    C: Object.freeze({ decision: "deny", reason: "device_trust_limited" }),
    D: Object.freeze({ decision: "deny", reason: "device_trust_limited" })
  } as const),
  revoked: Object.freeze({
    A: Object.freeze({ decision: "deny", reason: "device_trust_revoked" }),
    B: Object.freeze({ decision: "deny", reason: "device_trust_revoked" }),
    C: Object.freeze({ decision: "deny", reason: "device_trust_revoked" }),
    D: Object.freeze({ decision: "deny", reason: "device_trust_revoked" })
  } as const)
});

function freshEvidence(evidence: readonly DevicePostureEvidence[], now: number): DevicePostureEvidence[] {
  if (!Number.isFinite(now)) return [];
  return evidence.filter((e) => e.expires_at_ms > now);
}

/** Er fersk evidens for versjon eller OS UNDER det konfigurerte minimumet (regel b)? Ukjent/ugyldig verdi regnes ikke som under (ugyldig evidens finnes aldri her: den er filtrert bort). */
export function postureBelowMinimum(evidence: readonly DevicePostureEvidence[], policy: DeviceTrustPolicy, now: number): { readonly below: boolean; readonly kinds: readonly ("app_version" | "os_version")[] } {
  const kinds = new Set<"app_version" | "os_version">();
  for (const e of freshEvidence(evidence, now)) {
    if (e.evidence_kind === "app_version" && policy.min_app_version !== null && compareVersions(e.value, policy.min_app_version) === -1) kinds.add("app_version");
    if (e.evidence_kind === "os_version") {
      const match = OS_VERSION_RE.exec(e.value);
      const family = match?.[1] as OsFamily | undefined;
      const version = match?.[2];
      const minimum = family !== undefined && Object.hasOwn(policy.min_os_version, family) ? policy.min_os_version[family] : undefined;
      if (minimum !== undefined && version !== undefined && compareVersions(version, minimum) === -1) kinds.add("os_version");
    }
  }
  return { below: kinds.size > 0, kinds: [...kinds] };
}

const EMPTY_POSTURE = Object.freeze({ missing: Object.freeze([]) as readonly PostureEvidenceKind[], stale: Object.freeze([]) as readonly PostureEvidenceKind[], below_minimum: false });

/**
 * K3: ren evaluering. Rekkefølge (fail closed): (1) ukjent tilstand eller klasse nektes (`device_trust_revoked`: den strengeste); (2) `revoked` nektes; (3) `limited` følger tabellen; (4) `trusted`: fersk evidens under konfigurert minimum behandles
 * som `limited` (regel b); så kreves posture for klassen (`policy.required_evidence`): hver påkrevd type må ha fersk evidens (utløp > now) fra en kilde minst like sterk som `policy.min_source`. Mangler evidens helt er årsaken
 * `device_posture_missing`, finnes den kun utløpt er den `device_posture_stale`; utfallet er `policy.on_missing` for klassen. `now` og alle utløp er epoch-ms; evidens utløper PÅ utløpsøyeblikket (`expires_at_ms > now` er fersk).
 */
export function evaluateDeviceTrust(input: DeviceTrustEvaluationInput): DeviceTrustEvaluation {
  const deny = (reason: DeviceTrustDenialReason): DeviceTrustEvaluation => ({ decision: "deny", reason, posture: EMPTY_POSTURE });
  if (!isDeviceTrustState(input.state)) return deny("device_trust_revoked");
  const cls = ActionRiskClassSchema.safeParse(input.requiredFor);
  if (!cls.success) return deny("device_trust_revoked");
  const row = DEVICE_TRUST_CLASS_TABLE[input.state][cls.data];
  if (input.state !== "trusted") return { decision: row.decision, reason: row.reason, posture: EMPTY_POSTURE };

  const evidence: DevicePostureEvidence[] = [];
  if (Array.isArray(input.evidence)) {
    for (const item of input.evidence as unknown[]) {
      const parsed = DevicePostureEvidenceSchema.safeParse(item);
      if (parsed.success) evidence.push(parsed.data);
    }
  }
  const minimum = postureBelowMinimum(evidence, input.policy, input.now);
  if (minimum.below) {
    const limited = DEVICE_TRUST_CLASS_TABLE.limited[cls.data];
    return { decision: limited.decision, reason: limited.reason, posture: { missing: [], stale: [], below_minimum: true } };
  }

  const required = input.policy.required_evidence[cls.data];
  if (required.length === 0) return { decision: "allow", reason: null, posture: EMPTY_POSTURE };
  const minRank = POSTURE_SOURCE_RANK[input.policy.min_source[cls.data]];
  const fresh = freshEvidence(evidence, input.now);
  const missing: PostureEvidenceKind[] = [];
  const stale: PostureEvidenceKind[] = [];
  for (const kind of required) {
    const ok = (e: DevicePostureEvidence): boolean => e.evidence_kind === kind && POSTURE_SOURCE_RANK[e.source] >= minRank && (kind !== "attestation" || e.value === "passed");
    if (fresh.some(ok)) continue;
    // Finnes en utløpt (men ellers gyldig) observasjon, er den foreldet; ellers mangler den.
    if (evidence.some((e) => ok(e) && !fresh.includes(e))) stale.push(kind);
    else missing.push(kind);
  }
  if (missing.length === 0 && stale.length === 0) return { decision: "allow", reason: null, posture: EMPTY_POSTURE };
  const decision = input.policy.on_missing[cls.data];
  return { decision, reason: missing.length > 0 ? "device_posture_missing" : "device_posture_stale", posture: { missing, stale, below_minimum: false } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Grant-grensen: styrke -> klasse (K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Hvilken handlingsklasse et grant MED denne styrken kan nå: `passive` = A, `active` = B, `signed` = D (kan godkjenne klasse D og oppfylle step-up). Ukjent styrke = D (fail closed). */
export function classForAuthStrength(authStrength: unknown): ActionRiskClass {
  if (authStrength === "passive") return "A";
  if (authStrength === "active") return "B";
  return "D";
}

/** Et grant kan utstedes/gjelde når utfallet er `allow`, eller `allow_limited` for klasse A (lesing: en `limited` enhet kan holde et lesegrant). Alt annet nektes. */
export function trustDecisionAllowsGrant(decision: DeviceTrustDecision, cls: ActionRiskClass): boolean {
  return decision === "allow" || (decision === "allow_limited" && cls === "A");
}

/** Det en grant-grense trenger fra raden: tilstanden, hvor typen kom fra (til utledet innrullingsmåte) og lagret evidens. */
export interface DeviceTrustFacts {
  readonly state: unknown;
  readonly device_kind_source: unknown;
  readonly evidence: unknown;
}

export interface GrantTrustVerdict {
  readonly allowed: boolean;
  readonly class: ActionRiskClass;
  readonly evaluation: DeviceTrustEvaluation;
}

/** ÉN implementasjon for alle grensene (utstedelse, verify, org-switch, godkjenner): klassen følger styrken, evidensen er lagret + utledet, utfallet er `trustDecisionAllowsGrant`. */
export function evaluateGrantTrust(facts: DeviceTrustFacts, authStrength: unknown, now: number, policy: DeviceTrustPolicy): GrantTrustVerdict {
  const cls = classForAuthStrength(authStrength);
  const evaluation = evaluateDeviceTrust({ state: facts.state, evidence: assembleDeviceEvidence(facts.evidence, facts.device_kind_source), now, requiredFor: cls, policy });
  return { allowed: trustDecisionAllowsGrant(evaluation.decision, cls), class: cls, evaluation };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tilstandsmaskin (K4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Hvem som ber om en tilstandsendring. `device` (enheten selv) kan ALDRI endre sin egen tilstand. `revocation` er nøkkeltilbakekallingen (synkronisert av databasevakten). */
export const DEVICE_TRUST_ACTORS = ["device", "owner", "posture_policy", "signal", "revocation"] as const;
export type DeviceTrustActor = (typeof DEVICE_TRUST_ACTORS)[number];

/** Lovlige KANTER (uavhengig av hvem): `trusted -> limited`, `limited -> trusted`, `trusted -> revoked`, `limited -> revoked`. `revoked` er terminal; en tilstand til seg selv er ingen overgang. */
export function isLegalTrustTransition(from: unknown, to: unknown): boolean {
  if (!isDeviceTrustState(from) || !isDeviceTrustState(to)) return false;
  if (from === "revoked") return false;
  return from !== to;
}

export type TrustTransitionDenial = "unknown_state" | "illegal_edge" | "revoked_is_terminal" | "actor_not_allowed" | "client_evidence_cannot_restore";

export type TrustTransitionVerdict = { readonly ok: true } | { readonly ok: false; readonly code: TrustTransitionDenial };

/**
 * Hvem kan gjøre hvilken lovlig kant (fail closed). Eier: alle fire (en tilbakekalling gjøres ved å fjerne nøkkelen; tilstanden følger). Posture-policy: nedgradering, og gjenoppretting KUN når ny evidens ikke er
 * klient-oppgitt (`nonClientEvidence`: enheten kan aldri løfte seg selv med egne påstander). Signal (recovery, anomali, org-tamper): kun nedgradering. Nøkkeltilbakekalling: kun `-> revoked`. Enheten selv: aldri.
 */
export function trustTransitionAllowed(from: unknown, to: unknown, actor: unknown, context: { readonly nonClientEvidence?: boolean } = {}): TrustTransitionVerdict {
  if (!isDeviceTrustState(from) || !isDeviceTrustState(to)) return { ok: false, code: "unknown_state" };
  if (from === "revoked") return { ok: false, code: "revoked_is_terminal" };
  if (!isLegalTrustTransition(from, to)) return { ok: false, code: "illegal_edge" };
  switch (actor) {
    case "owner":
      return { ok: true };
    case "posture_policy":
      if (to === "revoked") return { ok: false, code: "actor_not_allowed" };
      if (to === "trusted" && context.nonClientEvidence !== true) return { ok: false, code: "client_evidence_cannot_restore" };
      return { ok: true };
    case "signal":
      return to === "limited" ? { ok: true } : { ok: false, code: "actor_not_allowed" };
    case "revocation":
      return to === "revoked" ? { ok: true } : { ok: false, code: "actor_not_allowed" };
    default:
      return { ok: false, code: "actor_not_allowed" };
  }
}

/** Årsakene som betyr «begrenset av posture» (versjon under minimum). Kun en slik begrensning kan gjenopprettes av posture (`posture_restored`); en eier- eller signalbegrensning aldri (fiks-runde 1, A-M1/A-L2). Speilet av databasevakten (migrasjon 163). */
export const DEVICE_TRUST_POSTURE_LIMIT_REASONS = ["app_version_below_minimum", "os_version_below_minimum"] as const;

export function isPostureLimitReason(reason: unknown): boolean {
  return typeof reason === "string" && (DEVICE_TRUST_POSTURE_LIMIT_REASONS as readonly string[]).includes(reason);
}

/**
 * Fiks-runde 1 (A-M1): en NY begrensende hendelse (eier-nedgradering eller signal) mot en enhet som ALLEREDE er `limited` er ingen tilstandsendring, men en ny ÅRSAK: den skal ha historikk og revisjon, og den kan aldri løftes av posture-gjenoppretting.
 * Kun `owner` og `signal` kan fornye en begrensning; posture kan det aldri (en posture-begrensning på en allerede begrenset enhet er innbefattet av den eksisterende årsaken og står i `device.posture_recorded`). Speilet av databasevakten (`restating`).
 */
export function trustRestatementAllowed(state: unknown, actor: unknown): boolean {
  return state === "limited" && (actor === "owner" || actor === "signal");
}

/** Kilden (`devices.trust_state_source`) en aktør skriver med. Brukes av tjenesten og speilet av databasevakten. */
export const ACTOR_TRUST_SOURCE: Readonly<Record<Exclude<DeviceTrustActor, "device">, DeviceTrustSource>> = Object.freeze({
  owner: "owner",
  posture_policy: "posture_policy",
  signal: "signal",
  revocation: "revocation"
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Porter (K1, K4c, K7): kun grensesnitt - ingen leverandør, ingen SDK
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Eksterne signaler som nedgraderer en enhet (K4c). MC-4b (recovery) og MC-13a (security events) kobler seg på senere; denne pakken eier porten og de deterministiske reglene (aldri en LLM). */
export const DEVICE_TRUST_SIGNAL_KINDS = ["recovery_started", "login_anomaly", "stepup_anomaly", "org_tamper_suspected"] as const;
export type DeviceTrustSignalKind = (typeof DEVICE_TRUST_SIGNAL_KINDS)[number];

/** Signalet -> den lukkede årsakskoden (1:1). */
export const SIGNAL_REASON: Readonly<Record<DeviceTrustSignalKind, DeviceTrustReasonCode>> = Object.freeze({
  recovery_started: "recovery_started",
  login_anomaly: "login_anomaly",
  stepup_anomaly: "stepup_anomaly",
  org_tamper_suspected: "org_tamper_suspected"
});

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
/** Den STRENGE id-grammatikken: kun for verdier som SKRIVES inn i en `person:<id>`-aktørreferanse (`devices.trust_changed_by`, `device_trust_events.actor_ref`; databasen har samme CHECK). Aldri for å SLÅ OPP en enhet, person eller tenant (se `isStoredId`). */
export function isSafeTrustId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_RE.test(value);
}

/**
 * Fiks-runde 1 (A-M2): identifikatorene en tillitstjeneste SLÅR OPP (tenant, person, enhet) kommer fra databasen eller fra innrullingen, og innrullingen godtar enhver ikke-tom streng (inntil fiks-runde 2: `z.string().min(1)`, nå opp til `DEVICE_ID_MAX_LENGTH`). Grammatikken
 * for oppslag er derfor ALDRI strengere enn det oppstrøms skrivere godtar OG har aldri strengere grense enn det som finnes i databasen: ellers kan en enhet som FINNES aldri nedgraderes (fail-open), og et signal mot en person eller tenant feiler (og ruller tilbake) for HELE omfanget. Verdiene brukes kun som
 * parametre i parametrisert SQL, så de trenger ingen tegnvask; kun den tomme strengen og NUL-tegnet (Postgres-tekst kan ikke inneholde det, så ingen enhet kan ha det) avvises. En test (`wpmc4a-fix1-grammar-drift`) låser at denne er minst like vid som innrullingen.
 * Fiks-runde 2 (N-H1): lengden på en NY enhets-id er begrenset til `DEVICE_ID_MAX_LENGTH` (`isNewDeviceId`, btree-radgrensen), men HER er det med vilje INGEN øvre grense: en eldre enhet med en id utover grensen skal fortsatt kunne nedgraderes, få evidens og tilbakekalles.
 */
export function isStoredId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && !value.includes(String.fromCharCode(0));
}

const StoredIdSchema = z.string().refine(isStoredId, { message: "id_invalid" });

export const DeviceTrustSignalSchema = z
  .object({
    kind: z.enum(DEVICE_TRUST_SIGNAL_KINDS),
    tenant_id: StoredIdSchema,
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("device"), device_id: StoredIdSchema }).strict(),
      z.object({ kind: z.literal("person"), person_id: StoredIdSchema }).strict(),
      z.object({ kind: z.literal("tenant") }).strict()
    ]),
    correlation: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).optional()
  })
  .strict();
export type DeviceTrustSignal = z.infer<typeof DeviceTrustSignalSchema>;

export interface DeviceTrustSignalResult {
  /** Enheter som gikk `trusted -> limited`. */
  readonly downgraded: number;
  /** Enheter som allerede var `limited` (ingen tilstandsendring). */
  readonly unchanged: number;
  /** Tilbakekalte enheter: røres aldri. */
  readonly skipped_revoked: number;
  /**
   * Fiks-runde 1 (A-M1): av `unchanged`, antall enheter der signalet ble REGISTRERT som en ny begrensende hendelse (historikkrad og revisjonsrad; `limited -> limited` med kilde `signal`), slik at posture aldri kan løfte begrensningen. Utelatt når 0 (formen er som før).
   * Valgfri så eksisterende implementasjoner av porten (testsinker, MC-4b/MC-13a) forblir gyldige.
   */
  readonly restated?: number;
}

/** Porten eksterne signaler leveres til. Produksjonsimplementasjonen er `DeviceTrustService` (anvender nedgraderingen); testimplementasjonen (`RecordingDeviceTrustSignalSink`) husker signalene. */
export interface DeviceTrustSignalSink {
  handle(signal: DeviceTrustSignal): Promise<DeviceTrustSignalResult>;
}

/** En posture-observasjon fra en kilde (aldri `client_reported`: den kommer via `DevicePostureService.recordClientReport`). */
export interface PostureObservation {
  readonly evidence_kind: PostureEvidenceKind;
  readonly value: string;
  readonly observed_at_ms: number;
}

/** Hva en posture-kilde får vite om enheten (ingen nøkkel, ingen person-opplysninger). */
export interface DevicePostureSourceRef {
  readonly tenant_id: string;
  readonly device_id: string;
  readonly device_kind: string;
}

/**
 * Porten for posture-KILDER (K1/K7): en MDM-adapter, en plattformattestering (Apple/Google/Windows) eller en server-observatør implementerer den. Ingen leverandør-SDK i kjernen: den ekte attesteringen er `EXTERNAL`/`DEFERRED`;
 * pakken eier kun porten og testene mot en falsk kilde. `source` er styrken kilden står inne for (`server_observed` eller `attested`; en kilde kan aldri utgi seg for å være klient-oppgitt).
 */
export interface DevicePostureSource {
  readonly name: string;
  readonly source: Exclude<PostureSource, "client_reported">;
  collect(ref: DevicePostureSourceRef): Promise<readonly PostureObservation[]>;
}

export const POSTURE_SOURCE_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
