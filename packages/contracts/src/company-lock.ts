/**
 * WP-MC4b (HF3 MC-4 del b, D-496/D-497, §3.2/§3.4/§11.3): COMPANY LOCK og prompt-vern. REN logikk (ingen I/O, ingen leverandør, ingen SDK, ingen klokke): et lukket `security_tier`-vokabular, en tabelltestet `evaluateCompanyLock`,
 * versjonerte lock-terskler (`org_lock_policies`; kan KUN stramme mot kode-standarden), prompt-vakten (anti-MFA-fatigue) og de lukkede kodelistene for revisjon og signaler. Alt er DORMANT bak flagget `JARVIS_MC_COMPANY_LOCK`
 * (`off` standard; `observe` skriver `company_lock.would_deny` uten atferdsendring; `enforce` nekter). D-64: lock-regler og prompt-ledger er `JARVIS_CANONICAL` (Jarvis eier policy, tilstand og håndheving); ingen leverandør.
 *
 * D-41/sovereign-invarianten: `standard` (og en organisasjon uten tier = `NULL`) har INGEN ny friksjon: `evaluateCompanyLock` gir alltid `allow` der. Kun en tier som uttrykkelig settes (`elevated`/`high`; malen for en ekstern
 * organisasjon) skjerper. Fail closed overalt: en ukjent tier-verdi behandles som `high` (aldri slakkere enn dagens regler), ugyldig input gir `deny`.
 * Se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { hashApprovalParameters } from "./approval.ts";
import { approvalBindingRule } from "./approval-v2.ts";
import { canonicalStringify } from "./canonical.ts";
import type { JsonValue } from "./capability.ts";
import { MC_ORG_SESSIONS_ENV, orgSessionsEnabled } from "./org-session.ts";
import { SESSION_GRANT_TTL_MS } from "./session-grant.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg (K3, K11)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ÉN miljøvariabel for lock OG prompt-vern. Leses ÉN gang per prosess (`apps/api/src/company-lock-wiring.ts`; api og worker). */
export const MC_COMPANY_LOCK_ENV = "JARVIS_MC_COMPANY_LOCK";

export const COMPANY_LOCK_MODES = ["off", "observe", "enforce"] as const;
export type CompanyLockMode = (typeof COMPANY_LOCK_MODES)[number];

/**
 * Modusen fra miljøet. EKSAKT streng (ingen trim, ingen store/små bokstaver): `observe` og `enforce` slår på; usatt og tom streng (compose sender tom streng for en usatt variabel) er `off`. En ukjent verdi gir også `off` HER, men er en
 * OPPSTARTSFEIL: kalleren MÅ først sjekke `companyLockConfigProblems` (api og worker nekter å starte; kun koden i meldingen, aldri verdien). En skrivefeil kan dermed aldri ende som en stille `off` eller en stille `enforce`.
 */
export function companyLockMode(env: Env = process.env): CompanyLockMode {
  const raw = env[MC_COMPANY_LOCK_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type CompanyLockConfigProblem = "company_lock_mode_invalid" | "company_lock_requires_org_sessions";

/**
 * Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). Meldingene bærer aldri verdien. Flagget AV = ingen kontroll av annet enn selve verdien. PÅ krever org-sesjoner (`JARVIS_MC_ORG_SESSIONS=true`, som i sin tur krever medlemskap v2):
 * tier og medlemskapsepoken lock-reglene bygger på finnes bare da.
 */
export function companyLockConfigProblems(env: Env = process.env): readonly CompanyLockConfigProblem[] {
  const raw: unknown = env[MC_COMPANY_LOCK_ENV];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "observe" && raw !== "enforce") return ["company_lock_mode_invalid"];
  return orgSessionsEnabled(env) ? [] : ["company_lock_requires_org_sessions"];
}

/** Navnet på forutsetningen (til hjelpetekst): org-sesjoner må være på. */
export const COMPANY_LOCK_REQUIRES_ENV = MC_ORG_SESSIONS_ENV;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// security_tier-vokabularet (K3 a)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * LUKKET vokabular for `organizations.security_tier` (HF3 §3.2, D-MC-09). `standard` = dagens regler (ingen ny friksjon); `elevated` = en ekstern organisasjon med normal sensitivitet; `high` = høy sensitivitet (kort levetid, kort inaktivitet, ferskt
 * step-up). Verdiene er et FORSLAG til eieren (Q i sluttrapporten); MC-5b (vault-identiteter per tier) bruker de samme navnene.
 */
export const SECURITY_TIERS = ["standard", "elevated", "high"] as const;
export type SecurityTier = (typeof SECURITY_TIERS)[number];
export const SecurityTierSchema = z.enum(SECURITY_TIERS);

export function isSecurityTier(value: unknown): value is SecurityTier {
  return typeof value === "string" && (SECURITY_TIERS as readonly string[]).includes(value);
}

/**
 * Råverdien fra databasen -> effektiv tier. `NULL`/`undefined` = `standard` (en organisasjon uten tier har dagens regler). En kjent verdi er seg selv. ALT annet (en ukjent streng, en tom streng, et tall) behandles som `high` (strengest): en verdi
 * som ikke er i vokabularet kan aldri gi en slakkere regel enn i dag (`switchRequiresStepUp` krever allerede step-up for enhver verdi). `unknown: true` markerer at verdien var utenfor vokabularet (revisjonen viser det).
 */
export function normalizeSecurityTier(raw: unknown): { readonly tier: SecurityTier; readonly unknown: boolean } {
  if (raw === null || raw === undefined) return { tier: "standard", unknown: false };
  if (isSecurityTier(raw)) return { tier: raw, unknown: false };
  return { tier: "high", unknown: true };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Terskler (K3 b): kode-standard og versjonerte policyer som kun kan stramme
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Terskler per tier. `null` = ingen grense. En terskel er nådd når verdien er LIK ELLER OVER grensen (`>=`: grensen er den første forbudte verdien). Sekunder er hele tall.
 *  - `step_up_max_age_s`: høyeste alder på siste step-up (enhetsbevis `signed`) for å BYTTE til organisasjonen eller GJENOPPTA en pauset sesjon.
 *  - `idle_lock_s`: inaktivitet (tid siden sist sesjonen ble brukt) som låser sesjonen.
 *  - `max_session_s`: total sesjonsalder (fra det opprinnelige enhetsbeviset) som låser sesjonen.
 *  - `switch_requires_step_up`: org-switch/åpning krever en signert økt fra en eier-kanal (`ownerStepUpDenial`), også når den eldre regelen ikke gjør det.
 *  - `risk_class_d_denials`: antall nylige klasse D-avslag (10 minutter) som eskalerer; `risk_trust_would_deny`: antall `device.trust_would_deny` (60 minutter); `risk_new_device_window_s`: en enhet nyere enn dette er «ny».
 *  - `prompt_rate_max` per `prompt_rate_window_s` per godkjenner og `prompt_cooldown_s` etter et avvist/ubesvart prompt (K4).
 */
export interface TierThresholds {
  readonly step_up_max_age_s: number | null;
  readonly idle_lock_s: number | null;
  readonly max_session_s: number | null;
  readonly switch_requires_step_up: boolean;
  readonly risk_class_d_denials: number | null;
  readonly risk_trust_would_deny: number | null;
  readonly risk_new_device_window_s: number | null;
  readonly prompt_rate_max: number;
  readonly prompt_rate_window_s: number;
  readonly prompt_cooldown_s: number;
}

/** Vinduene risikokilden telles over (faste: en policy styrer terskelen, ikke vinduet). */
export const RISK_CLASS_D_WINDOW_S = 10 * 60;
export const RISK_TRUST_WINDOW_S = 60 * 60;
/** En sesjon som ikke er brukt på så lenge regnes som en GJENOPPTAGELSE (`resume`: ferskt step-up kreves), ellers en pågående rekke (`request`). */
export const COMPANY_LOCK_RESUME_AFTER_S = 60;
/** Hvor ofte «sist brukt» skrives (strupet: en `verify` per forespørsel skal ikke gi en skriving per forespørsel). */
export const COMPANY_LOCK_TOUCH_INTERVAL_S = 15;
/** Levetiden til et grant i sekunder: det opprinnelige enhetsbeviset er `expires_at - denne` (et avledet grant arver kildens utløp). */
export const COMPANY_LOCK_GRANT_TTL_S = SESSION_GRANT_TTL_MS / 1000;

/** Kode-standarden (`standard` = ingen lock-terskler; prompt-vernet gjelder alle tiers). En policy kan kun stramme (`parseOrgLockPolicy`). */
export const COMPANY_LOCK_DEFAULT_THRESHOLDS: Readonly<Record<SecurityTier, TierThresholds>> = Object.freeze({
  standard: Object.freeze({
    step_up_max_age_s: null, idle_lock_s: null, max_session_s: null, switch_requires_step_up: false,
    risk_class_d_denials: null, risk_trust_would_deny: null, risk_new_device_window_s: null,
    prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900
  }),
  elevated: Object.freeze({
    step_up_max_age_s: 600, idle_lock_s: 300, max_session_s: 900, switch_requires_step_up: true,
    risk_class_d_denials: 3, risk_trust_would_deny: 5, risk_new_device_window_s: 86_400,
    prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900
  }),
  high: Object.freeze({
    step_up_max_age_s: 300, idle_lock_s: 120, max_session_s: 600, switch_requires_step_up: true,
    risk_class_d_denials: 2, risk_trust_would_deny: 3, risk_new_device_window_s: 86_400,
    prompt_rate_max: 3, prompt_rate_window_s: 600, prompt_cooldown_s: 1_800
  })
});

const TIER_KEYS = ["standard", "elevated", "high"] as const;
const SECONDS = z.number().int().min(30).max(2_592_000);
const COUNT = z.number().int().min(1).max(1_000);
const NULLABLE_SECONDS = SECONDS.nullable();
const NULLABLE_COUNT = COUNT.nullable();

export const TierThresholdsSchema = z
  .object({
    step_up_max_age_s: NULLABLE_SECONDS,
    idle_lock_s: NULLABLE_SECONDS,
    max_session_s: NULLABLE_SECONDS,
    switch_requires_step_up: z.boolean(),
    risk_class_d_denials: NULLABLE_COUNT,
    risk_trust_would_deny: NULLABLE_COUNT,
    risk_new_device_window_s: NULLABLE_SECONDS,
    prompt_rate_max: COUNT,
    prompt_rate_window_s: SECONDS,
    prompt_cooldown_s: z.number().int().min(60).max(2_592_000)
  })
  .strict();

/** Formatversjonen i `org_lock_policies.policy`. Lukket og strengt: ukjente nøkler avvises på hvert nivå. */
export const ORG_LOCK_POLICY_FORMAT = 1 as const;

export const OrgLockPolicySchema = z
  .object({
    policy_format: z.literal(ORG_LOCK_POLICY_FORMAT),
    tiers: z.object({ standard: TierThresholdsSchema, elevated: TierThresholdsSchema, high: TierThresholdsSchema }).strict()
  })
  .strict();
export type OrgLockPolicy = z.infer<typeof OrgLockPolicySchema>;

/** `null` = ingen grense: en policy som setter en tallgrense der standarden er `null` er strammere; en policy som setter `null` der standarden har et tall er løsere (avvist). */
function limitTighter(policy: number | null, base: number | null, smallerIsStricter: boolean): boolean {
  if (base === null) return true;
  if (policy === null) return false;
  return smallerIsStricter ? policy <= base : policy >= base;
}

export type OrgLockPolicyDenial = "policy_invalid" | "policy_looser_than_default";

/**
 * Er hver terskel i policyen minst like STRENG som kode-standarden for samme tier? Mindre er strengere for aldre, inaktivitet og antall (en lavere grense nås tidligere); større er strengere for vinduer (flere regnes med) og nedkjøling. `standard`
 * kan strammes kun på prompt-vernet: lock-grensene i `standard` MÅ være `null`/`false` (ingen ny friksjon uten en uttrykkelig tier).
 */
export function orgLockPolicyTightensOnly(policy: OrgLockPolicy): boolean {
  for (const tier of TIER_KEYS) {
    const p = policy.tiers[tier];
    const d = COMPANY_LOCK_DEFAULT_THRESHOLDS[tier];
    if (tier === "standard") {
      if (p.step_up_max_age_s !== null || p.idle_lock_s !== null || p.max_session_s !== null || p.switch_requires_step_up || p.risk_class_d_denials !== null || p.risk_trust_would_deny !== null || p.risk_new_device_window_s !== null) return false;
    } else {
      if (!limitTighter(p.step_up_max_age_s, d.step_up_max_age_s, true)) return false;
      if (!limitTighter(p.idle_lock_s, d.idle_lock_s, true)) return false;
      if (!limitTighter(p.max_session_s, d.max_session_s, true)) return false;
      if (d.switch_requires_step_up && !p.switch_requires_step_up) return false;
      if (!limitTighter(p.risk_class_d_denials, d.risk_class_d_denials, true)) return false;
      if (!limitTighter(p.risk_trust_would_deny, d.risk_trust_would_deny, true)) return false;
      if (!limitTighter(p.risk_new_device_window_s, d.risk_new_device_window_s, false)) return false;
    }
    if (p.prompt_rate_max > d.prompt_rate_max) return false;
    if (p.prompt_rate_window_s < d.prompt_rate_window_s) return false;
    if (p.prompt_cooldown_s < d.prompt_cooldown_s) return false;
  }
  return true;
}

export function parseOrgLockPolicy(input: unknown): { readonly ok: true; readonly policy: OrgLockPolicy } | { readonly ok: false; readonly code: OrgLockPolicyDenial } {
  const parsed = OrgLockPolicySchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "policy_invalid" };
  if (!orgLockPolicyTightensOnly(parsed.data)) return { ok: false, code: "policy_looser_than_default" };
  return { ok: true, policy: parsed.data };
}

/** Kode-standarden som en policy (en tenant uten rad bruker den: ingen databaselesing av terskler utover raden). */
export const DEFAULT_ORG_LOCK_POLICY: OrgLockPolicy = Object.freeze({
  policy_format: ORG_LOCK_POLICY_FORMAT,
  tiers: Object.freeze({ standard: COMPANY_LOCK_DEFAULT_THRESHOLDS.standard, elevated: COMPANY_LOCK_DEFAULT_THRESHOLDS.elevated, high: COMPANY_LOCK_DEFAULT_THRESHOLDS.high })
}) as OrgLockPolicy;

/** SHA-256 av den kanoniske teksten: INTEGRITET, ikke autentisitet (samme modell som `authority_policies`; runtime har kun SELECT). Kontrolleres ved HVER lesing. */
export function orgLockPolicyDigest(policy: OrgLockPolicy): string {
  return createHash("sha256").update(canonicalStringify(policy as unknown as JsonValue), "utf8").digest("hex");
}

export interface OrgLockPolicyRecord {
  readonly tenant_id: string;
  readonly version: number;
  readonly policy: OrgLockPolicy;
  readonly policy_digest: string;
}

/** En lagret rad -> en verifisert policy (format, strammer-bare og kontrollsum). `null` = uleselig: kalleren hopper over raden (den siste LESBARE versjonen gjelder; er ingen lesbare gjelder kode-standarden) OG melder det (fiks-runde 1, B-L3). */
export function readOrgLockPolicyRow(row: { tenant_id: unknown; version: unknown; policy: unknown; policy_digest: unknown }): OrgLockPolicyRecord | null {
  if (typeof row.tenant_id !== "string" || typeof row.policy_digest !== "string") return null;
  const version = typeof row.version === "number" ? row.version : typeof row.version === "string" ? Number(row.version) : NaN;
  if (!Number.isSafeInteger(version) || version < 1 || version > 2_147_483_647) return null;
  const parsed = parseOrgLockPolicy(row.policy);
  if (!parsed.ok) return null;
  if (orgLockPolicyDigest(parsed.policy) !== row.policy_digest) return null;
  return { tenant_id: row.tenant_id, version, policy: parsed.policy, policy_digest: row.policy_digest };
}

/** Terskler for en effektiv tier: policyens (hvis lesbar) ellers kode-standarden. */
export function thresholdsFor(tier: SecurityTier, policy: OrgLockPolicy | null): TierThresholds {
  return (policy ?? DEFAULT_ORG_LOCK_POLICY).tiers[tier];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// evaluateCompanyLock (K3 b)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const COMPANY_LOCK_EVENTS = ["open", "switch", "resume", "request"] as const;
export type CompanyLockEvent = (typeof COMPANY_LOCK_EVENTS)[number];

export const COMPANY_LOCK_DECISIONS = ["allow", "step_up_required", "lock", "deny"] as const;
export type CompanyLockDecisionKind = (typeof COMPANY_LOCK_DECISIONS)[number];

/** Lukket kodeliste for årsaken (revisjon og signaler; aldri fritekst). */
export const COMPANY_LOCK_REASONS = [
  "standard_tier", "allowed", "invalid_input",
  "device_revoked", "device_limited", "recovery_open",
  "max_session_exceeded", "idle_exceeded",
  "switch_step_up", "auth_strength_insufficient", "step_up_missing", "step_up_stale",
  "risk_class_d_denials", "risk_new_device", "risk_trust_denials", "risk_source_unavailable"
] as const;
export type CompanyLockReason = (typeof COMPANY_LOCK_REASONS)[number];

/** Hva klienten får (aldri hvorfor): `step_up_required` er handlingsbar (signer på nytt), `reauthorization_required` = ny autorisasjon, `action_not_permitted` = nektet. */
export type CompanyLockClientCode = "allow" | "step_up_required" | "reauthorization_required" | "action_not_permitted";

export interface CompanyLockRisk {
  /** Klasse D-avslag for (tenant, person) siste `RISK_CLASS_D_WINDOW_S`. */
  readonly recent_class_d_denials: number;
  /** En åpen recovery for personen i denne organisasjonen. */
  readonly recovery_open: boolean;
  /** Alder på enheten i sekunder (`null` = ukjent). */
  readonly device_age_s: number | null;
  /** `device.trust_would_deny` for enheten siste `RISK_TRUST_WINDOW_S`. */
  readonly trust_would_deny_count: number;
  /**
   * Risikokilden kunne ikke leses (feil eller tidsgrense; fiks-runde 1, A-M4). Verdiene over er da null og MÅ ikke tolkes som «ingen risiko»: i `high` er det `step_up_required` (fail closed) til et ferskt step-up finnes, i `elevated` ignoreres flagget
   * (fail-open med signal). Utelatt = `false` (en kilde som ikke finnes er ingen feil: risikoen er null).
   */
  readonly unavailable?: boolean;
}

export const NO_COMPANY_LOCK_RISK: CompanyLockRisk = Object.freeze({ recent_class_d_denials: 0, recovery_open: false, device_age_s: null, trust_would_deny_count: 0 });
/** Risikoen når kilden SVIKTET (ikke det samme som `NO_COMPANY_LOCK_RISK`, som er «ingen kilde, ingen risiko»). */
export const UNAVAILABLE_COMPANY_LOCK_RISK: CompanyLockRisk = Object.freeze({ ...NO_COMPANY_LOCK_RISK, unavailable: true });

export interface CompanyLockInput {
  /** Råverdien fra `organizations.security_tier` (normaliseres her). */
  readonly tier: unknown;
  readonly event: CompanyLockEvent;
  readonly auth_strength: unknown;
  /** Alder på siste step-up (det opprinnelige enhetsbeviset) i sekunder; `null` = ingen step-up på rekord (ikke en `signed` økt). */
  readonly step_up_age_s: number | null;
  /** Inaktivitet i sekunder; `null` = ikke relevant (`open`). */
  readonly idle_s: number | null;
  /** Total sesjonsalder fra det opprinnelige beviset; `null` = ikke relevant (`open`). */
  readonly session_age_s: number | null;
  readonly device_trust: unknown;
  readonly risk: CompanyLockRisk;
  readonly thresholds: TierThresholds;
  /** Oppfyller identiteten step-up (signert økt fra en eier-kanal, `ownerStepUpDenial`)? Brukes kun for `open` og `switch`. */
  readonly step_up_satisfied: boolean;
}

export interface CompanyLockDecision {
  readonly decision: CompanyLockDecisionKind;
  readonly reason: CompanyLockReason;
  readonly client: CompanyLockClientCode;
  readonly tier: SecurityTier;
  /** Tier-verdien var utenfor vokabularet (behandlet som `high`). */
  readonly tier_unknown: boolean;
}

const CLIENT_CODE: Readonly<Record<CompanyLockDecisionKind, CompanyLockClientCode>> = Object.freeze({
  allow: "allow", step_up_required: "step_up_required", lock: "reauthorization_required", deny: "action_not_permitted"
});

export function clientCodeForLockDecision(decision: CompanyLockDecisionKind): CompanyLockClientCode {
  return Object.hasOwn(CLIENT_CODE, decision) ? CLIENT_CODE[decision] : "action_not_permitted";
}

const isSeconds = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isNullableSeconds = (v: unknown): boolean => v === null || isSeconds(v);

function decide(decision: CompanyLockDecisionKind, reason: CompanyLockReason, tier: SecurityTier, unknown: boolean): CompanyLockDecision {
  return { decision, reason, client: CLIENT_CODE[decision], tier, tier_unknown: unknown };
}

/**
 * Company Lock (HF3 §3.2). REN og deterministisk: samme input gir samme svar, ingen klokke, ingen I/O, kaster aldri (ugyldig input er `deny`/`invalid_input`). Første treff vinner (fast rekkefølge, hver rad er håndskrevet i
 * `wpmc4b-company-lock`):
 *  1. ugyldig input (ukjent hendelse, ikke-endelige eller negative tall, manglende terskler) -> `deny`;
 *  2. `standard` (inkl. `NULL`) -> `allow` (ingen ny friksjon: D-41);
 *  3. enhetens tillit (MC-4a): `revoked`/ukjent -> `deny`; `limited` -> `deny` ved `open`/`switch`, `lock` ved `resume`/`request`;
 *  4. en åpen recovery for personen -> `deny` ved `open`/`switch`, `lock` ved `resume`/`request`;
 *  5. total sesjonsalder >= `max_session_s` (alt unntatt `open`) -> `lock`;
 *  6. inaktivitet >= `idle_lock_s` (`resume`/`request`) -> `lock`;
 *  7. step-up: `open`/`switch` krever en signert eier-økt når tieren sier det; styrke under `signed` (elevated/high) krever step-up; ved `switch`/`resume` må siste step-up finnes og være yngre enn `step_up_max_age_s`;
 *  8. risiko («risikosignal krever step-up», fiks-runde 1, B-M5): et FERSKT signert step-up (`signed` og yngre enn `step_up_max_age_s`; ingen grense = alltid fersk) fjerner ALLE risikoårsakene (for `open`/`switch`/`resume`/`request` i alle tier: et step-up som ikke kan oppfylle kravet
 *     ville gitt en utestengt bruker, f.eks. en ny enhet i 24 timer). Uten et ferskt step-up: risikokilden sviktet i `high` (`unavailable`) -> `step_up_required` (fail closed; `elevated`: fail-open med signal), klasse D-avslag (`elevated`: step-up, `high`: lås),
 *     ny enhet (`elevated`: ved `open`/`switch`, `high`: alltid), gjentatte `device.trust_would_deny` (`elevated`: ved `switch`, `high`: alltid) -> `step_up_required`;
 *  9. ellers `allow`.
 * En grense er nådd når verdien er LIK ELLER OVER (`>=`): et step-up på nøyaktig `step_up_max_age_s` er IKKE fersk.
 */
export function evaluateCompanyLock(input: CompanyLockInput): CompanyLockDecision {
  const { tier, unknown } = normalizeSecurityTier((input as { tier?: unknown } | null)?.tier);
  const bad = (): CompanyLockDecision => decide("deny", "invalid_input", tier, unknown);
  if (typeof input !== "object" || input === null) return decide("deny", "invalid_input", "high", true);
  const t = input.thresholds as TierThresholds | undefined;
  const r = input.risk as CompanyLockRisk | undefined;
  if (!(COMPANY_LOCK_EVENTS as readonly string[]).includes(input.event as string)) return bad();
  if (typeof t !== "object" || t === null || typeof r !== "object" || r === null) return bad();
  if (!isNullableSeconds(input.step_up_age_s) || !isNullableSeconds(input.idle_s) || !isNullableSeconds(input.session_age_s)) return bad();
  if (!isNullableSeconds(t.step_up_max_age_s) || !isNullableSeconds(t.idle_lock_s) || !isNullableSeconds(t.max_session_s) || !isNullableSeconds(t.risk_new_device_window_s)) return bad();
  if (!(t.risk_class_d_denials === null || isSeconds(t.risk_class_d_denials)) || !(t.risk_trust_would_deny === null || isSeconds(t.risk_trust_would_deny)) || typeof t.switch_requires_step_up !== "boolean") return bad();
  if (!isSeconds(r.recent_class_d_denials) || !isSeconds(r.trust_would_deny_count) || typeof r.recovery_open !== "boolean" || !isNullableSeconds(r.device_age_s) || typeof input.step_up_satisfied !== "boolean") return bad();
  if (r.unavailable !== undefined && typeof r.unavailable !== "boolean") return bad();
  const event = input.event;

  // 2. standard: ingen ny friksjon (D-41). Tieren avgjøres av `tier` (en ukjent verdi er `high`, aldri `standard`).
  if (tier === "standard") return decide("allow", "standard_tier", tier, unknown);

  // 3. Enhetens tillit (MC-4a).
  if (input.device_trust !== "trusted" && input.device_trust !== "limited") return decide("deny", "device_revoked", tier, unknown);
  if (input.device_trust === "limited") return decide(event === "open" || event === "switch" ? "deny" : "lock", "device_limited", tier, unknown);

  // 4. Åpen recovery.
  if (r.recovery_open) return decide(event === "open" || event === "switch" ? "deny" : "lock", "recovery_open", tier, unknown);

  // 5-6. Sesjonsalder og inaktivitet.
  if (event !== "open" && input.session_age_s !== null && t.max_session_s !== null && input.session_age_s >= t.max_session_s) return decide("lock", "max_session_exceeded", tier, unknown);
  if ((event === "resume" || event === "request") && input.idle_s !== null && t.idle_lock_s !== null && input.idle_s >= t.idle_lock_s) return decide("lock", "idle_exceeded", tier, unknown);

  // 7. Step-up.
  if ((event === "open" || event === "switch") && t.switch_requires_step_up && !input.step_up_satisfied) return decide("step_up_required", "switch_step_up", tier, unknown);
  if (input.auth_strength !== "signed") return decide("step_up_required", "auth_strength_insufficient", tier, unknown);
  if ((event === "switch" || event === "resume") && t.step_up_max_age_s !== null) {
    if (input.step_up_age_s === null) return decide("step_up_required", "step_up_missing", tier, unknown);
    if (input.step_up_age_s >= t.step_up_max_age_s) return decide("step_up_required", "step_up_stale", tier, unknown);
  }

  // 8. Risiko. Kun uten et FERSKT signert step-up (auth er `signed` her; fersk = yngre enn grensen, og ingen grense betyr at et step-up aldri blir gammelt). Et fersk step-up ER oppfyllelsen av «risikosignal krever step-up».
  const freshStepUp = input.step_up_age_s !== null && (t.step_up_max_age_s === null || input.step_up_age_s < t.step_up_max_age_s);
  if (!freshStepUp) {
    if (r.unavailable === true && tier === "high") return decide("step_up_required", "risk_source_unavailable", tier, unknown);
    if (t.risk_class_d_denials !== null && r.recent_class_d_denials >= t.risk_class_d_denials) return decide(tier === "high" ? "lock" : "step_up_required", "risk_class_d_denials", tier, unknown);
    if (t.risk_new_device_window_s !== null && r.device_age_s !== null && r.device_age_s < t.risk_new_device_window_s && (tier === "high" || event === "open" || event === "switch")) return decide("step_up_required", "risk_new_device", tier, unknown);
    if (t.risk_trust_would_deny !== null && r.trust_would_deny_count >= t.risk_trust_would_deny && (tier === "high" || event === "switch")) return decide("step_up_required", "risk_trust_denials", tier, unknown);
  }

  return decide("allow", "allowed", tier, unknown);
}

/**
 * Tider (sekunder) fra et grant og databasens klokke. Det opprinnelige enhetsbeviset er `expires_at - TTL` (et avledet grant arver kildens utløp, så HELE kjeden har samme utløp: switch kan aldri forlenge det første beviset). Sesjonsalderen
 * gjelder alle styrker; `step_up_age_s` kun en `signed` økt (en `passive`/`active` økt har ingen step-up på rekord). Inaktivitet regnes fra `last_seen` (eller utstedelsen hvis grantet aldri er brukt). Negative verdier (klokkeavvik) klemmes til 0.
 */
export function lockTimesFromGrant(input: { readonly now_ms: number; readonly expires_at_ms: number; readonly issued_at_ms: number; readonly last_seen_ms: number | null; readonly auth_strength: unknown }): {
  readonly session_age_s: number; readonly step_up_age_s: number | null; readonly idle_s: number;
} {
  const root = input.expires_at_ms - SESSION_GRANT_TTL_MS;
  const sessionAge = Math.max(0, Math.floor((input.now_ms - root) / 1000));
  const lastUse = input.last_seen_ms ?? input.issued_at_ms;
  return { session_age_s: sessionAge, step_up_age_s: input.auth_strength === "signed" ? sessionAge : null, idle_s: Math.max(0, Math.floor((input.now_ms - lastUse) / 1000)) };
}

/** Hendelsen `verify` vurderer: en pause lenger enn `COMPANY_LOCK_RESUME_AFTER_S` (eller et grant som aldri er brukt) er en GJENOPPTAGELSE; ellers en pågående rekke. */
export function verifyLockEvent(idleS: number): "resume" | "request" {
  return idleS >= COMPANY_LOCK_RESUME_AFTER_S ? "resume" : "request";
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Porter (K3 b, K8): risikokilde og signalmottaker
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Porten risikosignalene kommer inn gjennom (MC-13a kobler en ekte kilde senere). En kilde som kaster eller ikke svarer gir `UNAVAILABLE_COMPANY_LOCK_RISK` (nullrisiko med `unavailable: true`) OG et signal (`risk_source_unavailable`): i `elevated` er det fail-open (risikosignaler er en eskalering,
 * aldri den primære beskyttelsen), i `high` kreves et ferskt step-up (fail closed). Uten en kilde er risikoen null og IKKE `unavailable`.
 */
export interface CompanyLockRiskSource {
  read(input: { readonly tenant_id: string; readonly person_id: string; readonly device_id: string }): Promise<CompanyLockRisk>;
}

export const COMPANY_LOCK_SIGNAL_KINDS = ["lock_denied", "repeated_deny", "prompt_rate_limited", "prompt_suppressed", "org_switch_denied_repeated", "risk_source_unavailable", "policy_unreadable"] as const;
export type CompanyLockSignalKind = (typeof COMPANY_LOCK_SIGNAL_KINDS)[number];

export interface CompanyLockSignal {
  readonly kind: CompanyLockSignalKind;
  readonly tenant_id: string;
  readonly at_ms: number;
  /** Fast kode (`^[a-z0-9_]{1,64}$`; ellers `unknown`). Aldri fritekst. */
  readonly code: string;
  readonly person_id?: string;
  readonly device_id?: string;
  readonly count?: number;
}

/** Mottakeren av lock- og prompt-signaler (K8). Ingen avhengighet til MC-13a: produksjon er en strukturert loggline (kun id-er og faste koder). En feil her kan aldri endre en avgjørelse (kalleren fanger og teller). */
export interface CompanyLockSignalSink {
  emit(signal: CompanyLockSignal): void | Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Revisjon (K12)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const COMPANY_LOCK_AUDIT_TYPES = Object.freeze({
  would_deny: "company_lock.would_deny",
  denied: "company_lock.denied",
  prompt_issued: "approval_prompt.issued",
  prompt_rate_limited: "approval_prompt.rate_limited",
  prompt_suppressed: "approval_prompt.suppressed",
  policy_published: "company_lock.policy_published",
  tier_set: "company_lock.tier_set"
} as const);
export type CompanyLockAuditType = (typeof COMPANY_LOCK_AUDIT_TYPES)[keyof typeof COMPANY_LOCK_AUDIT_TYPES];

const REASON_SET: ReadonlySet<string> = new Set(COMPANY_LOCK_REASONS);
const SURFACES = ["issue", "verify", "switch"] as const;
export type CompanyLockSurface = (typeof SURFACES)[number];

/** Nyttelasten i `company_lock.would_deny`/`company_lock.denied`: KUN faste koder og tall (aldri enhet, person, id-er, tokens eller råverdier). Ukjent kode blir `unknown`. */
export function companyLockAuditPayload(args: { mode: CompanyLockMode; surface: CompanyLockSurface; event: CompanyLockEvent; decision: CompanyLockDecision }): Record<string, unknown> {
  return {
    mode: args.mode,
    surface: (SURFACES as readonly string[]).includes(args.surface) ? args.surface : "unknown",
    event: (COMPANY_LOCK_EVENTS as readonly string[]).includes(args.event) ? args.event : "unknown",
    tier: isSecurityTier(args.decision.tier) ? args.decision.tier : "unknown",
    tier_unknown: args.decision.tier_unknown === true,
    decision: (COMPANY_LOCK_DECISIONS as readonly string[]).includes(args.decision.decision) ? args.decision.decision : "unknown",
    reason: REASON_SET.has(args.decision.reason) ? args.decision.reason : "unknown"
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Prompt-vern (K4): anti-MFA-fatigue
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const APPROVAL_PROMPT_EVENT_KINDS = ["issued", "approved", "rejected", "expired", "superseded", "rate_limited", "suppressed"] as const;
export type ApprovalPromptEventKind = (typeof APPROVAL_PROMPT_EVENT_KINDS)[number];

/** Utfallet til et utstedt prompt (`approval_prompt_events` avleder det av hendelsene). */
export const APPROVAL_PROMPT_OUTCOMES = ["pending", "approved", "rejected", "expired", "superseded"] as const;
export type ApprovalPromptOutcome = (typeof APPROVAL_PROMPT_OUTCOMES)[number];

/** Hvem som utløste prompten: `agent` = modell-/agent-/system-/kanalstien; `human` = en autentisert menneskesesjon (eierens egen forespørsel). Kun `human` kan sende et avvist prompt på nytt. */
export const APPROVAL_PROMPT_PATHS = ["agent", "human"] as const;
export type ApprovalPromptPath = (typeof APPROVAL_PROMPT_PATHS)[number];

export const APPROVAL_PROMPT_DENIAL_CODES = ["approval_prompt_rate_limited", "approval_prompt_suppressed"] as const;
export type ApprovalPromptDenialCode = (typeof APPROVAL_PROMPT_DENIAL_CODES)[number];

export interface ApprovalPromptGuardInput {
  readonly path: ApprovalPromptPath;
  readonly thresholds: Pick<TierThresholds, "prompt_rate_max" | "prompt_rate_window_s" | "prompt_cooldown_s">;
  /** Antall `issued` for godkjenneren siste `prompt_rate_window_s` (alle stier). */
  readonly issued_in_window: number;
  /** Alder (sekunder) siden det SISTE avvist-eller-ubesvart-utløpte prompten for samme (tenant, verktøy, handling, `parameters_hash`) tok slutt; `null` = ingen. */
  readonly seconds_since_unanswered_end: number | null;
}

export type ApprovalPromptVerdict = { readonly ok: true } | { readonly ok: false; readonly code: ApprovalPromptDenialCode };

/**
 * Prompt-vakten (K4 a/b). `human` (eierens egen autentiserte forespørsel; godkjenneren er den som ber) er aldri nektet: et menneske kan alltid spørre seg selv på nytt (D-41), og den er ikke vektoren for MFA-utmattelse. `agent`: (1) nedkjøling: et avvist
 * eller ubesvart utløpt prompt for samme (tenant, verktøy, handling, `parameters_hash`) kan ikke sendes på nytt før `prompt_cooldown_s` har gått (`suppressed`); (2) ratetak: høyst `prompt_rate_max` utstedte prompts per godkjenner per `prompt_rate_window_s`
 * (`rate_limited`). Grensene er nådd ved LIK ELLER OVER (`>=`). Ugyldig input nekter (fail closed).
 */
export function evaluateApprovalPromptGuard(input: ApprovalPromptGuardInput): ApprovalPromptVerdict {
  if (input.path === "human") return { ok: true };
  const t = input.thresholds;
  if (input.path !== "agent" || !Number.isInteger(t.prompt_rate_max) || t.prompt_rate_max < 1 || !Number.isInteger(t.prompt_cooldown_s) || t.prompt_cooldown_s < 0 || !Number.isSafeInteger(input.issued_in_window) || input.issued_in_window < 0) {
    return { ok: false, code: "approval_prompt_rate_limited" };
  }
  if (input.seconds_since_unanswered_end !== null) {
    if (!Number.isFinite(input.seconds_since_unanswered_end) || input.seconds_since_unanswered_end < t.prompt_cooldown_s) return { ok: false, code: "approval_prompt_suppressed" };
  }
  if (input.issued_in_window >= t.prompt_rate_max) return { ok: false, code: "approval_prompt_rate_limited" };
  return { ok: true };
}

/** `parameters_hash` for en prompt-rad: SAMME hash som godkjenningene binder (aldri parametrene selv). */
export function promptParametersHash(parameters: Record<string, JsonValue>): string {
  return hashApprovalParameters(parameters);
}

/**
 * Hva et godkjenningsprompt MÅ vise (K4 c): organisasjon, handling, mål/mottaker og beløp med valuta; aldri råparametre. En ren kontroll av en visningsform (kortet eller eier-varselet): alle fire felt finnes som nøkler, og INGEN nøkkel utenfor den lukkede
 * listen (en `parameters`-nøkkel eller en annen fritekstnøkkel er et brudd). Brukes av testene som beviser innholdet.
 */
export const APPROVAL_PROMPT_VIEW_KEYS = ["organization", "action", "target", "amount_minor", "currency"] as const;

export interface ApprovalPromptView {
  readonly organization: string;
  readonly action: string;
  readonly target: string | null;
  readonly amount_minor: number | null;
  readonly currency: string | null;
}

/**
 * Visningsformen for et prompt (K4 c), utledet av SAMME deterministiske binding som en godkjenning signeres mot (`approvalBindingRule`: beløp/valuta/mål fra PARAMETRENE, aldri fra en påstand). Organisasjonen er tenanten, handlingen er `verktøy.handling`; en handling uten bindingsregel
 * (eller med parametre som ikke bærer en gyldig binding) har `null` for mål/beløp/valuta. Rå parametre er ALDRI med (kun den utledede bindingen: mål er en digest eller en tenant-id, aldri et kontonummer). Ren og deterministisk; et sammendrag er aldri en grunn til å feile en handling.
 * Samme form og samme utledning som `classDApprovalSummary` (tool-gateway); en paritetstest låser at de ikke kan drive fra hverandre.
 */
export function approvalPromptView(input: { readonly tenant_id: string; readonly tool_id: string; readonly action: string; readonly parameters: Readonly<Record<string, JsonValue>> }): ApprovalPromptView {
  let binding: { amount: number | null; currency: string | null; target: string | null } | null = null;
  try {
    binding = approvalBindingRule(input.tool_id, input.action)?.extract(input.parameters) ?? null;
  } catch {
    binding = null;
  }
  return { organization: input.tenant_id, action: `${input.tool_id}.${input.action}`, target: binding?.target ?? null, amount_minor: binding?.amount ?? null, currency: binding?.currency ?? null };
}

export function approvalPromptViewProblems(view: unknown): readonly string[] {
  if (typeof view !== "object" || view === null || Array.isArray(view)) return ["not_an_object"];
  const problems: string[] = [];
  const keys = Object.keys(view);
  for (const key of APPROVAL_PROMPT_VIEW_KEYS) if (!keys.includes(key)) problems.push(`missing_${key}`);
  for (const key of keys) if (!(APPROVAL_PROMPT_VIEW_KEYS as readonly string[]).includes(key)) problems.push(`unexpected_${key.replace(/[^a-z0-9_]/gi, "_").slice(0, 40)}`);
  return problems;
}
