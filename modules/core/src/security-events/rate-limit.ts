import { createHash } from "node:crypto";
import {
  SECURITY_RATE_LIMIT_CLASSES, SecurityActorSchema, SecurityEventSchema, SecurityEventScopeSchema,
  type SecurityActor, type SecurityEvent, type SecurityEventScope, type SecurityRateLimitClass, type SecurityRisk
} from "@jarvis/contracts";

/**
 * WP-MC13a K7 (SD3, HF3 §11.3): RATE-LIMIT-POLICY som BIBLIOTEK. Typet policy for de seks endepunktklassene (org-bytte, gjenoppretting, passkey-innrulling, klasse D, opprettelse av tilkobling, hemmelighetsfølsomme endepunkter), en ren
 * glidende-vindu-teller med injiserbar klokke, og `denySignal`: GJENTATT NEKT ER ET SIGNAL, ikke bare en 403 (planen §11.3): når et nektet forsøk er gjentatt nok innen vinduet, gir telleren et signal som kan gjøres om til en
 * sikkerhetshendelse (`rate_limit.repeated_deny`, som regelen `rate_limit_repeated_deny` varsler om).
 *
 * IKKE koblet inn: ingen rute, ingen `server.ts`, ingen produsent bruker biblioteket ennå (hook-pakken kobler det inn per endepunktklasse; se runbooken). Telleren er PROSESS-LOKAL (minnet i den ene prosessen: api og worker har hver sin; en delt, databasebasert
 * teller er en senere avgjørelse) og BEGRENSET: høyst `maxKeys` samtidige nøkler, og en full tabell uten utløpte oppføringer FEILER LUKKET for en NY nøkkel (`capacity_exceeded`: nekt, aldri «ukjent nøkkel = fri»).
 *
 * Vinduet er HALVÅPENT som i regelmotoren: et forsøk med alder STRENGT UNDER vinduet teller, alder lik vinduet er utløpt. Klokken er monoton innad i telleren (en klokke som går bakover gir aldri ekstra rom).
 */

export interface SecurityRateLimitRule {
  /** Høyst så mange tillatte forsøk innen vinduet per nøkkel. */
  limit: number;
  window_ms: number;
  /** Antall NEKTEDE forsøk innen vinduet som gir et signal (én gang per vindu per nøkkel). */
  deny_signal_threshold: number;
}
export type SecurityRateLimitPolicy = Readonly<Record<SecurityRateLimitClass, Readonly<SecurityRateLimitRule>>>;

const MIN = 60_000;
const HOUR = 3_600_000;

/** Standardene (Q-forslag til eier: terskler). Konservative for sjeldne, kritiske handlinger (gjenoppretting, passkey), romsligere for hyppige (org-bytte, hemmelighetsoppslag). */
const DEFAULTS: Record<SecurityRateLimitClass, SecurityRateLimitRule> = {
  org_switch: { limit: 20, window_ms: MIN, deny_signal_threshold: 3 },
  recovery: { limit: 3, window_ms: HOUR, deny_signal_threshold: 2 },
  passkey_enrollment: { limit: 5, window_ms: HOUR, deny_signal_threshold: 3 },
  class_d: { limit: 10, window_ms: 10 * MIN, deny_signal_threshold: 3 },
  connection_creation: { limit: 10, window_ms: HOUR, deny_signal_threshold: 3 },
  secret_sensitive: { limit: 30, window_ms: MIN, deny_signal_threshold: 5 }
};

const BOUNDS: Readonly<Record<keyof SecurityRateLimitRule, readonly [number, number]>> = {
  limit: [1, 10_000],
  window_ms: [1_000, 24 * HOUR],
  deny_signal_threshold: [1, 1_000]
};

export class SecurityRateLimitConfigError extends Error {
  constructor(readonly code: string, readonly field?: string) {
    super(field === undefined ? `security_rate_limit_config_invalid:${code}` : `security_rate_limit_config_invalid:${code}:${field}`);
    this.name = "SecurityRateLimitConfigError";
  }
}

/** Kastes for en ugyldig KLASSE eller NØKKEL ved bruk (en programmeringsfeil hos kalleren; aldri en verdi i meldingen). */
export class SecurityRateLimitInputError extends Error {
  constructor(readonly code: "unknown_class" | "key_invalid") {
    super(`security_rate_limit_input_invalid:${code}`);
    this.name = "SecurityRateLimitInputError";
  }
}

const frozenPolicy = (rules: Record<SecurityRateLimitClass, SecurityRateLimitRule>): SecurityRateLimitPolicy => {
  for (const cls of SECURITY_RATE_LIMIT_CLASSES) Object.freeze(rules[cls]);
  return Object.freeze(rules);
};

export const DEFAULT_SECURITY_RATE_LIMIT_POLICY: SecurityRateLimitPolicy = frozenPolicy(Object.fromEntries(SECURITY_RATE_LIMIT_CLASSES.map((c) => [c, { ...DEFAULTS[c] }])) as Record<SecurityRateLimitClass, SecurityRateLimitRule>);

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** Løser og validerer en policy-overstyring (kun kjente klasser og nøkler, heltall innenfor intervallene; aldri `enabled`). Utelatt gir standardene. Terskelen for signal kan ikke overstige grensen ganger ti (et signal som aldri kan oppstå er en død kontroll). */
export function resolveSecurityRateLimitPolicy(overrides?: unknown): SecurityRateLimitPolicy {
  if (overrides === undefined) return DEFAULT_SECURITY_RATE_LIMIT_POLICY;
  if (!isPlain(overrides)) throw new SecurityRateLimitConfigError("config_not_object");
  const merged = Object.fromEntries(SECURITY_RATE_LIMIT_CLASSES.map((c) => [c, { ...DEFAULTS[c] }])) as Record<SecurityRateLimitClass, SecurityRateLimitRule>;
  for (const [cls, override] of Object.entries(overrides)) {
    if (!(SECURITY_RATE_LIMIT_CLASSES as readonly string[]).includes(cls)) throw new SecurityRateLimitConfigError("unknown_class");
    if (!isPlain(override)) throw new SecurityRateLimitConfigError("override_not_object", cls);
    for (const [field, value] of Object.entries(override)) {
      if (!(field in BOUNDS)) throw new SecurityRateLimitConfigError("unknown_field", cls);
      const [min, max] = BOUNDS[field as keyof SecurityRateLimitRule];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new SecurityRateLimitConfigError("out_of_range", `${cls}.${field}`);
      merged[cls as SecurityRateLimitClass][field as keyof SecurityRateLimitRule] = value;
    }
    const rule = merged[cls as SecurityRateLimitClass];
    if (rule.deny_signal_threshold > rule.limit * 10) throw new SecurityRateLimitConfigError("threshold_unreachable", cls);
  }
  return frozenPolicy(merged);
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/**
 * Lager en TRYGG nøkkel av vilkårlige deler (tenant, aktør, enhet, IP ...): `k:` pluss 32 hex av sha256 over delene (lengdeprefiks per del, så `("a","bc")` og `("ab","c")` er forskjellige). Kallere bør alltid bruke denne i stedet for å lime sammen
 * en streng: nøkkelen inneholder aldri rå verdier (heller ikke en IP-adresse) og er alltid gyldig.
 */
export function securityRateLimitKey(...parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}:${part}|`, "utf8");
  return `k:${hash.digest("hex").slice(0, 32)}`;
}

export interface DenySignal {
  limit_class: SecurityRateLimitClass;
  /** Antall nektede forsøk innen vinduet da signalet ble gitt. */
  denies: number;
  window_ms: number;
  threshold: number;
}

export type RateLimitReason = "within_limit" | "limit_exceeded" | "capacity_exceeded";

export interface RateLimitDecision {
  allowed: boolean;
  reason: RateLimitReason;
  limit: number;
  /** Gjenværende tillatte forsøk i vinduet ETTER dette. */
  remaining: number;
  /** Ved nekt: millisekunder til ett forsøk igjen er tillatt (minst 1). 0 når tillatt. */
  retry_after_ms: number;
  denies_in_window: number;
  /** Gitt når nektene har nådd terskelen og det ikke er gitt et signal i dette vinduet. */
  deny_signal: DenySignal | null;
}

interface Entry {
  hits: number[];
  denies: number[];
  lastSignalAt: number | null;
  lastSeen: number;
}

export interface SecurityRateLimiterOptions {
  policy?: unknown;
  /** Millisekunder siden epoke. Injiserbar. */
  clock?: () => number;
  /** Høyst så mange samtidige nøkler (standard 10 000). */
  maxKeys?: number;
}

export class SecurityRateLimiter {
  private readonly policy: SecurityRateLimitPolicy;
  private readonly clock: () => number;
  private readonly maxKeys: number;
  private readonly entries = new Map<string, Entry>();
  private last = Number.NEGATIVE_INFINITY;
  private lastSweep = Number.NEGATIVE_INFINITY;

  constructor(options: SecurityRateLimiterOptions = {}) {
    this.policy = resolveSecurityRateLimitPolicy(options.policy);
    this.clock = options.clock ?? (() => Date.now());
    const maxKeys = options.maxKeys ?? 10_000;
    if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1_000_000) throw new SecurityRateLimitConfigError("out_of_range", "maxKeys");
    this.maxKeys = maxKeys;
  }

  /** Antall nøkler som holdes akkurat nå (til observasjon og tester). */
  get size(): number {
    return this.entries.size;
  }

  /** Registrerer ET forsøk for (klasse, nøkkel) og avgjør det. Et tillatt forsøk teller mot grensen; et nektet teller mot signalet. */
  hit(cls: SecurityRateLimitClass, key: string): RateLimitDecision {
    const rule = this.rule(cls);
    const now = this.now();
    const entry = this.entryFor(cls, key, now);
    if (entry === "capacity") return { allowed: false, reason: "capacity_exceeded", limit: rule.limit, remaining: 0, retry_after_ms: rule.window_ms, denies_in_window: 0, deny_signal: null };
    this.prune(entry, now, rule.window_ms);
    entry.lastSeen = now;
    if (entry.hits.length < rule.limit) {
      entry.hits.push(now);
      return { allowed: true, reason: "within_limit", limit: rule.limit, remaining: rule.limit - entry.hits.length, retry_after_ms: 0, denies_in_window: entry.denies.length, deny_signal: null };
    }
    const retry = Math.max(1, (entry.hits[0] as number) + rule.window_ms - now);
    const signal = this.countDeny(cls, entry, now, rule);
    return { allowed: false, reason: "limit_exceeded", limit: rule.limit, remaining: 0, retry_after_ms: retry, denies_in_window: entry.denies.length, deny_signal: signal };
  }

  /** Som `hit`, men uten å registrere noe: er neste forsøk tillatt? (Ingen tilstand endres, ingen signal.) */
  peek(cls: SecurityRateLimitClass, key: string): { allowed: boolean; remaining: number; retry_after_ms: number } {
    const rule = this.rule(cls);
    const now = this.now();
    this.assertKey(key);
    const entry = this.entries.get(`${cls}|${key}`);
    const live = entry === undefined ? 0 : entry.hits.filter((t) => now - t < rule.window_ms).length;
    if (live < rule.limit) return { allowed: true, remaining: rule.limit - live, retry_after_ms: 0 };
    const oldest = (entry as Entry).hits.find((t) => now - t < rule.window_ms) as number;
    return { allowed: false, remaining: 0, retry_after_ms: Math.max(1, oldest + rule.window_ms - now) };
  }

  /**
   * Et NEKT fra en ANNEN kontroll (en ugyldig godkjenning, en nektet autorisasjon, en feilet step-up) som skal telle mot signalet uten å bruke opp tillatelsen. Gir et signal når nektene når terskelen (én gang per vindu).
   * Repeated deny er et signal, ikke bare en 403 (HF3 §11.3).
   */
  recordDeny(cls: SecurityRateLimitClass, key: string): DenySignal | null {
    const rule = this.rule(cls);
    const now = this.now();
    const entry = this.entryFor(cls, key, now);
    if (entry === "capacity") return null;
    this.prune(entry, now, rule.window_ms);
    entry.lastSeen = now;
    return this.countDeny(cls, entry, now, rule);
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private rule(cls: SecurityRateLimitClass): SecurityRateLimitRule {
    const rule = (this.policy as Record<string, SecurityRateLimitRule | undefined>)[cls];
    if (rule === undefined || !Object.prototype.hasOwnProperty.call(this.policy, cls)) throw new SecurityRateLimitInputError("unknown_class");
    return rule;
  }

  private assertKey(key: string): void {
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new SecurityRateLimitInputError("key_invalid");
  }

  /** Klokken er monoton innad i telleren: en klokke som går bakover gir aldri ekstra rom (eldre forsøk blir ikke «nyere»). */
  private now(): number {
    const t = this.clock();
    if (Number.isFinite(t) && t > this.last) this.last = t;
    return this.last;
  }

  private prune(entry: Entry, now: number, windowMs: number): void {
    while (entry.hits.length > 0 && now - (entry.hits[0] as number) >= windowMs) entry.hits.shift();
    while (entry.denies.length > 0 && now - (entry.denies[0] as number) >= windowMs) entry.denies.shift();
  }

  private countDeny(cls: SecurityRateLimitClass, entry: Entry, now: number, rule: SecurityRateLimitRule): DenySignal | null {
    entry.denies.push(now);
    const keep = rule.deny_signal_threshold * 2 + 10;
    while (entry.denies.length > keep) entry.denies.shift();
    if (entry.denies.length < rule.deny_signal_threshold) return null;
    if (entry.lastSignalAt !== null && now - entry.lastSignalAt < rule.window_ms) return null;
    entry.lastSignalAt = now;
    return { limit_class: cls, denies: entry.denies.length, window_ms: rule.window_ms, threshold: rule.deny_signal_threshold };
  }

  private entryFor(cls: SecurityRateLimitClass, key: string, now: number): Entry | "capacity" {
    this.assertKey(key);
    const id = `${cls}|${key}`;
    const existing = this.entries.get(id);
    if (existing !== undefined) return existing;
    if (this.entries.size >= this.maxKeys) {
      this.sweep(now);
      if (this.entries.size >= this.maxKeys) return "capacity";
    }
    const created: Entry = { hits: [], denies: [], lastSignalAt: null, lastSeen: now };
    this.entries.set(id, created);
    return created;
  }

  /** Fjerner oppføringer uten levende forsøk, nekt eller nylig signal (høyst én gang per sekund: en sveipe er O(n)). Ukjent vindu per oppføring: bruk det lengste (24 timer er øvre grense) for å aldri fjerne noe som ennå teller. */
  private sweep(now: number): void {
    if (now - this.lastSweep < 1_000) return;
    this.lastSweep = now;
    for (const [id, entry] of this.entries) {
      const cls = id.slice(0, id.indexOf("|")) as SecurityRateLimitClass;
      const window = (this.policy[cls] as SecurityRateLimitRule).window_ms;
      this.prune(entry, now, window);
      const signalLive = entry.lastSignalAt !== null && now - entry.lastSignalAt < window;
      if (entry.hits.length === 0 && entry.denies.length === 0 && !signalLive) this.entries.delete(id);
    }
  }
}

/** Alvor per klasse for et gjentatt-nekt-signal (gjenoppretting, passkey, klasse D og hemmelighetsfølsomme endepunkter er høy risiko; org-bytte og opprettelse av tilkobling middels). */
export const DENY_SIGNAL_RISK: Readonly<Record<SecurityRateLimitClass, SecurityRisk>> = Object.freeze({
  org_switch: "medium",
  recovery: "high",
  passkey_enrollment: "high",
  class_d: "high",
  connection_creation: "medium",
  secret_sensitive: "high"
});

export interface DenySignalEventContext {
  /** Hendelses-id (UUID): kalleren lager den (idempotens: samme id gir samme rad). */
  event_id: string;
  scope: SecurityEventScope;
  actor: SecurityActor;
  occurred_at: string;
  correlation_id: string;
  device_ref?: string;
}

/**
 * Gjør et signal om til en sikkerhetshendelse (`rate_limit.repeated_deny`, grunn `rate_limited`, produsent `rate_limiter`) som recorderen kan ta imot. Hendelsen er validert mot kontrakten før den returneres (en ugyldig kontekst kaster).
 * Detaljen bærer kun den lukkede klassen, antall nekt og vinduet i hele sekunder: aldri nøkkelen, aldri en IP, aldri tekst.
 */
export function denySignalToSecurityEvent(signal: DenySignal, context: DenySignalEventContext): SecurityEvent {
  SecurityEventScopeSchema.parse(context.scope);
  SecurityActorSchema.parse(context.actor);
  return SecurityEventSchema.parse({
    schema_version: 1,
    event_id: context.event_id,
    scope: context.scope,
    actor: context.actor,
    ...(context.device_ref === undefined ? {} : { device_ref: context.device_ref }),
    action: "rate_limit.repeated_deny",
    risk: DENY_SIGNAL_RISK[signal.limit_class],
    reason: "rate_limited",
    source: "rate_limiter",
    occurred_at: context.occurred_at,
    correlation_id: context.correlation_id,
    detail: { limit_class: signal.limit_class, attempts: signal.denies, window_seconds: Math.ceil(signal.window_ms / 1000) }
  });
}
