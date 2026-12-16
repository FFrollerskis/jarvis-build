import type { EvChangeClass } from "../constitution.ts";

/**
 * EV-17 (Evolution Masterplan v1.2 kap. 24): Credential & Identity Self-Maintenance - klassifisering og beslutning (rene funksjoner). Hemmelige
 * VERDIER inngår aldri her: kun referanser og metadata. Fornyelse av kortlevde runtime-tokens innen eksisterende scope kan være H1/E0; nye
 * rot-credentials, OAuth-samtykke, leverandørkontoer, KYC og juridiske vilkår er alltid menneskelig/ekstern port; scope-/nettverks-/rot-endringer er E2.
 * DEFERRED: faktisk overvåking av utløp/OAuth-feil og nød-tilbakekalling uavhengig av Core (EV-20).
 */
export type CredentialKind = "short_lived_token" | "oauth" | "api_key" | "root";

export interface CredentialState {
  ref: string;
  kind: CredentialKind;
  expires_at: string | null;
  last_refresh_ok: boolean | null;
  scopes_granted: readonly string[];
  scopes_required: readonly string[];
  revoked: boolean;
}

export type CredentialHealth = "ok" | "expiring_soon" | "expired" | "refresh_failing" | "scope_shortfall" | "revoked";

export interface CredentialAssessment {
  ref: string;
  health: CredentialHealth;
  /** Handling Jarvis selv kan ta (H1) - kun innen eksisterende scope og kun for kortlevde tokens. */
  auto_action: "refresh_in_scope" | "none";
  /** Alt annet går til eier/ekstern. */
  needs: "none" | "owner_alert" | "human_external_gate";
  reasons: string[];
}

export function assessCredential(c: CredentialState, now: Date, soonHours = 24): CredentialAssessment {
  const reasons: string[] = [];
  if (c.revoked) return { ref: c.ref, health: "revoked", auto_action: "none", needs: "owner_alert", reasons: ["revoked"] };
  const missing = c.scopes_required.filter((s) => !c.scopes_granted.includes(s));
  if (missing.length > 0) return { ref: c.ref, health: "scope_shortfall", auto_action: "none", needs: "human_external_gate", reasons: [`missing_scopes:${missing.join(",")}`] };
  const exp = c.expires_at === null ? null : new Date(c.expires_at).getTime();
  const expired = exp !== null && exp <= now.getTime();
  const soon = exp !== null && !expired && exp - now.getTime() <= soonHours * 3_600_000;
  const refreshable = c.kind === "short_lived_token" || c.kind === "oauth";
  if (c.last_refresh_ok === false) return { ref: c.ref, health: "refresh_failing", auto_action: "none", needs: c.kind === "oauth" ? "human_external_gate" : "owner_alert", reasons: ["refresh_failed"] };
  if (expired) return { ref: c.ref, health: "expired", auto_action: refreshable && c.kind === "short_lived_token" ? "refresh_in_scope" : "none", needs: refreshable && c.kind === "short_lived_token" ? "none" : "owner_alert", reasons };
  if (soon) return { ref: c.ref, health: "expiring_soon", auto_action: refreshable && c.kind === "short_lived_token" ? "refresh_in_scope" : "none", needs: c.kind === "short_lived_token" ? "none" : "owner_alert", reasons };
  return { ref: c.ref, health: "ok", auto_action: "none", needs: "none", reasons };
}

export type CredentialChange = "refresh_in_scope" | "scope_change" | "network_change" | "new_root_credential" | "oauth_consent" | "new_provider_account" | "kyc" | "legal_terms";

export interface CredentialChangeVerdict {
  change_class: EvChangeClass;
  /** `human_external`: aldri automatisk, uavhengig av E-klasse. */
  gate: "auto_h1" | "owner_e2" | "human_external";
}

export function classifyCredentialChange(change: CredentialChange): CredentialChangeVerdict {
  switch (change) {
    case "refresh_in_scope": return { change_class: "E0", gate: "auto_h1" };
    case "scope_change":
    case "network_change": return { change_class: "E2", gate: "owner_e2" };
    case "new_root_credential": return { change_class: "E2", gate: "human_external" };
    case "oauth_consent":
    case "new_provider_account":
    case "kyc":
    case "legal_terms": return { change_class: "E2", gate: "human_external" };
  }
}

/** Referanse-mønster: kun `credential_ref`-navn (store bokstaver/understrek) kan nå en agent/LLM-kontekst - aldri en verdi. */
const CREDENTIAL_REF = /^[A-Z][A-Z0-9_]{2,80}$/;
export function isCredentialRef(value: string): boolean {
  return CREDENTIAL_REF.test(value);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// WP-MC5b (K6, HF3 §5.4): MÅLT ALDER (additivt - `assessCredential` over er uendret)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
/**
 * Til nå har `expires_at` vært `null` for alle (leverandørene oppgir ikke utløp i connector-registeret: «utløpsdato er IKKE målt»). Der en referanse er REGISTRERT i per-org-registeret (`secret_refs`, migrasjon 174) finnes det en MÅLT alder: tiden siden siste
 * registrerte rotasjon mot risikoklassens maks-alder (A365/B180/C90/D30; kortere frist vinner). Denne delen er rene typer og funksjoner (ingen database, ingen verdi): kilden (`CredentialAgeSource`) implementeres over registeret i `@jarvis/core`, og `applyMeasuredAge` oversetter
 * en måling til en `expires_at` slik at `assessCredential` selv (uendret) gir `expiring_soon`/`expired`. En referanse UTEN rad får ingen måling, og `applyMeasuredAge` gir da det uendrede tilstandsobjektet (differensialet i testene). Hva dette IKKE måler: leverandørens egen utløpsdato
 * (kun alderen siden den registrerte rotasjonen, ikke verifisert mot leverandøren), refs uten rad, andre tenanter enn kontekstens, OAuth-samtykkets levetid og selve rotasjonsutførelsen (DEFERRED i registeret).
 */
export const MEASURED_AGE_STATUSES = ["ok", "due_soon", "overdue", "stale", "special"] as const;
export type MeasuredAgeStatus = (typeof MEASURED_AGE_STATUSES)[number];
/** Registerets rotasjonsfase: `none` = aktiv; `rotation_required` (hendelse/eier har krevd rotasjon) og `rotating` (pågår) teller som utløpt til rotasjonen er fullført. */
export const MEASURED_AGE_PHASES = ["none", "rotation_required", "rotating"] as const;
export type MeasuredAgePhase = (typeof MEASURED_AGE_PHASES)[number];
export const MEASURED_AGE_RISK_CLASSES = ["A", "B", "C", "D", "special"] as const;
export type MeasuredAgeRiskClass = (typeof MEASURED_AGE_RISK_CLASSES)[number];

/** Hva kilden spør om: en tilkobling (`ref` = `CredentialState.ref`) og de to nøklene en registrert rad kan treffes på. Aldri en verdi. */
export interface CredentialAgeSubject {
  readonly ref: string;
  readonly connector_id: string;
  readonly credential_refs: readonly string[];
}

export interface MeasuredCredentialAge {
  /** = `CredentialState.ref`. */
  readonly ref: string;
  readonly status: MeasuredAgeStatus;
  readonly phase: MeasuredAgePhase;
  readonly risk_class: MeasuredAgeRiskClass;
  /** Hele dager siden siste registrerte rotasjon; `null` = kan ikke måles (baseline mangler/ugyldig) eller `special` (ingen kalender). */
  readonly age_days: number | null;
  readonly max_age_days: number | null;
  /** Fristen (ISO UTC); `null` for `special` og for en baseline som ikke kan måles. */
  readonly deadline: string | null;
  /** «Snart»-vinduet i timer før fristen (risikoklassens varselvindu), til `assessCredential(..., soonHours)`. */
  readonly soon_hours: number;
  /** Antall levende registrerte rader bak målingen (den verste vinner). */
  readonly rows: number;
}

export interface CredentialAgeSource {
  /** Måler de refene som HAR en levende rad. Refs uten rad står IKKE i svaret (da er EV-17 uendret for dem). Kaster = ikke målt (kallesiden sier det, aldri en fabrikkert alder). */
  measure(query: { readonly tenant_id: string; readonly subjects: readonly CredentialAgeSubject[]; readonly now: Date }): Promise<ReadonlyMap<string, MeasuredCredentialAge>>;
}

const isIso = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const isIntBetween = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/**
 * Formsjekk av det en kilde svarer (M2 «kjent ≠ ok»: en kilde som svarer feil form gir aldri en fabrikkert alder). Alle felt, lukkede lister og indre konsistens: `special` har ingen kalender (ingen frist, maks eller alder) og omvendt har en kalenderklasse alltid en maks-alder;
 * en frist mangler kun når baselinen ikke kan måles (`stale`).
 */
export function isMeasuredCredentialAge(value: unknown): value is MeasuredCredentialAge {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v["ref"] !== "string" || v["ref"].length < 1 || v["ref"].length > 120) return false;
  if (!(MEASURED_AGE_STATUSES as readonly unknown[]).includes(v["status"])) return false;
  if (!(MEASURED_AGE_PHASES as readonly unknown[]).includes(v["phase"])) return false;
  if (!(MEASURED_AGE_RISK_CLASSES as readonly unknown[]).includes(v["risk_class"])) return false;
  if (!(v["age_days"] === null || isIntBetween(v["age_days"], 0, 1_000_000))) return false;
  if (!(v["max_age_days"] === null || isIntBetween(v["max_age_days"], 1, 3650))) return false;
  if (!(v["deadline"] === null || isIso(v["deadline"]))) return false;
  if (!isIntBetween(v["soon_hours"], 1, 87_600)) return false;
  if (!isIntBetween(v["rows"], 1, 100_000)) return false;
  const special = v["risk_class"] === "special";
  if (special !== (v["status"] === "special")) return false;
  if (special) return v["max_age_days"] === null && v["deadline"] === null && v["age_days"] === null;
  if (v["max_age_days"] === null) return false;
  if (v["deadline"] === null && v["status"] !== "stale") return false;
  return true;
}

/**
 * Oversetter en måling til tilstanden `assessCredential` forstår. Uten måling (eller med en måling med feil form eller for en annen ref) er resultatet DET UENDREDE tilstandsobjektet og `soon_hours: null` (= standardvinduet, 24 t): ingen endring i EV-17s avgjørelse for refs uten rad.
 * Med måling: `rotation_required`/`rotating` og `overdue`/`stale` gir `expires_at` ett millisekund FØR `now` (utløpt); `due_soon` gir en frist som aldri ligger før `now` (så grensen alder = maks forblir `expiring_soon`, som i `rotationStatus`); `ok` gir selve fristen
 * (utenfor «snart»-vinduet); `special` har ingen kalender (`null`). En frist `state` allerede har, beholdes når den er KORTERE (den korteste vinner).
 */
export function applyMeasuredAge(state: CredentialState, age: MeasuredCredentialAge | undefined, now: Date): { state: CredentialState; soon_hours: number | null } {
  if (age === undefined || !isMeasuredCredentialAge(age) || age.ref !== state.ref) return { state, soon_hours: null };
  const nowMs = now.getTime();
  const expired = new Date(nowMs - 1).toISOString();
  let measured: string | null;
  if (age.phase !== "none") measured = expired;
  else if (age.status === "special") measured = null;
  else if (age.status === "overdue" || age.status === "stale" || age.deadline === null) measured = expired;
  else if (age.status === "due_soon") measured = new Date(Math.max(Date.parse(age.deadline), nowMs + 1)).toISOString();
  else measured = age.deadline;
  const own = state.expires_at;
  const expires = measured === null ? own : own === null ? measured : Date.parse(own) <= Date.parse(measured) ? own : measured;
  return { state: { ...state, expires_at: expires }, soon_hours: age.soon_hours };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// WP-MC6a (K7, CN5, HF3 §8.1 pkt. 7): TILKOBLINGSSTATUS per organisasjon fra SAMME register (additivt - `assessCredential` og `applyMeasuredAge` er uendret)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
/**
 * EV-17 vedlikeholder SAMME register som Connections Center bruker (`service_connections`, migrasjon 175): INGEN egen rotator og ingen rotasjonsutførelse bygges her. Der en tilkobling er REGISTRERT for organisasjonen finnes en målt tilstand: verifisering utløpt eller mislykket,
 * `degraded` (rotasjon/tilbakekalt ref, en måling) eller tilbakekalt uten erstatning. Denne delen er rene typer og funksjoner (ingen database, ingen verdi): kilden (`ConnectionStatusSource`) implementeres over registeret i `@jarvis/core`, og `applyConnectionStatus` oversetter en måling til
 * tilstanden `assessCredential` forstår (`revoked`, `last_refresh_ok`, `expires_at`). En tilkobling UTEN registrert rad (eller uten måling) får INGEN endring: `applyConnectionStatus` gir da det UENDREDE tilstandsobjektet (identitet; differensialet i testene), og teksten i EV-17-seksjonen er byte-lik før denne pakken.
 * Hva dette IKKE måler: leverandørens egen tilstand (kun registerets verifiserings- og statusfelt), tilkoblinger i andre organisasjoner enn kontekstens, og en bevisst suspendert tilkobling (eierens eget valg er ikke en feil).
 */
export const CONNECTION_STATE_MEASURES = ["revoked_without_replacement", "verification_expired", "verification_failed", "degraded"] as const;
export type ConnectionStateMeasure = (typeof CONNECTION_STATE_MEASURES)[number];

/** Hva kilden spør om: en tilkobling (`ref` = `CredentialState.ref`) og connector-id-en en registrert rad kan treffes på. Aldri en verdi. */
export interface CredentialConnectionSubject {
  readonly ref: string;
  readonly connector_id: string;
}

export interface MeasuredConnectionStatus {
  /** = `CredentialState.ref`. */
  readonly ref: string;
  readonly measure: ConnectionStateMeasure;
  /** Antall registrerte tilkoblinger (ikke avviklet) bak målingen. */
  readonly connections: number;
}

export interface ConnectionStatusSource {
  /** Måler de tilkoblingene som HAR registrerte rader og en måling. Tilkoblinger uten rad (eller uten måling) står IKKE i svaret (da er EV-17 uendret for dem). Kaster = ikke målt (kallesiden sier det, aldri en fabrikkert status). */
  measure(query: { readonly tenant_id: string; readonly subjects: readonly CredentialConnectionSubject[]; readonly now: Date }): Promise<ReadonlyMap<string, MeasuredConnectionStatus>>;
}

/** Formsjekk av det en kilde svarer (M2 «kjent ≠ ok»: en kilde som svarer feil form gir aldri en fabrikkert status). */
export function isMeasuredConnectionStatus(value: unknown): value is MeasuredConnectionStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v["ref"] !== "string" || v["ref"].length < 1 || v["ref"].length > 120) return false;
  if (!(CONNECTION_STATE_MEASURES as readonly unknown[]).includes(v["measure"])) return false;
  return typeof v["connections"] === "number" && Number.isInteger(v["connections"]) && v["connections"] >= 1 && v["connections"] <= 100_000;
}

/**
 * Oversetter en måling til tilstanden `assessCredential` forstår. Uten måling (eller med en måling med feil form eller for en annen ref) er resultatet DET UENDREDE tilstandsobjektet (samme referanse): ingen endring i EV-17s avgjørelse for tilkoblinger uten rad.
 * `revoked_without_replacement` -> `revoked`; `verification_expired` -> `expires_at` ett millisekund FØR `now` (utløpt; en kortere egen frist beholdes); `verification_failed` og `degraded` -> `last_refresh_ok: false` (en mislykket kontroll). En `revoked: true` som allerede finnes
 * beholdes (aldri svekket).
 */
export function applyConnectionStatus(state: CredentialState, status: MeasuredConnectionStatus | undefined, now: Date): CredentialState {
  if (status === undefined || !isMeasuredConnectionStatus(status) || status.ref !== state.ref) return state;
  switch (status.measure) {
    case "revoked_without_replacement": return { ...state, revoked: true };
    case "verification_expired": {
      const expired = new Date(now.getTime() - 1).toISOString();
      const own = state.expires_at;
      return { ...state, expires_at: own === null || Date.parse(own) > Date.parse(expired) ? expired : own };
    }
    case "verification_failed":
    case "degraded": return { ...state, last_refresh_ok: false };
  }
}
