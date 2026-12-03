/**
 * WP-MC3 (HF3 MC-3, D-497): REN logikk (ingen I/O) for org-sesjoner. En org-sesjon er et `SessionGrant` for ÉN tenant (org ≡ tenant, D-21/PC-3): `session_grants` er utvidet (migrasjon 162) med membership-bindingen
 * (`membership_epoch`, MC-2s egen server-eide teller) og en valgfri `policy_version` (MC-7 fyller den). Alt her er DORMANT bak flagget `JARVIS_MC_ORG_SESSIONS` (eksakt `true`); AV = dagens oppførsel.
 *
 * Fail closed overalt: en ukjent tilstand, relasjon eller styrke gir aldri mer tilgang enn en kjent, og ugyldig input gir en avvisningskode - aldri en stille korreksjon. Ingen leverandør, ingen I/O og ingen IdP-import
 * (IdP-tilstand kommer inn via porten `IdpHealthSource`; wiring mot en ekte helsekilde er `DEFERRED`, se docs/runbooks/WPMC3_ORG_SESSIONS.md).
 */
import { z } from "zod";
import { AuthStrengthSchema } from "./identity.ts";
import { MC_MEMBERSHIP_V2_ENV, membershipUsabilityFromWindow, orgLifecycleCapabilities } from "./organization.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg og konfigurasjon (K9)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Flagget som slår på alt MC-3 gjør ved kjøring. Kun den EKSAKTE verdien `true` (ingen trim, ingen store bokstaver): alt annet er AV og identisk med main. Leses ÉN gang per prosess (`apps/api/src/org-sessions-wiring.ts`). */
export const MC_ORG_SESSIONS_ENV = "JARVIS_MC_ORG_SESSIONS";

export function orgSessionsEnabled(env: Env = process.env): boolean {
  return env[MC_ORG_SESSIONS_ENV] === "true";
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

/** Leser porten fail closed: en kastet feil eller en ukjent verdi gir `degraded_long`. */
export async function resolveIdpHealthState(source: IdpHealthSource | undefined): Promise<{ readonly state: IdpHealthState; readonly fail_closed: boolean }> {
  if (source === undefined) return { state: "healthy", fail_closed: false };
  try {
    const raw: unknown = await source.current();
    return isIdpHealthState(raw) ? { state: raw, fail_closed: false } : { state: "degraded_long", fail_closed: true };
  } catch {
    return { state: "degraded_long", fail_closed: true };
  }
}

export type OrgActionClass = "A" | "B" | "C" | "D";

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

const ALL_CLASSES: readonly OrgActionClass[] = Object.freeze(["A", "B", "C", "D"] as const);

/**
 * HF3 §14.2 «Degraded mode - låst policy», rad for rad (testet håndskrevet i `org-session.test.ts`):
 *  - `healthy`: intet tak (A-D etter policy), alt tillatt som før.
 *  - `degraded_short` (IdP kort nede): eksisterende gyldige org-sesjoner fortsetter innenfor eksisterende scope for A og B (reversible lavrisiko-handlinger). FORBUDT: nye brukere/medlemskap, recovery og nye høyrisiko-sesjoner. Klasse C (ekstern effekt
 *    innen mandat) og D står ikke på tillatt-listen og nektes derfor (fail closed; planens «Tillatt»-kolonne er en positiv liste), og med dem finans, nye connections, rolleendringer og passkey-innrullering.
 *  - `degraded_long` (IdP lengre nede): kun A (lesing) på en fortsatt gyldig sesjon. Klasse D, finans, nye connections, rolleendringer og passkey-innrullering nektes, og alt som er forbudt ved kort nedetid er fortsatt forbudt.
 *  - ukjent IdP-tilstand ELLER ukjent autentiseringsstyrke på sesjonen: `degraded_long` med `fail_closed: true`.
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

/**
 * `policy_version` lagres og sammenlignes KUN når grantet bærer den (MC-7 fyller den; MC-3 fyller den aldri selv). Bærer grantet en versjon, MÅ nåværende versjon være kjent og lik: en manglende kilde (`undefined`), en kilde som ikke
 * kunne svare (`"unavailable"`) eller en annen versjon nekter (fail closed). Et grant uten versjon er upåvirket.
 */
export function evaluatePolicyVersionBinding(boundVersion: number | null, currentVersion: number | null | "unavailable" | undefined): PolicyVersionVerdict {
  if (boundVersion === null) return { ok: true };
  if (typeof currentVersion !== "number" || !Number.isSafeInteger(currentVersion) || currentVersion !== boundVersion) return { ok: false, reason: "grant_policy_version_changed" };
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

export function clientSafeGrantReason(reason: string): string {
  return (ORG_SESSION_GRANT_DENIAL_REASONS as readonly string[]).includes(reason) ? REAUTHORIZATION_REQUIRED : reason;
}

/** Faste koder i revisjonsraden `session.org_switch_denied` (aldri fritekst, aldri klientens verdier). */
export const ORG_SWITCH_DENIAL_CODES = [
  "same_tenant",
  "target_membership_missing",
  "target_membership_unusable",
  "target_org_not_active",
  "step_up_required",
  "idp_degraded",
  "target_device_not_enrolled",
  "target_authorization_failed",
  "source_grant_expired"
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

/** Org-bundne felt på identiteten (kun med flagget PÅ og et grant som bærer dem). Tom objekt ellers, så identiteten er byte-lik main. */
export function orgSessionIdentityFields(binding: { readonly membership_epoch?: number | null | undefined; readonly policy_version?: number | null | undefined } | undefined): { membership_epoch?: number; policy_version?: number } {
  if (binding === undefined) return {};
  return {
    ...(typeof binding.membership_epoch === "number" ? { membership_epoch: binding.membership_epoch } : {}),
    ...(typeof binding.policy_version === "number" ? { policy_version: binding.policy_version } : {})
  };
}
