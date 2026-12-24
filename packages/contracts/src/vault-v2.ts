/**
 * WP-MC5b (HF3 MC-5 del b, D-MC-04/09/32/36, D-497): VAULT V2. REN logikk (ingen I/O, ingen leverandor, ingen SDK): per-org `secret_ref`-register og -resolver, miljovakt, job-scopet identitet og risikobasert rotasjon. Alt her er DORMANT
 * bak flagget `JARVIS_MC_VAULT_V2` (`off` standard; `observe` beregner og reviderer `vault.would_deny` men bruker den eldre stien; `enforce` nekter). Registeret og policyen er Jarvis-kanoniske (D-64: `JARVIS_CANONICAL`);
 * leverandoren (Infisical, D-35) lagrer kun VERDIEN bak adapterne `OrgVaultReader` og `MachineIdentityProvider` (kjernen kjenner ikke leverandorens API-form).
 *
 * Fail closed overalt: en ukjent verdi, klasse, status eller lokator gir aldri mer tilgang enn en kjent, og ugyldig input gir en avvisning - aldri en stille korreksjon. INGEN secret-verdi finnes i noen type her: kun referanser og metadata.
 * Se docs/runbooks/WPMC5B_VAULT_V2.md.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { TENANT_ID_PATTERN } from "./org-session.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Miljo (K4) og flagg (K9)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Det lukkede miljovokabularet (HF3 §6). Prefikset i en lokator, kolonnen `secret_refs.environment` og prosessens `JARVIS_ENV` bruker NOYAKTIG disse. */
export const VAULT_ENVIRONMENTS = ["dev", "staging", "prod", "recovery"] as const;
export const VaultEnvironmentSchema = z.enum(VAULT_ENVIRONMENTS);
export type VaultEnvironment = z.infer<typeof VaultEnvironmentSchema>;

export function isVaultEnvironment(value: unknown): value is VaultEnvironment {
  return typeof value === "string" && (VAULT_ENVIRONMENTS as readonly string[]).includes(value);
}

/**
 * Prosessens miljo fra en rastreng: NOYAKTIG en av de fire (ingen trim, ingen store/sma bokstaver, ingen alias: `production` er ugyldig her - `isProductionEnv` i seed godtar `prod`, sa verdien kan byttes uten tap). `null` = usatt, tom eller ukjent.
 */
export function parseVaultEnvironment(raw: unknown): VaultEnvironment | null {
  return isVaultEnvironment(raw) ? raw : null;
}

/** ÉN ny miljovariabel for hele pakken. Leses ÉN gang per prosess (`apps/api/src/vault-v2-wiring.ts`; api og worker). */
export const MC_VAULT_V2_ENV = "JARVIS_MC_VAULT_V2";

export const VAULT_V2_MODES = ["off", "observe", "enforce"] as const;
export type VaultV2Mode = (typeof VAULT_V2_MODES)[number];

/**
 * Modusen fra miljoet. EKSAKT streng (ingen trim, ingen store/sma bokstaver): `observe` og `enforce` slar pa; usatt og tom streng (compose sender tom streng for en usatt variabel; `normalizeBlankEnv` fjerner den) er `off`. En ukjent verdi gir
 * ogsa `off` HER, men er en OPPSTARTSFEIL: kalleren MA forst sjekke `vaultV2ConfigProblems` (api og worker nekter a starte; kun koden i meldingen, aldri verdien). Derfor kan en skrivefeil aldri ende som en stille `off` eller en stille `enforce`.
 */
export function vaultV2Mode(env: Env = process.env): VaultV2Mode {
  const raw = env[MC_VAULT_V2_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

/**
 * Oppstartskodene har BEVISST ikke `_v2_` i navnet: `_v2_` er reservert til `authority_v2_`/`class_d_v2_` (navnevakten `wpmc7-fix1-boundary` 5(b)); kodene lagres ikke, men logges (kun koden, aldri verdien).
 */
export type VaultV2ConfigProblem = "vault_mode_invalid" | "vault_environment_missing" | "vault_environment_invalid" | "vault_infisical_env_missing" | "vault_infisical_env_mismatch";

/**
 * Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). Meldingene baerer aldri verdien. AV (usatt, tom, `off`): ingen kontroll av miljoet (default-oppforselen er uendret). PA (observe/enforce): `JARVIS_ENV` MA vaere et lukket miljo.
 * Med `enforce` MA `INFISICAL_ENV` vaere EKSPLISITT satt og lik prosessmiljoet (usatt/tom = `vault_infisical_env_missing`, avvik = `vault_infisical_env_mismatch`): den eldre leseren er ellers `dev` som standard, og `enforce` ville stille flyttet ALLE uregistrerte
 * (legacy) hemmeligheter til et annet Infisical-miljo enn de ligger i (B-M2/A-L5). Med `observe` er det en advarsel (`vaultV2Warnings`), ikke en stopp: observe endrer aldri atferd.
 */
export function vaultV2ConfigProblems(env: Env = process.env): readonly VaultV2ConfigProblem[] {
  const raw: unknown = env[MC_VAULT_V2_ENV];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "observe" && raw !== "enforce") return ["vault_mode_invalid"];
  const problems: VaultV2ConfigProblem[] = [];
  const jarvisEnv = env["JARVIS_ENV"];
  const environment = parseVaultEnvironment(jarvisEnv);
  if (jarvisEnv === undefined || jarvisEnv === "") problems.push("vault_environment_missing");
  else if (environment === null) problems.push("vault_environment_invalid");
  const infisicalEnv = env["INFISICAL_ENV"];
  if (raw === "enforce" && environment !== null) {
    if (infisicalEnv === undefined || infisicalEnv === "") problems.push("vault_infisical_env_missing");
    else if (infisicalEnv !== environment) problems.push("vault_infisical_env_mismatch");
  }
  return problems;
}

export type VaultV2Warning = "infisical_env_differs_from_jarvis_env" | "infisical_env_missing_for_enforce";

/**
 * Advarsler som ikke stopper oppstarten (observe; ingen atferdsendring): `INFISICAL_ENV` avviker fra prosessmiljoet, eller er IKKE satt (den eldre leseren bruker da `dev`, og `enforce` ville nektet a starte: `vault_infisical_env_missing`).
 * Advarselen er forhandsvisningen av omkoblingen eieren ellers fikk forst i `enforce`. Kun koder.
 */
export function vaultV2Warnings(env: Env = process.env): readonly VaultV2Warning[] {
  const mode = vaultV2Mode(env);
  if (mode !== "observe") return [];
  const environment = parseVaultEnvironment(env["JARVIS_ENV"]);
  if (environment === null) return [];
  const infisicalEnv = env["INFISICAL_ENV"];
  if (infisicalEnv === undefined || infisicalEnv === "") return ["infisical_env_missing_for_enforce"];
  return infisicalEnv !== environment ? ["infisical_env_differs_from_jarvis_env"] : [];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede lister (K2/K3)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Ugjennomsiktig, stabil id: `sref_` + 26 tegn base32 (a-z, 2-7) fra 16 tilfeldige byte. ALDRI utledet av verdien, lokatoren eller tenanten. */
export const SECRET_REF_ID_RE = /^sref_[a-z2-7]{26}$/;
export const SecretRefIdSchema = z.string().regex(SECRET_REF_ID_RE);
export type SecretRefId = z.infer<typeof SecretRefIdSchema>;
export function isSecretRefId(value: unknown): value is SecretRefId {
  return typeof value === "string" && SECRET_REF_ID_RE.test(value);
}

/** A-D styrer HVORDAN en handling utfores (D-41), `D` = finance. `special` = root/master/recovery: ALDRI blind kalenderrotasjon (HF3 §5.4). */
export const VAULT_RISK_CLASSES = ["A", "B", "C", "D", "special"] as const;
export const VaultRiskClassSchema = z.enum(VAULT_RISK_CLASSES);
export type VaultRiskClass = z.infer<typeof VaultRiskClassSchema>;

export const SECRET_REF_STATUSES = ["active", "rotation_required", "rotating", "revoked", "retired"] as const;
export const SecretRefStatusSchema = z.enum(SECRET_REF_STATUSES);
export type SecretRefStatus = z.infer<typeof SecretRefStatusSchema>;

/**
 * Lukket jobbklasse-liste (K2/K5). `interactive` = et kall fra api (chat, verktoytur, dashbord); `background_job` = en delegert jobb med jobbkontrakt (worker-koen); `scheduled` = planlagte sveip/vedlikehold i worker; `code_job` = host-runnerens
 * kodejobber (DORMANT); `ci` = CI-jobber (har aldri tilgang til noe annet enn et ref som uttrykkelig tillater det).
 */
export const VAULT_JOB_CLASSES = ["interactive", "background_job", "scheduled", "code_job", "ci"] as const;
export const VaultJobClassSchema = z.enum(VAULT_JOB_CLASSES);
export type VaultJobClass = z.infer<typeof VaultJobClassSchema>;

/**
 * Gyldige statusoverganger (`secret_ref_events` bindes til nøyaktig disse av databasevakten). `revoked` og `retired` er endestasjoner for bruk: et tilbakekalt ref kommer aldri tilbake til `active` (registrer et NYTT ref etter at verdien er byttet).
 */
export const SECRET_REF_TRANSITIONS: Readonly<Record<SecretRefStatus, readonly SecretRefStatus[]>> = Object.freeze({
  active: ["rotation_required", "rotating", "revoked", "retired"],
  rotation_required: ["rotating", "active", "revoked", "retired"],
  rotating: ["active", "rotation_required", "revoked", "retired"],
  revoked: ["retired"],
  retired: []
});

export function isSecretRefTransition(from: SecretRefStatus, to: SecretRefStatus): boolean {
  return SECRET_REF_TRANSITIONS[from].includes(to);
}

/** Hendelsestypen for en overgang (`null` = ikke en lovlig overgang). `registered` er opprettelsen (fra `null`). */
export const SECRET_REF_EVENT_TYPES = ["registered", "rotation_required", "rotation_started", "rotation_completed", "rotation_failed", "revoked", "retired"] as const;
export type SecretRefEventType = (typeof SECRET_REF_EVENT_TYPES)[number];

export function secretRefEventTypeFor(from: SecretRefStatus | null, to: SecretRefStatus): SecretRefEventType | null {
  if (from === null) return to === "active" ? "registered" : null;
  if (!isSecretRefTransition(from, to)) return null;
  if (to === "rotation_required") return from === "rotating" ? "rotation_failed" : "rotation_required";
  if (to === "rotating") return "rotation_started";
  if (to === "active") return "rotation_completed";
  return to;
}

/** Hendelsesutlosere for rotasjon (HF3 §5.4: lekkasje, eierskifte, offboarding, tillatelsesendring, hendelse/mistanke, tenant-endring). */
export const ROTATION_TRIGGERS = ["leak", "owner_change", "offboarding", "permission_change", "incident_suspected", "tenant_change"] as const;
export const RotationTriggerSchema = z.enum(ROTATION_TRIGGERS);
export type RotationTrigger = z.infer<typeof RotationTriggerSchema>;

/** Lukket arsakskodeliste for registerhendelser (aldri fritekst). */
export const SECRET_REF_REASON_CODES = [...ROTATION_TRIGGERS, "owner_decision", "registered", "rotation_started", "rotation_done", "rotation_failed", "superseded", "no_longer_needed"] as const;
export type SecretRefReasonCode = (typeof SECRET_REF_REASON_CODES)[number];

export function isRotationTrigger(value: unknown): value is RotationTrigger {
  return typeof value === "string" && (ROTATION_TRIGGERS as readonly string[]).includes(value);
}

/** Aktorreferansen i register og hendelser: `person:<id>` (eier-handling) eller `system:<kilde>`; aldri fritekst. */
export const SECRET_REF_ACTOR_RE = /^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$/;
/** Korrelasjon (oppgave-/spor-/sesjons-id): kort, lukket tegnsett. */
export const SECRET_REF_CORRELATION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
/** Formal/kobling: kort identifikator (aldri fritekst). */
export const VAULT_PURPOSE_RE = /^[a-z][a-z0-9_]{1,39}$/;
/** Den statiske `credential_ref`-formen (samme som EV-17): store bokstaver, tall og understrek. */
export const VAULT_CREDENTIAL_REF_RE = /^[A-Z][A-Z0-9_]{2,80}$/;

/**
 * WP-SECFIX3 (L4): hvorfor en connector ikke kan ha en per-org-registrering (lukket liste; brukes som kode i avvisningen):
 *  - `refresh_oauth_global`: transporten fornyer tilgangen via en GLOBAL refresh-/app-konfig (Dropbox, Microsoft Graph, Spotify). En per-org-verdi kan ikke fornyes eller rotasjonsskrives uten å røre den globale konfigen.
 *  - `base_url_global`: transporten sender til en GLOBALT konfigurert adresse (Grafana, Prometheus, n8n, Make, Jira, Pipedrive, Home Assistant). En per-org-verdi ville blitt sendt til eierens adresse.
 *  - `provider_global`: transporten bruker en GLOBAL leverandørkonfig i stedet for verdien gatewayen gir (finans: Fiken, Stripe, Vipps, Neonomics, Wallester). En per-org-verdi ville blitt ignorert og handlingen utført med den globale kontoen.
 */
export type PerOrgUnsupportedReason = "refresh_oauth_global" | "base_url_global" | "provider_global";

/**
 * Connector-id (som i connector-registeret) -> hvorfor per-org-registrering avvises. Lest og bekreftet mot transportene og kompositionsrota (`apps/api/src/main.ts`, `worker-main.ts`), ikke gjettet fra navn. Drift-vakten
 * (`apps/api/test/wpsecfix3-per-org-cli.test.ts`) låser at hver id finnes i connector-registeret og at hver global `*_BASE_URL`-/`*_REFRESH_TOKEN`-lesing i kompositionsrota hører til en connector i listen.
 * IKKE med (ikke undersøkt videre, `NOT VERIFIED`): connectorer med en global identitetsattributt ved siden av credentialen (chat-id, konto-sid, avsendernummer, team-/org-id). De feiler eller handler med organisasjonens egen autoritet.
 */
export const PER_ORG_UNSUPPORTED_CONNECTORS: ReadonlyMap<string, PerOrgUnsupportedReason> = new Map<string, PerOrgUnsupportedReason>([
  ["dropbox", "refresh_oauth_global"],
  ["onedrive", "refresh_oauth_global"],
  ["microsoft_outlook", "refresh_oauth_global"],
  ["spotify", "refresh_oauth_global"],
  ["grafana", "base_url_global"],
  ["prometheus", "base_url_global"],
  ["n8n", "base_url_global"],
  ["make", "base_url_global"],
  ["jira", "base_url_global"],
  ["pipedrive", "base_url_global"],
  ["home_assistant", "base_url_global"],
  ["fiken", "provider_global"],
  ["stripe", "provider_global"],
  ["vipps", "provider_global"],
  ["neonomics", "provider_global"],
  ["wallester", "provider_global"]
]);

export interface PerOrgRegistrationProblem {
  /** Connectoren registreringen traff (direkte via `connector_id`, ellers via den statiske refen). */
  connector_id: string;
  reason: PerOrgUnsupportedReason;
}

/**
 * Avgjør om en per-org-registrering (`connector_id` og/eller statisk `credential_ref`) treffer en connector som ikke støtter det. `connector_id` avgjør alene; ellers sjekkes `credential_ref` mot ref-settene til de ikke-støttede
 * connectorene (`connectorRefs`: connector-id -> refs, fra connector-registeret). En ukjent ref uten connector (en egendefinert) er ikke dekket her. Returnerer `null` når registreringen er lov.
 */
export function perOrgRegistrationProblem(
  input: { connector_id: string | null; credential_ref: string | null },
  connectorRefs?: ReadonlyMap<string, ReadonlySet<string>>,
  unsupported: ReadonlyMap<string, PerOrgUnsupportedReason> = PER_ORG_UNSUPPORTED_CONNECTORS
): PerOrgRegistrationProblem | null {
  if (input.connector_id !== null) {
    const reason = unsupported.get(input.connector_id);
    if (reason !== undefined) return { connector_id: input.connector_id, reason };
  }
  if (input.credential_ref !== null && connectorRefs !== undefined) {
    for (const [connectorId, reason] of unsupported) {
      if (connectorRefs.get(connectorId)?.has(input.credential_ref) === true) return { connector_id: connectorId, reason };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lokator (K2e, K3e, K4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const VAULT_LOCATOR_MAX_LENGTH = 200;
/** Navnesegmentet (selve hemmelighetens navn): maks 64 tegn, forste tegn bokstav/tall. Et punktum er tillatt inne i navnet, men aldri to på rad (`..`). */
export const VAULT_LOCATOR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Hele lokatoren kun fra dette tegnsettet (ingen `%`, `\`, blanke, kontrolltegn, ikke-ASCII). */
const LOCATOR_CHARSET_RE = /^[A-Za-z0-9._/-]+$/;

export interface VaultLocatorParts {
  readonly tenant_id: string;
  readonly environment: VaultEnvironment;
  readonly name: string;
}

export type VaultLocatorParse = { readonly ok: true; readonly parts: VaultLocatorParts; readonly locator: string } | { readonly ok: false; readonly code: "locator_invalid" };

/**
 * Lokatoren `orgs/<tenant>/<miljo>/<navn>` (allowlist-monster; ingen `..`, ingen absolutt sti, ingen kodede tegn, lengdetak). Avvist = `locator_invalid` (aldri en delvis korreksjon). Brukes IGJEN ved hvert bruk (K3e), ikke bare ved registrering.
 */
export function parseVaultLocator(raw: unknown): VaultLocatorParse {
  const invalid = { ok: false, code: "locator_invalid" } as const;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > VAULT_LOCATOR_MAX_LENGTH || !LOCATOR_CHARSET_RE.test(raw)) return invalid;
  const segments = raw.split("/");
  if (segments.length !== 4 || segments.some((s) => s === "")) return invalid;
  const [prefix, tenant, environment, name] = segments as [string, string, string, string];
  if (prefix !== "orgs" || !TENANT_ID_PATTERN.test(tenant) || !isVaultEnvironment(environment)) return invalid;
  if (!VAULT_LOCATOR_NAME_RE.test(name) || name.includes("..")) return invalid;
  return { ok: true, parts: { tenant_id: tenant, environment, name }, locator: raw };
}

/** Bygger en lokator fra deler. Kaster `locator_invalid` hvis resultatet ikke er gyldig (en kodevei kan aldri bygge en lokator utenom formen). */
export function buildVaultLocator(parts: { tenant_id: string; environment: string; name: string }): string {
  const candidate = `orgs/${parts.tenant_id}/${parts.environment}/${parts.name}`;
  const parsed = parseVaultLocator(candidate);
  if (!parsed.ok) throw new Error("locator_invalid");
  return parsed.locator;
}

/** Leverandorens sti og nokkel for en lokator: mappen `/orgs/<tenant>/<miljo>` og nokkelen `<navn>`. */
export function vaultLocatorPath(parts: VaultLocatorParts): { readonly secretPath: string; readonly key: string } {
  return { secretPath: `/orgs/${parts.tenant_id}/${parts.environment}`, key: parts.name };
}

/** Kort hash av en lokator for revisjon (aldri selve lokatoren): 12 hex-tegn av SHA-256. */
export function vaultLocatorHash(locator: string): string {
  return createHash("sha256").update(locator, "utf8").digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Opplosningsomfang og avslagskoder (K3, K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Hvem som ber om en hemmelighet: tenant (fra identiteten, aldri fra en kropp), prosessens miljo, jobbklasse og (for en jobb) jobb-id. En scope-nokkel er ALDRI delt mellom to ulike scope. */
export const ResolutionScopeSchema = z
  .object({
    tenant_id: z.string().regex(TENANT_ID_PATTERN),
    environment: VaultEnvironmentSchema,
    job_class: VaultJobClassSchema,
    job_id: z.string().regex(JOB_ID_RE).optional()
  })
  .strict();
export type ResolutionScope = z.infer<typeof ResolutionScopeSchema>;

/** Entydig scope-nokkel (JSON av en fast tuppel: ingen skilletegn-kollisjon mellom felt). */
export function resolutionScopeKey(scope: ResolutionScope): string {
  return JSON.stringify([scope.tenant_id, scope.environment, scope.job_class, scope.job_id ?? null]);
}

/** Interne avslagskoder (lukket; kun i revisjon og signaler, aldri mot klienten). */
export const RESOLVER_DENIAL_CODES = [
  "environment_mismatch", "tenant_mismatch", "ref_not_registered", "ref_not_active", "job_class_not_allowed", "locator_invalid", "scope_unavailable", "value_unavailable"
] as const;
export type ResolverDenialCode = (typeof RESOLVER_DENIAL_CODES)[number];

export function isResolverDenialCode(value: unknown): value is ResolverDenialCode {
  return typeof value === "string" && (RESOLVER_DENIAL_CODES as readonly string[]).includes(value);
}

/** Den ENE koden klienten og modellen far (eksisterende `credential_*`-kode): ingen orakel for HVORFOR (kryss-tenant, feil miljo, status og jobbklasse ser like ut). Ukjent kode = samme kode (fail closed). */
export const VAULT_CLIENT_DENIAL_REASON = "credential_unavailable";
export function clientSafeVaultReason(_code?: unknown): typeof VAULT_CLIENT_DENIAL_REASON {
  return VAULT_CLIENT_DENIAL_REASON;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Rotasjon (K6, HF3 §5.4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const DAY_MS = 86_400_000;

/** Day-1-maksimum for statiske hemmeligheter (HF3 §5.4): A 365, B 180, C 90, D/finance 30 dager. Taket er STRUKTURELT (en rad kan aldri ha lengre maks-alder). `special` har ingen kalender. */
export const ROTATION_MAX_AGE_DAYS = Object.freeze({ A: 365, B: 180, C: 90, D: 30 } as const);
/** «Snart forfalt»-vinduet for hver klasse (dager for fristen). */
export const ROTATION_DUE_SOON_DAYS = Object.freeze({ A: 30, B: 21, C: 14, D: 7 } as const);

export type CalendarRiskClass = keyof typeof ROTATION_MAX_AGE_DAYS;

export interface RotationPolicy {
  readonly max_age_days: Readonly<Record<CalendarRiskClass, number>>;
  readonly due_soon_days: Readonly<Record<CalendarRiskClass, number>>;
  /** Alder over `stale_factor` x maks-alder er `stale` (grovt forfalt). */
  readonly stale_factor: number;
  /** Toleranse for en baseline som ligger frem i tid (klokkeskjev); utover dette er baselinen ugyldig (`stale`). */
  readonly future_skew_ms: number;
}

export const DEFAULT_ROTATION_POLICY: RotationPolicy = Object.freeze({
  max_age_days: ROTATION_MAX_AGE_DAYS,
  due_soon_days: ROTATION_DUE_SOON_DAYS,
  stale_factor: 2,
  future_skew_ms: 5 * 60_000
});

/** Normaliserer en policy: en frist kan strammes, aldri lempes over Day-1-tabellen; ugyldige tall faller tilbake til tabellen. */
export function normalizeRotationPolicy(policy: Partial<RotationPolicy> | undefined): RotationPolicy {
  const out = {
    max_age_days: { ...ROTATION_MAX_AGE_DAYS } as Record<CalendarRiskClass, number>,
    due_soon_days: { ...ROTATION_DUE_SOON_DAYS } as Record<CalendarRiskClass, number>,
    stale_factor: DEFAULT_ROTATION_POLICY.stale_factor,
    future_skew_ms: DEFAULT_ROTATION_POLICY.future_skew_ms
  };
  for (const cls of Object.keys(ROTATION_MAX_AGE_DAYS) as CalendarRiskClass[]) {
    const max = policy?.max_age_days?.[cls];
    if (typeof max === "number" && Number.isFinite(max) && max >= 1) out.max_age_days[cls] = Math.min(Math.floor(max), ROTATION_MAX_AGE_DAYS[cls]);
    const soon = policy?.due_soon_days?.[cls];
    if (typeof soon === "number" && Number.isFinite(soon) && soon >= 0) out.due_soon_days[cls] = Math.min(Math.floor(soon), out.max_age_days[cls]);
  }
  if (typeof policy?.stale_factor === "number" && Number.isFinite(policy.stale_factor) && policy.stale_factor >= 1) out.stale_factor = policy.stale_factor;
  if (typeof policy?.future_skew_ms === "number" && Number.isFinite(policy.future_skew_ms) && policy.future_skew_ms >= 0) out.future_skew_ms = Math.min(policy.future_skew_ms, DEFAULT_ROTATION_POLICY.future_skew_ms);
  return Object.freeze({ ...out, max_age_days: Object.freeze(out.max_age_days), due_soon_days: Object.freeze(out.due_soon_days) });
}

export function isCalendarRiskClass(value: unknown): value is CalendarRiskClass {
  return value === "A" || value === "B" || value === "C" || value === "D";
}

/** Effektiv maks-alder: det KORTESTE av tabellen, radens egen frist og et eventuelt kortere leverandorkrav (kortere krav vinner). `null` = ingen kalender (`special`) eller ukjent klasse. */
export function effectiveMaxAgeDays(input: { risk_class: unknown; row_max_age_days?: number | null | undefined; provider_max_age_days?: number | null | undefined; policy?: RotationPolicy }): number | null {
  if (!isCalendarRiskClass(input.risk_class)) return null;
  const policy = input.policy ?? DEFAULT_ROTATION_POLICY;
  let days = Math.min(policy.max_age_days[input.risk_class], ROTATION_MAX_AGE_DAYS[input.risk_class]);
  for (const candidate of [input.row_max_age_days, input.provider_max_age_days]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 1) days = Math.min(days, Math.floor(candidate));
  }
  return days;
}

export type RotationStatus = "ok" | "due_soon" | "overdue" | "stale" | "special";

export interface RotationAssessment {
  readonly status: RotationStatus;
  /** Alder i ms (`null` nar baselinen mangler, er ugyldig eller ligger frem i tid). */
  readonly age_ms: number | null;
  readonly max_age_days: number | null;
  /** Fristen (ISO) = siste rotasjon + maks-alder; `null` uten gyldig baseline eller kalender. */
  readonly deadline: string | null;
}

export interface RotationInput {
  readonly risk_class: unknown;
  readonly last_rotated_at: Date | string | null | undefined;
  readonly now: Date;
  readonly row_max_age_days?: number | null | undefined;
  readonly provider_max_age_days?: number | null | undefined;
  readonly policy?: RotationPolicy | undefined;
}

function toMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Rotasjonsstatus (ren, tabelltestet). `special` (root/master/recovery) er ALDRI en kalender: `special` uansett dato. En ukjent klasse eller en baseline som mangler, er ugyldig eller ligger mer enn skjevhetstoleransen frem i tid er `stale` (kan ikke males: verste
 * antakelse, aldri `ok`). Ellers: `ok` fram til «snart»-vinduet, `due_soon` fra vinduets start til og med fristen, `overdue` etter fristen, `stale` nar alderen er over `stale_factor` x maks-alder. Et ugyldig `now` gir `RangeError`.
 */
export function rotationStatus(input: RotationInput): RotationAssessment {
  const nowMs = input.now instanceof Date ? input.now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs)) throw new RangeError("rotation_now_invalid");
  if (input.risk_class === "special") return { status: "special", age_ms: null, max_age_days: null, deadline: null };
  const policy = input.policy ?? DEFAULT_ROTATION_POLICY;
  const maxDays = effectiveMaxAgeDays({ risk_class: input.risk_class, row_max_age_days: input.row_max_age_days, provider_max_age_days: input.provider_max_age_days, policy });
  if (maxDays === null || !isCalendarRiskClass(input.risk_class)) return { status: "stale", age_ms: null, max_age_days: null, deadline: null };
  const rotatedMs = toMs(input.last_rotated_at);
  if (rotatedMs === null || rotatedMs - nowMs > policy.future_skew_ms) return { status: "stale", age_ms: null, max_age_days: maxDays, deadline: null };
  const ageMs = Math.max(0, nowMs - rotatedMs);
  const maxMs = maxDays * DAY_MS;
  const deadlineMs = rotatedMs + maxMs;
  const deadline = new Date(deadlineMs).toISOString();
  const soonDays = Math.min(policy.due_soon_days[input.risk_class], maxDays);
  let status: RotationStatus;
  if (ageMs > maxMs * policy.stale_factor) status = "stale";
  else if (ageMs > maxMs) status = "overdue";
  else if (ageMs >= maxMs - soonDays * DAY_MS) status = "due_soon";
  else status = "ok";
  return { status, age_ms: ageMs, max_age_days: maxDays, deadline };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Registrering (K2): rad- og inputform
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Raden slik koden ser den. INGEN verdi, ingen leverandortekst. `vault_locator` er en PEKER. */
export interface SecretRefRow {
  readonly secret_ref_id: string;
  readonly tenant_id: string;
  readonly environment: VaultEnvironment;
  readonly purpose: string;
  readonly connector_id: string | null;
  readonly credential_ref: string | null;
  readonly vault_locator: string;
  readonly risk_class: VaultRiskClass;
  readonly rotation_max_age_days: number | null;
  readonly status: SecretRefStatus;
  readonly allowed_job_classes: readonly VaultJobClass[];
  readonly created_at: string;
  readonly last_rotated_at: string | null;
  readonly last_used_at: string | null;
  readonly status_changed_at: string;
}

export const SecretRefRegistrationSchema = z
  .object({
    tenant_id: z.string().regex(TENANT_ID_PATTERN),
    environment: VaultEnvironmentSchema,
    purpose: z.string().regex(VAULT_PURPOSE_RE),
    connector_id: z.string().regex(VAULT_PURPOSE_RE).nullable().optional(),
    credential_ref: z.string().regex(VAULT_CREDENTIAL_REF_RE).nullable().optional(),
    vault_locator: z.string(),
    risk_class: VaultRiskClassSchema,
    rotation_max_age_days: z.number().int().min(1).max(365).nullable().optional(),
    allowed_job_classes: z.array(VaultJobClassSchema).min(1).max(VAULT_JOB_CLASSES.length),
    last_rotated_at: z.union([z.string(), z.date()]).nullable().optional()
  })
  .strict();
export type SecretRefRegistrationInput = z.input<typeof SecretRefRegistrationSchema>;

export type SecretRefRegistrationProblem =
  | "input_invalid" | "locator_invalid" | "locator_tenant_mismatch" | "locator_environment_mismatch" | "max_age_exceeds_class" | "special_has_no_calendar" | "job_classes_duplicate" | "last_rotated_invalid" | "last_rotated_in_future";

export interface ValidatedSecretRef {
  readonly tenant_id: string;
  readonly environment: VaultEnvironment;
  readonly purpose: string;
  readonly connector_id: string | null;
  readonly credential_ref: string | null;
  readonly vault_locator: string;
  readonly risk_class: VaultRiskClass;
  readonly rotation_max_age_days: number | null;
  readonly allowed_job_classes: readonly VaultJobClass[];
  readonly last_rotated_at: Date | null;
}

/**
 * Ren validering av en registrering (samme regler som databasens CHECK-er, slik at CLI, registeret og resolveren deler dem): lokatoren MA tilhore NOYAKTIG denne tenanten og dette miljoet; en kalenderklasse far en maks-alder som aldri er lengre enn
 * Day-1-tabellen (utelatt = tabellens verdi); `special` har ingen kalender; jobbklassene er unike og lukkede; `last_rotated_at` er en gyldig dato som ikke ligger frem i tid (utover skjevhetstoleransen). Returnerer ALLE problemer (kun koder, aldri verdier).
 */
export function validateSecretRefRegistration(input: unknown, now: Date): { ok: true; value: ValidatedSecretRef } | { ok: false; problems: readonly SecretRefRegistrationProblem[] } {
  const parsed = SecretRefRegistrationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, problems: ["input_invalid"] };
  const v = parsed.data;
  const problems: SecretRefRegistrationProblem[] = [];
  const locator = parseVaultLocator(v.vault_locator);
  if (!locator.ok) problems.push("locator_invalid");
  else {
    if (locator.parts.tenant_id !== v.tenant_id) problems.push("locator_tenant_mismatch");
    if (locator.parts.environment !== v.environment) problems.push("locator_environment_mismatch");
  }
  if (new Set(v.allowed_job_classes).size !== v.allowed_job_classes.length) problems.push("job_classes_duplicate");
  let maxAge: number | null = v.rotation_max_age_days ?? null;
  if (v.risk_class === "special") {
    if (maxAge !== null) problems.push("special_has_no_calendar");
  } else {
    const table = ROTATION_MAX_AGE_DAYS[v.risk_class];
    if (maxAge === null) maxAge = table;
    else if (maxAge > table) problems.push("max_age_exceeds_class");
  }
  let lastRotated: Date | null = null;
  if (v.last_rotated_at !== undefined && v.last_rotated_at !== null) {
    const ms = toMs(v.last_rotated_at);
    if (ms === null) problems.push("last_rotated_invalid");
    else if (ms - now.getTime() > DEFAULT_ROTATION_POLICY.future_skew_ms) problems.push("last_rotated_in_future");
    else lastRotated = new Date(ms);
  }
  if (problems.length > 0 || !locator.ok) return { ok: false, problems };
  return {
    ok: true,
    value: {
      tenant_id: v.tenant_id, environment: v.environment, purpose: v.purpose, connector_id: v.connector_id ?? null, credential_ref: v.credential_ref ?? null, vault_locator: locator.locator,
      risk_class: v.risk_class, rotation_max_age_days: maxAge, allowed_job_classes: [...v.allowed_job_classes], last_rotated_at: lastRotated
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Revisjon og signaler (K8)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Faste revisjonskoder (`audit_events.type`): ingen verdi, ingen lokator (kun en kort hash), ingen PII. */
export const VAULT_AUDIT_TYPES = [
  "vault.ref_registered", "vault.ref_revoked", "vault.ref_retired", "vault.resolved", "vault.would_deny", "vault.denied", "vault.rotation_required", "vault.rotation_overdue", "vault.export_run", "vault.export_refused"
] as const;
export type VaultAuditType = (typeof VAULT_AUDIT_TYPES)[number];

export const VAULT_SIGNAL_KINDS = ["would_deny", "denied", "rotation_required", "rotation_overdue", "export_refused"] as const;
export type VaultSignalKind = (typeof VAULT_SIGNAL_KINDS)[number];

const SIGNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const VaultSignalSchema = z
  .object({
    kind: z.enum(VAULT_SIGNAL_KINDS),
    tenant_id: z.string().regex(SIGNAL_ID_RE),
    at_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** Den lukkede avslags-/arsakskoden (aldri fritekst). */
    code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
    secret_ref_id: z.string().regex(SECRET_REF_ID_RE).optional(),
    environment: VaultEnvironmentSchema.optional(),
    job_class: VaultJobClassSchema.optional(),
    correlation: z.string().regex(SECRET_REF_CORRELATION_RE).optional()
  })
  .strict();
export type VaultSignal = z.infer<typeof VaultSignalSchema>;

/**
 * Porten sikkerhetssignaler leveres til. INGEN avhengighet til MC-13a (Security Event Plane kobles av hook-pakken senere; anbefalte kroker star i runbooken): mottakeren i produksjon er loggen, og testimplementasjonen (`RecordingVaultSignalSink`)
 * husker signalene. En sink kan aldri endre en avgjorelse: en feil den kaster telles og ignoreres.
 */
export interface VaultSignalSink {
  emit(signal: VaultSignal): void | Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Sanitert eksport-gate (K7, VT6, HF3 §6.2): faste koder og miljøer (selve allowlisten og pseudonymiseringen ligger i @jarvis/core)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Versjonert filkontrakt for en sanitert eksport (kun allowlistede, pseudonymiserte felt; se `docs/runbooks/WPMC5B_VAULT_V2.md`). */
export const SANITIZED_EXPORT_SCHEMA = "sanitized-export/v1";
/** Eneste kilde: produksjon leses. Eneste mål: staging skrives. Aldri dev, aldri recovery, aldri prod -> prod. */
export const EXPORT_SOURCE_ENVIRONMENT: VaultEnvironment = "prod";
export const EXPORT_TARGET_ENVIRONMENT: VaultEnvironment = "staging";

/** Lukket liste over avslagsgrunner (revisjon `vault.export_refused` og signal): aldri fritekst, aldri en verdi, aldri en lokator. */
export const EXPORT_REFUSAL_CODES = [
  "source_environment_not_prod", "target_environment_invalid", "import_environment_not_staging", "tenant_not_found", "tenant_not_exportable", "table_not_allowlisted", "column_not_allowlisted", "closed_value_violation",
  "secret_detected", "pii_detected", "pseudonym_collision", "artifact_invalid", "artifact_environment_mismatch", "allowlist_stale", "row_limit_exceeded", "target_conflict", "io_error"
] as const;
export type ExportRefusalCode = (typeof EXPORT_REFUSAL_CODES)[number];

export function isExportRefusalCode(value: unknown): value is ExportRefusalCode {
  return typeof value === "string" && (EXPORT_REFUSAL_CODES as readonly string[]).includes(value);
}
