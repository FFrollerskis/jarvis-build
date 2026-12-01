import { createHash } from "node:crypto";
import { canonicalStringify, type JsonValue } from "@jarvis/contracts";
import { z } from "zod";
import { EPOCH_EVENT_TYPES, EpochEventSchema, type EpochSource } from "./epochs.ts";
import { EMPIRE_GRANT_MAX_ENTITIES } from "./grant.ts";
import { EpochNumberSchema, IdentifierSchema, Sha256HexSchema, compareStrings } from "./identifiers.ts";
import { InstantSchema, parseInstantMs } from "./instant.ts";
import {
  KpiValueSchema,
  MetricIdSchema,
  MetricVersionSchema,
  rollupKpi,
  validateKpiValue,
  type KpiValue,
  type MetricRegistry
} from "./metrics.ts";
import { callPort } from "./ports.ts";
import { revalidateNavigationProof, type EmpireSecurityEvent, type EntityStateSource, type NavigationProof, type VerifyDenyReason } from "./verify-grant.ts";

/**
 * K6 (WP-MCE0, E16/E17, N06): reglene for Empire-dashbordets aggregat-cache. En AFLEDET visning for fremvisning (ikke en datapool og aldri en autoritet), regenererbar fra
 * selskapenes egne kilder:
 *
 *  - NØKKEL: `empire_id` + `entity_set_hash` + metrikk (id + versjon). Samme nøkkel gir samme sett; et annet sett (nytt grant) gir en annen nøkkel.
 *  - INNHOLD: kun NORMALISERTE KPI-er (`metrics.ts`): registrerte metrikker, typede skalarverdier, ingen fritekst/rader/identifikatorer. Oppføringen lagrer ett bidrag per
 *    kildeentitet (`entity_id`, verdi, `source_version`, `as_of`), så et bidrag kan utelates uten at resten forurenses.
 *  - KORT TTL: standard 60 s, tak 5 min (en lengre levetid avvises ved skriving OG ved lesing), og utløpte oppføringer returneres aldri.
 *  - UGYLDIGGJØRING: (a) PUSH: `invalidate(hendelse)` fjerner berørte oppføringer umiddelbart (medlemskap, grant-scope, tier, entitet, kildeversjon; `CACHE_INVALIDATION_TABLE`),
 *    og (b) PULL: oppføringen bærer et epokestempel (policy/tier/empire) fra grantet som skrev den, og en lesing med et bevis med andre epoker er en miss. Mangler en hendelse, fanger
 *    stempelet det likevel.
 *  - LESING BEVISER TILGANG TIL HVER bidragende entitet NÅ: beviset revalideres mot gjeldende tilstand, og `EntityAccessSource` må bekrefte hver bidragende entitet. Mangler bekreftelsen,
 *    er den entitetens bidrag FRAVÆRENDE (ikke maskert, ikke en tom plassholder, og sammenslåingen regnes uten det), og visningen merkes `partial`. Ingen autoriserte bidrag = miss.
 *  - ALDRI RETRIEVAL: det finnes ingen søk/liste/utlisting; kun oppslag på nøkkel med bevis. Visningen er `dashboard_display_only` og sier maskinlesbart hva den IKKE er
 *    (`AGGREGATE_VIEW_EXCLUSIONS`). Ingen modul utenfor denne pakken skal importere den (tripwire-test).
 */

export const AGGREGATE_CACHE_DEFAULT_TTL_MS = 60_000;
export const AGGREGATE_CACHE_MAX_TTL_MS = 300_000;
export const AGGREGATE_CACHE_DEFAULT_MAX_ENTRIES = 10_000;
/** Hvor langt frem i tid en `as_of` (og en lagringstid fra en annen prosess) kan ligge mot klokken. */
export const AGGREGATE_CACHE_CLOCK_SKEW_MS = 5_000;

/** FROSSET (fiks-runde 1, A-M2/B-L1): visningen deler denne listen (`view.does_not_serve`), så den må være uforanderlig fra første stund. */
export const AGGREGATE_VIEW_EXCLUSIONS = Object.freeze([
  "memory_recall",
  "retrieval_source",
  "expert_acquisition",
  "authority_or_source_of_truth",
  "tool_or_db_authorization"
] as const);
export type AggregateViewExclusion = (typeof AGGREGATE_VIEW_EXCLUSIONS)[number];

export class AggregateCacheError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AggregateCacheError";
  }
}

/** Domeneseparator (ingen hemmelighet): hindrer at samme kanoniske JSON gir samme hash i en annen bruk. */
const AGGREGATE_HASH_DOMAIN = "jarvis.empire.aggregate-key.v1";

const KeyPartsSchema = z
  .object({ empire_id: IdentifierSchema, entity_set_hash: Sha256HexSchema, metric_id: MetricIdSchema, metric_version: MetricVersionSchema })
  .strict();
export type AggregateKeyParts = z.infer<typeof KeyPartsSchema>;

/**
 * Cache-nøkkelen: SHA-256 (hex) over domeneseparert kanonisk JSON av `empire_id`, `entity_set_hash`, metrikk-ID og metrikkversjon. Injektiv (ingen tegnkombinasjon i delene kan
 * flytte seg mellom feltene), og ulik for ulikt empire, entitetssett, metrikk eller versjon. Ugyldige deler kaster `AggregateCacheError`.
 */
export function aggregateCacheKey(parts: AggregateKeyParts): string {
  const parsed = KeyPartsSchema.safeParse(parts);
  if (!parsed.success) throw new AggregateCacheError("invalid_aggregate_key_parts");
  return createHash("sha256").update(`${AGGREGATE_HASH_DOMAIN}\n${canonicalStringify(parsed.data as unknown as JsonValue)}`, "utf8").digest("hex");
}

const SourceVersionSchema = EpochNumberSchema;

/** Ett bidrag: den NORMALISERTE KPI-en for ÉN kildeentitet, med kildeversjon og `as_of` (når kildedataene gjaldt). */
export const ContributionSchema = z
  .object({ entity_id: IdentifierSchema, value: KpiValueSchema, source_version: SourceVersionSchema, as_of: InstantSchema })
  .strict();
export type Contribution = z.infer<typeof ContributionSchema>;

/** Stempelet av den autoritative tilstanden oppføringen er utledet fra (kun de epokene som er uavhengige av hvem som leser; medlemskap avgjøres per lesing av tilgangsbeviset). */
const StampSchema = z.object({ policy_epoch: EpochNumberSchema, tier_epoch: EpochNumberSchema, empire_epoch: EpochNumberSchema }).strict();

export const CachedAggregateSchema = z
  .object({
    key: Sha256HexSchema,
    empire_id: IdentifierSchema,
    entity_set_hash: Sha256HexSchema,
    metric_id: MetricIdSchema,
    metric_version: MetricVersionSchema,
    contributions: z.array(ContributionSchema).min(1).max(EMPIRE_GRANT_MAX_ENTITIES),
    stored_at_ms: EpochNumberSchema,
    expires_at_ms: EpochNumberSchema,
    stamp: StampSchema
  })
  .strict();
export type CachedAggregate = z.infer<typeof CachedAggregateSchema>;

export type PurgeSelector =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "entity"; readonly entity_id: string }
  | { readonly kind: "entity_in_empire"; readonly empire_id: string; readonly entity_id: string }
  | { readonly kind: "empire"; readonly empire_id: string }
  | { readonly kind: "entity_set"; readonly empire_id: string; readonly entity_set_hash: string }
  | { readonly kind: "entity_below_source_version"; readonly entity_id: string; readonly source_version: number }
  | { readonly kind: "all" };

/**
 * PORT: lagring av oppføringer. Bevisst SMAL: oppslag på nøkkel, skriving og fjerning - ingen søk, ingen utlisting (cachen er aldri en retrieval-kilde). MCE3 kobler porten til
 * databasen. `get` skal ikke returnere utløpte oppføringer (tjenesten sjekker det likevel).
 */
export interface AggregateCacheStore {
  get(key: string, now_ms: number): CachedAggregate | undefined | Promise<CachedAggregate | undefined>;
  put(entry: CachedAggregate): void | Promise<void>;
  /** Fjerner alle oppføringer som matcher og returnerer antallet. */
  purge(selector: PurgeSelector): number | Promise<number>;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function matches(selector: PurgeSelector, entry: CachedAggregate): boolean {
  switch (selector.kind) {
    case "key":
      return entry.key === selector.key;
    case "entity":
      return entry.contributions.some((c) => c.entity_id === selector.entity_id);
    case "entity_in_empire":
      return entry.empire_id === selector.empire_id && entry.contributions.some((c) => c.entity_id === selector.entity_id);
    case "empire":
      return entry.empire_id === selector.empire_id;
    case "entity_set":
      return entry.empire_id === selector.empire_id && entry.entity_set_hash === selector.entity_set_hash;
    case "entity_below_source_version":
      return entry.contributions.some((c) => c.entity_id === selector.entity_id && c.source_version < selector.source_version);
    case "all":
      return true;
  }
}

/**
 * Prosess-lokal lagring (referanseimplementasjon): `Map<nøkkel, oppføring>`, BEGRENSET størrelse (eldste utkastes - cachen er regenererbar, så utkasting taper aldri noe som ikke kan
 * bygges på nytt), utløpte oppføringer returneres aldri, en nyere oppføring overskrives ikke av en eldre, og lagrede oppføringer er dypfrosne kopier (kalleren kan ikke mutere dem).
 */
export class ProcessLocalAggregateCache implements AggregateCacheStore {
  private readonly entries = new Map<string, CachedAggregate>();
  private readonly maxEntries: number;

  constructor(options: { readonly maxEntries?: number } = {}) {
    const max = options.maxEntries ?? AGGREGATE_CACHE_DEFAULT_MAX_ENTRIES;
    if (!Number.isSafeInteger(max) || max < 1) throw new AggregateCacheError("invalid_max_entries");
    this.maxEntries = max;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, nowMs: number): CachedAggregate | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expires_at_ms <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  put(entry: CachedAggregate): void {
    const parsed = CachedAggregateSchema.safeParse(entry);
    if (!parsed.success) throw new AggregateCacheError("invalid_cache_entry");
    const next = deepFreeze(parsed.data);
    const existing = this.entries.get(next.key);
    if (existing !== undefined && existing.stored_at_ms > next.stored_at_ms) return;
    this.entries.delete(next.key);
    if (this.entries.size >= this.maxEntries) {
      this.sweep(next.stored_at_ms);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next();
        if (oldest.done === true) break;
        this.entries.delete(oldest.value);
      }
    }
    this.entries.set(next.key, next);
  }

  /** Fjerner utløpte oppføringer (utløp <= nå). */
  sweep(nowMs: number): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expires_at_ms <= nowMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  purge(selector: PurgeSelector): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (matches(selector, entry)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

/** PORT: avgjør HVILKE av entitetene brukeren kan lese dashbord-KPI-er for NÅ (MC-laget: medlemskap/rolle, aktiv entitet, i denne empire). Feil/ugyldig svar = ingen lesing. */
export interface EntityAccessRequest {
  readonly user_id: string;
  readonly session_id: string;
  readonly empire_id: string;
  readonly entity_ids: readonly string[];
}
export interface EntityAccessSource {
  authorized(request: EntityAccessRequest): ReadonlySet<string> | Promise<ReadonlySet<string>>;
}

const InvalidationEventSchema = z.union([
  EpochEventSchema,
  z.object({ type: z.literal("source_version_changed"), entity_id: IdentifierSchema, source_version: SourceVersionSchema }).strict(),
  z.object({ type: z.literal("grant_scope_changed"), empire_id: IdentifierSchema, entity_set_hash: Sha256HexSchema }).strict()
]);
export type CacheInvalidationEvent = z.infer<typeof InvalidationEventSchema>;

export const CACHE_INVALIDATION_TRIGGERS = Object.freeze([...EPOCH_EVENT_TYPES, "source_version_changed", "grant_scope_changed"] as const);
export type CacheInvalidationTrigger = (typeof CACHE_INVALIDATION_TRIGGERS)[number];

export type CachePurgeScope = PurgeSelector["kind"] | "none";

export interface CacheInvalidationRule {
  /** Hvilke oppføringer som fjernes (`none`: hendelsen berører ikke cachen). */
  readonly purges: CachePurgeScope;
  readonly rationale: string;
}

function cacheRule(purges: CachePurgeScope, rationale: string): CacheInvalidationRule {
  return Object.freeze({ purges, rationale });
}

/**
 * UGYLDIGGJØRINGSTABELLEN (data): hendelse -> hvilke oppføringer som fjernes. Konservativ: en oppføring som kan være utledet fra endret autoritativ tilstand fjernes og regenereres fra
 * selskapets kilder. Tilbakekall av enhet/sesjon og risiko berører ikke cachen (den er ikke bundet til et grant; HVER lesing krever et revalidert bevis), og restricted finans er en
 * merking som avgjøres av tilgangsbeviset per lesing.
 */
export const CACHE_INVALIDATION_TABLE: Readonly<Record<CacheInvalidationTrigger, CacheInvalidationRule>> = Object.freeze({
  membership_changed: cacheRule("entity", "Medlemskap eller rolle endret: oppføringer med entiteten fjernes."),
  entity_suspended: cacheRule("entity", "Entitet suspendert: ingen bidrag fra entiteten skal bli liggende."),
  entity_removed: cacheRule("entity", "Entitet fjernet: ingen data for en fjernet entitet skal bli liggende."),
  entity_removed_from_empire: cacheRule("entity_in_empire", "Entitet fjernet fra empire: oppføringer for den empire med entiteten fjernes."),
  empire_composition_changed: cacheRule("empire", "Empire-sammensetning endret: alle oppføringer for empire fjernes."),
  tier_changed: cacheRule("entity", "Tier omklassifisert: oppføringer med entiteten fjernes."),
  company_lock_changed: cacheRule("entity", "Company Lock endret: oppføringer med entiteten fjernes."),
  security_policy_changed: cacheRule("all", "Global sikkerhetspolicy endret: hele cachen tømmes."),
  device_revoked: cacheRule("none", "Enhetstilbakekall berører bevis, ikke cachen (lesing krever et revalidert bevis)."),
  session_revoked: cacheRule("none", "Sesjonstilbakekall berører bevis, ikke cachen."),
  risk_escalated: cacheRule("none", "Risiko berører bevis, ikke cachen."),
  finance_restricted: cacheRule("none", "Restricted finans avgjøres av tilgangsbeviset per lesing, ikke av cachen."),
  source_version_changed: cacheRule("entity_below_source_version", "Kildeversjon endret: oppføringer med et eldre bidrag fra entiteten fjernes."),
  grant_scope_changed: cacheRule("entity_set", "Grantets entitetssett endret/trukket: oppføringer under det gamle settet fjernes.")
});

function selectorFor(event: CacheInvalidationEvent): PurgeSelector | undefined {
  switch (event.type) {
    case "membership_changed":
    case "entity_suspended":
    case "entity_removed":
    case "tier_changed":
    case "company_lock_changed":
      return { kind: "entity", entity_id: event.entity_id };
    case "entity_removed_from_empire":
      return { kind: "entity_in_empire", empire_id: event.empire_id, entity_id: event.entity_id };
    case "empire_composition_changed":
      return { kind: "empire", empire_id: event.empire_id };
    case "security_policy_changed":
      return { kind: "all" };
    case "source_version_changed":
      return { kind: "entity_below_source_version", entity_id: event.entity_id, source_version: event.source_version };
    case "grant_scope_changed":
      return { kind: "entity_set", empire_id: event.empire_id, entity_set_hash: event.entity_set_hash };
    case "device_revoked":
    case "session_revoked":
    case "risk_escalated":
    case "finance_restricted":
      return undefined;
  }
}

export const AGGREGATE_DENY_REASONS = Object.freeze([
  "invalid_request",
  "unknown_metric",
  "invalid_contribution",
  "duplicate_contribution",
  "contribution_outside_scope",
  "contribution_not_authorized",
  "access_source_unavailable",
  "access_source_invalid",
  "internal_error"
] as const);
export type AggregateDenyReason = VerifyDenyReason | (typeof AGGREGATE_DENY_REASONS)[number];

export type AggregateDenied = {
  readonly status: "denied";
  readonly reason: AggregateDenyReason;
  /** Hendelsen fra revalideringen av beviset, uendret. */
  readonly security_event?: EmpireSecurityEvent;
};

export interface ContributionInput {
  readonly entity_id: string;
  readonly value: KpiValue;
  readonly source_version: number;
  readonly as_of: string;
}

export interface AggregateWriteRequest {
  readonly proof: NavigationProof;
  readonly metric_id: string;
  readonly metric_version: number;
  readonly now_ms: number;
  readonly contributions: readonly ContributionInput[];
  /** Standard 60 s; aldri over 5 min. */
  readonly ttl_ms?: number;
}

export type AggregateWriteResult =
  | { readonly status: "stored"; readonly key: string; readonly expires_at_ms: number }
  | { readonly status: "not_stored"; readonly reason: "store_unavailable" }
  | AggregateDenied;

export interface AggregateReadRequest {
  readonly proof: NavigationProof;
  readonly metric_id: string;
  readonly metric_version: number;
  readonly now_ms: number;
}

/** Visningen av et aggregat: KUN de bidragene leseren har bevist tilgang til nå. For fremvisning - aldri minne, retrieval, ekspertkilde, autoritet eller verktøy-/DB-autorisasjon. */
export interface AggregateView {
  readonly kind: "empire_aggregate_view";
  readonly purpose: "dashboard_display_only";
  readonly empire_id: string;
  readonly entity_set_hash: string;
  readonly metric_id: string;
  readonly metric_version: number;
  /** Sant når minst ett bidrag i oppføringen er utelatt fordi leseren ikke har bevist tilgang til entiteten. Det utelatte bidraget er fraværende, ikke maskert. */
  readonly partial: boolean;
  readonly contributions: readonly Contribution[];
  /** Sammenslått verdi over de viste bidragene (aldri over de utelatte), eller `null` (ingen verdi eller en sum som ikke kan representeres eksakt). */
  readonly rollup: KpiValue | null;
  /** Eldste `as_of` blant de viste bidragene. */
  readonly as_of: string;
  readonly stored_at_ms: number;
  readonly expires_at_ms: number;
  readonly does_not_serve: readonly AggregateViewExclusion[];
}

export type AggregateReadResult =
  | { readonly status: "hit"; readonly view: AggregateView }
  | { readonly status: "miss"; readonly reason: "absent" | "expired" | "stale_epochs" | "invalid_entry" | "store_unavailable" }
  | AggregateDenied;

export interface AggregateCachePorts {
  readonly store: AggregateCacheStore;
  readonly epochs: EpochSource;
  readonly entities: EntityStateSource;
  readonly access: EntityAccessSource;
}

const TtlSchema = z.number().int().min(1).max(AGGREGATE_CACHE_MAX_TTL_MS);

const ContributionInputSchema = z
  .object({ entity_id: IdentifierSchema, value: z.unknown(), source_version: SourceVersionSchema, as_of: InstantSchema })
  .strict();

function denied(reason: AggregateDenyReason, security_event?: EmpireSecurityEvent): AggregateDenied {
  return security_event === undefined ? { status: "denied", reason } : { status: "denied", reason, security_event };
}

function validNow(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sortedUnique(ids: readonly string[]): boolean {
  return ids.every((id, index) => index === 0 || compareStrings(ids[index - 1] as string, id) < 0);
}

/**
 * Tjenesten over en `AggregateCacheStore`: skriving og lesing under reglene i filhodet. Alle porter feiler lukket (lagringsfeil = miss/ikke lagret, tilgangs-/epokekilder = avvist),
 * og ingen metode kaster for ugyldige forespørsler (unntatt `invalidate`, som MÅ si fra hvis en fjerning mislyktes).
 */
export class AggregateCache {
  constructor(
    private readonly registry: MetricRegistry,
    private readonly ports: AggregateCachePorts
  ) {}

  async write(request: AggregateWriteRequest): Promise<AggregateWriteResult> {
    try {
      return await this.writeInner(request);
    } catch {
      return denied("internal_error");
    }
  }

  async read(request: AggregateReadRequest): Promise<AggregateReadResult> {
    try {
      return await this.readInner(request);
    } catch {
      return denied("internal_error");
    }
  }
  // Det finnes bevisst ingen søk-, liste- eller utlistingsmetode: cachen er aldri en retrieval-kilde (tripwire-test over metodenavnene).

  /** Fjerner oppføringene hendelsen berører (se `CACHE_INVALIDATION_TABLE`) og returnerer antallet. Kaster `AggregateCacheError` hvis hendelsen er ugyldig eller fjerningen mislyktes. */
  async invalidate(event: CacheInvalidationEvent): Promise<number> {
    let parsed: ReturnType<typeof InvalidationEventSchema.safeParse>;
    try {
      parsed = InvalidationEventSchema.safeParse(event);
    } catch {
      throw new AggregateCacheError("invalid_invalidation_event");
    }
    if (!parsed.success) throw new AggregateCacheError("invalid_invalidation_event");
    const selector = selectorFor(parsed.data);
    if (selector === undefined) return 0;
    const purged = await callPort(() => this.ports.store.purge(selector));
    if (!purged.ok || typeof purged.value !== "number" || !Number.isSafeInteger(purged.value) || purged.value < 0) throw new AggregateCacheError("purge_failed");
    return purged.value;
  }

  private async writeInner(request: AggregateWriteRequest): Promise<AggregateWriteResult> {
    if (typeof request !== "object" || request === null) return denied("invalid_request");
    const { proof, metric_id: metricId, metric_version: metricVersion, now_ms: now, contributions, ttl_ms: ttlInput } = request;
    const wellFormed = MetricIdSchema.safeParse(metricId).success && MetricVersionSchema.safeParse(metricVersion).success && validNow(now);
    if (!wellFormed || !Array.isArray(contributions)) return denied("invalid_request");
    const ttl = ttlInput === undefined ? AGGREGATE_CACHE_DEFAULT_TTL_MS : ttlInput;
    if (!TtlSchema.safeParse(ttl).success) return denied("invalid_request");
    const definition = this.registry.get(metricId, metricVersion);
    if (definition === undefined) return denied("unknown_metric");

    const revalidated = await revalidateNavigationProof(proof, { now_ms: now, epochs: this.ports.epochs, entities: this.ports.entities });
    if (!revalidated.ok) return denied(revalidated.reason, revalidated.security_event);

    if (contributions.length < 1 || contributions.length > EMPIRE_GRANT_MAX_ENTITIES) return denied("invalid_contribution");
    const inScope = new Set(proof.entities.map((entity) => entity.entity_id));
    const normalized: Contribution[] = [];
    for (const raw of contributions) {
      const parsed = ContributionInputSchema.safeParse(raw);
      if (!parsed.success) return denied("invalid_contribution");
      let value: KpiValue;
      try {
        value = validateKpiValue(definition, parsed.data.value);
      } catch {
        return denied("invalid_contribution");
      }
      const asOf = parseInstantMs(parsed.data.as_of);
      if (asOf === undefined || asOf > now + AGGREGATE_CACHE_CLOCK_SKEW_MS) return denied("invalid_contribution");
      if (!inScope.has(parsed.data.entity_id)) return denied("contribution_outside_scope");
      normalized.push({ entity_id: parsed.data.entity_id, value, source_version: parsed.data.source_version, as_of: parsed.data.as_of });
    }
    normalized.sort((a, b) => compareStrings(a.entity_id, b.entity_id));
    if (!sortedUnique(normalized.map((c) => c.entity_id))) return denied("duplicate_contribution");

    // Skriveren må selv kunne lese hver entitet den legger inn (ingen bidrag for en entitet skriveren ikke har bevist tilgang til).
    const access = await this.authorizedAmong(proof, normalized.map((c) => c.entity_id));
    if (access.kind !== "ok") return denied(access.reason);
    if (normalized.some((c) => !access.allowed.has(c.entity_id))) return denied("contribution_not_authorized");

    const entry: CachedAggregate = {
      key: aggregateCacheKey({ empire_id: proof.empire_id, entity_set_hash: proof.entity_set_hash, metric_id: metricId, metric_version: metricVersion }),
      empire_id: proof.empire_id,
      entity_set_hash: proof.entity_set_hash,
      metric_id: metricId,
      metric_version: metricVersion,
      contributions: normalized,
      stored_at_ms: now,
      expires_at_ms: now + ttl,
      stamp: { policy_epoch: proof.epochs.policy_epoch, tier_epoch: proof.epochs.tier_epoch, empire_epoch: proof.epochs.empire_epoch }
    };
    const stored = await callPort(() => this.ports.store.put(entry));
    if (!stored.ok) return { status: "not_stored", reason: "store_unavailable" };
    return { status: "stored", key: entry.key, expires_at_ms: entry.expires_at_ms };
  }

  private async readInner(request: AggregateReadRequest): Promise<AggregateReadResult> {
    if (typeof request !== "object" || request === null) return denied("invalid_request");
    const { proof, metric_id: metricId, metric_version: metricVersion, now_ms: now } = request;
    if (!MetricIdSchema.safeParse(metricId).success || !MetricVersionSchema.safeParse(metricVersion).success || !validNow(now)) return denied("invalid_request");
    const definition = this.registry.get(metricId, metricVersion);
    if (definition === undefined) return denied("unknown_metric");

    // Beviset må fortsatt være gyldig mot GJELDENDE tilstand (tier-bump, tilbakekall, fjernet entitet ... avviser her, før noe data leses).
    const revalidated = await revalidateNavigationProof(proof, { now_ms: now, epochs: this.ports.epochs, entities: this.ports.entities });
    if (!revalidated.ok) return denied(revalidated.reason, revalidated.security_event);

    const key = aggregateCacheKey({ empire_id: proof.empire_id, entity_set_hash: proof.entity_set_hash, metric_id: metricId, metric_version: metricVersion });
    const fetched = await callPort(() => this.ports.store.get(key, now));
    if (!fetched.ok) return { status: "miss", reason: "store_unavailable" };
    if (fetched.value === undefined) return { status: "miss", reason: "absent" };

    const entry = this.validEntry(fetched.value, key, proof, metricId, metricVersion, now);
    if (entry === undefined) return this.dropAndMiss(key, "invalid_entry");
    if (entry.expires_at_ms <= now) return this.dropAndMiss(key, "expired");
    if (entry.stamp.policy_epoch !== proof.epochs.policy_epoch || entry.stamp.tier_epoch !== proof.epochs.tier_epoch || entry.stamp.empire_epoch !== proof.epochs.empire_epoch) {
      return this.dropAndMiss(key, "stale_epochs");
    }

    const access = await this.authorizedAmong(proof, entry.contributions.map((c) => c.entity_id));
    if (access.kind !== "ok") return denied(access.reason);
    const shown = entry.contributions.filter((c) => access.allowed.has(c.entity_id));
    if (shown.length === 0) return { status: "miss", reason: "absent" };

    const oldest = shown.reduce((best, c) => ((parseInstantMs(c.as_of) ?? 0) < (parseInstantMs(best.as_of) ?? 0) ? c : best));
    const view: AggregateView = {
      kind: "empire_aggregate_view",
      purpose: "dashboard_display_only",
      empire_id: entry.empire_id,
      entity_set_hash: entry.entity_set_hash,
      metric_id: entry.metric_id,
      metric_version: entry.metric_version,
      partial: shown.length < entry.contributions.length,
      contributions: shown,
      rollup: rollupKpi(definition, shown.map((c) => c.value)),
      as_of: oldest.as_of,
      stored_at_ms: entry.stored_at_ms,
      expires_at_ms: entry.expires_at_ms,
      does_not_serve: AGGREGATE_VIEW_EXCLUSIONS
    };
    return { status: "hit", view: deepFreeze(view) };
  }

  /** Strenge krav til en oppføring fra lagringen (den er en port og dermed ikke betrodd): form, nøkkelsamsvar, TTL-tak, rekkefølge og at hvert bidrag ligger innenfor beviset. */
  private validEntry(raw: unknown, key: string, proof: NavigationProof, metricId: string, metricVersion: number, now: number): CachedAggregate | undefined {
    const parsed = CachedAggregateSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    const entry = parsed.data;
    if (entry.key !== key || entry.empire_id !== proof.empire_id || entry.entity_set_hash !== proof.entity_set_hash) return undefined;
    if (entry.metric_id !== metricId || entry.metric_version !== metricVersion) return undefined;
    const ttl = entry.expires_at_ms - entry.stored_at_ms;
    if (ttl < 1 || ttl > AGGREGATE_CACHE_MAX_TTL_MS || entry.stored_at_ms > now + AGGREGATE_CACHE_CLOCK_SKEW_MS) return undefined;
    const ids = entry.contributions.map((c) => c.entity_id);
    if (!sortedUnique(ids)) return undefined;
    const inScope = new Set(proof.entities.map((entity) => entity.entity_id));
    if (ids.some((id) => !inScope.has(id))) return undefined;
    const definition = this.registry.get(metricId, metricVersion);
    if (definition === undefined) return undefined;
    try {
      for (const contribution of entry.contributions) validateKpiValue(definition, contribution.value);
    } catch {
      return undefined;
    }
    return entry;
  }

  private async dropAndMiss(key: string, reason: "expired" | "stale_epochs" | "invalid_entry"): Promise<AggregateReadResult> {
    // Best effort: en oppføring som ikke lenger kan brukes fjernes, men en feil her endrer ikke utfallet (miss).
    await callPort(() => this.ports.store.purge({ kind: "key", key }));
    return { status: "miss", reason };
  }

  private async authorizedAmong(
    proof: NavigationProof,
    entityIds: readonly string[]
  ): Promise<{ readonly kind: "ok"; readonly allowed: ReadonlySet<string> } | { readonly kind: "failed"; readonly reason: "access_source_unavailable" | "access_source_invalid" }> {
    const answered = await callPort(() =>
      this.ports.access.authorized({ user_id: proof.user_id, session_id: proof.session_id, empire_id: proof.empire_id, entity_ids: entityIds })
    );
    if (!answered.ok) return { kind: "failed", reason: "access_source_unavailable" };
    const answer: unknown = answered.value;
    if (!(answer instanceof Set)) return { kind: "failed", reason: "access_source_invalid" };
    const asked = new Set(entityIds);
    for (const id of answer as Set<unknown>) {
      // Et svar om en entitet vi ikke spurte om er en kilde som ikke kan stoles på.
      if (typeof id !== "string" || !asked.has(id)) return { kind: "failed", reason: "access_source_invalid" };
    }
    return { kind: "ok", allowed: answer as Set<string> };
  }
}
