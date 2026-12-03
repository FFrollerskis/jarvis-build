import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_EVENT_ACTIONS, SecurityEventSchema, SecurityEventScopeSchema, maxSecurityRisk, securityRiskRank,
  type MinimumResponseIntent, type SecurityEvent, type SecurityEventAction, type SecurityEventScope, type SecurityRisk, type SecurityRuleId
} from "@jarvis/contracts";

/**
 * WP-MC13a K3: REGELMOTOREN (Alert Engine) for Security Event Plane. Ren og deterministisk: ingen I/O (ingen database, nettverk, filsystem, klokke eller tilfeldighet), ingen modell, ingen embedding. Klokken er et parameter
 * (`now`), så to kjøringer med samme input gir byte-identisk resultat uansett rekkefølge på hendelsene.
 *
 * Reglene er DATA (`SECURITY_RULES`), ikke prompt: en modell kan verken skrive, endre, hoppe over eller undertrykke dem. Terskler og vinduer kan KUN endres i kode/konfigurasjon (`SecurityRuleConfig`), og konfigurasjonen er
 * begrenset til intervaller som aldri kan gjøre en regel praktisk talt død (en øvre grense på terskelen, en nedre grense på vinduet, OG en grense på forholdet terskel/vindu: en regel kan ikke bli mer enn 4 ganger svakere enn standarden):
 * det finnes ingen `enabled`-bryter og ingen vei til å senke alvor eller fjerne en intensjon.
 *
 * Tre regelslag:
 *  - `each`: ett varsel PER hendelse (nøkkel `regel:hendelses-id`); hver forekomst er i seg selv et signal (gjenoppretting, break-glass, hemmelighetsanomali ...).
 *  - `windowed`: terskel N innen vinduet W per gruppe (tenant, tenant+aktør eller tenant+rate-limit-klasse). Vinduet er HALVÅPENT og slutter ved `now`: en hendelse med alder STRENGT UNDER W er inne, alder lik W er ute (testet ±1 ms).
 *    Nøkkelen er `regel:gruppe:bucket` der bucket = gulvet av (siste hendelses tid / W): samme situasjon gir samme nøkkel (ett varsel som vokser), en situasjon som varer inn i neste vindu gir ÉN ny nøkkel (ett varsel per vindu, ingen flom).
 *    Tiden en hendelse regnes på er EFFEKTIV tid: produsentens `occurred_at`, eller (når recorderen oppgir `effective_ms`) `max(occurred_at, recorded_at - skjevhet)`, så en baklengs-datert hendelse ikke unngår terskelen (A-L5, B LOW 4).
 *    VARSELSTORM: en regel med én gruppe per aktør (`scope_actor`) gir høyst `storm_group_limit` (standard 5) enkeltvarsler per scope og vindu; flere aktører enn det oppsummeres i ÉTT `alert_storm`-varsel (antall = antall aktører), ikke ett varsel og én sending per aktør (A-L7).
 *  - `synthetic`: lages ikke fra hendelser her (`unknown_event` lages av motoren selv ved ugyldig input, `channel_failure` av recorderen).
 *
 * FAIL-CLOSED: en hendelse motoren ikke kjenner (ukjent handling, ugyldig form), en input som ikke er en liste, en ugyldig klokke, for mange hendelser eller en hendelse langt frem i tid er ALDRI stille ignorert: den gir et
 * høy-alvor varsel `unknown_event` (én per kode, scope og time). Alvor kan bare løftes av hendelsenes egen risiko (maks av regelens gulv og høyeste risiko i settet), aldri senkes.
 */

/** Maks antall gyldige hendelser en kjøring vurderer (de NYESTE; resten meldes med `input_too_large`). Recorderen henter aldri flere enn dette. */
export const SECURITY_RULE_MAX_EVENTS = 5_000;
/** En hendelse så langt frem i tid regnes som klokkeavvik: den vurderes som «nå», men gir i tillegg et `unknown_event`-varsel (`future_event`). */
export const SECURITY_RULE_FUTURE_SKEW_MS = 5 * 60_000;
/** Skjevheten for EFFEKTIV tid: en hendelse regnes aldri som eldre enn «lagret nå minus dette» (en produsent kan ikke bakdatere seg forbi et terskelvindu). */
export const SECURITY_RULE_EFFECTIVE_SKEW_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
/** En regel kan ikke gjøres mer enn dette antall ganger svakere enn standarden (terskel per tid). */
const MAX_RATE_WEAKENING = 4;
/** Nullstilt UUID: «første hendelse» for et varsel av ugyldig input som ikke har en brukbar id. */
export const SECURITY_ZERO_EVENT_ID = "00000000-0000-0000-0000-000000000000";
const MAX_DATE_MS = 8.64e15;

export type SecurityRuleMode = "each" | "windowed" | "synthetic";

export interface SecurityRuleDefinition {
  readonly id: SecurityRuleId;
  /** Raden i HF3 §11.1-tabellen (1-9), eller null for regler som ikke er en rad i tabellen (§11.3 og hjelperegler). */
  readonly plan_row: number | null;
  readonly mode: SecurityRuleMode;
  /** Hendelseshandlingene som mater regelen. */
  readonly actions: readonly SecurityEventAction[];
  /** Alvorsgulv: varselet er minst så alvorlig. Hendelsenes risiko kan løfte det. */
  readonly severity: SecurityRisk;
  /** Grunnresponsen (intensjonene) - kan utvides av `extraIntents`, aldri redusert. */
  readonly intents: readonly MinimumResponseIntent[];
  /** Kun terskelregler: hvordan hendelsene grupperes. */
  readonly group?: "scope" | "scope_actor" | "scope_limit_class";
}

const rule = (def: SecurityRuleDefinition): SecurityRuleDefinition => Object.freeze({ ...def, actions: Object.freeze([...def.actions]), intents: Object.freeze([...def.intents]) });

/**
 * Regeltabellen. Rekkefølgen er sorteringsrekkefølgen for varsler. Forventet respons per rad står i testen `wpmc13a-rules.test.ts` (skrevet uavhengig av denne tabellen).
 */
export const SECURITY_RULES: readonly SecurityRuleDefinition[] = Object.freeze([
  rule({ id: "class_d_repeated_deny", plan_row: 1, mode: "windowed", actions: ["class_d.deny", "class_d.replay"], severity: "high", intents: ["rate_limit", "notify_owner", "notify_security_channel", "preserve_evidence"], group: "scope" }),
  rule({ id: "recovery_or_passkey", plan_row: 2, mode: "each", actions: ["recovery.request", "passkey.enroll"], severity: "critical", intents: ["notify_security_channel", "elevate_risk"] }),
  rule({ id: "break_glass", plan_row: 3, mode: "each", actions: ["break_glass.start", "break_glass.end"], severity: "critical", intents: ["notify_owner", "notify_security_channel", "preserve_evidence", "session_review"] }),
  rule({ id: "device_change", plan_row: 4, mode: "each", actions: ["device.enroll", "device.revoke"], severity: "medium", intents: ["notify_owner"] }),
  rule({ id: "device_enrollment_burst", plan_row: 4, mode: "windowed", actions: ["device.enroll"], severity: "high", intents: ["notify_owner", "pause_class_d"], group: "scope" }),
  rule({ id: "org_switch_burst", plan_row: 5, mode: "windowed", actions: ["org.switch"], severity: "medium", intents: ["notify_owner", "elevate_risk", "session_review"], group: "scope_actor" }),
  rule({ id: "tenant_escape_attempt", plan_row: 5, mode: "each", actions: ["tenant.escape_attempt"], severity: "high", intents: ["notify_owner", "elevate_risk", "session_review"] }),
  rule({ id: "secret_resolution_anomaly", plan_row: 6, mode: "each", actions: ["secret.resolution_anomaly"], severity: "high", intents: ["notify_security_channel", "deny_scope_mismatch"] }),
  rule({ id: "finance_signal", plan_row: 7, mode: "each", actions: ["finance.threshold", "finance.new_payee", "finance.cross_company"], severity: "high", intents: ["notify_owner", "preserve_evidence", "elevate_risk"] }),
  rule({ id: "auth_failures", plan_row: 8, mode: "windowed", actions: ["auth.login_failed", "auth.step_up_failed"], severity: "high", intents: ["rate_limit", "notify_owner"], group: "scope_actor" }),
  rule({ id: "audit_checkpoint_failure", plan_row: 9, mode: "each", actions: ["audit.checkpoint_failure"], severity: "critical", intents: ["notify_security_channel", "health_alert"] }),
  rule({ id: "rate_limit_repeated_deny", plan_row: null, mode: "windowed", actions: ["rate_limit.repeated_deny"], severity: "medium", intents: ["rate_limit", "notify_owner"], group: "scope_limit_class" }),
  rule({ id: "event_flood", plan_row: null, mode: "windowed", actions: ["plane.flood"], severity: "high", intents: ["notify_owner", "notify_security_channel", "preserve_evidence"], group: "scope" }),
  rule({ id: "alert_storm", plan_row: null, mode: "synthetic", actions: [], severity: "high", intents: ["rate_limit", "notify_owner", "notify_security_channel", "preserve_evidence"] }),
  rule({ id: "unknown_event", plan_row: null, mode: "synthetic", actions: [], severity: "high", intents: ["notify_security_channel", "preserve_evidence", "health_alert"] }),
  rule({ id: "channel_failure", plan_row: null, mode: "synthetic", actions: [], severity: "medium", intents: ["health_alert"] })
]);

const RULE_INDEX: ReadonlyMap<SecurityRuleId, number> = new Map(SECURITY_RULES.map((r, i) => [r.id, i]));

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Konfigurasjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type WindowedSecurityRuleId = "class_d_repeated_deny" | "device_enrollment_burst" | "org_switch_burst" | "auth_failures" | "rate_limit_repeated_deny" | "event_flood";

export interface SecurityRuleOverride {
  window_ms?: number;
  threshold?: number;
}
export interface SecurityRuleConfig {
  rules?: Partial<Record<WindowedSecurityRuleId, SecurityRuleOverride>>;
  /** Høyst så mange enkeltvarsler (aktør-grupper) per regel, scope og vindu før resten oppsummeres i ett `alert_storm`-varsel (1-50, standard 5). */
  storm_group_limit?: number;
}
export interface ResolvedSecurityRuleConfig {
  readonly rules: Readonly<Record<WindowedSecurityRuleId, Readonly<{ window_ms: number; threshold: number }>>>;
  readonly storm_group_limit: number;
}

/** Kastes når en konfigurasjon er ugyldig. Meldingen har kun en kode og regelnavnet (aldri verdien): en ødelagt konfigurasjon er en oppstartsfeil, ikke et stille svakere regelsett. */
export class SecurityRuleConfigError extends Error {
  constructor(readonly code: string, readonly rule?: string) {
    super(rule === undefined ? `security_rule_config_invalid:${code}` : `security_rule_config_invalid:${code}:${rule}`);
    this.name = "SecurityRuleConfigError";
  }
}

interface Bounds {
  readonly window_ms: readonly [number, number];
  readonly threshold: readonly [number, number];
}
/**
 * Standard og tillatte intervaller per terskelregel. Øvre terskelgrense og nedre vindusgrense gjør at ingen konfigurasjon kan gjøre en regel praktisk talt død, og forholdet terskel/vindu kan ikke bli mer enn `MAX_RATE_WEAKENING` ganger
 * svakere enn standarden (vindu 60 s og terskel 10 for klasse D-nekt ville vært 33 ganger svakere: avvist). `event_flood` har terskelen låst til 1: flomveien lagrer alltid nøyaktig én markør per vindu, og en høyere terskel ville gjort flomvarselet til unntaket.
 */
const WINDOWED_DEFAULTS: Readonly<Record<WindowedSecurityRuleId, { window_ms: number; threshold: number; bounds: Bounds }>> = {
  class_d_repeated_deny: { window_ms: 10 * 60_000, threshold: 3, bounds: { window_ms: [60_000, HOUR_MS], threshold: [1, 10] } },
  device_enrollment_burst: { window_ms: HOUR_MS, threshold: 3, bounds: { window_ms: [5 * 60_000, 24 * HOUR_MS], threshold: [2, 10] } },
  org_switch_burst: { window_ms: 10 * 60_000, threshold: 6, bounds: { window_ms: [60_000, HOUR_MS], threshold: [2, 50] } },
  auth_failures: { window_ms: 10 * 60_000, threshold: 5, bounds: { window_ms: [60_000, HOUR_MS], threshold: [2, 20] } },
  rate_limit_repeated_deny: { window_ms: HOUR_MS, threshold: 1, bounds: { window_ms: [60_000, 24 * HOUR_MS], threshold: [1, 10] } },
  event_flood: { window_ms: HOUR_MS, threshold: 1, bounds: { window_ms: [60_000, 24 * HOUR_MS], threshold: [1, 1] } }
};
const WINDOWED_IDS = Object.keys(WINDOWED_DEFAULTS) as WindowedSecurityRuleId[];
const STORM_LIMIT_BOUNDS: readonly [number, number] = [1, 50];
const DEFAULT_STORM_GROUP_LIMIT = 5;

function deepFreezeRules(rules: Record<WindowedSecurityRuleId, { window_ms: number; threshold: number }>): ResolvedSecurityRuleConfig["rules"] {
  for (const id of WINDOWED_IDS) Object.freeze(rules[id]);
  return Object.freeze(rules);
}

export const DEFAULT_SECURITY_RULE_CONFIG: ResolvedSecurityRuleConfig = Object.freeze({
  rules: deepFreezeRules(Object.fromEntries(WINDOWED_IDS.map((id) => [id, { window_ms: WINDOWED_DEFAULTS[id].window_ms, threshold: WINDOWED_DEFAULTS[id].threshold }])) as Record<WindowedSecurityRuleId, { window_ms: number; threshold: number }>),
  storm_group_limit: DEFAULT_STORM_GROUP_LIMIT
});

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * Løser konfigurasjonen mot standardene og validerer den STRENGT: kun nøklene `rules` og `storm_group_limit`, kun terskelreglene, kun `window_ms`/`threshold` som heltall innenfor regelens intervall OG innenfor forholdsgrensen (terskel per tid
 * høyst fire ganger standardens). Alt annet (ukjent nøkkel, `enabled`, `severity`, en regel som ikke er en terskelregel, tall utenfor intervallet) kaster `SecurityRuleConfigError`. Utelatt konfigurasjon gir standardene.
 */
export function resolveSecurityRuleConfig(config?: unknown): ResolvedSecurityRuleConfig {
  if (config === undefined) return DEFAULT_SECURITY_RULE_CONFIG;
  if (!isPlainObject(config)) throw new SecurityRuleConfigError("config_not_object");
  for (const key of Object.keys(config)) if (key !== "rules" && key !== "storm_group_limit") throw new SecurityRuleConfigError("unknown_config_key");
  const stormLimitRaw = config["storm_group_limit"];
  let stormLimit = DEFAULT_STORM_GROUP_LIMIT;
  if (stormLimitRaw !== undefined) {
    if (typeof stormLimitRaw !== "number" || !Number.isInteger(stormLimitRaw) || stormLimitRaw < STORM_LIMIT_BOUNDS[0] || stormLimitRaw > STORM_LIMIT_BOUNDS[1]) throw new SecurityRuleConfigError("storm_group_limit_out_of_range");
    stormLimit = stormLimitRaw;
  }
  const overrides = config["rules"];
  if (overrides !== undefined && !isPlainObject(overrides)) throw new SecurityRuleConfigError("rules_not_object");
  if (overrides === undefined && stormLimit === DEFAULT_STORM_GROUP_LIMIT) return DEFAULT_SECURITY_RULE_CONFIG;
  const merged: Record<string, { window_ms: number; threshold: number }> = {};
  for (const id of WINDOWED_IDS) merged[id] = { window_ms: WINDOWED_DEFAULTS[id].window_ms, threshold: WINDOWED_DEFAULTS[id].threshold };
  for (const [id, override] of Object.entries(overrides ?? {})) {
    if (!(WINDOWED_IDS as string[]).includes(id)) throw new SecurityRuleConfigError("not_a_windowed_rule", id.slice(0, 40));
    if (!isPlainObject(override)) throw new SecurityRuleConfigError("override_not_object", id);
    const bounds = WINDOWED_DEFAULTS[id as WindowedSecurityRuleId].bounds;
    for (const [field, value] of Object.entries(override)) {
      if (field !== "window_ms" && field !== "threshold") throw new SecurityRuleConfigError("unknown_override_key", id);
      const [min, max] = bounds[field];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new SecurityRuleConfigError(`${field}_out_of_range`, id);
      (merged[id] as { window_ms: number; threshold: number })[field] = value;
    }
    const def = WINDOWED_DEFAULTS[id as WindowedSecurityRuleId];
    const m = merged[id] as { window_ms: number; threshold: number };
    // threshold/window <= MAX_RATE_WEAKENING * default_threshold/default_window (heltallsaritmetikk, ingen flyttall)
    if (m.threshold * def.window_ms > MAX_RATE_WEAKENING * def.threshold * m.window_ms) throw new SecurityRuleConfigError("rate_too_weak", id);
  }
  return Object.freeze({ rules: deepFreezeRules(merged as Record<WindowedSecurityRuleId, { window_ms: number; threshold: number }>), storm_group_limit: stormLimit });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Evaluering
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Et varsel motoren mener bør finnes. Recorderen avgjør (via nøkkelen) om det er nytt, en utvidelse av et eksisterende eller allerede kjent. */
export interface SecurityAlertCandidate {
  rule_id: SecurityRuleId;
  scope: SecurityEventScope;
  dedupe_key: string;
  severity: SecurityRisk;
  first_event_id: string;
  count: number;
  window: { start: string; end: string };
  minimum_response: MinimumResponseIntent[];
  /** ALLE hendelsene som bidro (eldste først; aldri flere enn `SECURITY_RULE_MAX_EVENTS`): recorderen bruker det til å avgjøre om den nye hendelsen er med i varselet. Tom for varsler av ugyldig input uten brukbar id. */
  event_ids: string[];
}

export interface SecurityRuleEvaluation {
  alerts: SecurityAlertCandidate[];
  /** Unionen av alle varslenes intensjoner i kanonisk rekkefølge. */
  intents: MinimumResponseIntent[];
  /** Antall elementer i input som ikke var gyldige hendelser (hver gruppe gir ett `unknown_event`-varsel). */
  invalid: number;
}

/** Valgfri tilleggsinformasjon fra recorderen (motoren er ren: den leser ingen klokke og ingen database). */
export interface SecurityRuleEvaluationOptions {
  /** hendelses-id -> effektiv tid i ms (`max(occurred_at, recorded_at - skjevhet)`). Hendelser uten oppføring regnes på `occurred_at`. */
  effective_ms?: ReadonlyMap<string, number>;
}

export function securityScopeKey(scope: SecurityEventScope): string {
  return scope.kind === "org" ? `org:${scope.tenant_id}` : "platform";
}

const canonical = (set: ReadonlySet<MinimumResponseIntent>): MinimumResponseIntent[] => MINIMUM_RESPONSE_INTENTS.filter((i) => set.has(i));

interface Valid {
  event: SecurityEvent;
  /** Hendelsestidspunkt i ms (ikke klemt). */
  t: number;
  /** Effektivt tidspunkt: aldri etter `now` (en hendelse litt frem i tid regnes som nå). */
  te: number;
  scopeKey: string;
}

/** Betingede tillegg til grunnresponsen (aldri fjerning). */
function extraIntents(ruleId: SecurityRuleId, events: readonly Valid[]): MinimumResponseIntent[] {
  switch (ruleId) {
    case "device_change":
      // En innrulling flagget som høy/kritisk risiko av produsenten er «mistenkelig innrulling»: klasse D kan pauses.
      return events.some((v) => v.event.action === "device.enroll" && securityRiskRank(v.event.risk) >= securityRiskRank("high")) ? ["pause_class_d"] : [];
    case "auth_failures":
      // Feil på step-up-veien stenger step-up-stien (klasse D) til en eier har sett på det; rene innloggingsfeil rate-limites og varsles.
      return events.some((v) => v.event.action === "auth.step_up_failed") ? ["pause_class_d"] : [];
    default:
      return [];
  }
}

function candidate(def: SecurityRuleDefinition, scope: SecurityEventScope, dedupeKey: string, events: readonly Valid[]): SecurityAlertCandidate {
  let severity: SecurityRisk = def.severity;
  for (const v of events) severity = maxSecurityRisk(severity, v.event.risk);
  const intents = new Set<MinimumResponseIntent>([...def.intents, ...extraIntents(def.id, events)]);
  const first = events[0] as Valid;
  // Vinduet er hendelsenes EGNE tidspunkter (minste og største `occurred_at`), ikke første og siste i EFFEKTIV rekkefølge: rekkefølgen etter lagringstid kan avvike fra produsentens tid, og databasen krever vindu start <= slutt.
  let start = first.event.occurred_at;
  let end = first.event.occurred_at;
  for (const v of events) {
    if (v.event.occurred_at < start) start = v.event.occurred_at;
    if (v.event.occurred_at > end) end = v.event.occurred_at;
  }
  return {
    rule_id: def.id,
    scope,
    dedupe_key: dedupeKey,
    severity,
    first_event_id: first.event.event_id,
    count: events.length,
    window: { start, end },
    minimum_response: canonical(intents),
    event_ids: events.map((v) => v.event.event_id)
  };
}

function groupKey(def: SecurityRuleDefinition, v: Valid): string {
  switch (def.group) {
    case "scope_actor":
      return `${v.scopeKey}:${v.event.actor.kind}:${v.event.actor.ref}`;
    case "scope_limit_class":
      return `${v.scopeKey}:${v.event.detail?.limit_class ?? "unspecified"}`;
    default:
      return v.scopeKey;
  }
}

function toEpochMs(now: unknown): number | null {
  const ms = typeof now === "number" ? now : now instanceof Date ? now.getTime() : Number.NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

const byTime = (a: Valid, b: Valid): number => (a.te !== b.te ? a.te - b.te : a.event.event_id < b.event.event_id ? -1 : a.event.event_id > b.event.event_id ? 1 : 0);

interface UnknownGroup {
  code: string;
  scope: SecurityEventScope;
  firstEventId: string;
  count: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Sorteringsnøkkel for å beholde de NYESTE når input er urimelig stor: rå `occurred_at` (ISO-tekst sorterer kronologisk), og hendelses-id som tie-break (resultatet avhenger aldri av inputrekkefølgen). */
function rawKey(item: unknown, field: "occurred_at" | "event_id"): string {
  const value = typeof item === "object" && item !== null ? (item as Record<string, unknown>)[field] : undefined;
  return typeof value === "string" ? value : "";
}

/**
 * Vurderer reglene mot en liste hendelser ved tidspunktet `now`. Kaster aldri for input (kun for en ugyldig KONFIGURASJON, som er en oppstartsfeil). Ugyldig input gir `unknown_event`-varsler (fail-closed).
 * `events` er vanligvis recorderens begrensede vindu fra databasen; elementene valideres hver for seg mot `SecurityEventSchema` (en rad skrevet av en nyere versjon med en ukjent handling blir et varsel, ikke en feil).
 */
export function evaluateSecurityRules(events: unknown, now: unknown, config?: unknown, options: SecurityRuleEvaluationOptions = {}): SecurityRuleEvaluation {
  const cfg = resolveSecurityRuleConfig(config);
  const nowMs = toEpochMs(now);
  const unknown = new Map<string, UnknownGroup>();
  const hourBucket = nowMs === null ? 0 : Math.floor(nowMs / HOUR_MS);
  const addUnknown = (code: string, scope: SecurityEventScope, rawId: unknown, n = 1): void => {
    const key = `unknown_event:${code}:${securityScopeKey(scope)}:${hourBucket}`;
    const id = typeof rawId === "string" && UUID.test(rawId) ? rawId : SECURITY_ZERO_EVENT_ID;
    const existing = unknown.get(key);
    if (existing === undefined) unknown.set(key, { code, scope, firstEventId: id, count: n });
    else existing.count += n;
  };
  const PLATFORM: SecurityEventScope = { kind: "platform" };
  const finish = (alerts: SecurityAlertCandidate[], invalid: number): SecurityRuleEvaluation => {
    const unknownDef = SECURITY_RULES[RULE_INDEX.get("unknown_event") as number] as SecurityRuleDefinition;
    const stamp = nowMs === null ? new Date(0).toISOString() : new Date(nowMs).toISOString();
    for (const [key, group] of unknown) {
      alerts.push({
        rule_id: "unknown_event",
        scope: group.scope,
        dedupe_key: key,
        severity: unknownDef.severity,
        first_event_id: group.firstEventId,
        count: group.count,
        window: { start: stamp, end: stamp },
        minimum_response: canonical(new Set(unknownDef.intents)),
        event_ids: group.firstEventId === SECURITY_ZERO_EVENT_ID ? [] : [group.firstEventId]
      });
    }
    alerts.sort((a, b) => {
      const ra = RULE_INDEX.get(a.rule_id) as number;
      const rb = RULE_INDEX.get(b.rule_id) as number;
      return ra !== rb ? ra - rb : a.dedupe_key < b.dedupe_key ? -1 : a.dedupe_key > b.dedupe_key ? 1 : 0;
    });
    return { alerts, intents: canonical(new Set(alerts.flatMap((a) => a.minimum_response))), invalid };
  };

  if (nowMs === null) {
    addUnknown("invalid_clock", PLATFORM, undefined);
    return finish([], 0);
  }
  if (!Array.isArray(events)) {
    addUnknown("input_not_array", PLATFORM, undefined);
    return finish([], 0);
  }

  // 1. Valider hvert element (ugyldig = varsel, aldri ignorert). Er input urimelig stor beholdes de NYESTE (sortert på rå tid, deterministisk), aldri de første i arrayet.
  const parseLimit = SECURITY_RULE_MAX_EVENTS * 4;
  if (events.length > SECURITY_RULE_MAX_EVENTS) addUnknown("input_too_large", PLATFORM, undefined, events.length - SECURITY_RULE_MAX_EVENTS);
  let invalid = 0;
  const parsed: Valid[] = [];
  const items: unknown[] =
    events.length > parseLimit
      ? [...(events as unknown[])].sort((a, b) => {
          const ka = rawKey(a, "occurred_at");
          const kb = rawKey(b, "occurred_at");
          if (ka !== kb) return ka < kb ? 1 : -1;
          const ia = rawKey(a, "event_id");
          const ib = rawKey(b, "event_id");
          return ia < ib ? -1 : ia > ib ? 1 : 0;
        }).slice(0, parseLimit)
      : (events as unknown[]);
  for (const item of items) {
    const result = SecurityEventSchema.safeParse(item);
    if (!result.success) {
      invalid += 1;
      const raw = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
      const scope = SecurityEventScopeSchema.safeParse(raw["scope"]);
      const code = typeof raw["action"] === "string" && !isKnownAction(raw["action"]) ? "unknown_action" : "schema_invalid";
      addUnknown(code, scope.success ? scope.data : PLATFORM, raw["event_id"]);
      continue;
    }
    const event = result.data;
    const t = Date.parse(event.occurred_at);
    if (t > nowMs + SECURITY_RULE_FUTURE_SKEW_MS) addUnknown("future_event", event.scope, event.event_id);
    const effective = options.effective_ms?.get(event.event_id);
    const tEffective = effective !== undefined && Number.isFinite(effective) ? Math.max(t, effective) : t;
    parsed.push({ event, t, te: Math.min(tEffective, nowMs), scopeKey: securityScopeKey(event.scope) });
  }

  // 2. Sorter deterministisk, fjern duplikater (samme scope og hendelses-id teller én gang) og behold de nyeste hendelsene hvis det er for mange.
  parsed.sort(byTime);
  const seen = new Set<string>();
  let valid: Valid[] = [];
  for (const v of parsed) {
    const key = `${v.scopeKey}|${v.event.event_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(v);
  }
  if (valid.length > SECURITY_RULE_MAX_EVENTS) valid = valid.slice(valid.length - SECURITY_RULE_MAX_EVENTS);

  // 3. Regler.
  const alerts: SecurityAlertCandidate[] = [];
  const stormDef = SECURITY_RULES[RULE_INDEX.get("alert_storm") as number] as SecurityRuleDefinition;
  for (const def of SECURITY_RULES) {
    if (def.mode === "synthetic") continue;
    const matching = valid.filter((v) => def.actions.includes(v.event.action));
    if (matching.length === 0) continue;
    if (def.mode === "each") {
      for (const v of matching) alerts.push(candidate(def, v.event.scope, `${def.id}:${v.event.event_id}`, [v]));
      continue;
    }
    const { window_ms: windowMs, threshold } = cfg.rules[def.id as WindowedSecurityRuleId];
    const groups = new Map<string, Valid[]>();
    for (const v of matching) {
      if (nowMs - v.te >= windowMs) continue; // alder lik vinduet er UTENFOR (halvåpent)
      const key = groupKey(def, v);
      const list = groups.get(key);
      if (list === undefined) groups.set(key, [v]);
      else list.push(v);
    }
    interface Qualifying { key: string; list: Valid[]; crossing: number }
    const qualifying: Qualifying[] = [];
    for (const [key, list] of groups) {
      if (list.length < threshold) continue;
      qualifying.push({ key, list, crossing: (list[threshold - 1] as Valid).te });
    }
    const emit = (q: Qualifying): void => {
      const last = q.list[q.list.length - 1] as Valid;
      alerts.push(candidate(def, q.list[0]!.event.scope, `${def.id}:${q.key}:${Math.floor(last.te / windowMs)}`, q.list));
    };
    if (def.group !== "scope_actor") {
      for (const q of qualifying) emit(q);
      continue;
    }
    // VARSELSTORM: per scope høyst `storm_group_limit` enkeltvarsler (de som krysset terskelen FØRST, tie-break på nøkkel), resten oppsummeres i ETT `alert_storm`-varsel per regel, scope og vindu.
    const byScope = new Map<string, Qualifying[]>();
    for (const q of qualifying) {
      const sk = (q.list[0] as Valid).scopeKey;
      const list = byScope.get(sk);
      if (list === undefined) byScope.set(sk, [q]);
      else list.push(q);
    }
    for (const [scopeKey, scopeGroups] of byScope) {
      scopeGroups.sort((a, b) => (a.crossing !== b.crossing ? a.crossing - b.crossing : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (const q of scopeGroups.slice(0, cfg.storm_group_limit)) emit(q);
      const summarized = scopeGroups.slice(cfg.storm_group_limit);
      if (summarized.length === 0) continue;
      const events = summarized.flatMap((q) => q.list).sort(byTime);
      const lastTe = events[events.length - 1] as Valid;
      const storm = candidate(stormDef, events[0]!.event.scope, `alert_storm:${def.id}:${scopeKey}:${Math.floor(lastTe.te / windowMs)}`, events);
      // NF-1: intensjoner kan bare utvides, også for aktørgruppene som oppsummeres. Storm-varselet får storm-intensjonene (via `candidate`) OG den oppsummerte regelens egne (`def.intents`) OG tilleggene som de oppsummerte hendelsene ville gitt som enkeltvarsel
      // (`extraIntents`, f.eks. `pause_class_d` ved en step-up-feil). Uten dette kunne en angriper velge hvem som mister `pause_class_d`/`session_review` ved å la lokkeaktører krysse terskelen først.
      const minimumResponse = canonical(new Set<MinimumResponseIntent>([...storm.minimum_response, ...def.intents, ...extraIntents(def.id, events)]));
      alerts.push({ ...storm, count: summarized.length, minimum_response: minimumResponse });
    }
  }
  return finish(alerts, invalid);
}

function isKnownAction(action: string): boolean {
  return (SECURITY_EVENT_ACTIONS as readonly string[]).includes(action);
}
