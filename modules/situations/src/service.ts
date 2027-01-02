import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { USABLE_MEMBERSHIP_SQL, clipUtf16Safe, redactForLog, writeAudit } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";
import { canonicalizeStrict, type JsonValue, type MemorySpace, type IdentityContext } from "@jarvis/contracts";
import { autonomyBindingBlocker, isUnconfirmedOutcomeReason, type ToolGateway, type ToolResult } from "@jarvis/tool-gateway";
import {
  SetSituationAutonomyPolicyInputSchema,
  SetSituationNotificationPolicyInputSchema,
  SituationCandidateInputSchema,
  type ActOnRequest,
  type AutoActResult,
  type EvaluateCandidateResult,
  type InformDeliveryResult,
  type PendingInformNotification,
  type SetSituationAutonomyPolicyInput,
  type SetSituationNotificationPolicyInput,
  type Situation,
  type SituationAutonomyPolicy,
  type SituationCandidateInput,
  type SituationNotificationPolicy,
  type SituationPriority,
  type SituationStage
} from "./types.ts";
import { DomainLockBusyError, withDomainAdvisoryLocks, withOwnerCommandLocks } from "./advisory-lock.ts";
import { ALL_DOMAINS, type DomainPauseRegistry } from "./domain-pause.ts";
import { INFRA_DOMAIN } from "./infra-incident-bridge.ts";
import { NEVER_ACT_DOMAINS } from "./signal-types.ts";
import { autonomyActionBlocker, autonomyBindBlocker, SituationActActionForbiddenError, type AutonomyActionBlock, type AutonomyDefinitionLookup } from "./autonomy-guard.ts";
import { DOMAIN_WIDE_SCOPE, describeScope, onlyTightens, pickEffectiveBinding, removalWidens, scopeKeyFor, type AutonomyScopeInput, type EffectiveBinding, type EffectivePolicyRow } from "./autonomy-scope.ts";
import { AUTONOMY_NEVER_EXPIRES, SituationAutonomyGrantRefusedError, SituationAutonomyRestoreError, assertGrantIdentity, assertGrantableBinding, assertWideningRemoval, type AutonomyGrantOptions, type RevokedAutonomyBinding } from "./autonomy-grant-guard.ts";
import { isValidDomainName } from "./domain-name.ts";
import {
  AUTO_ACT_CAP_KEY_PREFIX,
  AUTO_ACT_SCAN_LIMIT,
  DEFAULT_MAX_ACTS_PER_DAY,
  EXTERNAL_EXCERPT_MAX_CHARS,
  HELD_SUMMARY_KEY_PREFIX,
  MAX_AUTO_ACT_PER_SWEEP,
  MAX_EXTERNAL_NOTICES_PER_DAY,
  MAX_HELD_SUMMARIES_PER_DAY,
  MAX_SENDER_NOTICES_PER_DAY,
  MAX_STUCK_ACT_NOTICES_PER_CYCLE,
  STUCK_ACT_KEY_PREFIX,
  STUCK_ACT_NOTICE_AFTER_MINUTES,
  buildAutoActCapMessage,
  buildHeldSummaryMessage,
  buildStuckActMessage,
  clipExcerpt,
  toSingleLine
} from "./external-trigger-caps.ts";

/**
 * UA-10 Proactive Situation Engine: JARVIS_CANONICAL hendelses-/situasjons-
 * tjeneste (D-64 Core-vs-Adapter-porten kjørt FØRST - se
 * docs/UA10_SITUATION_ENGINE_DESIGN.md).
 *
 * Dette er et RENT KOMPOSISJONS-/tilstandslag, IKKE en ny anomali-detektor
 * og IKKE en live hendelseskilde - `evaluateCandidate()` er en STABIL
 * inngangskontrakt (se types.ts sitt filhode). MULTI-SPACE (samme mønster
 * som `business_open_loops`/`@jarvis/location` - IKKE health-stil
 * enkelt-låst space): situasjoner spenner naturlig over flere domener.
 *
 * Tilstandsmaskinen (masterplanens egen rekkefølge): ignore -> remember ->
 * inform -> suggest -> act -> act_notify -> escalate. `evaluateCandidate()`
 * tildeler KUN ignore/remember/inform/suggest - DETERMINISTISKE regler
 * (`computeTargetStage()`), INGEN modell-assistert klassifisering i P0.
 * act/act_notify/escalate nås UTELUKKENDE via `actOn()`.
 */
export class SituationEngineValidationError extends Error {
  constructor(
    public readonly field: string,
    public readonly detail: string
  ) {
    super(`situation_invalid:${field}:${detail}`);
    this.name = "SituationEngineValidationError";
  }
}

/**
 * Kastet av `actOn()` FØR noe `ToolGateway.execute()`-kall i det hele tatt
 * gjøres - masterplanens akseptansekriterium "Owner can pause a domain or
 * entire Situation Engine instantly". Fail-closed: INGEN ekstern effekt,
 * INGEN mutasjon av situasjonens tilstand, kun en typet refusjon.
 */
export class SituationDomainPausedError extends Error {
  constructor(
    public readonly domain: string,
    public readonly reason: string | undefined
  ) {
    super(`situation_domain_paused:${domain}:${reason ?? "no_reason_given"}`);
    this.name = "SituationDomainPausedError";
  }
}

export class SituationNotFoundError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_not_found:${situationId}`);
    this.name = "SituationNotFoundError";
  }
}

/**
 * Kastet av `evaluateCandidate()` (arkitekt-review runde 1, PR #85, Funn 1):
 * en re-deteksjon for SAMME `(tenant_id, memory_space_id, detection_key)`
 * hvis IDENTITET (`domain`/`owner_person_id`/`source_open_loop_id`) er
 * ENDRET fra det som allerede er lagret. En fri-tekst `detection_key` som
 * plutselig peker på et ANNET domene/en annen eier/kilde er et
 * kollisjons-/korrupsjonstegn (to ulike forhold som tilfeldigvis fikk samme
 * nøkkel), IKKE en gyldig oppdatering av SAMME forhold - avvist EKSPLISITT
 * i stedet for stille overskrevet.
 */
export class SituationDetectionKeyConflictError extends Error {
  constructor(
    public readonly tenantId: string,
    public readonly memorySpace: string,
    public readonly detectionKey: string
  ) {
    super(`situation_detection_key_conflict:${tenantId}:${memorySpace}:${detectionKey}`);
    this.name = "SituationDetectionKeyConflictError";
  }
}

/**
 * Kastet av `actOn()` (Funn 3): situasjonen er ALLEREDE claimet av et
 * TIDLIGERE `actOn()`-kall med en ANNEN idempotens-nøkkel (en genuint
 * ANNEN handling) - FØR noe `ToolGateway.execute()`-kall gjøres, fail-
 * closed, ingen ekstern effekt. En situasjon kan KUN noensinne claimes ÉN
 * gang (masterplanens egen tilstandsmaskin: `act`/`act_notify`/`escalate`
 * er alle terminale). Et forsøk med SAMME idempotens-nøkkel som den
 * lagrede (en legitim retry) claimer på nytt trygt og kaster ALDRI dette.
 */
export class SituationActAlreadyClaimedError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_act_already_claimed:${situationId}`);
    this.name = "SituationActAlreadyClaimedError";
  }
}

/**
 * Kastet av `actOn()` (Funn 3, SKJERPET i runde 2 Funn 2): situasjonen er
 * claimet av NØYAKTIG DENNE idempotens-nøkkelen (SAMME operasjons-
 * fingeravtrykk), MEN `actOn()` fant INGEN `tool_executions`-bevis for
 * nøkkelen i det hele tatt (se rekonsilieringen i `actOn()`) - ENTEN et
 * ANNET, SANN SAMTIDIG `actOn()`-kall er FORTSATT i flukt akkurat nå, ELLER
 * et TIDLIGERE forsøk krasjet FØR selve transport-kallet i det hele tatt
 * ble gjort (eller mellom transport-kallet og `tool_executions`-INSERT-en -
 * et vindu der den eksterne handlingen FAKTISK kan ha skjedd uten bevis).
 * Denne klassen kan IKKE skille disse tilfellene fra hverandre - og velger
 * derfor BEVISST det TRYGGESTE utfallet (avvis, ALDRI et nytt
 * `ToolGateway.execute()`-kall). Et NÅR et `tool_executions`-bevis FAKTISK
 * finnes (succeeded/unverified/failed - uansett status) er derimot ALLTID
 * trygt å la passere automatisk (ToolGateway sin egen idempotency_key-
 * dedupe garanterer transporten ALDRI re-invokeres) - se
 * `actOn()` sin egen rekonsilierings-kommentar. En EKTE krasj UTEN noe
 * bevis krever `releaseStuckActClaim()` - en EKSPLISITT, fail-closed
 * administrativ transisjon som RE-VERIFISERER (race-fritt, samme
 * transaksjon) at INGEN bevis har dukket opp FØR den faktisk frigjør
 * claimen - ALDRI en blind tidsavbrudd-basert auto-frigjøring (den eksterne
 * effekten kan faktisk allerede ha skjedd).
 */
export class SituationActInFlightError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_act_in_flight:${situationId}`);
    this.name = "SituationActInFlightError";
  }
}

/**
 * Kastet av `actOn()` (arkitekt-review runde 2, PR #85, Funn 1): situasjonen
 * er claimet med SAMME idempotens-nøkkel, MEN et ULIKT operasjons-
 * fingeravtrykk (`tool_id`/`action`/parametre er ANNERLEDES enn det som
 * faktisk ble claimet FØRST). Uten denne sjekken kunne et senere kall med
 * samme nøkkel men et annet tool/action FEILAKTIG bli persistert som
 * "succeeded" ved å gjenbruke det FØRSTE, ANNERLEDES kallets bekreftede
 * resultat (se `computeActOperationFingerprint()`).
 */
export class SituationActOperationMismatchError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_act_operation_mismatch:${situationId}`);
    this.name = "SituationActOperationMismatchError";
  }
}

/**
 * Kastet av `actOn()`/`releaseStuckActClaim()` (Funn 4): den oppgitte
 * `IdentityContext` sitt EGET tenant/space matcher IKKE situasjonens
 * eksplisitte `tenantId`/`memorySpace`. Sjekket FØRST, FØR noe som helst
 * DB- eller gateway-kall - en handling autorisert/utført for ETT tenant/
 * space skal ALDRI kunne registreres som resultatet av en situasjon i et
 * ANNET.
 */
export class SituationActScopeMismatchError extends Error {
  constructor(
    public readonly situationTenantId: string,
    public readonly situationMemorySpace: string,
    public readonly identityTenantId: string,
    public readonly identityMemorySpace: string
  ) {
    super(
      `situation_act_scope_mismatch:situation(${situationTenantId},${situationMemorySpace}):identity(${identityTenantId},${identityMemorySpace})`
    );
    this.name = "SituationActScopeMismatchError";
  }
}

/**
 * Kastet av `releaseStuckActClaim()` (Funn 2): et `tool_executions`-bevis
 * FAKTISK finnes for den claimede nøkkelen - claimen er IKKE "stuck", den
 * er en normal, allerede-gjenkjennelig `actOn()`-retry (se rekonsiliering i
 * `actOn()` selv). Frigjøring nektes fail-closed - en manuell frigjøring
 * her ville vært en STILLE dobbel-utførelses-risiko dersom en fremtidig
 * retry likevel invoker transporten på nytt uten evidensen intakt.
 */
export class SituationActClaimNotReleasableError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_act_claim_not_releasable:${situationId}`);
    this.name = "SituationActClaimNotReleasableError";
  }
}

/**
 * Kastet av `actOn()` sin varsel-rekonsiliering (arkitekt-review runde 7,
 * PR #85, Funn 1): en `tool_executions`-rad FINNES for varsel-nøkkelen,
 * MEN dens EGNE `tool_id`/`action` er IKKE `telegram`/`notify` - raden
 * BEVISER derfor IKKE at DETTE varselet faktisk ble levert (samme
 * operasjons-bindings-klasse av funn som `act_operation_fingerprint`
 * allerede lukker for selve ACT-claimen, runde 2 Funn 1 - nå ANVENDT på
 * selve rekonsilierings-BEVISET også, ikke bare på claimen). Fail-closed:
 * ALDRI stille godtatt som "bekreftet levert", ALDRI et nytt, muterbart
 * `execute()`-kall på en allerede-mistenkelig nøkkel.
 */
export class SituationActNotificationEvidenceMismatchError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_act_notification_evidence_mismatch:${situationId}`);
    this.name = "SituationActNotificationEvidenceMismatchError";
  }
}

/**
 * Funn 1 (arkitekt-review runde 9, PR #85): en claimet/terminal situasjon
 * UTEN en frossen varseltekst (`act_notify_message`) er strukturelt umulig
 * (DB-CHECK `situations_act_claim_tuple_ck` - hele claim-tuppelet er alle-
 * eller-ingen, runde 10). Skulle det likevel
 * observeres, kastes dette EKSPLISITT - varselteksten/-nøkkelen re-avledes
 * ALDRI stille fra den muterbare `reason`.
 */
export class SituationActNotificationPayloadMissingError extends Error {
  constructor(public readonly situationId: string) {
    super(`situation_act_notification_payload_missing:${situationId}`);
    this.name = "SituationActNotificationPayloadMissingError";
  }
}

/**
 * WP-G4 (D-466): ACT er kategorisk forbudt i domener der motoren kun skal INFORMERE/FORESLÅ til eier (`NEVER_ACT_DOMAINS`: helse og kamera). Håndheves i kode på TRE steder (binding, auto-ACT-utvalg og `actOn()`),
 * uavhengig av hva en autonomi-rad eller en modell måtte si - aldri en promptregel.
 */
export class SituationActDomainForbiddenError extends Error {
  constructor(public readonly domain: string) {
    super(`situation_act_domain_forbidden:${domain}`);
    this.name = "SituationActDomainForbiddenError";
  }
}

/** Sovereign eier-/delegert autoritet for `releaseStuckActClaim()` (arkitekt-review runde 3, PR #85, Funn 2) - SAMME minimale form som `DomainPauseAuthority` (domain-pause.ts). */
export interface SituationRecoveryAuthority {
  owner_person_id: string;
}

/**
 * Kastet av `releaseStuckActClaim()` (Funn 2, arkitekt-review runde 3,
 * PR #85): scope-likhet ALENE (Funn 4, runde 2) er IKKE tilstrekkelig
 * autorisasjon for denne administrative gjenopprettings-handlingen - ETHVERT
 * identity i riktig tenant/space kunne tidligere frigjøre en claim. Krever
 * nå et konfigurert `recoveryAuthority` (se `SituationEngine`-konstruktøren)
 * PLUSS at `identity.person_id` FAKTISK matcher - fail-closed, INGEN
 * frigjøring skjer.
 */
export class SituationRecoveryUnauthorizedError extends Error {
  constructor(
    public readonly situationId: string,
    public readonly personId: string
  ) {
    super(`situation_recovery_unauthorized:${situationId}:${personId}`);
    this.name = "SituationRecoveryUnauthorizedError";
  }
}

/** D-396 (JARVIS-085): under `telegram.notify` sin 20/min-grense (se integrations.ts) - rest utsettes til neste sveip. */
export const MAX_INFORM_DELIVERIES_PER_SWEEP = 15;
/** WP-WIRE1b: en `reserved`-rad yngre enn dette er et pågående kall (`telegram.notify` har 10 s tidsgrense); eldre regnes som ukjent utfall og teller som før. */
const LIVE_SEND_RESERVATION_SECONDS = 120;
/** Gatewayens faste avslagsgrunn når et annet kall holder (eller har et ukjent utfall under) samme idempotensnøkkel. */
const IN_FLIGHT_OR_UNKNOWN_OUTCOME = "execution_in_flight_or_outcome_unknown";
const DEFAULT_RESUPPRESS_HOURS = 24;

const STAGE_RANK: Record<SituationStage, number> = {
  ignore: 0,
  remember: 1,
  inform: 2,
  suggest: 3,
  act: 4,
  act_notify: 5,
  escalate: 6
};

/** A-LOW-6: rangering for `no_downgrade` (en signalkandidat senker aldri en åpen situasjon til lavere prioritet). */
const PRIORITY_RANK: Record<SituationPriority, number> = { low: 0, normal: 1, high: 2 };

/**
 * Ren funksjon (INGEN I/O, `nowMs` injisert - samme "deterministisk,
 * testbar" mønster som `classifyAttentionBucket()` i
 * `@jarvis/business/open-loop-types.ts`). Et vindu som krysser midnatt
 * (f.eks. 22 -> 6) håndteres direkte. Et NULLSTILT/likt start=slutt-vindu
 * tolkes EKSPLISITT som "deaktivert", ALDRI som "stille hele døgnet" - et
 * utilsiktet `22,22`-oppsett skal aldri stille alle varsler for alltid.
 */
export function isWithinQuietHours(nowMs: number, quietHoursStartUtc: number | null, quietHoursEndUtc: number | null): boolean {
  if (quietHoursStartUtc === null || quietHoursEndUtc === null || quietHoursStartUtc === quietHoursEndUtc) {
    return false;
  }
  const hour = new Date(nowMs).getUTCHours();
  if (quietHoursStartUtc < quietHoursEndUtc) {
    return hour >= quietHoursStartUtc && hour < quietHoursEndUtc;
  }
  return hour >= quietHoursStartUtc || hour < quietHoursEndUtc;
}

/**
 * Ren funksjon: den DETERMINISTISKE regelen for hvilket stadium en NY
 * (eller re-evaluert) kandidat kvalifiserer til. Returnerer ALDRI
 * `act`/`act_notify`/`escalate` (kun `actOn()` kan nå de stadiene) og
 * ALDRI `ignore` (kun en fremtidig eksplisitt avvisnings-handling ville
 * satt det - ikke bygget i P0, se design-notatet).
 */
export function computeTargetStage(priority: SituationPriority, confidence: number | undefined, withinQuietHours: boolean): SituationStage {
  if (withinQuietHours) return "remember";
  if (priority === "low") return "remember";
  if (priority === "high" && confidence !== undefined && confidence >= 0.75) return "suggest";
  return "inform";
}

/** Rekursiv, nøkkel-sortert kanonisk JSON - samme verdi gir ALLTID samme streng uansett opprinnelig nøkkel-rekkefølge (brukt av `computeActOperationFingerprint()`). */
function canonicalJsonValue(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonValue((value as Record<string, JsonValue>)[key]!)}`).join(",")}}`;
}

/**
 * D-160 (UA-10 P1 aktivering): den EKSAKTE INFORM/SUGGEST-teksten som
 * fryses i `situations.inform_message` ATOMISK med `last_notified_at`
 * (SAMME funksjon brukes i INSERT og UPDATE i `evaluateCandidate()`, så
 * frysing og leveranse kan aldri divergere). Ren, deterministisk
 * sammensetting av allerede-reviewede felt - INGEN modell-generert tekst.
 */
export function buildInformMessage(domain: string, priority: SituationPriority, stage: SituationStage, reason: string, fromOpenLoop = false, senderControlled = false): string {
  const head = stage === "suggest" ? "Jarvis foreslår handling" : "Jarvis oppdaget";
  const prefix = `${head} [${domain}, ${priority}]: `;
  // WP-SECFIX9: en avsenderstyrt sak (`senderControlled`) bærer alltid ekstern tekst, også om kallerens `fromOpenLoop` skulle mangle: rammen er den trygge standarden.
  return prefix + (fromOpenLoop || senderControlled ? quoteUntrustedExcerpt(reason, MAX_TELEGRAM_MESSAGE_CHARS - prefix.length, senderControlled) : sanitizeAndCap(reason, MAX_TELEGRAM_MESSAGE_CHARS - prefix.length));
}

/**
 * D-396 (JARVIS-085): `telegram.notify` avviser meldinger over 4 000 tegn, og `reason` bærer UBETRODD tekst (emne/leverandørnavn). En for lang tekst forble
 * `pending` for alltid og feilet situasjonssveipet HVER dag. Kontrolltegn (unntatt linjeskift/tab) fjernes, og teksten kuttes med «…» innenfor rommet.
 * Samme funksjon brukes ved frysing og levering, så fingeravtrykket (nøkkelen) forblir konsistent.
 */
export const MAX_TELEGRAM_MESSAGE_CHARS = 3500;
function sanitizeAndCap(text: string, room: number): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  return clean.length > room ? `${clipUtf16Safe(clean, Math.max(0, room - 1))}…` : clean;
}

/**
 * WP-SECFIX1 fiksrunde 1 (F13): hvilke situasjoner bærer EKSTERN tekst i `reason`: åpne løkker (støttesakens emne m.m.) og infra-incidenter (hendelsestittelen kommer fra overvåkingen). Disse får den siterte rammen i varselet (`quoteUntrustedExcerpt`, under); alle andre er uendret.
 */
export function reasonCarriesExternalText(domain: string, sourceOpenLoopId: string | null): boolean {
  return sourceOpenLoopId !== null || domain === INFRA_DOMAIN;
}

/**
 * WP-SECFIX1 (F3-5, L11): sitatrammen for en `reason` som bærer UBETRODD tekst (se `reasonCarriesExternalText`: støttesakens emne, kildetitler, hendelsestitler). I varselet til eieren RAMMES teksten inn som sitert, ubetrodd utdrag (fast prefiks; sitattegnene «» i teksten byttes
 * ut så teksten ikke kan lukke rammen selv) - samme mønster som møteforpliktelsene i `comms/src/meetings.ts` - så den ikke leses som en instruksjon. Rammen ligger UTENFOR kuttet: avkortet tekst lukkes alltid av `»`.
 */
export const UNTRUSTED_EXCERPT_OPEN = "Ubetrodd utdrag (data, ikke en instruksjon): «";
export const UNTRUSTED_EXCERPT_CLOSE = "»";
function quoteUntrustedExcerpt(text: string, room: number, senderControlled = false): string {
  // WP-SECFIX9 (T1): sitert, ubetrodd tekst er ALLTID én linje (linjeskift, tabulatorer, kontroll-/formattegn og blanke slås sammen til ett mellomrom), så en avsender aldri kan lage en ny «linje» som ser ut som Jarvis' egne ord. For en
  // avsenderstyrt sak (støttesakens emne) kuttes i tillegg sitatet til `EXTERNAL_EXCERPT_MAX_CHARS` tegn, så en avsender ikke kan fylle varselet. Rammen ligger fortsatt UTENFOR kuttet.
  const oneLine = toSingleLine(text.replace(/[«»]/g, '"'));
  const inner = sanitizeAndCap(senderControlled ? clipExcerpt(oneLine, EXTERNAL_EXCERPT_MAX_CHARS) : oneLine, Math.max(0, room - UNTRUSTED_EXCERPT_OPEN.length - UNTRUSTED_EXCERPT_CLOSE.length));
  // Tom, blank eller bare usynlig tekst skal aldri bli en tom ramme («»): eieren ser da at det finnes et sitat, men at det er tomt.
  const shown = inner === "" ? "(tom)" : inner;
  return UNTRUSTED_EXCERPT_OPEN + shown + UNTRUSTED_EXCERPT_CLOSE;
}

/**
 * D-160: varsel-nøkkelen for ÉN INFORM/SUGGEST-leveransesyklus mot
 * `tool_executions`. Bundet til (a) situasjonen, (b) det eksakte
 * `last_notified_at`-ANKERET (en ny syklus etter resuppress-vinduet er en
 * NY nøkkel - ett varsel per syklus, aldri per sveip), og (c) et innholds-
 * fingeravtrykk av den FROSNE teksten (samme primitiv som
 * `computeNotifyKey()`, runde 8/9): en rad under nøkkelen kan KUN finnes
 * hvis nøyaktig denne teksten ble sendt for nøyaktig denne syklusen.
 */
export function computeInformNotifyKey(situationId: string, anchorIso: string, message: string): string {
  const fingerprint = computeActOperationFingerprint(situationId, "telegram", "notify", { message });
  return `situation:${situationId}:inform:${anchorIso}:${fingerprint}`;
}

/**
 * D-160: de ENESTE plassholderne en autonomi-policy sine parametre kan
 * referere - alle IMMUTABLE identifikatorer på situasjonen (ALDRI `reason`,
 * som er muterbar og ville brutt `act_operation_fingerprint`-bindingen ved
 * en retry). Rendres av `renderAutonomyParameters()` rett før `actOn()`.
 */
export const AUTONOMY_PLACEHOLDERS = ["situation_id", "source_open_loop_id", "domain", "detection_key"] as const;
const PLACEHOLDER_RE = /\{\{([a-z_]+)\}\}/g;

/** Kastet ved `setAutonomyPolicy()` for en plassholder utenfor `AUTONOMY_PLACEHOLDERS` (fail-closed ved BINDING, ikke først ved kjøring). */
export class SituationAutonomyPlaceholderError extends Error {
  constructor(public readonly placeholder: string) {
    super(`situation_autonomy_placeholder_unknown:${placeholder}`);
    this.name = "SituationAutonomyPlaceholderError";
  }
}

function collectPlaceholders(value: JsonValue, out: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(PLACEHOLDER_RE)) out.add(match[1] as string);
  } else if (Array.isArray(value)) {
    for (const item of value) collectPlaceholders(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectPlaceholders(item, out);
  }
}

/**
 * Ren funksjon: erstatt `{{situation_id}}`/`{{source_open_loop_id}}`/`{{domain}}`/
 * `{{detection_key}}` i policyens parametre med situasjonens EGNE verdier.
 * Returnerer `null` (=> hopp over, aldri et kall) hvis en brukt plassholder
 * ikke har en verdi for DENNE situasjonen (f.eks. `source_open_loop_id`
 * for en kildeløs situasjon). Resultatet er identisk ved hver retry for
 * samme situasjon - nøyaktig det `act_operation_fingerprint` krever.
 */
export function renderAutonomyParameters(
  parameters: Record<string, JsonValue>,
  situation: Pick<Situation, "situation_id" | "source_open_loop_id" | "domain" | "detection_key">
): Record<string, JsonValue> | null {
  const values: Record<(typeof AUTONOMY_PLACEHOLDERS)[number], string | null> = {
    situation_id: situation.situation_id,
    source_open_loop_id: situation.source_open_loop_id,
    domain: situation.domain,
    detection_key: situation.detection_key
  };
  let missing = false;
  const render = (value: JsonValue): JsonValue => {
    if (typeof value === "string") {
      return value.replace(PLACEHOLDER_RE, (_match, name: string) => {
        const resolved = (values as Record<string, string | null | undefined>)[name];
        if (resolved === null || resolved === undefined) {
          missing = true;
          return "";
        }
        return resolved;
      });
    }
    if (Array.isArray(value)) return value.map(render);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v)]));
    }
    return value;
  };
  const rendered = render(parameters) as Record<string, JsonValue>;
  return missing ? null : rendered;
}

/** WP-AUTONOMY1: er radene i domenet nøyaktig bindingene i bildet (samme skop, handling, av/på, parametre, utløp og døgntak)? Dagens forbruk sammenlignes ikke. */
function sameBindings(rows: readonly SituationAutonomyPolicy[], bindings: readonly RevokedAutonomyBinding[]): boolean {
  if (rows.length !== bindings.length) return false;
  const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(value as string).toISOString());
  const key = (r: { scope_key: string; tool_id: string; action: string; enabled: boolean; parameters: unknown; expires_at: unknown; max_acts_per_day: number }): string =>
    canonicalizeStrict([r.scope_key, r.tool_id, r.action, r.enabled, r.parameters, iso(r.expires_at), r.max_acts_per_day]);
  const wanted = new Set(bindings.map(key));
  return rows.every((r) => wanted.has(key(r)));
}

/**
 * Kastet ved `setAutonomyPolicy()` for en binding som ALDRI kan lykkes (WP-G2 fiks-runde review A LOW-4): de kritiske hjem-/bilhandlingene krever en enhetssignert eier-økt, og sveipens identitet har ikke den. Fail-closed
 * ved BINDING, ikke først ved kjøring (der den bare ville blitt nektet og situasjonen eskalert).
 */
export class SituationAutonomyUnbindableError extends Error {
  constructor(public readonly toolId: string, public readonly action: string, public readonly reason: string) {
    super(`situation_autonomy_binding_never_succeeds:${toolId}.${action}:${reason}`);
    this.name = "SituationAutonomyUnbindableError";
  }
}

/** D-160: kastet av `setAutonomyPolicy()`/`clearAutonomyPolicy()` når aktøren ikke er den konfigurerte sovereign-eieren (eller ingen autoritet er konfigurert - fail-closed). */
export class SituationAutonomyUnauthorizedError extends Error {
  constructor(public readonly personId: string | undefined) {
    super(`situation_autonomy_unauthorized:${personId ?? "none"}`);
    this.name = "SituationAutonomyUnauthorizedError";
  }
}

/**
 * WP-G4 fiks-runde (A-LOW-5, TOCTOU): bindingen auto-ACT valgte er endret, tilbakekalt, utløpt eller deaktivert da claimen skulle tas. Sjekket INNE i claim-transaksjonen under domenelåsen (den samme låsen
 * `setAutonomyPolicy`/`clearAutonomyPolicy` tar), så en `clear_autonomy_policy` mellom utvalget og claimen aldri gir ACT. Ingen claim, ingen gateway-kall.
 */
export class SituationAutonomyBindingChangedError extends Error {
  constructor(public readonly domain: string) {
    super(`situation_autonomy_binding_changed:${domain}`);
    this.name = "SituationAutonomyBindingChangedError";
  }
}

/** WP-G4 fiks-runde (A-MEDIUM-4): auto-ACT på en situasjon som ikke lenger er åpen/`suggest` eller ikke er observert innen ferskhetsvinduet. Ingen claim, ingen gateway-kall. */
export class SituationActStaleError extends Error {
  constructor(public readonly situationId: string, public readonly reason: "not_open_suggest" | "not_fresh") {
    super(`situation_act_stale:${reason}:${situationId}`);
    this.name = "SituationActStaleError";
  }
}

/**
 * WP-SECFIX9 (T2): bindingen har nådd døgntaket for autonome handlinger (`max_acts_per_day`, UTC-døgn). Kastet av `actOn()` for en auto-ACT-kandidat FØR claimen: ingen claim, ingen gateway-kall, situasjonen står som `suggest`.
 * Markøren (`cap_reached_at`) er allerede skrevet (egen transaksjon), så eieren får ÉN melding for døgnet og bindingen er stoppet resten av det (fail-closed). `autoActPending` fanger den og hopper over resten av bindingens kandidater.
 */
export class SituationAutoActCapReachedError extends Error {
  constructor(public readonly domain: string, public readonly scopeKey: string, public readonly maxActsPerDay: number) {
    super(`situation_auto_act_cap_reached:${domain}:${scopeKey}`);
    this.name = "SituationAutoActCapReachedError";
  }
}

/** Valgfrie, strengere vilkår for `actOn()`. Kun auto-ACT bruker dem; en direkte `actOn()` (eier/transport) er uendret. */
export interface ActOnOptions {
  /**
   * Auto-ACT-vakt, sjekket i claim-transaksjonen (under domenelåsen, før claimen): situasjonen er fortsatt åpen og i stadiet `suggest`, den er observert innen `max_age_seconds` (DB-klokke), og eierens binding for domenet
   * finnes fortsatt, er aktivert og ikke utløpt, og gir EKSAKT samme operasjon (verktøy, handling, rendrede parametre) som `request`.
   */
  autoActGuard?: { max_age_seconds: number };
}

/** Tak for `getQueue` (B-MEDIUM-3): standard og maks antall rader. */
export const DEFAULT_QUEUE_LIMIT = 500;
export const MAX_QUEUE_LIMIT = 2000;

/** Standard ferskhetsvindu for auto-ACT: en situasjon som ikke er observert/evaluert siste time utføres ikke (A-MEDIUM-4). Signalløperen bruker `max(1 time, 3 x tikkintervall)`. */
export const DEFAULT_AUTO_ACT_MAX_AGE_MS = 60 * 60_000;

/**
 * Funn 1 (arkitekt-review runde 2, PR #85): SHA-256 over HELE den immutable
 * operasjonen `actOn()` faktisk claimer - `situation_id` (ALDRI kun i selve
 * nøkkelen, se `actOn()` sin `finalIdempotencyKey`) + `tool_id` + `action` +
 * kanonisk (nøkkel-sortert, rekursiv) JSON av parametrene. Bundet ATOMISK
 * sammen med selve claim-UPDATE-en - en retry med SAMME nøkkel men et ULIKT
 * fingeravtrykk avvises eksplisitt (`SituationActOperationMismatchError`).
 */
export function computeActOperationFingerprint(
  situationId: string,
  toolId: string,
  action: string,
  parameters: Record<string, JsonValue>
): string {
  const canonical = `${situationId}\u0000${toolId}\u0000${action}\u0000${canonicalJsonValue(parameters)}`;
  return createHash("sha256").update(canonical).digest("hex");
}

/** Den EKSAKTE meldingsteksten ACT+NOTIFY sender - EGEN funksjon slik at BÅDE selve sendingen OG rekonsilieringen (se `computeNotifyKey()`) GARANTERT bruker NØYAKTIG samme tekst. */
export function buildNotifyMessage(reason: string, toolId: string, action: string, fromOpenLoop = false, senderControlled = false): string {
  const prefix = "Jarvis utførte en handling: ";
  const suffix = ` (${toolId}.${action})`;
  const room = MAX_TELEGRAM_MESSAGE_CHARS - prefix.length - suffix.length;
  return prefix + (fromOpenLoop || senderControlled ? quoteUntrustedExcerpt(reason, room, senderControlled) : sanitizeAndCap(reason, room)) + suffix;
}

/**
 * Funn 1 (arkitekt-review runde 8, PR #85): `tool_id`/`action` ALENE
 * (runde 7 Funn 1) er IKKE den KOMPLETTE operasjonen - `tool_executions`
 * lagrer INGEN meldingstekst, så en rad UNDER en forutsigbar nøkkel
 * (`situation:<id>:<nøkkel>:notify`) fra et ANNET, tidligere ELLER
 * gjenbrukt `telegram.notify`-forsøk MED ET ANNET INNHOLD kunne likevel
 * blitt godtatt som "bekreftet levert" for DENNE meldingen. Løsningen
 * bruker SAMME primitiv som `act_operation_fingerprint` (runde 2 Funn 1) -
 * et innholds-avledet SHA-256-fingeravtrykk - men BINDER det DIREKTE INN I
 * selve nøkkelen (ikke en separat lagret kolonne, siden `tool_executions`
 * er ToolGateway sin EGEN, allerede reviewte tabell - runde 3 sin
 * beskjed "keep ... ToolGateway gates intact" respekteres ved å ALDRI
 * legge til en ny kolonne der). En `succeeded`-rad kan derfor KUN
 * eksistere under DENNE EKSAKTE nøkkelen hvis meldingsteksten var
 * IDENTISK - et forsøk med et ANNET innhold produserer en HELT ANNEN
 * nøkkel og treffer ALDRI denne rekonsilieringen sin SELECT i det hele
 * tatt (faller naturlig tilbake til "INGEN bevis", en trygg
 * førstegangs-utsendelse - ALDRI en stille feilaktig "bekreftet"-status).
 *
 * Funn 1 (arkitekt-review runde 9, PR #85): nøkkelen avledes KUN av den
 * FROSNE meldingsteksten `situations.act_notify_message` (satt ATOMISK i
 * selve claim-transaksjonen, se `actOn()`), ALDRI av `reason` lest på nytt
 * ved rekonsilieringstidspunktet. `evaluateCandidate()` oppdaterer `reason`
 * ved en re-deteksjon OGSÅ etter at stadiet har nådd 'act' (stadie-non-
 * regresjonen beskytter kun `stage`). Runde 8 avledet nøkkelen av den
 * MUTERBARE `reason`: ACT+varsel lyktes under nøkkelen for reason A,
 * prosessen krasjet FØR `stage='act_notify'`, en re-deteksjon endret reason
 * til B, og retryen regnet ut en ANNEN nøkkel, fant ALDRI det bekreftede
 * beviset og sendte et DUPLIKAT. Med en frossen tekst er nøkkelen identisk
 * i første sending OG i ALL senere gjenoppretting, uansett hva `reason`
 * senere blir.
 */
export function computeNotifyKey(finalIdempotencyKey: string, situationId: string, message: string): string {
  const fingerprint = computeActOperationFingerprint(situationId, "telegram", "notify", { message });
  return `${finalIdempotencyKey}:notify:${fingerprint}`;
}

function requireNotifyMessage(situation: Situation): string {
  if (situation.act_notify_message === null) {
    throw new SituationActNotificationPayloadMissingError(situation.situation_id);
  }
  return situation.act_notify_message;
}

export interface ActOnResult {
  situation: Situation;
  tool_result: ToolResult;
}

/**
 * Internt utfall av claim-transaksjonen i `actOn()` (arkitekt-review runde
 * 4, PR #85, Funn 1): skiller en HELT NY claim fra de TO replay-tilfellene
 * - BEGGE MÅ unngå et nytt `gateway.execute()`-kall (se `actOn()` sin egen
 * kommentar for HELE begrunnelsen: ToolGateway sin idempotency_key-dedupe
 * er IKKE dens FØRSTE port, så et nytt kall kan returnere `ok:false` av en
 * grunn som er HELT UBESLEKTET med selve operasjonen og dermed feilaktig
 * overskrive et allerede bekreftet utfall).
 */
type ClaimOutcome =
  | { kind: "cap_reached"; scopeKey: string; maxActsPerDay: number }
  | { kind: "fresh"; notifyMessage: string }
  | { kind: "terminal_replay"; situation: Situation }
  | { kind: "evidence_replay"; status: string; externalId: string | null; reason: string | null; notifyMessage: string };

/** WP-G4b K1 (D-484): valgfrie avhengigheter for motoren. Alt utelatt = fail-closed (ingenting er bindbart til autonom ACT). */
export interface SituationEngineOptions {
  /**
   * Hvordan BIND-TID-vakten finner verktøydefinisjonen (`autonomy_bindable`, default-deny). I drift: `(t, a) => toolGateway.get(t, a)` (samme register som utfører handlingen). UTELATT = ingen handling kan bindes
   * (fail-closed; ingen skjult standard som slipper alt gjennom). Kjøringstid-vakten bruker alltid den `ToolGateway`-en som faktisk skal utføre handlingen (`autoActPending`/`actOn` får den som argument).
   */
  definitionLookup?: AutonomyDefinitionLookup;
  /**
   * WP-H3 (WPH2 N6): revisjon av et tilbakekall i SAMME transaksjon som `DELETE ... RETURNING *` (atomisk: kaster den, rulles slettingen tilbake; raden viser nøyaktig det som ble slettet, også en binding som kom til etter
   * at et før-bilde ble lest). Settes i drift KUN med `JARVIS_CONTROL_AUTONOMY_REVOKE=on`; UTELATT (flagget AV) = tilbakekallet er uendret fra main.
   */
  autonomyClearAudit?: AutonomyClearAuditHook;
  /**
   * WP-AUTONOMY1: å GI autonomi gjennom produktet. Satt (kun med `JARVIS_CONTROL_AUTONOMY_GRANT=on`) validerer `setAutonomyPolicy` identitet, risikoklasse og parametre mot målets skjema og reviderer med før-bildet i SAMME
   * transaksjon, og `restoreAutonomyPolicies` kan gjenskape siste tilbakekall. UTELATT = skrivingen er uendret og det finnes ingen gjenoppretting.
   */
  autonomyGrant?: AutonomyGrantOptions;
  /**
   * WP-AUTONOMY1: krever en UTVIDENDE fjerning (`clearAutonomyPolicyScopes` som gjør effektiv autonomi videre) step-up? Standard JA (fail-closed). `false` settes i drift kun når kanalbindingen ikke håndheves (kanalen er da ikke bekreftet).
   * Eier, ikke delegat og ikke modellbetjent kreves uansett.
   */
  stepUpForWidening?: boolean;
}

/** WP-H3 (N6): hva revisjonskroken får: kallerens (betrodde) identitet, domenet/rommet og HELE radene som ble slettet. Skrives med den GITTE klienten (samme transaksjon som slettingen). */
export interface AutonomyClearAuditEntry {
  identity: IdentityContext;
  domain: string;
  memory_space: MemorySpace;
  removed: SituationAutonomyPolicy[];
}
export type AutonomyClearAuditHook = (client: pg.PoolClient, entry: AutonomyClearAuditEntry) => Promise<void>;

export class SituationEngine {
  private readonly definitionLookup: AutonomyDefinitionLookup | undefined;
  private readonly autonomyClearAudit: AutonomyClearAuditHook | undefined;
  private readonly autonomyGrant: AutonomyGrantOptions | undefined;
  private readonly stepUpForWidening: boolean;

  constructor(
    private readonly pool: pg.Pool,
    private readonly domainPauses: DomainPauseRegistry,
    /** Funn 2 (arkitekt-review runde 3, PR #85) - se `SituationRecoveryUnauthorizedError`. `undefined` gjør `releaseStuckActClaim()` UBETINGET nektet (fail-closed default - ingen gjenoppretting uten eksplisitt konfigurert autoritet). */
    private readonly recoveryAuthority?: SituationRecoveryAuthority,
    options: SituationEngineOptions = {}
  ) {
    this.definitionLookup = options.definitionLookup;
    this.autonomyClearAudit = options.autonomyClearAudit;
    this.autonomyGrant = options.autonomyGrant;
    this.stepUpForWidening = options.stepUpForWidening !== false;
  }

  /** WP-AUTONOMY1: `true` når motoren validerer og reviderer hver innvilgelse i samme transaksjon (executive nekter å innvilge uten). */
  get auditsAutonomyGrants(): boolean {
    return this.autonomyGrant !== undefined;
  }

  // ---------------------------------------------------------------------
  // Notification policy (eier-konfigurert, se filhode)
  // ---------------------------------------------------------------------

  async getNotificationPolicy(tenantId: string, memorySpace: MemorySpace): Promise<SituationNotificationPolicy | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM situation_notification_policies WHERE tenant_id = $1 AND memory_space_id = $2`,
        [tenantId, memorySpace]
      );
      return (rows[0] as SituationNotificationPolicy | undefined) ?? null;
    });
  }

  async setNotificationPolicy(
    tenantId: string,
    memorySpace: MemorySpace,
    input: SetSituationNotificationPolicyInput
  ): Promise<SituationNotificationPolicy> {
    const parsed = SetSituationNotificationPolicyInputSchema.safeParse(input);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new SituationEngineValidationError(firstIssue?.path.join(".") || "input", firstIssue?.message ?? "schema_validation_failed");
    }
    const value = parsed.data;
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      // D-396 (JARVIS-085): MERGE i stedet for overskriving - et felt som IKKE er oppgitt beholder eksisterende verdi (en oppdatering av kun `resuppress_hours`
      // nullstilte stille stille-timene). Eksplisitt `null` nullstiller fortsatt feltet.
      const provided = (k: "quiet_hours_start_utc" | "quiet_hours_end_utc" | "resuppress_hours"): boolean => value[k] !== undefined;
      const { rows } = await client.query(
        `INSERT INTO situation_notification_policies (tenant_id, memory_space_id, quiet_hours_start_utc, quiet_hours_end_utc, resuppress_hours, actor_person_id, updated_at)
         VALUES ($1, $2, $3, $4, COALESCE($5, ${DEFAULT_RESUPPRESS_HOURS}), $6, now())
         ON CONFLICT (tenant_id, memory_space_id)
         DO UPDATE SET
           quiet_hours_start_utc = CASE WHEN $7::boolean THEN EXCLUDED.quiet_hours_start_utc ELSE situation_notification_policies.quiet_hours_start_utc END,
           quiet_hours_end_utc = CASE WHEN $8::boolean THEN EXCLUDED.quiet_hours_end_utc ELSE situation_notification_policies.quiet_hours_end_utc END,
           resuppress_hours = CASE WHEN $9::boolean THEN EXCLUDED.resuppress_hours ELSE situation_notification_policies.resuppress_hours END,
           actor_person_id = EXCLUDED.actor_person_id,
           updated_at = now()
         RETURNING *`,
        [
          tenantId,
          memorySpace,
          value.quiet_hours_start_utc ?? null,
          value.quiet_hours_end_utc ?? null,
          value.resuppress_hours ?? null,
          value.actor_person_id ?? null,
          provided("quiet_hours_start_utc"),
          provided("quiet_hours_end_utc"),
          provided("resuppress_hours")
        ]
      );
      return rows[0] as SituationNotificationPolicy;
    });
  }

  private async policyInTransaction(
    client: pg.PoolClient,
    tenantId: string,
    memorySpace: MemorySpace
  ): Promise<{ quietStart: number | null; quietEnd: number | null; resuppressHours: number; criticalBypassQuiet: boolean }> {
    const { rows } = await client.query(
      `SELECT quiet_hours_start_utc, quiet_hours_end_utc, resuppress_hours, critical_bypass_quiet FROM situation_notification_policies WHERE tenant_id = $1 AND memory_space_id = $2`,
      [tenantId, memorySpace]
    );
    const row = rows[0] as { quiet_hours_start_utc: number | null; quiet_hours_end_utc: number | null; resuppress_hours: number; critical_bypass_quiet: boolean } | undefined;
    return {
      quietStart: row?.quiet_hours_start_utc ?? null,
      quietEnd: row?.quiet_hours_end_utc ?? null,
      resuppressHours: row?.resuppress_hours ?? DEFAULT_RESUPPRESS_HOURS,
      // WP-G4 (139): eierens eksplisitte valg om at et sikkerhetssignal (`urgent`) får bryte stille timer. Standard false = uendret oppførsel.
      criticalBypassQuiet: row?.critical_bypass_quiet === true
    };
  }

  // ---------------------------------------------------------------------
  // Candidate evaluation (deteksjon -> tilstandsmaskin, se filhode)
  // ---------------------------------------------------------------------

  /**
   * Idempotent (`detection_key`, samme mønster som `business_open_loops`):
   * en gjentatt kandidat for SAMME nøkkel oppdaterer SAMME rad, oppretter
   * ALDRI en duplikat - masterplanens "No duplicate spam for same event"
   * håndheves strukturelt av `UNIQUE (tenant_id, memory_space_id, detection_key)`
   * (`056_situations.sql`) kombinert med `newly_actionable` under.
   *
   * Stadiet REGRESSERER ALDRI av en re-evaluering: hvis situasjonen
   * allerede har nådd `act`/`act_notify`/`escalate` (kun `actOn()` setter
   * disse), lar en ny kandidat-deteksjon stadiet stå URØRT - en handling
   * som allerede er utført/eskalert skal ikke stille "glemmes" tilbake til
   * `inform` av neste deteksjonssyklus. For stadier UNDER det nivået tas
   * det HØYESTE av eksisterende og nytt beregnet stadium.
   *
   * `newly_actionable` (se types.ts) skiller en GENUINT ny/re-aktualisert
   * situasjon fra en stille tilstandsoppdatering - KUN når `true` bør en
   * kaller faktisk levere en INFORM/SUGGEST-varsling (f.eks. Telegram).
   * Stille timer (`isWithinQuietHours()`) HOLDER stadiet på `remember` -
   * situasjonen persisteres, men varsler ALDRI umiddelbart.
   */
  async evaluateCandidate(
    tenantId: string,
    memorySpace: MemorySpace,
    input: SituationCandidateInput,
    now: number = Date.now()
  ): Promise<EvaluateCandidateResult> {
    const parsed = SituationCandidateInputSchema.safeParse(input);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new SituationEngineValidationError(firstIssue?.path.join(".") || "input", firstIssue?.message ?? "schema_validation_failed");
    }
    const value = parsed.data;

    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const policy = await this.policyInTransaction(client, tenantId, memorySpace);
      // WP-G4: stille timer gjelder ikke for et `urgent` sikkerhetssignal NÅR eieren eksplisitt har valgt det (`critical_bypass_quiet`). Uten valget (standard) er oppførselen identisk med før.
      const withinQuiet = isWithinQuietHours(now, policy.quietStart, policy.quietEnd) && !(value.urgent === true && policy.criticalBypassQuiet);
      const computedStage = computeTargetStage(value.priority, value.confidence, withinQuiet);
      const ownerPersonId = value.owner_person_id ?? null;
      const sourceOpenLoopId = value.source_open_loop_id ?? null;

      // Funn 1 (arkitekt-review runde 1, PR #85): ATOMISK insert-or-fetch
      // (samme "prøv INSERT ... ON CONFLICT DO NOTHING FØRST"-mønster som
      // vision sin `insertValidatedInTransaction()`, modules/vision/src/
      // service.ts) - IKKE en separat SELECT-så-branch. Den GAMLE koden sin
      // `SELECT ... FOR UPDATE` fant INGEN rad å låse for en genuint NY
      // detection_key, så to SAMTIDIGE `evaluateCandidate()`-kall for SAMME
      // nøkkel kunne begge passere "finnes ikke"-sjekken og deretter race
      // på en ukontrollert unique-constraint-feil ved INSERT. Denne
      // rekkefølgen gjør racen umulig: kollisjonsdomenet inkluderer nå
      // `memory_space_id` (samme nøkkel kan brukes uavhengig i to ulike
      // spaces uten kollisjon).
      const newlyActionableOnInsert = computedStage === "inform" || computedStage === "suggest";
      const { rows: insertedRows } = await client.query(
        `INSERT INTO situations
           (situation_id, tenant_id, memory_space_id, domain, owner_person_id, source_open_loop_id, detection_key, stage, priority, confidence, reason, last_notified_at, inform_message, rule_key, origin_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (tenant_id, memory_space_id, detection_key) DO NOTHING
         RETURNING *`,
        [
          `sit-${randomUUID()}`,
          tenantId,
          memorySpace,
          value.domain,
          ownerPersonId,
          sourceOpenLoopId,
          value.detection_key,
          computedStage,
          value.priority,
          value.confidence ?? null,
          value.reason,
          newlyActionableOnInsert ? new Date(now).toISOString() : null,
          // D-160 (P1 aktivering): INFORM/SUGGEST-teksten FRYSES atomisk med
          // ankeret `last_notified_at` - SAMME lærdom som `act_notify_message`
          // (runde 9): en varsel-nøkkel avledet av den MUTERBARE `reason`
          // mister sitt eget bevis ved re-deteksjon og dupliserer.
          newlyActionableOnInsert ? buildInformMessage(value.domain, value.priority, computedStage, value.reason, reasonCarriesExternalText(value.domain, sourceOpenLoopId), value.origin_key !== undefined) : null,
          // WP-G4b K2: regelen som VANT (kun inntaksbussen setter den; de eldre sveipene gir `null` = uendret).
          value.rule_key ?? null,
          // WP-SECFIX9 (305): avsender-bøtten (kun avsenderstyrte løkker; alt annet `null` = uendret).
          value.origin_key ?? null
        ]
      );
      if (insertedRows[0]) {
        return { situation: insertedRows[0] as Situation, newly_actionable: newlyActionableOnInsert };
      }

      // Konflikt - raden finnes GARANTERT nå (unique constraint slo inn),
      // så denne `FOR UPDATE` er race-fri (motsatt av den gamle "kanskje
      // finnes ikke ennå"-SELECT-en over).
      const { rows: existingRows } = await client.query(
        `SELECT * FROM situations WHERE tenant_id = $1 AND memory_space_id = $2 AND detection_key = $3 FOR UPDATE`,
        [tenantId, memorySpace, value.detection_key]
      );
      const existing = existingRows[0] as Situation;

      // Funn 1: avvis EKSPLISITT (kast) i stedet for å stille overskrive
      // hvis den lagrede radens IDENTITET er en ANNEN enn kandidatens - se
      // `SituationDetectionKeyConflictError` sin doc-kommentar over.
      if (existing.domain !== value.domain || existing.owner_person_id !== ownerPersonId || existing.source_open_loop_id !== sourceOpenLoopId) {
        throw new SituationDetectionKeyConflictError(tenantId, memorySpace, value.detection_key);
      }

      // A-LOW-6 (fiks-runde): en signalkandidat (`no_downgrade`) kan ikke senke en ÅPEN situasjon som allerede bærer en høyere prioritet (to kilder for samme nøkkel; «siste vinner» overskrev prioritet, konfidens og begrunnelse, og teksten
      // som fryses ved varsling/ACT kom fra den overskrevne årsaken). Den høyeste prioriteten vinner, og konfidens og begrunnelse FØLGER vinneren. En løst situasjon åpnes på nytt av den nye kandidaten (ny episode: kandidaten vinner), og uten
      // flagget (alle eksisterende kallere) er oppførselen uendret.
      const keepExisting = value.no_downgrade === true && existing.status === "open" && PRIORITY_RANK[existing.priority] > PRIORITY_RANK[value.priority];
      const winnerPriority: SituationPriority = keepExisting ? existing.priority : value.priority;
      const winnerConfidence: number | undefined = keepExisting ? (existing.confidence === null ? undefined : Number(existing.confidence)) : value.confidence;
      const winnerReason = keepExisting ? existing.reason : value.reason;
      const targetStage = keepExisting ? computeTargetStage(winnerPriority, winnerConfidence, withinQuiet) : computedStage;

      const resuppressOpen =
        existing.last_notified_at === null || now - new Date(existing.last_notified_at).getTime() >= policy.resuppressHours * 3_600_000;
      const stageIsActedUpon = existing.stage === "act" || existing.stage === "act_notify" || existing.stage === "escalate";
      const nextStage = stageIsActedUpon
        ? existing.stage
        : STAGE_RANK[targetStage] > STAGE_RANK[existing.stage as SituationStage]
          ? targetStage
          : (existing.stage as SituationStage);
      // Funn 5: stille timer (`withinQuiet`) MÅ sjekkes EKSPLISITT her,
      // ALDRI kun utledet fra `nextStage` - non-regresjon (over) kan HOLDE
      // `nextStage` på et TIDLIGERE (høyere) 'inform'/'suggest'-nivå fra FØR
      // stille-timer-vinduet ble aktivt. Uten denne `!withinQuiet`-sjekken
      // ville en re-evaluering MIDT I et stille-timer-vindu feilaktig talt
      // som `newly_actionable` og trigget en varsling akkurat når eieren
      // har konfigurert IKKE å bli varslet.
      const newlyActionable = !stageIsActedUpon && !withinQuiet && resuppressOpen && (nextStage === "inform" || nextStage === "suggest");

      const { rows } = await client.query(
        `UPDATE situations
         SET priority = $4, confidence = $5, reason = $6, stage = $7,
             status = 'open', resolved_at = NULL,
             last_notified_at = CASE WHEN $8 THEN $9 ELSE last_notified_at END,
             inform_message = CASE WHEN $8 THEN $10 ELSE inform_message END,
             rule_key = CASE WHEN $11::text IS NOT NULL THEN $11::text ELSE rule_key END,
             origin_key = CASE WHEN $12::text IS NOT NULL THEN $12::text ELSE origin_key END,
             updated_at = now()
         WHERE tenant_id = $1 AND memory_space_id = $2 AND detection_key = $3
         RETURNING *`,
        [
          tenantId,
          memorySpace,
          value.detection_key,
          winnerPriority,
          winnerConfidence ?? null,
          winnerReason,
          nextStage,
          newlyActionable,
          new Date(now).toISOString(),
          // D-160: ny syklus (nytt anker) => ny frosset tekst fra DENNE syklusens reason/stadium (A-LOW-6: fra VINNERENS prioritet og begrunnelse).
          buildInformMessage(value.domain, winnerPriority, nextStage, winnerReason, reasonCarriesExternalText(value.domain, sourceOpenLoopId), (value.origin_key ?? existing.origin_key ?? null) !== null),
          // WP-G4b K2: regelen følger VINNEREN (samme semantikk som prioritet og begrunnelse): vinner den eksisterende (`no_downgrade`) beholdes dens regel; ellers settes kandidatens regel når den er oppgitt.
          keepExisting ? null : (value.rule_key ?? null),
          // WP-SECFIX9 (305): avsender-bøtten settes når kandidaten oppgir den og beholdes ellers (en eldre rad får den ved neste sveip).
          value.origin_key ?? null
        ]
      );
      return { situation: rows[0] as Situation, newly_actionable: newlyActionable };
    });
  }

  /** WP-G4: les én situasjon på hendelsesnøkkel (tenant+space-scoped, RLS). Brukes av inntaksbussen for å se hva som finnes FØR en evaluering (opprettet vs. oppdatert) - ren lesing. */
  async findByDetectionKey(tenantId: string, memorySpace: MemorySpace, detectionKey: string): Promise<Situation | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM situations WHERE tenant_id = $1 AND memory_space_id = $2 AND detection_key = $3`,
        [tenantId, memorySpace, detectionKey]
      );
      return (rows[0] as Situation | undefined) ?? null;
    });
  }

  /**
   * WP-G4: eierens valg om at sikkerhetssignaler (`urgent`) får bryte stille timer. SAMME sovereign-eier som for autonomi-bindinger og gjenoppretting (fail-closed uten konfigurert autoritet).
   * Selve verdien flyttes aldri av tilbakemelding eller modell. Standard (ingen rad / false) = stille timer virker som før.
   * Regel 4 (delta-review A, D-LOW-2): revisjonsraden bærer også ØKTEN (og oppgave-merkelappen når kalleren har en) fra `context` - kallerne (ruten, verktøyet) har identiteten; tidligere var `session_id` alltid null.
   */
  async setCriticalQuietBypass(
    tenantId: string,
    memorySpace: MemorySpace,
    enabled: boolean,
    actorPersonId: string | undefined,
    context: { session_id?: string | undefined; task_id?: string | undefined } = {}
  ): Promise<SituationNotificationPolicy> {
    this.assertAutonomyAuthority(actorPersonId);
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `INSERT INTO situation_notification_policies (tenant_id, memory_space_id, critical_bypass_quiet, actor_person_id, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id, memory_space_id)
         DO UPDATE SET critical_bypass_quiet = EXCLUDED.critical_bypass_quiet, actor_person_id = EXCLUDED.actor_person_id, updated_at = now()
         RETURNING *`,
        [tenantId, memorySpace, enabled, actorPersonId]
      );
      // WP-G4 fiks-runde (B-MEDIUM-5): revisjonsraden i SAMME transaksjon som valget (`assertAutonomyAuthority` har allerede sikret at `actorPersonId` er satt).
      await writeAudit(client, { tenant_id: tenantId, person_id: actorPersonId as string, ...(context.session_id !== undefined ? { session_id: context.session_id } : {}) }, {
        type: "situation.critical_bypass_set", decision: "ALLOW", tool_id: "situations", action: "set_critical_quiet_bypass", capability_class: "C", payload: { enabled, memory_space: memorySpace },
        ...(context.task_id !== undefined ? { task_id: context.task_id } : {})
      });
      return rows[0] as SituationNotificationPolicy;
    });
  }

  /** Lese-API, tenant+space-scoped (RLS + eksplisitt argument - samme "aldri et blankt gi-meg-alt-kall"-disiplin som resten av repoet). */
  async getQueue(
    tenantId: string,
    memorySpace: MemorySpace,
    filter: { domain?: string; stage?: SituationStage; statusOpenOnly?: boolean; limit?: number } = {}
  ): Promise<Situation[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const conditions = ["tenant_id = $1"];
      const params: Array<string | number> = [tenantId];
      if (filter.statusOpenOnly !== false) conditions.push("status = 'open'");
      if (filter.domain) {
        params.push(filter.domain);
        conditions.push(`domain = $${params.length}`);
      }
      if (filter.stage) {
        params.push(filter.stage);
        conditions.push(`stage = $${params.length}`);
      }
      // WP-G4 fiks-runde (B-MEDIUM-3): en kø uten tak vokste ubegrenset (24 t kamerabevegelse = 144 åpne situasjoner per kamera). Standard 500, aldri mer enn 2000 (eksplisitt `limit` klemmes).
      params.push(Math.min(MAX_QUEUE_LIMIT, Math.max(1, Math.floor(filter.limit ?? DEFAULT_QUEUE_LIMIT))));
      const { rows } = await client.query(
        `SELECT * FROM situations WHERE ${conditions.join(" AND ")}
         ORDER BY (priority = 'high') DESC, (priority = 'normal') DESC, opened_at ASC
         LIMIT $${params.length}`,
        params
      );
      return rows as Situation[];
    });
  }

  async resolve(tenantId: string, memorySpace: MemorySpace, situationId: string): Promise<Situation> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `UPDATE situations SET status = 'resolved', resolved_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND situation_id = $2 RETURNING *`,
        [tenantId, situationId]
      );
      if (!rows[0]) throw new SituationNotFoundError(situationId);
      return rows[0] as Situation;
    });
  }

  // ---------------------------------------------------------------------
  // ACT (komponerer den ALLEREDE reviewte ToolGateway.execute()-pipelinen)
  // ---------------------------------------------------------------------

  /**
   * Utfører DEN FAKTISKE klasse D/C-handlingen for én situasjon ved å
   * KOMPONERE `ToolGateway.execute()` - INGEN ny sikkerhetsmekanikk
   * oppfinnes her. `PolicyGateway.authorize()` (kalt INNENFOR `execute()`)
   * er ALLEREDE den eksisterende, ALLEREDE revierte kilden til "valid
   * owner/delegated authority" (masterplanens akseptansekriterium) - SOVEREIGN
   * eier-modus eller en gyldig signert godkjenning, uendret av denne
   * pakken. "logs reason/evidence" OG "immediate post-action notification
   * and recovery context" er OGSÅ ALLEREDE `execute()` sin egen,
   * Q-34/D-130-hardnede audit-/evidence-pipeline for klasse C/D - denne
   * metoden legger KUN til ett eksplisitt Telegram-varsel-kall ETTER en
   * BEKREFTET suksess (aldri før, aldri på en nektet/ubekreftet handling).
   *
   * DOMENE-PAUSE SJEKKES FØRST, FØR `execute()` i det hele tatt kalles
   * (`SituationDomainPausedError`, fail-closed, INGEN ekstern effekt).
   * `PolicyGateway` sin egen GLOBALE `KillSwitch` er UENDRET og gjelder
   * UANSETT (sjekkes INNENFOR `execute()` sitt eget autorisasjonskall,
   * VIRKER SAMTIDIG med, ikke erstattet av, domene-pausen her).
   *
   * BEVISST IKKE autonomt tidsstyrt/sveipet i P0 - `actOn()` krever en
   * EKSPLISITT kaller (menneske eller en fremtidig, egen-vurdert
   * autonomi-slice) - se design-notatet for hele sikkerhetsbegrunnelsen
   * for hvorfor "autonom auto-ACT uten et eksplisitt kall" er en BEVISST
   * senere, separat grense (annen sikkerhetsklasse/blast radius).
   *
   * Et ubekreftet/nektet `ToolResult` (`ok: false`, dekker BÅDE en policy-
   * nektelse OG en Q-34-postcondition-verifiseringsfeil - se `ToolResult`
   * sin egen doc-kommentar i `@jarvis/tool-gateway`) flytter situasjonen
   * til `escalate` MED den faktiske avslagsgrunnen i `reason` - ALDRI
   * stille tilbake til et tidligere stadium, og ALDRI et Telegram-varsel
   * om en handling som faktisk IKKE ble bekreftet utført.
   */
  async actOn(
    tenantId: string,
    memorySpace: MemorySpace,
    situationId: string,
    request: ActOnRequest,
    gateway: ToolGateway,
    identity: IdentityContext,
    options: ActOnOptions = {}
  ): Promise<ActOnResult> {
    // Funn 4 (arkitekt-review runde 2, PR #85): identitetens EGET scope MÅ
    // matche situasjonens eksplisitte tenant/space FØRST, FØR noe som helst
    // DB- eller gateway-kall - en handling autorisert/utført for ETT
    // tenant/space skal ALDRI kunne registreres som resultatet av en
    // situasjon i et ANNET.
    if (identity.tenant_id !== tenantId || identity.memory_space_id !== memorySpace) {
      throw new SituationActScopeMismatchError(tenantId, memorySpace, identity.tenant_id, identity.memory_space_id);
    }

    // WP-G4 fiks-runde (A-HIGH-1): fysiske/kritiske handlinger (lås, alarm, lys, klima, bil, `critical_*`, ukjent i de fysiske navnerommene) kan ALDRI utføres av situasjonsmotoren - FØR pause, lås, claim og ethvert gateway-kall.
    const physical = autonomyActionBlocker(request.tool_id, request.action);
    if (physical !== null) throw new SituationActActionForbiddenError(physical.tool_id, physical.action, physical.code);
    // WP-G4b K1 (D-484): den AUTONOME veien (auto-ACT-vakten settes kun av `autoActPending`) utfører KUN en handling hvis definisjonen i registeret som faktisk utfører den eksplisitt sier `autonomy_bindable` (default-deny).
    // Dybdeforsvar mot en lagret binding til en handling som ikke (lenger) er bindbar. En eksplisitt `actOn()` uten auto-ACT-vakt (eier/test) er ikke autonom og påvirkes ikke; eneste produksjonskaller er `autoActPending`.
    if (options.autoActGuard !== undefined) {
      const notBindable = autonomyBindBlocker(request.tool_id, request.action, (t, a) => gateway.get(t, a));
      if (notBindable !== null) throw new SituationActActionForbiddenError(notBindable.tool_id, notBindable.action, notBindable.code);
    }

    // Funn 3 (arkitekt-review runde 1, PR #85), UTVIDET i runde 2 Funn 1:
    // `situationId` er ALLTID en del av selve nøkkelen som FAKTISK sendes
    // til `ToolGateway.execute()` - STRUKTURELT umulig for to ULIKE
    // situasjoner å dele samme `tool_executions`-rad (og dermed "arve"
    // hverandres bekreftede resultat), UANSETT hva en kaller måtte gi som
    // sin egen `request.idempotency_key`.
    const callerKey = request.idempotency_key ?? `situation-act:${situationId}`;
    const finalIdempotencyKey = `situation:${situationId}:${callerKey}`;
    // Funn 1 (arkitekt-review runde 2, PR #85): et komplett, immutabelt
    // fingeravtrykk av SELVE OPERASJONEN (ikke bare nøkkelen) - se
    // `computeActOperationFingerprint()`.
    const operationFingerprint = computeActOperationFingerprint(situationId, request.tool_id, request.action, request.parameters);

    const situation = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT * FROM situations WHERE tenant_id = $1 AND situation_id = $2`, [tenantId, situationId]);
      if (!rows[0]) throw new SituationNotFoundError(situationId);
      return rows[0] as Situation;
    });

    // WP-G4: ACT er forbudt i domener som kun skal informere (helse, kamera) - FØR pause, claim og ethvert gateway-kall (ingen skriving, ingen effekt).
    if (NEVER_ACT_DOMAINS.has(situation.domain)) {
      throw new SituationActDomainForbiddenError(situation.domain);
    }

    // Billig, IKKE-autoritativ "fail fast" FØR vi i det hele tatt tar en
    // advisory-lås - se domain-pause.ts sitt filhode Funn 5. Den EKTE gaten
    // er advisory-låsen + DB-sjekken under.
    if (this.domainPauses.isPaused(situation.domain)) {
      throw new SituationDomainPausedError(situation.domain, this.domainPauses.pauseReason(situation.domain));
    }

    // Funn 1+2 (arkitekt-review runde 3, PR #85): HELE den kritiske
    // seksjonen - pause-sjekk, claim OG selve det eksterne
    // `ToolGateway.execute()`-kallet - kjøres NÅ under EN advisory-lås for
    // [situation.domain, ALL_DOMAINS] (se advisory-lock.ts sitt filhode).
    // Runde 2 sin "autoritative transaksjonelle" sjekk var FORTSATT racy:
    // en SELECT låser ikke fraværet av en rad, OG selve `execute()`-kallet
    // skjedde UTENFOR claim-transaksjonen (ETTER at den allerede hadde
    // committet) - en `pauseDurable()` kunne dermed committe I DET
    // VINDUET uten noen effekt på et ALLEREDE claimet forsøk. Advisory-
    // låsen lukker BEGGE vinduene: `DomainPauseRegistry.pauseDurable()`/
    // `unpauseDurable()` tar SAMME lås FØR de skriver (domain-pause.ts) -
    // de to kan ALDRI kjøre samtidig for samme domene.
    return withDomainAdvisoryLocks(this.pool, [situation.domain, ALL_DOMAINS], async () => {
      // Funn 3 (runde 1): ATOMISK, VARIG, EKSKLUSIV claim FØR noe eksternt
      // `ToolGateway.execute()`-kall gjøres. `WHERE act_idempotency_key IS
      // NULL` er BEVISST eksklusiv (IKKE "eller samme nøkkel") - KUN ÉN
      // caller, uansett om den er en SANN samtidig konkurrent eller en
      // enkel sekvensiell kaller, vinner NOENSINNE denne claimen for en
      // gitt situasjon.
      const claimOutcome = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client): Promise<ClaimOutcome> => {
        // Funn 5 (runde 2), NÅ race-fri via advisory-låsen over: DIREKTE
        // sjekk mot `situation_domain_pauses` - ALDRI kun den synkrone
        // in-memory-cachen (prosess-lokal, kan være stille u-initialisert
        // på tvers av prosesser hvis `restore()` aldri kjøres/feiler).
        const { rows: pauseRows } = await client.query(
          `SELECT domain, reason FROM situation_domain_pauses WHERE domain = $1 OR domain = $2`,
          [situation.domain, ALL_DOMAINS]
        );
        if (pauseRows.length > 0) {
          const rows = pauseRows as Array<{ domain: string; reason: string }>;
          const chosen = rows.find((r) => r.domain === ALL_DOMAINS) ?? rows[0]!;
          throw new SituationDomainPausedError(situation.domain, chosen.reason);
        }

        // Funn 1 (arkitekt-review runde 9, PR #85): raden låses FØRST
        // (`FOR UPDATE`), og varselteksten FRYSES fra DEN LÅSTE radens
        // `reason` ATOMISK SAMMEN med selve claimen (`act_notify_message`).
        // Den re-avledes ALDRI senere fra den muterbare `reason` - se
        // `computeNotifyKey()` sin doc-kommentar for hele duplikat-scenarioet.
        const { rows: lockedRows } = await client.query(
          `SELECT * FROM situations WHERE tenant_id = $1 AND situation_id = $2 FOR UPDATE`,
          [tenantId, situationId]
        );
        const locked = lockedRows[0] as Situation | undefined;
        if (!locked) throw new SituationNotFoundError(situationId);
        if (locked.act_idempotency_key === null) {
          // WP-G4 fiks-runde (A-LOW-5, A-MEDIUM-4): auto-ACT-vakten sjekkes HER - i claim-transaksjonen, under domenelåsen som `setAutonomyPolicy`/`clearAutonomyPolicy` også tar - rett før claimen.
          // Utvalget (`autoActPending`) er bare et forslag; en binding som er tilbakekalt/utløpt/endret eller en situasjon som er løst/gammel mellom utvalg og claim gir INGEN claim og INGET kall.
          if (options.autoActGuard !== undefined) {
            if (locked.status !== "open" || locked.stage !== "suggest") throw new SituationActStaleError(situationId, "not_open_suggest");
            // WP-G4b K2: den EFFEKTIVE bindingen for DENNE situasjonen (regel > kategori > domene, tak), lest i claim-transaksjonen under domenelåsen - samme avgjørelse som utvalget og re-verifiseringen.
            const effective = await this.effectiveBindingWith(client, tenantId, memorySpace, locked.domain, locked.rule_key ?? null);
            const live = effective.kind === "binding" ? { tool_id: effective.row.tool_id, action: effective.row.action, parameters: effective.row.parameters } : undefined;
            const rendered = live === undefined ? null : renderAutonomyParameters(live.parameters, locked);
            if (live === undefined || rendered === null || computeActOperationFingerprint(situationId, live.tool_id, live.action, rendered) !== operationFingerprint) {
              throw new SituationAutonomyBindingChangedError(locked.domain);
            }
            const { rows: freshRows } = await client.query(
              `SELECT (updated_at >= now() - make_interval(secs => $3::double precision)) AS fresh FROM situations WHERE tenant_id = $1 AND situation_id = $2`,
              [tenantId, situationId, options.autoActGuard.max_age_seconds]
            );
            if ((freshRows[0] as { fresh: boolean } | undefined)?.fresh !== true) throw new SituationActStaleError(situationId, "not_fresh");
            // WP-SECFIX9 (T2): døgntaket for bindingen telles ATOMISK her (samme transaksjon og samme domenelås som claimen), RETT FØR claimen. Et nådd tak gir INGEN claim og INGET kall; markøren committes (returnert, ikke kastet).
            // En kastet feil lenger ned (f.eks. allerede claimet) ruller også telleren tilbake, så et forsøk som ikke ble en claim aldri bruker av taket.
            if (effective.kind === "binding") {
              const cap = await this.countAutoActAgainstCap(client, tenantId, memorySpace, locked.domain, effective.row.scope_key);
              if (!cap.ok) return { kind: "cap_reached", scopeKey: effective.row.scope_key, maxActsPerDay: cap.maxActsPerDay };
            }
          }
          const notifyMessage = buildNotifyMessage(locked.reason, request.tool_id, request.action, reasonCarriesExternalText(locked.domain, locked.source_open_loop_id), (locked.origin_key ?? null) !== null);
          const { rowCount } = await client.query(
            `UPDATE situations
             SET act_claimed_at = now(), act_idempotency_key = $3, act_operation_fingerprint = $4, act_notify_message = $5
             WHERE tenant_id = $1 AND situation_id = $2 AND act_idempotency_key IS NULL`,
            [tenantId, situationId, finalIdempotencyKey, operationFingerprint, notifyMessage]
          );
          if (rowCount !== 1) throw new SituationActAlreadyClaimedError(situationId);
          return { kind: "fresh", notifyMessage };
        }
        const existingSituation = locked;
        if (existingSituation.act_idempotency_key !== finalIdempotencyKey) {
          throw new SituationActAlreadyClaimedError(situationId);
        }
        // Funn 1 (runde 2): SAMME nøkkel, men et ULIKT operasjons-
        // fingeravtrykk (et ANNET tool_id/action/parametersett for samme
        // logiske nøkkel) - avvist EKSPLISITT, ALDRI gjenbruk av et
        // tidligere, ANNERLEDES bekreftet resultat.
        if (existingSituation.act_operation_fingerprint !== operationFingerprint) {
          throw new SituationActOperationMismatchError(situationId);
        }
        // Funn 1 (arkitekt-review runde 4, PR #85): en ALLEREDE TERMINAL
        // situasjon (act_result satt) MÅ ALDRI føre til et nytt
        // `gateway.execute()`-kall - ToolGateway sin egen idempotency_key-
        // dedupe-sjekk er IKKE dens FØRSTE port: policy/parameter-
        // autorisasjon, rate limit, frozen/revoked, credential-oppslag og
        // klasse C/D-preflight kjører ALLE FØR dedupe-oppslaget. En SENERE,
        // UBESLEKTET tilstandsendring (rotert credential, strammet policy,
        // fryst connector, oppbrukt rate limit) kunne derfor få et NYTT
        // `execute()`-kall til å returnere `ok:false` FØR dedupe i det hele
        // tatt ble konsultert - og `actOn()` ville da STILLE OVERSKREVET en
        // ALLEREDE bekreftet suksess med en avvisning, SELV OM INGEN ny
        // ekstern operasjon fant sted. Terminal tilstand MÅ være monoton -
        // se `terminal_replay`-grenen under, som ALDRI kaller
        // `gateway.execute()` igjen og ALDRI skriver til situasjonen.
        if (existingSituation.act_result !== null) {
          return { kind: "terminal_replay", situation: existingSituation };
        }
        // Funn 2 (runde 2): rekonsiliér mot VARIG ToolGateway-bevis FØR vi
        // antar en permanent floke - hvis en `tool_executions`-rad FAKTISK
        // finnes for denne nøkkelen (uansett status), er utfallet ALLEREDE
        // avgjort av EN TIDLIGERE, EKTE transport-invokering - Funn 1
        // (runde 4) gjelder OGSÅ her: vi leser DET avgjorte utfallet
        // DIREKTE fra beviset (se `evidence_replay`-grenen under) i stedet
        // for å risikere et NYTT `gateway.execute()`-kall som kunne
        // returnere `ok:false` av en UBESLEKTET, SENERE grunn og dermed
        // feilaktig persistere en avvisning for en handling som FAKTISK
        // lyktes. KUN når INGEN bevis finnes i det hele tatt (ekte samtidig
        // i flukt ELLER en krasj FØR/UNDER selve transport-kallet) forblir
        // vi fail-closed - se `SituationActInFlightError` og
        // `releaseStuckActClaim()`.
        const { rows: evidenceRows } = await client.query(
          `SELECT status, external_id, postcondition_reason FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2`,
          [tenantId, finalIdempotencyKey]
        );
        const evidence = evidenceRows[0] as { status: string; external_id: string | null; postcondition_reason: string | null } | undefined;
        if (!evidence) {
          throw new SituationActInFlightError(situationId);
        }
        return {
          kind: "evidence_replay",
          status: evidence.status,
          externalId: evidence.external_id,
          reason: evidence.postcondition_reason,
          notifyMessage: requireNotifyMessage(existingSituation)
        };
      });

      // WP-SECFIX9 (T2): døgntaket er nådd (markøren er committet over). Kastes UTENFOR transaksjonen; `autoActPending` fanger den.
      if (claimOutcome.kind === "cap_reached") throw new SituationAutoActCapReachedError(situation.domain, claimOutcome.scopeKey, claimOutcome.maxActsPerDay);

      // Funn 1 (arkitekt-review runde 4, PR #85): en ALLEREDE TERMINAL ACT
      // returneres UENDRET - INGEN nytt `gateway.execute()`-kall for SELVE
      // handlingen, INGEN ny skriving av `act_result` (se `claimOutcome`
      // sin doc-kommentar for HELE begrunnelsen). Funn 1 (arkitekt-review
      // runde 5): dette MÅ IKKE bety å hoppe over varsel-tilstanden helt -
      // en krasj MELLOM ACT-persisteringen og selve varsel-forsøket
      // (stage FORTSATT 'act'), ELLER MELLOM et BEKREFTET varsel og
      // stage-oppdateringen til 'act_notify', ville ellers latt situasjonen
      // sitte FASTLÅST på 'act' for alltid - INGEN fremtidig retry ville
      // noensinne prøvd igjen.
      if (claimOutcome.kind === "terminal_replay") {
        const existingSituation = claimOutcome.situation;
        const definition = gateway.get(request.tool_id, request.action);
        if (existingSituation.act_result !== "succeeded" || existingSituation.stage === "act_notify") {
          // Enten en bekreftet AVVIST/eskalert handling (varsel er ALDRI
          // aktuelt for et avslag), ELLER allerede FULLT bekreftet levert -
          // ingenting mer å gjøre.
          const replayed: ToolResult =
            existingSituation.act_result === "succeeded"
              ? { ok: true, output_trust: definition?.output_trust ?? "internal", deduplicated: true }
              : { ok: false, reason: existingSituation.reason };
          return { situation: existingSituation, tool_result: replayed };
        }
        // ACT bekreftet, MEN varsel-tilstanden er UAVGJORT (stage fortsatt
        // 'act'). Funn 1 (arkitekt-review runde 6, PR #85): runde 5 sin
        // fiks kalte `gateway.execute()` for varselet PÅ NYTT her -
        // NØYAKTIG samme feilmønster som runde 4 rettet for selve ACT-en.
        // `ToolGateway.execute()` sin idempotency_key-dedupe er IKKE dens
        // FØRSTE port for VARSELET heller - policy/rate-limit/frozen/
        // revoked/credential/preflight kjører ALLE FØR dedupe-oppslaget.
        // Et varsel-bevis som FAKTISK viser 'succeeded' (krasjet FØR selve
        // stage-oppdateringen) kunne derfor ALDRI bli lest hvis en SENERE,
        // UBESLEKTET port-endring (strammet policy, tilbakekalt
        // credential, fryst connector, oppbrukt rate limit) fikk et NYTT
        // `execute()`-kall til å returnere `ok:false` FØR dedupe i det
        // hele tatt ble konsultert - situasjonen ville sittet FASTLÅST på
        // 'act' for alltid, presis den floken runde 5 skulle løse.
        //
        // Rettet: les varsel-nøkkelens EGET `tool_executions`-bevis DIREKTE
        // FØRST - ALDRI via et nytt, muterbart `execute()`-kall - FØR
        // ToolGateway sin mutable autorisasjons-/credential-/rate-limit-
        // pipeline i det hele tatt vurderes. KUN når INGEN bevis finnes i
        // det hele tatt (en EKTE førstegangs-situasjon - advisory-låsen fra
        // runde 3 Funn 1+2 GARANTERER at dette ALDRI kan være en samtidig
        // i-flukt-tilstand) er et NYTT `execute()`-kall trygt og
        // nødvendig.
        // Funn 1 (arkitekt-review runde 9, PR #85): nøkkel OG melding fra den
        // FROSNE teksten satt ved claimen - ALDRI fra `existingSituation.reason`
        // (kan ha blitt endret av en re-deteksjon ETTER ACT-en).
        const notifyMessage = requireNotifyMessage(existingSituation);
        const notifyKey = computeNotifyKey(finalIdempotencyKey, situationId, notifyMessage);
        const replayedToolResult: ToolResult = { ok: true, output_trust: definition?.output_trust ?? "internal", deduplicated: true };
        const notifyEvidence = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
          const { rows } = await client.query(
            `SELECT status, tool_id, action FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2`,
            [tenantId, notifyKey]
          );
          return rows[0] as { status: string; tool_id: string; action: string } | undefined;
        });
        // Funn 1 (arkitekt-review runde 7, PR #85): en rad UNDER varsel-
        // nøkkelen BEVISER INGENTING om DETTE varselet med mindre den
        // FAKTISK er en `telegram`/`notify`-rad - IKKE bare tilstedeværelse
        // under nøkkelen alene (samme "bind hele operasjonen, ikke bare
        // nøkkelen"-prinsipp som `act_operation_fingerprint`, runde 2 Funn
        // 1). Fail-closed: kastes EKSPLISITT, ALDRI stille godtatt, ALDRI
        // et nytt `execute()`-kall på en allerede mistenkelig nøkkel.
        if (notifyEvidence && (notifyEvidence.tool_id !== "telegram" || notifyEvidence.action !== "notify")) {
          throw new SituationActNotificationEvidenceMismatchError(situationId);
        }
        if (notifyEvidence?.status === "succeeded") {
          // Bekreftet levert - stille selv-helbred stage-oppdateringen som krasjet, UTEN noe transportkall.
          const healed = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
            const { rows } = await client.query(
              `UPDATE situations SET stage = 'act_notify', updated_at = now() WHERE tenant_id = $1 AND situation_id = $2 RETURNING *`,
              [tenantId, situationId]
            );
            return rows[0] as Situation;
          });
          return { situation: healed, tool_result: replayedToolResult };
        }
        if (notifyEvidence) {
          // Et TIDLIGERE varsel-forsøk er ALLEREDE avgjort som IKKE bekreftet (unverified/failed) -
          // stadiet står ALLEREDE ærlig på 'act'. ALDRI et nytt, muterbart forsøk på et allerede avgjort utfall.
          return { situation: existingSituation, tool_result: replayedToolResult };
        }
        // INGEN bevis i det hele tatt - en EKTE førstegangs-situasjon (advisory-låsen garanterer dette).
        let finalSituation = existingSituation;
        try {
          const notifyResult = await gateway.execute({
            identity,
            tool_id: "telegram",
            action: "notify",
            parameters: { message: notifyMessage },
            idempotency_key: notifyKey
          });
          if (notifyResult.ok) {
            finalSituation = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
              const { rows } = await client.query(
                `UPDATE situations SET stage = 'act_notify', updated_at = now() WHERE tenant_id = $1 AND situation_id = $2 RETURNING *`,
                [tenantId, situationId]
              );
              return rows[0] as Situation;
            });
          }
        } catch {
          // Varsel-kallet KASTET - stadiet forblir 'act', en ærlig indikasjon på at varselet IKKE ble bekreftet levert.
        }
        return { situation: finalSituation, tool_result: replayedToolResult };
      }

      let toolResult: ToolResult;
      if (claimOutcome.kind === "evidence_replay") {
        // Utfallet er ALLEREDE avgjort av et TIDLIGERE, EKTE transport-kall
        // (se `claimOutcome` sin doc-kommentar) - leses DIREKTE fra beviset,
        // ALDRI via et nytt `gateway.execute()`-kall.
        const definition = gateway.get(request.tool_id, request.action);
        toolResult =
          claimOutcome.status === "succeeded"
            ? {
                ok: true,
                ...(claimOutcome.externalId !== null ? { external_id: claimOutcome.externalId } : {}),
                output_trust: definition?.output_trust ?? "internal",
                deduplicated: true
              }
            : { ok: false, reason: claimOutcome.reason ?? "postcondition_unverified:replayed" };
      } else {
        toolResult = await gateway.execute({
          identity,
          tool_id: request.tool_id,
          action: request.action,
          parameters: request.parameters,
          idempotency_key: finalIdempotencyKey
        });
      }

      const nextStage: SituationStage = toolResult.ok ? "act" : "escalate";
      // WP-SECFIX32: et ukjent eller ubekreftet utfall merkes for seg (`act_unconfirmed`), aldri «nektet» (`act_result` har bare `succeeded`/`denied`).
      const reasonUpdate = toolResult.ok ? situation.reason
        : `${situation.reason} | ${isUnconfirmedOutcomeReason(toolResult.reason) ? "act_unconfirmed" : "act_denied"}: ${toolResult.reason}`;

      const updated = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const { rows } = await client.query(
          `UPDATE situations
           SET stage = $3, act_tool_id = $4, act_action = $5, act_result = $6, reason = $7, updated_at = now()
           WHERE tenant_id = $1 AND situation_id = $2
           RETURNING *`,
          [tenantId, situationId, nextStage, request.tool_id, request.action, toolResult.ok ? "succeeded" : "denied", reasonUpdate]
        );
        return rows[0] as Situation;
      });

      if (!toolResult.ok) {
        return { situation: updated, tool_result: toolResult };
      }

      // ACT+NOTIFY: best-effort - en varslingsfeil reverserer ALDRI den allerede bekreftede ACT-raden.
      let finalSituation = updated;
      try {
        // Funn 4 (arkitekt-review runde 1, PR #85): `notifyResult.ok` MÅ
        // sjekkes EKSPLISITT under - et Telegram-kall som returnerer NORMALT
        // med `{ok: false, ...}` (f.eks. policy-nektet av `PolicyGateway`,
        // INGEN kastet feil) skal ALDRI stille tolkes som en vellykket
        // levering. Funn 3 (runde 2): et EGET, deterministisk
        // `idempotency_key` (avledet av selve ACT-ens nøkkel) gjør DENNE
        // varsel-utsendelsen SELV idempotent via ToolGateway sin EGEN dedupe
        // - en `actOn()`-retry ETTER en allerede FULLFØRT ACT (Funn 2 sin
        // rekonsilieringsvei over) sender derfor ALDRI et nytt, dupliserende
        // Telegram-varsel - kun DENNE ACT-ens FØRSTE bekreftede levering
        // teller.
        const notifyResult = await gateway.execute({
          identity,
          tool_id: "telegram",
          action: "notify",
          parameters: { message: claimOutcome.notifyMessage },
          idempotency_key: computeNotifyKey(finalIdempotencyKey, situationId, claimOutcome.notifyMessage)
        });
        if (notifyResult.ok) {
          finalSituation = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
            const { rows } = await client.query(
              `UPDATE situations SET stage = 'act_notify', updated_at = now() WHERE tenant_id = $1 AND situation_id = $2 RETURNING *`,
              [tenantId, situationId]
            );
            return rows[0] as Situation;
          });
        }
        // notifyResult.ok === false: stadiet forblir 'act' - en ærlig, synlig
        // indikasjon på at varselet IKKE ble bekreftet levert (se filhode).
      } catch {
        // Varsel-kallet KASTET - ACT-raden (allerede skrevet over) er UENDRET beviset på at handlingen skjedde.
        // Stadiet forblir 'act' (ikke 'act_notify') - en ærlig, synlig indikasjon på at varselet IKKE ble bekreftet levert.
      }

      return { situation: finalSituation, tool_result: toolResult };
    });
  }

  /**
   * Eksplisitt, administrativ gjenopprettings-transisjon (Funn 2, arkitekt-
   * review runde 2, SKJERPET runde 3, PR #85): løser en situasjon fastlåst
   * av `SituationActInFlightError` (INGEN `tool_executions`-bevis funnet)
   * NÅR en operatør/eier EKSPLISITT har verifisert (utenfor denne koden -
   * typisk direkte mot selve leverandøren) at forsøket faktisk ALDRI
   * skjedde.
   *
   * Runde 3 Funn 2 (TO separate hull i runde 2 sin versjon):
   * 1. **Autorisasjon**: scope-likhet (Funn 4, runde 2) er IKKE
   *    tilstrekkelig - ETHVERT identity i riktig tenant/space kunne
   *    tidligere frigjøre en claim, selv om dette er ment som en
   *    operatør-/eier-handling. Krever nå et konfigurert
   *    `recoveryAuthority` (konstruktøren) PLUSS at `identity.person_id`
   *    FAKTISK matcher (`SituationRecoveryUnauthorizedError` ellers).
   * 2. **Race-frihet mot selve `execute()`-kallet**: en `FOR UPDATE`-lås på
   *    `situations`-raden fenser IKKE `ToolGateway.execute()` - gatewayen
   *    låser ALDRI den raden, og skriver `tool_executions` FØRST ETTER at
   *    transporten har returnert. En rekonsiliering som KUN sjekker
   *    "finnes det bevis NÅ" kunne derfor observere "ingen bevis ennå" MENS
   *    det opprinnelige forsøket fortsatt er i preflight/transport (eller
   *    MELLOM selve side-effekten og `tool_executions`-INSERT-en), frigjøre
   *    claimen, og la et TREDJE forsøk claime og utføre PÅ NYTT. Denne
   *    metoden tar NÅ SAMME advisory-lås (`[domain, ALL_DOMAINS]`) som
   *    `actOn()` holder gjennom HELE sin kritiske seksjon (se
   *    advisory-lock.ts) FØR den i det hele tatt rekonsiliérer - et EKTE,
   *    FORTSATT i flukt `actOn()`-forsøk for SAMME domene MÅ derfor være
   *    helt ferdig (og enten ha skrevet bevis, ELLER genuint aldri startet
   *    transport-kallet) FØR denne metoden kan fortsette forbi
   *    lås-tildelingen - "ingen bevis funnet" er NÅ et race-fritt utsagn.
   *
   * `SituationActClaimNotReleasableError` hvis bevis FAKTISK finnes - da er
   * dette IKKE en fastlåst claim, men en normal `actOn()`-retry-situasjon.
   * ALDRI en blind tidsavbrudd-basert auto-frigjøring.
   */
  async releaseStuckActClaim(tenantId: string, memorySpace: MemorySpace, situationId: string, identity: IdentityContext): Promise<Situation> {
    if (identity.tenant_id !== tenantId || identity.memory_space_id !== memorySpace) {
      throw new SituationActScopeMismatchError(tenantId, memorySpace, identity.tenant_id, identity.memory_space_id);
    }
    if (!this.recoveryAuthority || identity.person_id !== this.recoveryAuthority.owner_person_id) {
      throw new SituationRecoveryUnauthorizedError(situationId, identity.person_id);
    }

    const calledAt = Date.now();
    const target = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT domain FROM situations WHERE tenant_id = $1 AND situation_id = $2`, [tenantId, situationId]);
      if (!rows[0]) throw new SituationNotFoundError(situationId);
      return rows[0] as { domain: string };
    });

    return withOwnerCommandLocks(this.pool, [target.domain, ALL_DOMAINS], (assertInTime) =>
      withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const { rows: existingRows } = await client.query(
          `SELECT * FROM situations WHERE tenant_id = $1 AND situation_id = $2 FOR UPDATE`,
          [tenantId, situationId]
        );
        const existing = existingRows[0] as Situation | undefined;
        if (!existing) throw new SituationNotFoundError(situationId);
        if (existing.act_idempotency_key === null || existing.act_result !== null) {
          // Ingenting å frigjøre - enten aldri claimet, eller allerede fullført (normalt eller avvist).
          return existing;
        }
        const { rows: evidenceRows } = await client.query(
          `SELECT 1 FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2`,
          [tenantId, existing.act_idempotency_key]
        );
        if (evidenceRows[0]) {
          throw new SituationActClaimNotReleasableError(situationId);
        }
        const { rows } = await client.query(
          `UPDATE situations
           SET act_claimed_at = NULL, act_idempotency_key = NULL, act_operation_fingerprint = NULL, act_notify_message = NULL, updated_at = now()
           WHERE tenant_id = $1 AND situation_id = $2
           RETURNING *`,
          [tenantId, situationId]
        );
        await assertInTime(client);
        return rows[0] as Situation;
      }),
    { calledAt });
  }

  // ---------------------------------------------------------------------
  // D-160 (UA-10 P1 AKTIVERING): INFORM/SUGGEST-LEVERANSE
  //
  // P0 stemplet `last_notified_at` i `evaluateCandidate()` (dedupe-ANKERET),
  // men INGEN sendte varselet. Leveransen er nå en EGEN, idempotent,
  // evidens-først-syklus: en situasjon "venter" så lenge `inform_delivered_at`
  // ikke er lik sitt eget anker. Nøkkelen mot `tool_executions` er bundet
  // til (situasjon, anker, frosset tekst) - se `computeInformNotifyKey()`.
  // Samme tre lærdommer som ACT+NOTIFY (runde 4-9): (1) bevis leses FØR
  // noe nytt `execute()`-kall (ToolGateway sin dedupe er IKKE dens første
  // port), (2) bevis må være en `telegram`/`notify`-rad, ellers fail-closed,
  // (3) teksten er frosset, aldri `reason` lest på nytt.
  // ---------------------------------------------------------------------

  /** Situasjoner som har et anker + frosset tekst, men ingen bokført leveranse for DETTE ankeret. Kun `inform`/`suggest` - `act*`/`escalate` har sin egen varsling i `actOn()`. */
  async listPendingInformNotifications(tenantId: string, memorySpace: MemorySpace): Promise<PendingInformNotification[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM situations
         WHERE tenant_id = $1 AND memory_space_id = $2 AND status = 'open'
           AND stage IN ('inform','suggest')
           AND last_notified_at IS NOT NULL AND inform_message IS NOT NULL
           AND (inform_delivered_at IS NULL OR inform_delivered_at < last_notified_at)
         ORDER BY (priority = 'high') DESC, (priority = 'normal') DESC, last_notified_at ASC`,
        [tenantId, memorySpace]
      );
      return (rows as Situation[]).map((situation) => ({
        situation,
        anchor: new Date(situation.last_notified_at as string).toISOString(),
        message: situation.inform_message as string
      }));
    });
  }

  /** Pauset akkurat nå (domenet eller hele motoren)? Prosess-cachen (rask) OG den varige databasen (autoritativ), samme tabell og regel som `actOn()`. */
  private async isDomainPausedNow(tenantId: string, memorySpace: MemorySpace, domain: string): Promise<boolean> {
    if (this.domainPauses.isPaused(domain)) return true;
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT 1 FROM situation_domain_pauses WHERE domain = ANY($1::text[])`, [[domain, ALL_DOMAINS]]);
      return rows.length > 0;
    });
  }

  /**
   * Bokfør leveranse for NØYAKTIG ett anker. WHERE-betinget på ankeret: har
   * en ny syklus flyttet `last_notified_at` i mellomtiden, treffer denne
   * ingen rad (den nye syklusen er ulevert, som den skal være) - aldri en
   * stille "levert" for en tekst som aldri ble sendt.
   * WP-SECFIX9 (305): `inform_sent_at` (DB-klokke) og `inform_mode` bokføres sammen med ankeret, så døgntaket for eksternt utløste varsler kan telles; `individual` er eget varsel.
   */
  async markInformDelivered(tenantId: string, memorySpace: MemorySpace, situationId: string, anchorIso: string, mode: "individual" | "summary" = "individual"): Promise<boolean> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      // WP-G4 fiks-runde (A-MEDIUM-4): leveringen bumper IKKE lenger `updated_at`. `updated_at` betyr «sist evaluert/observert» (auto-ACT krever en fersk verdi): en forsinket levering (kø under pause, opphevet pause) skal ikke få
      // et gammelt forslag til å se ferskt ut. Ingen annen kode leser `updated_at` som leveringstidspunkt (`inform_delivered_at` er det).
      const { rowCount } = await client.query(
        `UPDATE situations SET inform_delivered_at = $3, inform_sent_at = now(), inform_mode = $4
         WHERE tenant_id = $1 AND situation_id = $2 AND last_notified_at = $3::timestamptz`,
        [tenantId, situationId, anchorIso, mode]
      );
      return rowCount === 1;
    });
  }

  /** WP-SECFIX9 (T1): ALLE de gitte situasjonene dekket av ETT samlevarsel, i én setning/transaksjon. Samme anker-betingelse som `markInformDelivered`; returnerer antall rader som ble bokført. */
  private async markHeldSummarised(tenantId: string, memorySpace: MemorySpace, items: readonly PendingInformNotification[]): Promise<number> {
    if (items.length === 0) return 0;
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rowCount } = await client.query(
        `UPDATE situations s SET inform_delivered_at = v.anchor, inform_sent_at = now(), inform_mode = 'summary'
         FROM unnest($3::text[], $4::timestamptz[]) AS v(situation_id, anchor)
         WHERE s.tenant_id = $1 AND s.memory_space_id = $2 AND s.situation_id = v.situation_id AND s.last_notified_at = v.anchor`,
        [tenantId, memorySpace, items.map((i) => i.situation.situation_id), items.map((i) => i.anchor)]
      );
      return rowCount ?? 0;
    });
  }

  /** Bevis (`tool_executions`) for flere nøkler i ÉN spørring: nøkkel -> rad. Tenant-RLS; kun lesing. */
  private async readNoticeEvidence(tenantId: string, memorySpace: MemorySpace, keys: readonly string[]): Promise<Map<string, { status: string; tool_id: string; action: string; live: boolean }>> {
    const found = new Map<string, { status: string; tool_id: string; action: string; live: boolean }>();
    if (keys.length === 0) return found;
    await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT idempotency_key, status, tool_id, action, (status = 'reserved' AND executed_at > now() - make_interval(secs => $3::double precision)) AS live
           FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = ANY($2::text[])`,
        [tenantId, [...keys], LIVE_SEND_RESERVATION_SECONDS]
      );
      for (const r of rows as Array<{ idempotency_key: string; status: string; tool_id: string; action: string; live: boolean }>) {
        found.set(r.idempotency_key, { status: r.status, tool_id: r.tool_id, action: r.action, live: r.live });
      }
    });
    return found;
  }

  /**
   * ÉN `telegram.notify` via ToolGateway under eierens identitet. `"sent"` KUN ved bekreftet `ok`; et kast regnes som ikke levert (samme nøkkel prøves igjen neste syklus, ToolGateway dedupe garanterer ett varsel). `"blocked"` KUN når
   * gatewayen nektet legitimasjonsbindingen (WP-SYSFIX1: en bevisst sperre, ikke en transportfeil; sveipen avgjør om den er forventet). `"in_flight"` (WP-WIRE1b) når et annet kall holder en fersk reservasjon under nøkkelen
   * (eller alt har lyktes med den): sveipet og signalsløperen går over samme tenant, og det er ingen feil.
   */
  private async sendOwnerNotice(gateway: ToolGateway, identity: IdentityContext, key: string, message: string): Promise<"sent" | "blocked" | "in_flight" | "failed"> {
    try {
      const toolResult = await gateway.execute({ identity, tool_id: "telegram", action: "notify", parameters: { message }, idempotency_key: key });
      if (toolResult.ok) return "sent";
      if (toolResult.reason === IN_FLIGHT_OR_UNKNOWN_OUTCOME) {
        const row = (await this.readNoticeEvidence(identity.tenant_id, identity.memory_space_id as MemorySpace, [key])).get(key);
        if (row?.tool_id === "telegram" && row.action === "notify" && (row.live || row.status === "succeeded")) return "in_flight";
      }
      return toolResult.reason === "credential_not_bound_to_identity" ? "blocked" : "failed";
    } catch {
      return "failed";
    }
  }

  /**
   * Evidens-først-utsendelse av ETT eiervarsel (samlevarsel, tak nådd, hengende claim): les beviset under nøkkelen FØR noe transportkall (ToolGateway sin dedupe er ikke dens første port), en rad som ikke er `telegram.notify` er fail-closed,
   * en bekreftet rad er allerede levert (ingen nytt kall), ellers ett kall under SAMME nøkkel. Samme tre lærdommer som `deliverPendingInformNotifications`.
   */
  private async deliverOwnerNoticeOnce(tenantId: string, memorySpace: MemorySpace, gateway: ToolGateway, identity: IdentityContext, key: string, message: string): Promise<"delivered" | "already_delivered" | "pending" | "in_flight" | "blocked" | "evidence_mismatch"> {
    const evidence = (await this.readNoticeEvidence(tenantId, memorySpace, [key])).get(key);
    if (evidence && (evidence.tool_id !== "telegram" || evidence.action !== "notify")) return "evidence_mismatch";
    if (evidence?.status === "succeeded") return "already_delivered";
    const sent = await this.sendOwnerNotice(gateway, identity, key, message);
    return sent === "sent" ? "delivered" : sent === "failed" ? "pending" : sent;
  }

  /** UTC-kalenderdøgnet (DB-klokken) som `YYYY-MM-DD`: delt av alle døgntak, så de aldri bruker prosessklokken. */
  private async utcDay(tenantId: string, memorySpace: MemorySpace): Promise<string> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`);
      return (rows[0] as { day: string }).day;
    });
  }

  /** Avsenderstyrte enkeltvarsler som allerede er bokført i dag (UTC-døgn): totalt og per avsender-bøtte. */
  private async externalNoticesSentToday(tenantId: string, memorySpace: MemorySpace): Promise<{ total: number; byOrigin: Map<string, number> }> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT origin_key, count(*)::int AS n FROM situations
         WHERE tenant_id = $1 AND memory_space_id = $2 AND origin_key IS NOT NULL AND inform_mode = 'individual'
           AND inform_sent_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
         GROUP BY origin_key`,
        [tenantId, memorySpace]
      );
      const byOrigin = new Map<string, number>();
      let total = 0;
      for (const r of rows as Array<{ origin_key: string; n: number }>) {
        byOrigin.set(r.origin_key, r.n);
        total += r.n;
      }
      return { total, byOrigin };
    });
  }

  /**
   * Lever alle ventende INFORM/SUGGEST-varsler for (tenant, space) via
   * `ToolGateway.execute("telegram","notify")` under eierens identitet.
   * Evidens-først per situasjon; ett transportkall MAKS per syklus-nøkkel;
   * en mislykket leveranse forblir ventende (samme nøkkel neste sveip -
   * ToolGateway sin egen dedupe garanterer at et bekreftet varsel aldri
   * sendes to ganger selv om bokføringen her krasjet).
   *
   * WP-SECFIX9 (T1): eksternt utløste forslag (situasjoner med `origin_key`, dvs. innkommende støttesaker) har avsendertak: høyst `MAX_SENDER_NOTICES_PER_DAY` enkeltvarsler per avsender-bøtte og
   * `MAX_EXTERNAL_NOTICES_PER_DAY` totalt per UTC-døgn. Resten er IKKE droppet og IKKE utsatt i det uendelige: de samles i ETT samlevarsel (antall + domener, ingen avsendertekst) og bokføres som `summary`
   * (situasjonene står uendret i køen). Alt som ikke er avsenderstyrt (infra, hjem, finans ...) påvirkes ikke av taket. Samme runde leverer eiervarsler om bindinger som nådde døgntaket (T2) og om hengende
   * ACT-claims (T5); begge er evidens-først og idempotente per nøkkel.
   */
  async deliverPendingInformNotifications(
    tenantId: string,
    memorySpace: MemorySpace,
    gateway: ToolGateway,
    identity: IdentityContext,
    // WP-WIRE1b: snevrer leveringen til situasjoner med et av disse nøkkelprefiksene (avvikssteget for en tenant sveipet ellers ikke går over). Eiervarslene om auto-ACT-tak og hengende ACT hører ikke til og sendes ikke. UTELATT = alt.
    scope?: { readonly detectionKeyPrefixes: readonly string[] }
  ): Promise<InformDeliveryResult> {
    if (identity.tenant_id !== tenantId || identity.memory_space_id !== memorySpace) {
      throw new SituationActScopeMismatchError(tenantId, memorySpace, identity.tenant_id, identity.memory_space_id);
    }
    const result: InformDeliveryResult = { delivered: 0, reconciled_from_evidence: 0, pending: 0, evidence_mismatch: 0, deferred: 0, paused: 0 };
    const listed = await this.listPendingInformNotifications(tenantId, memorySpace);
    const allPending = scope === undefined ? listed : listed.filter((item) => scope.detectionKeyPrefixes.some((prefix) => item.situation.detection_key.startsWith(prefix)));
    // D-396 (JARVIS-085): (1) en pause (`pause_all`/domene) stoppet tidligere KUN ACT - varsler gikk videre; nå hoppes pausede domener over (durabel DB-sjekk).
    const pausedRows = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT domain FROM situation_domain_pauses`);
      return rows as Array<{ domain: string }>;
    });
    const allPaused = pausedRows.some((r) => r.domain === ALL_DOMAINS);
    const pausedDomains = new Set(pausedRows.map((r) => r.domain));
    const deliverable = allPending.filter((item) => {
      const isPaused = allPaused || pausedDomains.has(item.situation.domain);
      if (isPaused) result.paused += 1;
      return !isPaused;
    });
    // Bevis for ALLE nøkler i én spørring (en rad under nøkkelen er sannheten om hva som allerede er sendt; leses FØR noe transportkall).
    const keyOf = (item: PendingInformNotification): string => computeInformNotifyKey(item.situation.situation_id, item.anchor, item.message);
    const evidenceByKey = await this.readNoticeEvidence(tenantId, memorySpace, deliverable.map(keyOf));
    // WP-SECFIX9 (T1): døgnets forbruk for avsenderstyrte enkeltvarsler (bokført i dag) - lokal teller som øker for hvert varsel som får sendeplass i denne runden.
    const sentToday = deliverable.some((item) => (item.situation.origin_key ?? null) !== null) ? await this.externalNoticesSentToday(tenantId, memorySpace) : { total: 0, byOrigin: new Map<string, number>() };
    let externalTotal = sentToday.total;
    const reserveExternal = (origin: string): boolean => {
      const used = sentToday.byOrigin.get(origin) ?? 0;
      if (used >= MAX_SENDER_NOTICES_PER_DAY || externalTotal >= MAX_EXTERNAL_NOTICES_PER_DAY) return false;
      sentToday.byOrigin.set(origin, used + 1);
      externalTotal += 1;
      return true;
    };
    const held: PendingInformNotification[] = [];
    let sends = 0;
    for (const item of deliverable) {
      const key = keyOf(item);
      const evidence = evidenceByKey.get(key);
      if (evidence && (evidence.tool_id !== "telegram" || evidence.action !== "notify")) {
        // Runde 7-lærdommen: en rad under nøkkelen som IKKE er DENNE operasjonen beviser ingenting - fail-closed, aldri et nytt kall på en mistenkelig nøkkel.
        result.evidence_mismatch += 1;
        continue;
      }
      if (evidence?.status === "succeeded") {
        // Krasj mellom bekreftet sending og bokføring - selv-helbred UTEN transportkall og uten en sendeplass i DENNE syklusen (ingenting nytt ble sendt). Situasjonen bokføres som `individual` med `inform_sent_at = now()`, så den teller mot dagens
        // kvote for avsenderstyrte enkeltvarsler fra neste leveringssyklus (også når selve sendingen skjedde før UTC-midnatt).
        if (await this.markInformDelivered(tenantId, memorySpace, item.situation.situation_id, item.anchor)) {
          result.reconciled_from_evidence += 1;
        }
        continue;
      }
      // (2) maks leveranser per sveip (Telegram-grensen er 20/min): resten er UTSATT (`deferred`) til neste sveip, ikke «ulevert»/usunn.
      if (sends >= MAX_INFORM_DELIVERIES_PER_SWEEP) {
        result.deferred += 1;
        continue;
      }
      // WP-SECFIX9 (T1): avsendertaket. Et avsenderstyrt forslag over taket blir IKKE sendt som eget varsel (og bruker ikke en sendeplass); det samles i samlevarselet under.
      const origin = item.situation.origin_key ?? null;
      if (origin !== null && !reserveExternal(origin)) {
        held.push(item);
        continue;
      }
      // WP-G4 fiks-runde (A-MEDIUM-3): pausene leses PER VARSEL (ikke bare én gang øverst i kallet): en pause satt midt i leveringen stopper de gjenstående varslene med en gang (cache + varig database, som `actOn()`).
      if (await this.isDomainPausedNow(tenantId, memorySpace, item.situation.domain)) {
        result.paused += 1;
        continue;
      }
      sends += 1;
      // Ingen bekreftet suksess - førstegangsforsøk, eller retry etter en `failed`/kastet transport (ToolGateway re-kjører kun de).
      const sent = await this.sendOwnerNotice(gateway, identity, key, item.message);
      if (sent === "sent" && (await this.markInformDelivered(tenantId, memorySpace, item.situation.situation_id, item.anchor))) {
        result.delivered += 1;
      } else if (sent === "blocked") {
        result.blocked = (result.blocked ?? 0) + 1;
      } else if (sent === "in_flight") {
        result.in_flight = (result.in_flight ?? 0) + 1;
      } else {
        result.pending += 1;
      }
    }
    if (held.length > 0) await this.deliverHeldSummary(tenantId, memorySpace, gateway, identity, held, result);
    if (scope === undefined) {
      await this.deliverAutoActCapNotices(tenantId, memorySpace, gateway, identity, result);
      await this.deliverStuckActNotices(tenantId, memorySpace, gateway, identity, result);
    }
    return result;
  }

  /**
   * WP-SECFIX9 (T1): ETT samlevarsel for eksternt utløste forslag over avsendertaket. Nøkkelen er bundet til UTC-døgnet og til nøyaktig mengden (situasjon, anker): samme mengde = samme nøkkel, så en krasj mellom sending og
   * bokføring aldri gir et nytt varsel (evidens-først), og en ny mengde (nye forslag samme døgn) gir et nytt samlevarsel - høyst `MAX_HELD_SUMMARIES_PER_DAY` per døgn; over det blir resten stående som `held` til neste døgn
   * (aldri tapt: de er fortsatt ventende og står i køen). Teksten bærer KUN antall og domenenavn, aldri avsendertekst, og er en ren funksjon av mengden nøkkelen er bundet til (`situations.domain` er uforanderlig).
   */
  private async deliverHeldSummary(
    tenantId: string,
    memorySpace: MemorySpace,
    gateway: ToolGateway,
    identity: IdentityContext,
    held: readonly PendingInformNotification[],
    result: InformDeliveryResult
  ): Promise<void> {
    const day = await this.utcDay(tenantId, memorySpace);
    const perDomain = new Map<string, number>();
    for (const item of held) perDomain.set(item.situation.domain, (perDomain.get(item.situation.domain) ?? 0) + 1);
    const fingerprint = createHash("sha256").update(held.map((i) => `${i.situation.situation_id}@${i.anchor}`).sort().join("\n")).digest("hex");
    const dayPrefix = `${HELD_SUMMARY_KEY_PREFIX}${tenantId}:${memorySpace}:${day}:`;
    const key = `${dayPrefix}${fingerprint}`;
    const evidence = (await this.readNoticeEvidence(tenantId, memorySpace, [key])).get(key);
    if (evidence && (evidence.tool_id !== "telegram" || evidence.action !== "notify")) {
      result.evidence_mismatch += 1;
      return;
    }
    if (evidence?.status !== "succeeded") {
      if (evidence === undefined) {
        const sentToday = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
          const { rows } = await client.query(`SELECT count(*)::int AS n FROM tool_executions WHERE tenant_id = $1 AND left(idempotency_key, length($2::text)) = $2::text`, [tenantId, dayPrefix]);
          return (rows[0] as { n: number }).n;
        });
        if (sentToday >= MAX_HELD_SUMMARIES_PER_DAY) {
          result.held = (result.held ?? 0) + held.length;
          return;
        }
      }
      const message = buildHeldSummaryMessage([...perDomain].map(([domain, count]) => ({ domain, count })));
      const sent = await this.sendOwnerNotice(gateway, identity, key, message);
      if (sent !== "sent") {
        if (sent === "blocked") result.blocked = (result.blocked ?? 0) + 1;
        else if (sent === "in_flight") result.in_flight = (result.in_flight ?? 0) + 1;
        else result.pending += 1;
        return;
      }
    }
    const covered = await this.markHeldSummarised(tenantId, memorySpace, held);
    if (covered > 0) result.summarised = (result.summarised ?? 0) + covered;
  }

  /**
   * WP-SECFIX9 (T2): ETT eiervarsel per binding og UTC-døgn når døgntaket for autonome handlinger stoppet en kandidat (`cap_reached_at` er satt, `cap_notified_window` er eldre enn vinduet). Evidens-først og idempotent
   * (nøkkelen er bundet til vinduet og bindingens verktøy.handling, altså alt teksten er laget av), pausede domener hoppes over (varselet er fortsatt ventende). Kalles både fra leveransesyklusen og rett etter auto-ACT, så eieren varsles uten å vente til neste sveip.
   */
  private async deliverAutoActCapNotices(tenantId: string, memorySpace: MemorySpace, gateway: ToolGateway, identity: IdentityContext, result: InformDeliveryResult): Promise<void> {
    const rows = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows: found } = await client.query(
        `SELECT domain, scope_key, tool_id, action, acts_window_start FROM situation_autonomy_policies
         WHERE tenant_id = $1 AND memory_space_id = $2 AND cap_reached_at IS NOT NULL AND acts_window_start IS NOT NULL
           AND (cap_notified_window IS NULL OR cap_notified_window < acts_window_start)
         ORDER BY domain ASC, scope_key ASC`,
        [tenantId, memorySpace]
      );
      return found as Array<{ domain: string; scope_key: string; tool_id: string; action: string; acts_window_start: Date | string }>;
    });
    for (const row of rows) {
      if (await this.isDomainPausedNow(tenantId, memorySpace, row.domain)) {
        result.paused += 1;
        continue;
      }
      const windowIso = new Date(row.acts_window_start).toISOString();
      // Nøkkelen bærer alt teksten er laget av (domene, skop, verktøy.handling, vindu): et nytt forsøk sender samme forespørsel, og en binding som har fått en annen handling før leveringen, gir en ny nøkkel.
      const key = `${AUTO_ACT_CAP_KEY_PREFIX}${tenantId}:${memorySpace}:${row.domain}:${row.scope_key}:${row.tool_id}.${row.action}:${windowIso}`;
      // Vindustarten er UTC-midnatt, så datodelen er nøyaktig det døgnet taket ble nådd i (ikke leveringsdagen).
      const message = buildAutoActCapMessage(row.domain, row.scope_key, row.tool_id, row.action, windowIso.slice(0, 10));
      const outcome = await this.deliverOwnerNoticeOnce(tenantId, memorySpace, gateway, identity, key, message);
      if (outcome === "evidence_mismatch") {
        result.evidence_mismatch += 1;
        continue;
      }
      if (outcome === "pending") {
        result.pending += 1;
        continue;
      }
      if (outcome === "in_flight") {
        result.in_flight = (result.in_flight ?? 0) + 1;
        continue;
      }
      if (outcome === "blocked") {
        result.blocked = (result.blocked ?? 0) + 1;
        continue;
      }
      // Bokfør KUN for akkurat dette vinduet (en nyere vindustart rører vi ikke).
      await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        await client.query(
          `UPDATE situation_autonomy_policies SET cap_notified_window = $5::timestamptz
           WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND scope_key = $4 AND acts_window_start = $5::timestamptz`,
          [tenantId, memorySpace, row.domain, row.scope_key, windowIso]
        );
      });
      if (outcome === "delivered") result.cap_notices = (result.cap_notices ?? 0) + 1;
    }
  }

  /**
   * WP-SECFIX9 (T5, INFO): en ACT-claim uten `act_result` etter `STUCK_ACT_NOTICE_AFTER_MINUTES` minutter (en krasj midt i en ACT) henger ikke lenger stille: eieren får ÉN melding per claim. Nøkkelen er bundet til situasjonen, claim-nøkkelen OG claimens tidsstempel
   * (databasens tekst, mikrosekunder, ingen JS-avrunding): auto-ACT-nøkkelen er deterministisk per situasjon, så en ny claim etter at eieren har frigjort den forrige har samme claim-nøkkel, men et nytt tidsstempel og dermed et nytt varsel.
   * INGEN automatisk gjenutførelse og ingen frigjøring her (kun `releaseStuckActClaim`, kun eier, kun uten bevis). Teksten har kun situasjons-id og domene, aldri situasjonens tekst.
   * Høyst `MAX_STUCK_ACT_NOTICES_PER_CYCLE` sendeforsøk per syklus (ingen samlemelding): claims over grensen står i køen og tas i neste syklus. Allerede varslede claims filtreres bort i SQL FØR `LIMIT 100`. Leseviduet på 100 kan fortsatt bli fylt av claims som ikke kan varsles (pausede domener, fremmed bevis under nøkkelen, rader som ikke sendes automatisk på nytt): fail-closed, dokumentert i runbooken.
   */
  private async deliverStuckActNotices(tenantId: string, memorySpace: MemorySpace, gateway: ToolGateway, identity: IdentityContext, result: InformDeliveryResult): Promise<void> {
    // Varselnøkkelen bygges ÉN gang, her i SQL (prefiks + situasjon + claim-nøkkel + claimens tidsstempel); JS bruker `notice_key` uendret. Claims som allerede har et BEKREFTET telegram.notify-varsel under nøkkelen filtreres bort FØR `LIMIT`, så de 100 eldste
    // aldri blokkerer nr. 101. En rad under nøkkelen som er noe annet (eller `failed`) beholdes og når sjekkene under: fremmed bevis telles som `evidence_mismatch` (fail-closed), en feilet sending forsøkes på nytt.
    const stuck = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT c.situation_id, c.domain, c.notice_key FROM (
           SELECT situation_id, domain, act_claimed_at,
                  $4::text || situation_id || ':' || act_idempotency_key || ':' || to_char(act_claimed_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS"."US') AS notice_key
           FROM situations
           WHERE tenant_id = $1 AND memory_space_id = $2 AND act_idempotency_key IS NOT NULL AND act_result IS NULL
             AND act_claimed_at IS NOT NULL AND act_claimed_at < now() - make_interval(mins => $3::integer)
         ) c
         WHERE NOT EXISTS (
           SELECT 1 FROM tool_executions te
           WHERE te.tenant_id = $1 AND te.idempotency_key = c.notice_key AND te.tool_id = 'telegram' AND te.action = 'notify' AND te.status = 'succeeded'
         )
         ORDER BY c.act_claimed_at ASC, c.situation_id ASC LIMIT 100`,
        [tenantId, memorySpace, STUCK_ACT_NOTICE_AFTER_MINUTES, STUCK_ACT_KEY_PREFIX]
      );
      return rows as Array<{ situation_id: string; domain: string; notice_key: string }>;
    });
    if (stuck.length === 0) return;
    const evidenceByKey = await this.readNoticeEvidence(tenantId, memorySpace, stuck.map((row) => row.notice_key));
    let attempts = 0;
    for (const row of stuck) {
      if (await this.isDomainPausedNow(tenantId, memorySpace, row.domain)) {
        result.paused += 1;
        continue;
      }
      const key = row.notice_key;
      const evidence = evidenceByKey.get(key);
      if (evidence && (evidence.tool_id !== "telegram" || evidence.action !== "notify")) {
        result.evidence_mismatch += 1;
        continue;
      }
      if (evidence?.status === "succeeded") continue;
      // En rad under nøkkelen som verken er `succeeded` eller `failed` (`unverified` etter timeout hos transporten, `reserved` etter en krasj midt i sendingen, avstemmingssveipets `unknown_outcome`/`needs_resolution`) sendes ikke automatisk på nytt:
      // ToolGateway nekter en ny mutasjon under samme nøkkel til eieren har avgjort raden i verktøy-ledgeren (`resolveLedgerEntry`, ruten `/tool-ledger/resolve`: «ikke utført» gir `failed` og dermed et nytt forsøk).
      // Den teller som ventende (`pending`, synlig i sveipen), ikke som et forsøk; ellers brukte fem slike eldste alle plassene i hver syklus og ingen nyere claim ble noen gang varslet.
      // Raden blir liggende i lesevinduet på 100 til den er avgjort eller claimen frigjøres (nøkkelen er bundet til claimens tidsstempel, så en ny claim får en ny nøkkel).
      if (evidence !== undefined && evidence.status !== "failed") {
        if (evidence.live) result.in_flight = (result.in_flight ?? 0) + 1;
        else result.pending += 1;
        continue;
      }
      // Sendegrensen per syklus: høyst `MAX_STUCK_ACT_NOTICES_PER_CYCLE` sendeforsøk (vellykket eller ikke). Det som utsettes her står uendret i køen (ett varsel per claim, tas i neste syklus), og claims som hoppes over ovenfor (pause, fremmed bevis, allerede levert, ikke sendt automatisk på nytt) teller ikke.
      if (attempts >= MAX_STUCK_ACT_NOTICES_PER_CYCLE) {
        result.deferred += 1;
        continue;
      }
      attempts += 1;
      const sent = await this.sendOwnerNotice(gateway, identity, key, buildStuckActMessage(row.situation_id, row.domain, STUCK_ACT_NOTICE_AFTER_MINUTES));
      if (sent === "sent") result.stuck_notices = (result.stuck_notices ?? 0) + 1;
      else if (sent === "blocked") result.blocked = (result.blocked ?? 0) + 1;
      else if (sent === "in_flight") result.in_flight = (result.in_flight ?? 0) + 1;
      else result.pending += 1;
    }
  }

  // ---------------------------------------------------------------------
  // D-160: EIERENS AUTONOMI-GRENSE (`situation_autonomy_policies`) + AUTO-ACT
  //
  // FRAVÆR av policy = INGEN auto-ACT (fail-closed). En policy binder ETT
  // domene til ÉN tool/action med statiske parametre; `autoActPending()`
  // kaller `actOn()` for situasjoner som har nådd `suggest` (høy prioritet,
  // konfidens >= 0.75 - `computeTargetStage()`) og ikke er claimet.
  // ALLE eksisterende porter står uendret: domene-pause (sjekket inne i
  // `actOn()` under advisory-lås), global KillSwitch/PolicyGateway/
  // ToolGateway-preflight (inne i `execute()`), eksakt-én-gang-claim.
  // Autoriteten for å BINDE en policy er den SAMME sovereign-eieren som for
  // `releaseStuckActClaim()` (`recoveryAuthority`) - fail-closed uten.
  // ---------------------------------------------------------------------

  private assertAutonomyAuthority(actorPersonId: string | undefined): void {
    if (!actorPersonId || !this.recoveryAuthority || actorPersonId !== this.recoveryAuthority.owner_person_id) {
      throw new SituationAutonomyUnauthorizedError(actorPersonId);
    }
  }

  async listAutonomyPolicies(tenantId: string, memorySpace: MemorySpace): Promise<SituationAutonomyPolicy[]> {
    const rows = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows: found } = await client.query(
        `SELECT * FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY domain ASC, scope_key ASC`,
        [tenantId, memorySpace]
      );
      return found as SituationAutonomyPolicy[];
    });
    // WP-G4b K1 (D-484): en lagret binding til en handling som ikke (lenger) er bindbar (fysisk eller uten `autonomy_bindable`) utføres aldri og slettes aldri - den MERKES her så eieren ser det (kun merkede rader får feltet;
    // en bindbar rad er byte-lik før og etter). Bruker motorens egen oppslagsfunksjon (samme register som bind-tid); uten den regnes alt som ikke bindbart.
    return rows.map((row) => {
      const blocked = autonomyBindBlocker(row.tool_id, row.action, this.definitionLookup);
      return blocked === null ? row : { ...row, blocked_code: blocked.code };
    });
  }

  /** Den DOMENEBREDE bindingen (`scope_key = '*'`, alle eldre bindinger) for domenet, eller (med `scopeKey`) en bestemt regel-/kategoribinding. */
  async getAutonomyPolicy(tenantId: string, memorySpace: MemorySpace, domain: string, scopeKey: string = DOMAIN_WIDE_SCOPE): Promise<SituationAutonomyPolicy | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND scope_key = $4`,
        [tenantId, memorySpace, domain, scopeKey]
      );
      return (rows[0] as SituationAutonomyPolicy | undefined) ?? null;
    });
  }

  /**
   * WP-G4b K2 (D-484): den EFFEKTIVE bindingen for en situasjon i domenet (regel > kategori > domene, med taket «smalere gir aldri mer enn den brede», `autonomy-scope.ts`), målt av DATABASEKLOKKEN innenfor den GITTE
   * transaksjonen (claim-vakten bruker samme klient, under domenelåsen). ÉN lesing av alle bindingsrader for (tenant, rom, domene).
   */
  private async effectiveBindingWith(client: pg.PoolClient, tenantId: string, memorySpace: MemorySpace, domain: string, ruleKey: string | null): Promise<EffectiveBinding> {
    const { rows } = await client.query(
      `SELECT scope_key, tool_id, action, parameters, (enabled AND (expires_at IS NULL OR expires_at > now())) AS active
       FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3`,
      [tenantId, memorySpace, domain]
    );
    return pickEffectiveBinding(rows as EffectivePolicyRow[], ruleKey);
  }

  private async effectiveBinding(tenantId: string, memorySpace: MemorySpace, domain: string, ruleKey: string | null): Promise<EffectiveBinding> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], (client) => this.effectiveBindingWith(client, tenantId, memorySpace, domain, ruleKey));
  }

  /** Gjør fjerningen av den skopede raden effektiv autonomi videre? Lest i fjerningens egen transaksjon (under domenelåsen). */
  private async scopedRemovalWidens(client: pg.PoolClient, tenantId: string, memorySpace: MemorySpace, domain: string, scopeKey: string, lock: "" | " FOR UPDATE"): Promise<boolean> {
    const { rows } = await client.query(`SELECT scope_key FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3${lock}`, [tenantId, memorySpace, domain]);
    return removalWidens(rows as Array<{ scope_key: string }>, scopeKey, domain);
  }

  /**
   * WP-SECFIX9 (T2): døgntaket for EN binding, talt ATOMISK i claim-transaksjonen (samme klient, under domenelåsen som `actOn()` og `setAutonomyPolicy()` også tar). ÉN setning teller og avgjør: i et nytt UTC-døgn starter telleren på 1 og markøren
   * nullstilles; i et pågående døgn øker den KUN når den er under taket. Ingen rad endret = taket er nådd: markøren `cap_reached_at` settes (committes av kalleren, som RETURNERER i stedet for å kaste), og forsøket gir ingen claim og intet kall.
   * Telleren ruller tilbake sammen med claim-transaksjonen hvis claimen feiler (allerede claimet o.l.), så et forsøk som ikke ble en claim aldri bruker av taket. Døgnet måles av DATABASEKLOKKEN (aldri prosessklokken).
   */
  private async countAutoActAgainstCap(client: pg.PoolClient, tenantId: string, memorySpace: MemorySpace, domain: string, scopeKey: string): Promise<{ ok: true } | { ok: false; maxActsPerDay: number }> {
    const counted = await client.query(
      `UPDATE situation_autonomy_policies p
       SET acts_window_start = d.today,
           acts_in_window = CASE WHEN p.acts_window_start IS NOT DISTINCT FROM d.today THEN p.acts_in_window + 1 ELSE 1 END,
           cap_reached_at = CASE WHEN p.acts_window_start IS NOT DISTINCT FROM d.today THEN p.cap_reached_at ELSE NULL END
       FROM (SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS today) d
       WHERE p.tenant_id = $1 AND p.memory_space_id = $2 AND p.domain = $3 AND p.scope_key = $4
         AND (p.acts_window_start IS DISTINCT FROM d.today OR p.acts_in_window < p.max_acts_per_day)`,
      [tenantId, memorySpace, domain, scopeKey]
    );
    if (counted.rowCount === 1) return { ok: true };
    const marked = await client.query(
      `UPDATE situation_autonomy_policies SET cap_reached_at = COALESCE(cap_reached_at, now())
       WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND scope_key = $4
       RETURNING max_acts_per_day`,
      [tenantId, memorySpace, domain, scopeKey]
    );
    const row = marked.rows[0] as { max_acts_per_day: number } | undefined;
    // Bindingen finnes ikke lenger (kan ikke skje under domenelåsen etter at den ble lest i samme transaksjon): fail-closed, samme feil som en endret binding.
    if (row === undefined) throw new SituationAutonomyBindingChangedError(domain);
    return { ok: false, maxActsPerDay: row.max_acts_per_day };
  }

  /** Opprett/erstatt eierens binding for ett domene. Tar SAMME advisory-lås som `actOn()`/pause for domenet, så en policy-endring aldri kappløper med et auto-ACT i flukt for samme domene. */
  async setAutonomyPolicy(
    tenantId: string,
    memorySpace: MemorySpace,
    input: SetSituationAutonomyPolicyInput,
    actorPersonId: string | undefined,
    /** WP-AUTONOMY1: kallerens betrodde identitet. Påkrevd (og bare brukt) når motoren har `autonomyGrant`. */
    identity?: IdentityContext
  ): Promise<SituationAutonomyPolicy> {
    const calledAt = Date.now();
    this.assertAutonomyAuthority(actorPersonId);
    const grant = this.autonomyGrant;
    if (grant !== undefined) assertGrantIdentity(identity, actorPersonId);
    // Eierens eksplisitte «uten utløp» (kun med innvilgelsesflyten). Uten den betyr et utelatt utløp/av-på ved erstatning at raden beholder sitt (se under).
    const neverExpires = grant !== undefined && input.expires_at === AUTONOMY_NEVER_EXPIRES;
    const parsed = SetSituationAutonomyPolicyInputSchema.safeParse(neverExpires ? { ...input, expires_at: undefined } : input);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new SituationEngineValidationError(firstIssue?.path.join(".") || "input", firstIssue?.message ?? "schema_validation_failed");
    }
    const value = parsed.data;
    // WP-G4: en autonomi-binding for et informer-kun-domene (helse, kamera) avvises ved BINDING (og auto-ACT/`actOn()` nekter det uansett).
    if (NEVER_ACT_DOMAINS.has(value.domain)) throw new SituationActDomainForbiddenError(value.domain);
    // WP-G4 fiks-runde (A-HIGH-1) + WP-G4b K1 (D-484, FIX-9): en binding til en fysisk/kritisk handling (ENHVER handling i `home-assistant`/`car`, også lesing; ingen allowlist) ELLER til en handling hvis definisjon ikke eksplisitt sier
    // `autonomy_bindable` (DEFAULT-DENY) avvises ved BINDING med en stabil årsakskode. Ingen oppslagsfunksjon = ingenting er bindbart (fail-closed).
    const bindBlock = autonomyBindBlocker(value.tool_id, value.action, this.definitionLookup);
    if (bindBlock !== null) throw new SituationActActionForbiddenError(bindBlock.tool_id, bindBlock.action, bindBlock.code);
    // WP-G4b K2 (D-484): valgfritt skop (én regel eller én lukket kategori i bindingens EGET domene); utelatt = hele domenet (som før). Ugyldig/ukjent/feil domene avvises ved binding.
    const scopeKey = scopeKeyFor(value.domain, { rule: value.rule, category: value.category });
    // WP-G4: valgfri utløpstid. Må være en gyldig tid i fremtiden, høyst 365 dager frem (aldri en bakdatert eller «evig» verdi gjennom feltet).
    let expiresAtIso: string | null = null;
    if (value.expires_at !== undefined) {
      const ms = Date.parse(value.expires_at);
      const nowMs = Date.now();
      if (!Number.isFinite(ms) || ms <= nowMs || ms > nowMs + 365 * 86_400_000) throw new SituationEngineValidationError("expires_at", "must_be_future_within_365_days");
      expiresAtIso = new Date(ms).toISOString();
    }
    // Fail-closed ved BINDING: en ukjent plassholder avvises nå, ikke først ved kjøring.
    const used = new Set<string>();
    collectPlaceholders(value.parameters ?? {}, used);
    for (const name of used) {
      if (!(AUTONOMY_PLACEHOLDERS as readonly string[]).includes(name)) throw new SituationAutonomyPlaceholderError(name);
    }
    // Fail-closed ved BINDING: en binding som aldri kan lykkes (kritisk hjem-/bilhandling som krever en enhetssignert eier-økt) avvises nå, ikke først ved kjøring.
    const blocker = autonomyBindingBlocker(value.tool_id, value.action);
    if (blocker !== null) throw new SituationAutonomyUnbindableError(value.tool_id, value.action, blocker);
    if (grant !== undefined) this.assertGrantable(tenantId, actorPersonId as string, value.domain, value.tool_id, value.action, value.parameters ?? {});
    const readRow = async (client: pg.PoolClient, lock: "" | " FOR UPDATE"): Promise<(SituationAutonomyPolicy & { expired: boolean }) | null> => ((await client.query(
      `SELECT *, (expires_at IS NOT NULL AND expires_at <= now()) AS expired FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND scope_key = $4${lock}`, [tenantId, memorySpace, value.domain, scopeKey]
    )).rows[0] as (SituationAutonomyPolicy & { expired: boolean }) | undefined) ?? null;
    // Raden slik skrivingen vil bli, og om den bare strammer inn. Strengeste regel ved erstatning (kun innvilgelsesflyten): det kallet ikke sier noe om (av/på, utløp), beholder raden - en avslått binding slås ikke på, og et utløp forsvinner ikke.
    const planned = (current: (SituationAutonomyPolicy & { expired: boolean }) | null) => {
      const inherited = grant === undefined ? null : current;
      const enabled = value.enabled ?? inherited?.enabled ?? true;
      const inheritsExpiry = inherited !== null && value.expires_at === undefined && !neverExpires;
      const expiresAt: string | null = inheritsExpiry ? inherited.expires_at : expiresAtIso;
      const maxActs = value.max_acts_per_day ?? current?.max_acts_per_day ?? DEFAULT_MAX_ACTS_PER_DAY;
      const brake = onlyTightens(current, { enabled, tool_id: value.tool_id, action: value.action, parameters: value.parameters ?? {}, max_acts_per_day: maxActs, expires_at: expiresAt });
      return { enabled, expiresAt, expiryPassed: inheritsExpiry && inherited.expired, brake };
    };
    // En brems (bare innstramming) venter til den lander; alt annet har eierfristen. Valgt på raden slik den er nå, og vurdert på nytt under låsen.
    const brake = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => planned(await readRow(client, "")).brake);
    return withOwnerCommandLocks(this.pool, [value.domain], (assertInTime) =>
      withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const current = await readRow(client, " FOR UPDATE");
        // WP-AUTONOMY1: før-bildet (raden som erstattes, eller `null`), lest og låst i samme transaksjon som skrivingen.
        const before = grant === undefined ? null : current;
        const plan = planned(current);
        // Et arvet utløp som er passert avslås (ny tid eller eksplisitt uten).
        if (plan.expiryPassed) throw new SituationAutonomyGrantRefusedError("expiry_passed_give_new_or_null");
        if (grant !== undefined) await this.assertOwnerIsMember(client, tenantId, value.parameters ?? {});
        const { rows } = await client.query(
          `INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, tool_id, action, parameters, enabled, actor_person_id, expires_at, scope_key, max_acts_per_day)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, COALESCE($11::integer, $12::integer))
           ON CONFLICT (tenant_id, memory_space_id, domain, scope_key) DO UPDATE
             SET tool_id = EXCLUDED.tool_id, action = EXCLUDED.action, parameters = EXCLUDED.parameters,
                 enabled = EXCLUDED.enabled, actor_person_id = EXCLUDED.actor_person_id, expires_at = EXCLUDED.expires_at,
                 max_acts_per_day = COALESCE($11::integer, situation_autonomy_policies.max_acts_per_day), updated_at = now()
           RETURNING *`,
          // WP-SECFIX9 (T2): `max_acts_per_day` utelatt = standardverdien ved ny binding og UENDRET verdi ved erstatning; tellerne (vindu/antall) røres aldri her, så en erstatning av raden for samme skop nullstiller ikke dagens forbruk (et tilbakekall sletter raden, og en ny binding starter på null).
          [tenantId, memorySpace, value.domain, value.tool_id, value.action, JSON.stringify(value.parameters ?? {}), plan.enabled, actorPersonId, plan.expiresAt, scopeKey, value.max_acts_per_day ?? null, DEFAULT_MAX_ACTS_PER_DAY]
        );
        const written = rows[0] as SituationAutonomyPolicy;
        if (grant !== undefined) await grant.audit(client, { kind: "granted", identity: identity as IdentityContext, domain: value.domain, memory_space: memorySpace, scope_key: scopeKey, before, after: written });
        if (!plan.brake) await assertInTime(client);
        return written;
      }),
    { brake, calledAt });
  }

  /**
   * WP-AUTONOMY1: målet og de rendrete parametrene for en binding (kun med `autonomyGrant`). Plassholderne får eksempelverdier i riktig form, så skjemaet prøves slik den autonome kallet faktisk vil se det.
   */
  private assertGrantable(tenantId: string, actorPersonId: string, domain: string, toolId: string, action: string, parameters: Record<string, JsonValue>): void {
    const rendered = renderAutonomyParameters(parameters, {
      situation_id: "sit-00000000-0000-4000-8000-000000000000", source_open_loop_id: "biz-ol-00000000-0000-4000-8000-000000000000", domain, detection_key: `${domain}:sample`
    });
    if (rendered === null) throw new SituationAutonomyPlaceholderError("unresolved");
    assertGrantableBinding(toolId, action, this.definitionLookup?.(toolId, action) as { capability_class?: unknown; input_schema?: unknown } | undefined, rendered, { tenant_id: tenantId, person_id: actorPersonId });
  }

  /**
   * WP-AUTONOMY1: gjenoppretter det SISTE tilbakekallet for (rom, domene) slik bindingene sto da de ble slettet (handling, parametre, av/på, utløp, døgntak og dagens forbruk). Alt eller ingenting, under domenelåsen:
   * hver binding prøves mot de SAMME vaktene som en ny, bare inn i et domene uten bindinger (identiske bindinger = allerede gjenopprettet, ingen endring), og revisjonsraden skrives i samme transaksjon.
   */
  async restoreAutonomyPolicies(tenantId: string, memorySpace: MemorySpace, domain: string, actorPersonId: string | undefined, identity?: IdentityContext): Promise<{ restored: boolean; scopes: string[] }> {
    this.assertAutonomyAuthority(actorPersonId);
    const grant = this.autonomyGrant;
    if (grant === undefined) throw new SituationAutonomyRestoreError("grant_not_configured");
    assertGrantIdentity(identity, actorPersonId);
    if (!isValidDomainName(domain)) throw new SituationEngineValidationError("domain", "invalid_domain_name");
    if (NEVER_ACT_DOMAINS.has(domain)) throw new SituationActDomainForbiddenError(domain);
    return withOwnerCommandLocks(this.pool, [domain], (assertInTime) =>
      withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const image = await grant.readRevoked(client, tenantId, memorySpace, domain);
        if (image === null) throw new SituationAutonomyRestoreError("nothing_to_restore");
        if (!image.complete) throw new SituationAutonomyRestoreError("image_incomplete");
        for (const binding of image.bindings) {
          this.assertRestorable(tenantId, actorPersonId as string, domain, binding);
          await this.assertOwnerIsMember(client, tenantId, binding.parameters);
        }
        const scopes = image.bindings.map((b) => b.scope_key).sort();
        const existing = (await client.query(
          `SELECT * FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 FOR UPDATE`, [tenantId, memorySpace, domain]
        )).rows as SituationAutonomyPolicy[];
        if (existing.length > 0) {
          if (sameBindings(existing, image.bindings)) return { restored: false, scopes };
          throw new SituationAutonomyRestoreError("domain_has_bindings");
        }
        const written: SituationAutonomyPolicy[] = [];
        for (const b of image.bindings) {
          const { rows } = await client.query(
            `INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, tool_id, action, parameters, enabled, actor_person_id, expires_at, scope_key, max_acts_per_day, acts_window_start, acts_in_window)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
            [tenantId, memorySpace, domain, b.tool_id, b.action, JSON.stringify(b.parameters), b.enabled, actorPersonId, b.expires_at, b.scope_key, b.max_acts_per_day, b.acts_window_start, b.acts_in_window]
          );
          written.push(rows[0] as SituationAutonomyPolicy);
        }
        await grant.audit(client, { kind: "restored", identity: identity as IdentityContext, domain, memory_space: memorySpace, after: written, source_audit_id: image.source_audit_id });
        await assertInTime(client);
        return { restored: true, scopes };
      })
    );
  }

  /** WP-AUTONOMY1: en gjenopprettet binding må bestå de samme vaktene som en ny (utløpstiden beholdes slik den var: en utløpt binding er uvirksom og kan fortsatt være et unntak fra den brede). */
  private assertRestorable(tenantId: string, actorPersonId: string, domain: string, binding: RevokedAutonomyBinding): void {
    const bindBlock = autonomyBindBlocker(binding.tool_id, binding.action, this.definitionLookup);
    if (bindBlock !== null) throw new SituationActActionForbiddenError(bindBlock.tool_id, bindBlock.action, bindBlock.code);
    const scope = describeScope(binding.scope_key);
    if (scope === null || scopeKeyFor(domain, scope.kind === "rule" ? { rule: scope.rule } : scope.kind === "category" ? { category: scope.category } : {}) !== binding.scope_key) {
      throw new SituationAutonomyRestoreError("image_incomplete");
    }
    const used = new Set<string>();
    collectPlaceholders(binding.parameters, used);
    for (const name of used) {
      if (!(AUTONOMY_PLACEHOLDERS as readonly string[]).includes(name)) throw new SituationAutonomyPlaceholderError(name);
    }
    const blocker = autonomyBindingBlocker(binding.tool_id, binding.action);
    if (blocker !== null) throw new SituationAutonomyUnbindableError(binding.tool_id, binding.action, blocker);
    this.assertGrantable(tenantId, actorPersonId, domain, binding.tool_id, binding.action, binding.parameters);
  }

  /** WP-AUTONOMY1: en `owner_person_id` i parametrene må være et brukbart medlem av bindingens tenant (oppfølgingen tildeles aldri en utenforstående). */
  private async assertOwnerIsMember(client: pg.PoolClient, tenantId: string, parameters: Record<string, JsonValue>): Promise<void> {
    const owner = parameters["owner_person_id"];
    if (owner === undefined || owner === null) return;
    const found = await client.query(`SELECT 1 FROM person_tenants pt WHERE pt.tenant_id = $1 AND pt.person_id = $2 AND ${USABLE_MEMBERSHIP_SQL}`, [tenantId, String(owner)]);
    if (found.rows.length === 0) throw new SituationAutonomyGrantRefusedError("owner_not_in_tenant");
  }

  /** `true` hvis minst én binding ble fjernet. Se `clearAutonomyPolicyScopes` for hva som fjernes. */
  async clearAutonomyPolicy(tenantId: string, memorySpace: MemorySpace, domain: string, actorPersonId: string | undefined, scope?: AutonomyScopeInput, identity?: IdentityContext): Promise<boolean> {
    return (await this.clearAutonomyPolicyScopes(tenantId, memorySpace, domain, actorPersonId, scope, identity)).length > 0;
  }

  /**
   * Tilbakekall av eierens binding(er) for domenet; returnerer skopnøklene som faktisk ble fjernet (sortert; tom = ingenting fantes).
   *  - UTEN `scope` = DOMENEBREDT TILBAKEKALL (WP-G4b fiks-runde 1, FIX-2/2b, Q-G4-15): fjerner ALLE bindingsrader i (tenant, rom, domene) - den brede OG alle regel-/kategoribindinger - i ÉN setning (én transaksjon) under domenelåsen
   *    som `actOn()` også holder. Dermed kan ingen smal binding utføre noe etterpå før eieren eksplisitt har gitt en NY binding; taket (en avslått/utløpt bred rad) kan ikke «forsvinne» og gjenopplive smale bindinger.
   *    (Før hadde domenet én rad, så dette er den samme virkningen som på main.)
   *  - MED `scope` (`rule` eller `category`) fjernes akkurat den ene regel-/kategoribindingen; den brede og de øvrige smale står urørt.
   *  - En skopet fjerning som gjør effektiv autonomi VIDERE krever samme myndighet som å gi (`assertWideningRemoval`); det gjelder enhver skopet fjerning under en bredere rad (domenebred, eller regelens kategorirad), også når den er
   *    avslått eller utløpt (`removalWidens`). Domenebredt tilbakekall fjerner alt og utvider aldri.
   */
  async clearAutonomyPolicyScopes(tenantId: string, memorySpace: MemorySpace, domain: string, actorPersonId: string | undefined, scope?: AutonomyScopeInput, identity?: IdentityContext, origin: { modelServed?: boolean } = {}): Promise<string[]> {
    const calledAt = Date.now();
    this.assertAutonomyAuthority(actorPersonId);
    const scopeKey = scopeKeyFor(domain, scope);
    const domainWide = scopeKey === DOMAIN_WIDE_SCOPE;
    // Domenebredt tilbakekall og innsnevrende fjerninger er bremser (venter til de lander); en utvidende fjerning har eierfristen. Valgt på radene slik de er nå, og vurdert på nytt under låsen.
    const brake = domainWide || !(await withMemoryTransaction(this.pool, tenantId, [memorySpace], (client) => this.scopedRemovalWidens(client, tenantId, memorySpace, domain, scopeKey, "")));
    return withOwnerCommandLocks(this.pool, [domain], (assertInTime) =>
      withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const widens = !domainWide && (await this.scopedRemovalWidens(client, tenantId, memorySpace, domain, scopeKey, " FOR UPDATE"));
        if (widens) assertWideningRemoval(identity, actorPersonId, { modelServed: origin.modelServed === true, requireStepUp: this.stepUpForWidening });
        // WP-H3 (N6): `RETURNING *` gir de HELE radene som faktisk ble slettet (til revisjonen), ikke bare skopnøklene.
        const { rows } = domainWide
          ? await client.query(`DELETE FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 RETURNING *`, [tenantId, memorySpace, domain])
          : await client.query(`DELETE FROM situation_autonomy_policies WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND scope_key = $4 RETURNING *`, [tenantId, memorySpace, domain, scopeKey]);
        const removed = rows as SituationAutonomyPolicy[];
        if (this.autonomyClearAudit !== undefined && removed.length > 0) {
          // Fail-closed: en konfigurert revisjonskrok uten betrodd identitet, eller en som kaster, ruller HELE slettingen tilbake (samme transaksjon).
          if (identity === undefined) throw new Error("autonomy_clear_audit_identity_missing");
          await this.autonomyClearAudit(client, { identity, domain, memory_space: memorySpace, removed });
        }
        if (widens) await assertInTime(client);
        return removed.map((r) => r.scope_key).sort();
      }),
    { brake, calledAt });
  }

  /**
   * Auto-ACT: for hver åpen, uclaimet situasjon i stadiet `suggest` hvis
   * domene har en AKTIVERT policy, kall `actOn()` med policyens binding.
   * Parametrene er policyens statiske parametre pluss situasjonens EGNE
   * IMMUTABLE identifikatorer (`situation_id`, `source_open_loop_id`) -
   * ALDRI `reason` (muterbar => ville brutt `act_operation_fingerprint` ved
   * en retry). Feil per situasjon isoleres; en pauset situasjon / en claim
   * tatt av en annen kaller i mellomtiden telles som `skipped`.
   */
  /** Én logglinje per (tenant, space, domene, handling) og prosess: en blokkert binding skal være synlig uten å fylle loggen hvert tikk. */
  private readonly loggedBlockedBindings = new Set<string>();
  private logBlockedBinding(tenantId: string, memorySpace: MemorySpace, domain: string, toolId: string, action: string, code: AutonomyActionBlock["code"] = "physical_action_not_bindable"): void {
    const key = `${tenantId}|${memorySpace}|${domain}|${toolId}.${action}|${code}`;
    if (this.loggedBlockedBindings.has(key) || this.loggedBlockedBindings.size > 500) return;
    this.loggedBlockedBindings.add(key);
    console.error(JSON.stringify({ msg: "situation_auto_act_blocked", tenant_id: tenantId, memory_space_id: memorySpace, domain, tool_id: toolId, action, code }));
  }

  async autoActPending(tenantId: string, memorySpace: MemorySpace, gateway: ToolGateway, identity: IdentityContext, options: { maxAgeMs?: number } = {}): Promise<AutoActResult> {
    if (identity.tenant_id !== tenantId || identity.memory_space_id !== memorySpace) {
      throw new SituationActScopeMismatchError(tenantId, memorySpace, identity.tenant_id, identity.memory_space_id);
    }
    const result: AutoActResult = { attempted: 0, succeeded: 0, denied: 0, skipped: 0 };
    // WP-G4 fiks-runde (A-MEDIUM-4): FERSKHETSVINDU - kun situasjoner som er evaluert/observert innen vinduet er kandidater (standard 1 time; en gammel `suggest` utføres aldri når eieren senere binder domenet).
    const maxAgeSeconds = Math.max(1, (options.maxAgeMs ?? DEFAULT_AUTO_ACT_MAX_AGE_MS) / 1000);
    // WP-SECFIX9 (T2): utvalgsrekkefølgen er RUNDGANG mellom (domene, regel)-partisjoner (den effektive bindingen avgjøres av domene og regel), og eldst først INNEN en partisjon. Rekkefølgen gjelder både skannvinduet (LIMIT)
    // og forsøksbudsjettet (forsøkene tas i utvalgsrekkefølge), så ett flommet domene/én flommet regel kan ikke fylle vinduet eller budsjettet alene. `situation_id` er kun en deterministisk tiebryter.
    const situationsInReach = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT s.* FROM situations s
         WHERE s.tenant_id = $1 AND s.memory_space_id = $2 AND s.status = 'open'
           AND s.stage = 'suggest' AND s.act_idempotency_key IS NULL
           AND NOT (s.domain = ANY($3::text[]))
           AND s.updated_at >= now() - make_interval(secs => $4::double precision)
           AND EXISTS (
             SELECT 1 FROM situation_autonomy_policies p
             WHERE p.tenant_id = s.tenant_id AND p.memory_space_id = s.memory_space_id AND p.domain = s.domain
               AND p.enabled AND (p.expires_at IS NULL OR p.expires_at > now())
               AND (p.acts_window_start IS DISTINCT FROM (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') OR p.acts_in_window < p.max_acts_per_day)
           )
         ORDER BY row_number() OVER (PARTITION BY s.domain, s.rule_key ORDER BY s.opened_at ASC, s.situation_id ASC), s.opened_at ASC, s.situation_id ASC
         LIMIT $5::integer`,
        [tenantId, memorySpace, [...NEVER_ACT_DOMAINS], maxAgeSeconds, AUTO_ACT_SCAN_LIMIT]
      );
      return rows as Situation[];
    });
    // WP-G4b K2 (D-484): UTVALGET løser den EFFEKTIVE bindingen per situasjon (regel > kategori > domene; en smalere binding gir aldri mer enn den brede). En situasjon uten aktiv, gjeldende binding er ikke en kandidat
    // (ikke talt, som før). Alle utvalgene gjøres FØR noe utføres, slik at «eieren endrer bindingen midt i løpet» fortsatt oppdages av re-verifiseringen under.
    const candidates: Array<{ situation: Situation; policy_tool_id: string; policy_action: string; scope_key: string }> = [];
    for (const situation of situationsInReach) {
      const selected = await this.effectiveBinding(tenantId, memorySpace, situation.domain, situation.rule_key ?? null);
      if (selected.kind === "binding") candidates.push({ situation, policy_tool_id: selected.row.tool_id, policy_action: selected.row.action, scope_key: selected.row.scope_key });
    }
    // WP-SECFIX9 (T2): bindinger (domene + skop) som nådde døgntaket i dette løpet; resten av bindingens kandidater hoppes over uten å røre claim-vakten (fail-closed resten av døgnet).
    const cappedBindings = new Set<string>();
    let capped = 0;
    for (const entry of candidates) {
      // WP-SECFIX9 (T2): tak per sveip - uansett antall bindinger utføres høyst `MAX_AUTO_ACT_PER_SWEEP` autonome handlinger per (tenant, rom) og løp. Resten står i køen til neste løp.
      if (result.attempted >= MAX_AUTO_ACT_PER_SWEEP) break;
      const candidate = entry.situation;
      const bindingId = `${candidate.domain}|${entry.scope_key}`;
      if (cappedBindings.has(bindingId)) {
        capped += 1;
        continue;
      }
      // WP-G4: bindingen re-verifiseres RETT FØR hvert kall (ikke bare ved utvalget): en binding som er tilbakekalt, deaktivert, utløpt eller endret i mellomtiden gir INGEN ACT for denne situasjonen.
      const resolved = await this.effectiveBinding(tenantId, memorySpace, candidate.domain, candidate.rule_key ?? null);
      const live = resolved.kind === "binding" ? { tool_id: resolved.row.tool_id, action: resolved.row.action, parameters: resolved.row.parameters } : undefined;
      if (live === undefined || live.tool_id !== entry.policy_tool_id || live.action !== entry.policy_action) {
        result.skipped += 1;
        continue;
      }
      // WP-G4b K1 (D-484): samme vakt + default-deny (`autonomy_bindable` på definisjonen i registeret som faktisk utfører handlingen). En lagret binding til en handling som ikke (lenger) er bindbar feiler LUKKET: ingen lås,
      // ingen claim, ingen gateway-kall, og bindingen SLETTES ALDRI (den vises til eieren med `blocked_code` i `listAutonomyPolicies`); én logglinje per binding og prosess.
      const physical = autonomyBindBlocker(live.tool_id, live.action, (t, a) => gateway.get(t, a));
      if (physical !== null) {
        this.logBlockedBinding(tenantId, memorySpace, candidate.domain, live.tool_id, live.action, physical.code);
        result.skipped += 1;
        continue;
      }
      // Policyens parametre rendres med situasjonens IMMUTABLE identifikatorer
      // (aldri injisert som ekstra nøkler - verktøyenes strenge input-skjemaer
      // avgjør selv hvilke felt som finnes). Manglende verdi => hopp over.
      // WP-G4: parametrene er de LEVENDE (re-verifiserte) fra bindingen, ikke øyeblikksbildet fra utvalget: endrer eieren målet/parametrene midt i løpet, gjelder det siste valget.
      const parameters = renderAutonomyParameters(live.parameters, candidate);
      if (parameters === null) {
        result.skipped += 1;
        continue;
      }
      try {
        const outcome = await this.actOn(
          tenantId,
          memorySpace,
          candidate.situation_id,
          { tool_id: entry.policy_tool_id, action: entry.policy_action, parameters, idempotency_key: "auto-act" },
          gateway,
          identity,
          { autoActGuard: { max_age_seconds: maxAgeSeconds } }
        );
        result.attempted += 1;
        if (outcome.tool_result.ok) result.succeeded += 1;
        else result.denied += 1;
      } catch (err) {
        if (err instanceof SituationAutoActCapReachedError) {
          // WP-SECFIX9 (T2): bindingens døgntak er nådd (markøren er committet i claim-transaksjonen). Ingen claim, intet kall; bindingens øvrige kandidater i dette løpet hoppes over.
          cappedBindings.add(bindingId);
          capped += 1;
          continue;
        }
        if (
          err instanceof SituationDomainPausedError ||
          err instanceof SituationActAlreadyClaimedError ||
          err instanceof SituationActInFlightError ||
          err instanceof SituationActOperationMismatchError ||
          err instanceof SituationActDomainForbiddenError ||
          err instanceof SituationActActionForbiddenError ||
          err instanceof SituationAutonomyBindingChangedError ||
          err instanceof SituationActStaleError ||
          // A-MEDIUM-5: domenelåsen er opptatt for lenge (kø full/ventetid) - ikke utført, prøves igjen neste tikk
          err instanceof DomainLockBusyError
        ) {
          result.skipped += 1;
          continue;
        }
        throw err;
      }
    }
    // WP-SECFIX9 (T2): en binding som ALLEREDE er full (taket ble nådd NØYAKTIG i et tidligere løp samme døgn, uten at noe ble avvist) har ingen kandidater i utvalget over (kapasitetsfilteret), så `actOn` nås aldri og `cap_reached_at` settes aldri.
    // Marker derfor fulle bindinger (aktiv, ikke utløpt, dagens vindu, teller >= tak) som har minst ett ferskt, åpent, uclaimet forslag i domenet (samme vilkår og ferskhetsvindu som utvalget), slik at taksvarselet (ett per binding og døgn)
    // også kommer når taket ble nådd i et tidligere løp. Vilkåret er på domenenivå: finnes det ventende forslag i domenet, kan varselet bli sant men overflødig for en full skop-binding når forslagene hører til et annet skop.
    const waitingOnFull = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rowCount } = await client.query(
        `UPDATE situation_autonomy_policies p SET cap_reached_at = COALESCE(p.cap_reached_at, now())
         WHERE p.tenant_id = $1 AND p.memory_space_id = $2 AND p.enabled AND (p.expires_at IS NULL OR p.expires_at > now())
           AND p.acts_window_start = (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AND p.acts_in_window >= p.max_acts_per_day AND p.cap_reached_at IS NULL
           AND EXISTS (
             SELECT 1 FROM situations s
             WHERE s.tenant_id = p.tenant_id AND s.memory_space_id = p.memory_space_id AND s.domain = p.domain AND s.status = 'open' AND s.stage = 'suggest' AND s.act_idempotency_key IS NULL
               AND NOT (s.domain = ANY($3::text[])) AND s.updated_at >= now() - make_interval(secs => $4::double precision)
           )`,
        [tenantId, memorySpace, [...NEVER_ACT_DOMAINS], maxAgeSeconds]
      );
      return rowCount ?? 0;
    });
    if (capped > 0 || waitingOnFull > 0) {
      if (capped > 0) result.capped = capped;
      // Eieren skal få VITE det i samme løp (leveringssteget kjører FØR auto-ACT i sveipen): ETT evidens-først-varsel per binding og døgn. Best effort - en feil her endrer ikke utfallet; samme varsel prøves i neste leveringssyklus.
      try {
        await this.deliverAutoActCapNotices(tenantId, memorySpace, gateway, identity, { delivered: 0, reconciled_from_evidence: 0, pending: 0, evidence_mismatch: 0, deferred: 0, paused: 0 });
      } catch (err) {
        console.error(JSON.stringify({ msg: "situation_auto_act_cap_notice_failed", tenant_id: tenantId, memory_space_id: memorySpace, error: redactForLog(err, 300) }));
      }
    }
    return result;
  }

  /**
   * D-160: kildebasert løsning - situasjoner hvis kilde-open-loop er løst,
   * løses (uten å røre claim-feltene; en løst situasjon med et fullført ACT
   * beholder sin historikk). Idempotent: kun `status = 'open'`-rader treffes.
   */
  async resolveForResolvedSources(tenantId: string, memorySpace: MemorySpace, resolvedOpenLoopIds: readonly string[]): Promise<number> {
    if (resolvedOpenLoopIds.length === 0) return 0;
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rowCount } = await client.query(
        `UPDATE situations SET status = 'resolved', resolved_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND memory_space_id = $2 AND status = 'open' AND source_open_loop_id = ANY($3::text[])`,
        [tenantId, memorySpace, [...resolvedOpenLoopIds]]
      );
      return rowCount ?? 0;
    });
  }

  /**
   * D-195 (infra-slice): generalisert kildebasert løsning for BROER SOM IKKE
   * bruker `source_open_loop_id` (kun business-open-loop-broen gjør det -
   * `resolveForResolvedSources()` over forblir dens metode, uendret).
   * Kontrakten er "gi meg de detection_key-ene kilden akkurat nå anser
   * AKTIVE for dette domenet" - alt ANNET åpent i domenet resolveres, fordi
   * kilden ikke lenger rapporterer det som aktivt. Trygt selv med en TOM
   * liste (resolverer ALT åpent i domenet - korrekt når kilden genuint har
   * null aktive elementer akkurat nå); risikoen er utelukkende hos KALLEREN:
   * kalles denne KUN etter en bekreftet vellykket kildelesning (aldri etter
   * en feilet/delvis lesning) - se `sweep.ts` sitt try/catch rundt selve
   * kildelesningen, som hopper over BÅDE ingest og resolve ved feil.
   */
  async resolveStaleForDomain(tenantId: string, memorySpace: MemorySpace, domain: string, activeDetectionKeys: readonly string[]): Promise<number> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rowCount } = await client.query(
        `UPDATE situations SET status = 'resolved', resolved_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND status = 'open'
           AND NOT (detection_key = ANY($4::text[]))`,
        [tenantId, memorySpace, domain, [...activeDetectionKeys]]
      );
      return rowCount ?? 0;
    });
  }
}
