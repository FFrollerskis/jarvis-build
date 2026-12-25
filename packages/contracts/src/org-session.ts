/**
 * WP-MC3 (HF3 MC-3, D-497): REN logikk (ingen I/O) for org-sesjoner. En org-sesjon er et `SessionGrant` for ÉN tenant (org ≡ tenant, D-21/PC-3): `session_grants` er utvidet (migrasjon 162) med membership-bindingen
 * (`membership_epoch`, MC-2s egen server-eide teller) og en valgfri `policy_version` (MC-7 fyller den). Alt her er DORMANT bak flagget `JARVIS_MC_ORG_SESSIONS` (eksakt `true`); AV = dagens oppførsel.
 *
 * Fail closed overalt: en ukjent tilstand, relasjon eller styrke gir aldri mer tilgang enn en kjent, og ugyldig input gir en avvisningskode - aldri en stille korreksjon. Ingen leverandør, ingen I/O og ingen IdP-import
 * (IdP-tilstand kommer inn via porten `IdpHealthSource`; wiring mot en ekte helsekilde er `DEFERRED`, se docs/runbooks/WPMC3_ORG_SESSIONS.md).
 */
import { z } from "zod";
import { DEVICE_TRUST_DENIAL_REASONS } from "./device-trust.ts";
import { guardSwitchState, type GuardSwitchSpec } from "./guard-switch.ts";
import { AuthStrengthSchema, POLICY_VERSION_MAX } from "./identity.ts";
import { MC_MEMBERSHIP_V2_ENV, membershipUsabilityFromWindow, orgLifecycleCapabilities } from "./organization.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg og konfigurasjon (K9)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Flagget som slår på alt MC-3 gjør ved kjøring. Kun den EKSAKTE verdien `true` (ingen trim, ingen store bokstaver) slår på, `false`, tom og usatt er AV (identisk med main), og ALT annet stopper oppstarten (WP-SECFIX8). Leses ÉN gang per prosess (`apps/api/src/org-sessions-wiring.ts`). */
export const MC_ORG_SESSIONS_ENV = "JARVIS_MC_ORG_SESSIONS";

export const MC_ORG_SESSIONS_SWITCH: GuardSwitchSpec = Object.freeze({ name: MC_ORG_SESSIONS_ENV, on: Object.freeze(["true"]), off: Object.freeze(["false"]), fallback: "off" as const });

/** Ren predikat (`invalid` er `false`): oppstartsinngangene nekter en ugyldig verdi med `assertGuardSwitches`. */
export function orgSessionsEnabled(env: Env = process.env): boolean {
  return guardSwitchState(env, MC_ORG_SESSIONS_SWITCH) === "on";
}

/** Valgfri skjerping: `always` krever step-up (signert enhetsøkt) for HVER org-switch, også til eierens egne organisasjoner. Alt annet enn `always` er standard (en ukjent verdi er en ugyldig konfigurasjon når flagget er PÅ). */
export const MC_SWITCH_STEPUP_ENV = "JARVIS_MC_SWITCH_STEPUP";
export type SwitchStepUpMode = "default" | "always";

export function switchStepUpMode(env: Env = process.env): SwitchStepUpMode {
  return env[MC_SWITCH_STEPUP_ENV] === "always" ? "always" : "default";
}

export type OrgSessionsConfigProblem = "org_sessions_requires_membership_v2" | "switch_stepup_value_invalid";

/**
 * Konfigurasjonsfeil som skal stoppe oppstarten (api og worker). Flagget AV = ingen kontroller (prosessen er identisk med main, også med en feilskrevet `JARVIS_MC_SWITCH_STEPUP`). PÅ krever at medlemskap v2 også er PÅ (epoken og
 * livssyklusen som sesjonene bindes til finnes bare da), og at step-up-valget er en kjent verdi: en feilskrevet skjerping (`alway`) ville ellers i stillhet gitt den LØSERE standarden. Meldingene bærer aldri verdier.
 */
export function orgSessionsConfigProblems(env: Env = process.env): readonly OrgSessionsConfigProblem[] {
  if (!orgSessionsEnabled(env)) return [];
  const problems: OrgSessionsConfigProblem[] = [];
  if (env[MC_MEMBERSHIP_V2_ENV] !== "true") problems.push("org_sessions_requires_membership_v2");
  const stepUp = env[MC_SWITCH_STEPUP_ENV];
  if (stepUp !== undefined && stepUp !== "" && stepUp !== "default" && stepUp !== "always") problems.push("switch_stepup_value_invalid");
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// IdP-degradert regel (HF3 §14.2, K8): porten og de rene reglene
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const IDP_HEALTH_STATES = ["healthy", "degraded_short", "degraded_long"] as const;
export type IdpHealthState = (typeof IDP_HEALTH_STATES)[number];
export const IdpHealthStateSchema = z.enum(IDP_HEALTH_STATES);

export function isIdpHealthState(value: unknown): value is IdpHealthState {
  return typeof value === "string" && (IDP_HEALTH_STATES as readonly string[]).includes(value);
}

/**
 * Porten som gir IdP-tilstanden (ingen IdP-import her). Standard er `healthy` (ingen IdP i spill = ingen degradering). En ekte kilde (MC-1a-helse, MC-13a) implementerer den; `current()` kan feile eller gi en ukjent verdi, og begge deler
 * regnes som `degraded_long` (fail closed) av kallerne via `normalizeIdpHealthState`/`resolveIdpHealthState`.
 */
export interface IdpHealthSource {
  current(): IdpHealthState | Promise<IdpHealthState>;
}

export const HEALTHY_IDP_HEALTH: IdpHealthSource = Object.freeze({ current: (): IdpHealthState => "healthy" });

/** En ukjent verdi (ikke en av de tre) er `degraded_long`: den mest restriktive tilstanden. Aldri `healthy` ved tvil. */
export function normalizeIdpHealthState(value: unknown): IdpHealthState {
  return isIdpHealthState(value) ? value : "degraded_long";
}

/**
 * Standard tidsgrense (ms) for en port som leses INNE I en åpen databasetransaksjon (IdP-helse og policyversjon ved utstedelse, policyversjon i `verify`). Uten en grense holdt en port som aldri svarer transaksjonen åpen
 * (med enhetens radlås, den rådgivende sesjonslåsen og en pool-forbindelse) så lenge porten hang. 250 ms er raust for et lokalt oppslag og kort nok til at en hengende port ikke kan holde poolen opptatt.
 */
export const PORT_TIMEOUT_DEFAULT_MS = 250;
/** Øvre grense for en injisert tidsgrense: en konfigurasjon kan aldri la en port holde en transaksjon åpen lenger enn dette. */
export const PORT_TIMEOUT_MAX_MS = 5_000;

/** En ugyldig tidsgrense (ikke et endelig tall, under 1 ms) gir standarden; en for stor kappes til taket. Alltid et helt antall ms. */
export function normalizePortTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return PORT_TIMEOUT_DEFAULT_MS;
  return Math.min(Math.floor(value), PORT_TIMEOUT_MAX_MS);
}

/** Kastes av `readPortWithTimeout` når en port ikke svarer innen fristen. Bærer ingen data. */
export class PortTimeoutError extends Error {
  constructor() {
    super("port_timeout");
    this.name = "PortTimeoutError";
  }
}

/**
 * Leser en port med tidsgrense: `Promise.race` mot et tidsavbrudd, og tidtakeren ryddes ALLTID (`finally`), også ved feil og ved tidsavbrudd. En synkron feil fra `read` blir en avvisning (fanges av kalleren), et sent svar eller en sen feil
 * etter fristen ignoreres uten uhåndterte avvisninger (`Promise.race` har allerede en behandler på begge løftene). Fristen normaliseres (`normalizePortTimeoutMs`).
 */
export async function readPortWithTimeout<T>(read: () => T | PromiseLike<T>, timeoutMs: number = PORT_TIMEOUT_DEFAULT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new PortTimeoutError()), normalizePortTimeoutMs(timeoutMs));
    });
    return await Promise.race([Promise.resolve().then(read), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Leser porten fail closed: en kastet feil, en ukjent verdi OG en kilde som ikke svarer innen fristen (`timeoutMs`, standard `PORT_TIMEOUT_DEFAULT_MS`) gir `degraded_long`. Kalles inne i en åpen transaksjon (utstedelsen), så fristen
 * er en grense for hvor lenge transaksjonen kan holdes av en hengende kilde.
 */
export async function resolveIdpHealthState(source: IdpHealthSource | undefined, timeoutMs: number = PORT_TIMEOUT_DEFAULT_MS): Promise<{ readonly state: IdpHealthState; readonly fail_closed: boolean }> {
  if (source === undefined) return { state: "healthy", fail_closed: false };
  try {
    const raw: unknown = await readPortWithTimeout(() => source.current(), timeoutMs);
    return isIdpHealthState(raw) ? { state: raw, fail_closed: false } : { state: "degraded_long", fail_closed: true };
  } catch {
    return { state: "degraded_long", fail_closed: true };
  }
}

export type OrgActionClass =
  | "A"
  | "B"
  | "C"
  | "D";

export interface OrgSessionCapabilities {
  /** Tilstanden regelen er avgjort mot (en ukjent inndata er allerede `degraded_long`). */
  readonly idp_state: IdpHealthState;
  /** `true` når inndataene var ukjente (ukjent IdP-tilstand eller ukjent styrke) og regelen derfor gikk den strengeste veien. */
  readonly fail_closed: boolean;
  /** TAKET fra degraderingsregelen: handlingsklassene en EKSISTERENDE gyldig sesjon fortsatt kan bruke. `healthy` har intet tak fra denne regelen (policyen avgjør som før); policyen kan aldri gi mer enn taket. */
  readonly class_ceiling: readonly OrgActionClass[];
  readonly new_high_risk_sessions: boolean;
  readonly new_memberships: boolean;
  readonly recovery: boolean;
  readonly finance: boolean;
  readonly new_connections: boolean;
  readonly role_changes: boolean;
  readonly passkey_enrollment: boolean;
}

const ALL_CLASSES: readonly OrgActionClass[] = Object.freeze([
  "A",
  "B",
  "C",
  "D"
] as const);

/**
 * Taket for en org-sesjon mens identitetsleverandøren er degradert (HF3 §14.2; hver tilstand er testet håndskrevet i `wpmc3-org-session.test.ts`). Reglene leses som en tillatt-liste: det som ikke er nevnt som tillatt, nektes (fail closed).
 *  - `healthy`: ingen begrensning fra denne regelen; policyen avgjør som før.
 *  - `degraded_short`: eksisterende, gyldige sesjoner fortsetter innenfor sitt eksisterende virkeområde, men kun for handlingsklasse A og B. Nye brukere og medlemskap, gjenoppretting og nye høyrisiko-sesjoner er forbudt.
 *    Klasse C og D er ikke på listen og nektes, og med dem økonomi, nye tilkoblinger, rolleendringer og innrulling av passnøkler.
 *  - `degraded_long`: en eksisterende, gyldig sesjon kan kun lese (klasse A); alt annet nektes, og alt som er forbudt ved kort nedetid er fortsatt forbudt.
 *  - ukjent tilstand ELLER ukjent autentiseringsstyrke på sesjonen: som `degraded_long`, med `fail_closed: true`.
 * Funksjonen avgjør kun TAKET; den utsteder, nekter og logger ingenting selv. Håndhevelse: nye sesjoner nektes i `issueOn`/`switch-org` (`newSessionDecision`); policyen (MC-7) kobler taket til de enkelte handlingene.
 */
export function orgSessionCapabilities(grant: { readonly auth_strength?: unknown } | null | undefined, idpState: unknown): OrgSessionCapabilities {
  const strengthKnown = AuthStrengthSchema.safeParse(grant?.auth_strength).success;
  // En ukjent IdP-tilstand ELLER en ukjent styrke på sesjonen gjør kun taket strengere (aldri løsere): begge går den strengeste veien (`degraded_long`).
  const effective: IdpHealthState = isIdpHealthState(idpState) && strengthKnown ? idpState : "degraded_long";
  const failClosed = !isIdpHealthState(idpState) || !strengthKnown;
  if (effective === "healthy") {
    return Object.freeze({ idp_state: effective, fail_closed: false, class_ceiling: ALL_CLASSES, new_high_risk_sessions: true, new_memberships: true, recovery: true, finance: true, new_connections: true, role_changes: true, passkey_enrollment: true });
  }
  const ceiling: readonly OrgActionClass[] = Object.freeze(effective === "degraded_short" ? (["A", "B"] as const) : (["A"] as const));
  return Object.freeze({
    idp_state: effective, fail_closed: failClosed, class_ceiling: ceiling,
    new_high_risk_sessions: false, new_memberships: false, recovery: false, finance: false, new_connections: false, role_changes: false, passkey_enrollment: false
  });
}

export type NewSessionDecision = { readonly allowed: true } | { readonly allowed: false; readonly code: "idp_degraded_new_high_risk_session" };

/** En høyrisiko-sesjon er enhver styrke utenom `passive` og `active`: `signed` (kan godkjenne klasse D) og, fail closed, alt ukjent. */
export function isHighRiskAuthStrength(authStrength: unknown): boolean {
  return authStrength !== "passive" && authStrength !== "active";
}

/**
 * Kan en NY sesjon (utstedelse eller org-switch) med denne styrken utstedes under den gitte IdP-tilstanden? Under en degradert IdP utstedes ingen nye høyrisiko-sesjoner (`signed`); lavrisiko-sesjoner (`passive`/`active`) utstedes, men
 * er begrenset av `orgSessionCapabilities` (kun A/B eller A). En ukjent IdP-tilstand regnes som `degraded_long`.
 */
export function newSessionDecision(authStrength: unknown, idpState: unknown): NewSessionDecision {
  const state = normalizeIdpHealthState(idpState);
  if (state === "healthy") return { allowed: true };
  return isHighRiskAuthStrength(authStrength) ? { allowed: false, code: "idp_degraded_new_high_risk_session" } : { allowed: true };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Step-up-regelen for org-switch (K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface SwitchSourceGrant {
  readonly auth_strength: unknown;
}
export interface SwitchTargetMembership {
  readonly status: string;
}
export interface SwitchTargetOrg {
  readonly ownership_relation: string | null;
  readonly security_tier: string | null;
}

/**
 * Krever denne org-switchen step-up (signert enhetsøkt må være bevist: `ownerStepUpDenial` i Tool Gateway avgjør om kilden oppfyller det)? Ren funksjon, tabelltestet. TRUE når:
 *  - måltenanten er en `external` organisasjon (en uavhengig juridisk enhet), eller relasjonen er ukjent (alt utenom `owner_controlled`),
 *  - organisasjonen har et `security_tier` (satt til noe som helst, også tom streng),
 *  - kilde-grantets styrke er under `active` (`passive`, eller ukjent: fail closed),
 *  - modusen er `always` (`JARVIS_MC_SWITCH_STEPUP=always`),
 *  - medlemskapet i måltenanten er ukjent (`null`): regelen kan ikke vurderes.
 * Ellers FALSE: eierens egne `owner_controlled`-organisasjoner uten tier er `active` nok (suveren eier-flyt: ingen kunstig sperre, D-41/D-497). En tenant UTEN organisasjonsprofil (`targetOrg === null`: personlig tenant
 * eller en tenant fra før MC-2; eksterne organisasjoner har alltid profil) regnes som eierens egen.
 */
export function switchRequiresStepUp(sourceGrant: SwitchSourceGrant, targetMembership: SwitchTargetMembership | null, targetOrg: SwitchTargetOrg | null, mode: SwitchStepUpMode = "default"): boolean {
  if (mode === "always") return true;
  if (targetMembership === null) return true;
  if (sourceGrant.auth_strength !== "active" && sourceGrant.auth_strength !== "signed") return true;
  if (targetOrg === null) return false;
  if (targetOrg.ownership_relation !== "owner_controlled") return true;
  if (targetOrg.security_tier !== null) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Binding av grant til medlemskap/organisasjon/policy (K4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Det et grant bærer fra utstedelsen. `null` = utstedt før MC-3 eller med flagget AV: ingen binding å sammenligne (valideres som før). */
export interface OrgSessionBoundGrant {
  readonly membership_epoch: number | null;
  readonly policy_version: number | null;
}

/** Det databasen sier NÅ (ett oppslag): medlemskapsraden (finnes den? status, vindu mot databasens klokke, epoke) og organisasjonens tilstand (`null` = ingen profil). */
export interface CurrentMembershipFacts {
  readonly exists: boolean;
  readonly status: string | null;
  readonly started: boolean;
  readonly not_expired: boolean;
  readonly membership_epoch: number | null;
  readonly lifecycle_state: string | null;
}

export type OrgBindingDetail =
  | "org_not_session_capable"
  | "membership_missing"
  | "membership_invited"
  | "membership_suspended"
  | "membership_revoked"
  | "membership_unknown_status"
  | "membership_not_started"
  | "membership_expired"
  | "membership_window_invalid"
  | "membership_time_invalid"
  | "epoch_invalid"
  | "epoch_mismatch";

export type OrgBindingVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "grant_org_not_active" | "grant_membership_changed"; readonly detail: OrgBindingDetail };

/**
 * Avgjørelsen i `SessionGrantService.verify` (flagg PÅ) for et grant som BÆRER en epoke. Rekkefølge (fail closed): (1) organisasjonens tilstand tillater ikke sesjoner (`archived`/`delete_pending`/`deleted`, og en ukjent tilstand) =
 * `grant_org_not_active` (`suspended`/`offboarding` gir fortsatt sesjon: kun lesing, MC-2-skriveporten gjelder uendret); (2) medlemskapsraden finnes ikke, eller er ikke brukbar nå (status/vindu: et utløp skjer uten at epoken endres) =
 * `grant_membership_changed`; (3) epoken er ikke et gyldig tall, eller er ulik grantets = `grant_membership_changed`. Et grant UTEN epoke (`null`) valideres som før (alltid ok her).
 */
export function evaluateOrgSessionBinding(bound: OrgSessionBoundGrant, current: CurrentMembershipFacts): OrgBindingVerdict {
  if (bound.membership_epoch === null) return { ok: true };
  if (current.lifecycle_state !== null && !orgLifecycleCapabilities(current.lifecycle_state).sessions_allowed) {
    return { ok: false, reason: "grant_org_not_active", detail: "org_not_session_capable" };
  }
  if (!current.exists || current.status === null) return { ok: false, reason: "grant_membership_changed", detail: "membership_missing" };
  const usability = membershipUsabilityFromWindow(current.status, current.started === true, current.not_expired === true);
  if (!usability.usable) return { ok: false, reason: "grant_membership_changed", detail: usability.detail };
  const epoch = current.membership_epoch;
  if (epoch === null || !Number.isSafeInteger(epoch) || epoch < 1) return { ok: false, reason: "grant_membership_changed", detail: "epoch_invalid" };
  if (epoch !== bound.membership_epoch) return { ok: false, reason: "grant_membership_changed", detail: "epoch_mismatch" };
  return { ok: true };
}

export type PolicyVersionVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "grant_policy_version_changed" };

/** En gyldig `policy_version`: et heltall i 1..`POLICY_VERSION_MAX` (int4-kolonnen `session_grants.policy_version`; taket er langt under det trygge heltallsområdet, så et eget trygt-heltall-krav ville vært overflødig). Alt annet (0, negativt, brøk, NaN, streng, over taket) er ugyldig og nektes FØR noe skrives. */
export function isValidPolicyVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= POLICY_VERSION_MAX;
}

/**
 * `policy_version` lagres og sammenlignes KUN når grantet bærer den (MC-7 fyller den; MC-3 fyller den aldri selv). Bærer grantet en versjon, MÅ den være gyldig (`isValidPolicyVersion`) og nåværende versjon være kjent og lik: en manglende
 * kilde (`undefined`), en kilde som ikke kunne svare (`"unavailable"`), en annen versjon eller en versjon utenfor taket nekter (fail closed). Et grant uten versjon er upåvirket.
 */
export function evaluatePolicyVersionBinding(boundVersion: number | null, currentVersion: number | null | "unavailable" | undefined): PolicyVersionVerdict {
  if (boundVersion === null) return { ok: true };
  if (!isValidPolicyVersion(boundVersion) || currentVersion !== boundVersion) return { ok: false, reason: "grant_policy_version_changed" };
  return { ok: true };
}

/** Port for den gjeldende authority-policyens versjon per tenant (MC-7 implementerer; standard finnes ikke). `null` = tenanten har ingen policy ennå. */
export interface PolicyVersionSource {
  current(tenantId: string): Promise<number | null>;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Klientsikre avslag (K3, K5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Nye grunner `verify` kan gi med flagget PÅ. De er interne (revisjon/logg); klienten får aldri hvorfor. */
export const ORG_SESSION_GRANT_DENIAL_REASONS = ["grant_membership_changed", "grant_org_not_active", "grant_policy_version_changed"] as const;

/** Det klienten faktisk får: samme grove kode for alle tre (ny autorisasjon kreves). Verken medlemskapsstatus, vindu, epoke, organisasjonstilstand eller policyversjon lekker. Alle andre grunner er uendret (identitet). */
export const REAUTHORIZATION_REQUIRED = "reauthorization_required";

/**
 * WP-MC4a (MC3-review I6: `reauthorization_required` fantes i ingen kontrakt-enum): DE GRUNNENE KLIENTEN KAN FÅ fra grant-verifisering (`resolveFromGrant`) og fra autorisasjonen av en NY enhetsøkt, som en lukket liste. De seks eldre
 * grunnene er uendret; alt som er internt (medlemskapsendring, organisasjonstilstand, policyversjon, enhetens tillit/posture) blir ÉN kode: `reauthorization_required`. `clientSafeGrantReason` av en `SessionGrantDenialReason` gir alltid et medlem
 * av denne listen (testet over HELE `SessionGrantDenialReasonSchema`, så en ny intern grunn uten mapping feller testen).
 */
export const CLIENT_GRANT_DENIAL_REASONS = ["grant_malformed", "grant_not_found", "grant_expired", "grant_revoked", "device_authority_revoked", "channel_not_allowed_for_device_kind", REAUTHORIZATION_REQUIRED] as const;
export const ClientGrantDenialReasonSchema = z.enum(CLIENT_GRANT_DENIAL_REASONS);
export type ClientGrantDenialReason = z.infer<typeof ClientGrantDenialReasonSchema>;

/** WP-MC4b: Company Lock-grunnene `verify` kan gi med `JARVIS_MC_COMPANY_LOCK=enforce`. Interne som de over (klienten får `reauthorization_required`). */
export const COMPANY_LOCK_GRANT_DENIAL_REASONS = ["grant_company_locked", "grant_company_step_up"] as const;

/** Interne grunner som klienten aldri får se (org-sesjon fra MC-3, enhetens tillit fra MC-4a og Company Lock fra MC-4b): alle blir `reauthorization_required`. */
export const INTERNAL_GRANT_DENIAL_REASONS: readonly string[] = Object.freeze([...ORG_SESSION_GRANT_DENIAL_REASONS, ...DEVICE_TRUST_DENIAL_REASONS, ...COMPANY_LOCK_GRANT_DENIAL_REASONS]);

export function clientSafeGrantReason(reason: string): string {
  return INTERNAL_GRANT_DENIAL_REASONS.includes(reason) ? REAUTHORIZATION_REQUIRED : reason;
}

/**
 * Faste koder i revisjonsraden `session.org_switch_denied` (aldri fritekst, aldri klientens verdier). `policy_version_unavailable` (fiks-runde 1): policykilden kunne ikke gi en gyldig versjon (kastet, ingen svar innen fristen, eller en versjon
 * utenfor 1..`POLICY_VERSION_MAX`; detaljen i raden skiller `policy_version_unavailable` fra `policy_version_invalid`). Før fikk dette den misvisende koden `target_membership_unusable`.
 */
export const ORG_SWITCH_DENIAL_CODES = [
  "same_tenant",
  "target_membership_missing",
  "target_membership_unusable",
  "target_org_not_active",
  "step_up_required",
  "idp_degraded",
  "target_device_not_enrolled",
  "target_authorization_failed",
  "source_grant_expired",
  "policy_version_unavailable",
  /** WP-MC4b (kun `JARVIS_MC_COMPANY_LOCK=enforce`): måltenantens tier låser eller nekter switchen (åpen recovery, begrenset enhet, for gammel sesjon). Klienten får `switch_denied`; et krav om ferskt step-up er det eksisterende `step_up_required`. */
  "company_locked"
] as const;
export type OrgSwitchDenialCode = (typeof ORG_SWITCH_DENIAL_CODES)[number];

/**
 * Hva klienten får for et org-switch-avslag. `step_up_required` og `idp_degraded` er handlingsbare for brukeren (signer på nytt / prøv senere) og røper ikke noe om medlemskap; ALT annet er ÉN kode (`switch_denied`) slik at en klient
 * aldri kan skille «finnes ikke» fra «ikke medlem» fra «ikke aktivt» fra «ingen enhet» (ingen orakel for andre organisasjoners eksistens eller medlemmer).
 */
export function clientSafeSwitchCode(code: OrgSwitchDenialCode): "step_up_required" | "idp_degraded" | "switch_denied" {
  if (code === "step_up_required") return "step_up_required";
  if (code === "idp_degraded") return "idp_degraded";
  return "switch_denied";
}

/** Måltenantens standard memory space ved org-switch: ALDRI overført fra kilden (en annen space krever et nytt grant, én signatur). `business` for en bedrifts-tenant, `personal` for en personlig. Ukjent type: ingen (nektes). */
export function defaultSwitchMemorySpace(tenantKind: string): "business" | "personal" | null {
  if (tenantKind === "business") return "business";
  if (tenantKind === "person") return "personal";
  return null;
}

/** Utløpet til et avledet (switch-)grant: aldri senere enn kilden (en switch-kjede kan ikke forlenge det første beviset), aldri lengre enn standardlevetiden. */
export function derivedGrantExpiryMs(nowMs: number, ttlMs: number, sourceExpiresAtMs: number | undefined): number {
  const own = nowMs + ttlMs;
  return sourceExpiresAtMs === undefined ? own : Math.min(own, sourceExpiresAtMs);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Ubetrodd inndata fra kroppen (fiks-runde 1): tenant-id-form og kontrolltegn
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Formen en tenant-id har: den SAMME som eier-konfigurasjonen (`owner-config.ts`) og provisjoneringen av bedrifts-tenants krever (`[a-z0-9][a-z0-9_-]{1,63}`: 2-64 tegn, små bokstaver, tall, bindestrek og understrek, aldri skilletegn først). En måltenant
 * fra en kropp som ikke har denne formen kan aldri være en eksisterende tenant, og avvises som 400 FØR tjenesten kalles (en drift-test låser at formen er lik eier-konfigurasjonens).
 */
export const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;

/**
 * Inneholder strengen et kontrolltegn (C0 0x00-0x1F inkl. NUL, DEL 0x7F, C1 0x80-0x9F, linje-/avsnittsskille U+2028/U+2029) eller ugyldig Unicode (et løst høyt eller lavt surrogat)? Slike tegn har ingenting i en id eller et token, og en NUL i en streng
 * som sendes til databasen gir en rå feil (22021) i stedet for et avslag. Kun tallsammenligning (ingen regulært uttrykk med kontrolltegn, ingen `isWellFormed`: `lib` er ES2022).
 */
export function hasControlOrInvalidUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f) || unit === 0x2028 || unit === 0x2029) return true;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** En måltenant-id fra en ubetrodd kropp er gyldig kun hvis den er en streng uten kontrolltegn/ugyldig Unicode (eksplisitt nekt, uavhengig av formen under) og har tenant-id-formen. Alt annet er `false`; kalleren avviser som 400. */
export function isValidTenantIdInput(value: unknown): value is string {
  return typeof value === "string" && !hasControlOrInvalidUnicode(value) && TENANT_ID_PATTERN.test(value);
}

/** Org-bundne felt på identiteten (kun med flagget PÅ og et grant som bærer dem). Tom objekt ellers, så identiteten er byte-lik main. */
export function orgSessionIdentityFields(binding: { readonly membership_epoch?: number | null | undefined; readonly policy_version?: number | null | undefined } | undefined): { membership_epoch?: number; policy_version?: number } {
  if (binding === undefined) return {};
  return {
    ...(typeof binding.membership_epoch === "number" ? { membership_epoch: binding.membership_epoch } : {}),
    ...(typeof binding.policy_version === "number" ? { policy_version: binding.policy_version } : {})
  };
}
