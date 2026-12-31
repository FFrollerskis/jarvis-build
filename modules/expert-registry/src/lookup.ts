import type pg from "pg";
import { LOOKUP_SECTIONS, MAX_PAGE_UNITS, countsOfView, isUseExclusions, pageOfSection, viewOfPack, type CloudSafeUnit, type ContentPage, type LookupSection, type LookupUnit, type PackView, type SectionCounts, type UseExclusions } from "./lookup-content.ts";
import { RISK_CLASSES, checkPackForUse, jurisdictionCovers, routeExperts, sha256Hex, type CatalogEntry, type ExpertPack, type ExpertRisk, type PackScope, type RouterCaller, type SupportEvaluator } from "./expertise-adapter.ts";
import type { RegistryClock, ScopeResolver } from "./ports.ts";
import { buildCatalog, loadVersion, type LoadedVersion } from "./reader.ts";
import { compileRefusalOf } from "./verify-gate.ts";

/**
 * WP-EX1 (HF4 EX-1): OPPSLAGET i registeret for en bestemt bruker, i en bestemt tenant, i et bestemt rom og på en bestemt kanal. Alt håndheves her, ved utførelse, ikke bare ved utvalg:
 *  - kun den NYESTE publiserte versjonen, re-verifisert mot hash-kjeden (tilbakekalt, upublisert eller ikke verifiserbar lastes aldri; en eldre versjon tar aldri plassen),
 *  - synlighet: global pakke for alle medlemmer; selskapspakke kun i `business` og privat pakke kun i `personal` for eieren, begge kun på en kanal som viser beskyttede data (ikke-synlig og ikke-eksisterende gir nøyaktig samme svar),
 *  - ruteren avgjør risiko, jurisdiksjon, ferskhet og rettigheter, og effektiv risiko er den strengeste av spørsmålets og pakkens,
 *  - innholdet filtreres etter rettigheter, gyldighet og kanal (`lookup-content.ts`), og med `JARVIS_EXPERT_VERIFY=on` også etter verifikasjonen ved bruk (`verificationAtUse`, koblet i composition root),
 *  - en lesing leveres KUN når bruken er registrert (porten `recordUse`, fail closed).
 * Modulen leser bare: den har ingen skrivefunksjoner, gir ingen rett og kaller ingen modell. Modellen får aldri tenant, person, rom eller kanal fra argumentene.
 */
export type LookupRefusal =
  | "not_available" | "version_not_current" | "recalled" | "not_fresh" | "jurisdiction_required" | "jurisdiction_mismatch" | "risk_below_task" | "rights" | "expired" | "integrity" | "unsafe_content" | "usage_not_recorded"
  | "invalid_query";

export interface LookupCaller {
  readonly tenant_id: string;
  readonly person_id: string;
  /** Rommets navn fra den signerte grant-en (`personal`, `business`, ...). */
  readonly memory_space: string;
  /** Viser kanalen beskyttede data (Web/PWA)? */
  readonly protected_channel: boolean;
  readonly task_id: string | null;
  readonly session_id: string | null;
}

export interface LookupUse {
  readonly tenant_id: string;
  readonly person_id: string;
  /** Rommet lesingen skjedde i (fra den signerte grant-en). Bruksraden selv bærer pakkens rom. */
  readonly memory_space: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly expert_id: string;
  readonly version_id: string;
  readonly section: LookupSection;
  readonly units: number;
  readonly risk_class: ExpertRisk;
  readonly company_ref: string | null;
}

/** Versjonen bruk-tids-porten spørres om. Den lagrede teksten og kompileringsavtrykket er med, så porten kan avgjøre om kompileringen fjernet noe. */
export interface UseVersion {
  readonly expert_id: string;
  readonly version_id: string;
  readonly canonical_json: string;
  readonly compile_report_digest: string;
}

export interface LookupDeps {
  readonly pool: pg.Pool;
  readonly clock: RegistryClock;
  readonly scopes: Pick<ScopeResolver, "routerCallerFor">;
  /** Registrerer bruken i samme tenant; `false` (eller unntak) betyr at innholdet IKKE leveres. */
  readonly recordUse: (use: LookupUse) => Promise<boolean>;
  /**
   * LASTERENS ENE KONTROLLPUNKT: spørres for hver versjon som skal vises, av både søk og lesing, etter hash-kjeden og FØR noe bygges. Utelatt: ingenting ekstra holdes tilbake.
   * Kaster den eller svarer med en form vi ikke kjenner (også et løfte), nektes versjonen. Verifikasjonen fra WP-EX4 kobles på her (`verificationAtUse`, bak `JARVIS_EXPERT_VERIFY`).
   */
  readonly excludeAtUse?: (pack: ExpertPack, now: Date, version: UseVersion) => UseExclusions;
  /**
   * Skyskjermens spørsmål om ÉN enhet, koblet på i composition root. Brukes kun på DELTE grupper: bare når det er `true` for hver enhet i HELE gruppen får delene `group_ok`, og bare da godtar skyskjermen en delt gruppe.
   * Utelatt (eller kast, eller annet svar): ingen `group_ok`, og delte grupper holdes tilbake fra skymodeller.
   */
  readonly cloudSafeUnit?: CloudSafeUnit;
}

export interface SearchQuery {
  readonly domains?: readonly string[];
  readonly jurisdictions?: readonly string[];
  readonly risk_class?: ExpertRisk;
  readonly limit?: number;
}

export interface ReadQuery {
  readonly expert_id: string;
  readonly version_id?: string;
  readonly section: LookupSection;
  readonly offset?: number;
  readonly limit?: number;
  readonly risk_class?: ExpertRisk;
  readonly jurisdictions?: readonly string[];
}

export interface LookupFreshness {
  readonly state: string;
  readonly last_verified_at: string | null;
  readonly age_days: number | null;
  readonly window_days: number | null;
  readonly warning: string | null;
  /** Ferskhetens konfidensmultiplikator (aldri modellens selvtillit). */
  readonly confidence: number;
}

export interface LookupHighRisk {
  readonly jurisdictions: readonly string[];
  readonly as_of: string;
  readonly last_verified_at: string | null;
  readonly confidence: number;
  readonly escalation: "professional_verification";
}

export interface SearchResultItem {
  readonly expert_id: string;
  readonly version_id: string;
  readonly title: string;
  readonly domain: string;
  readonly jurisdictions: readonly string[];
  readonly risk_class: ExpertRisk;
  readonly scope: PackScope;
  readonly protected: boolean;
  readonly freshness_state: string;
  readonly confidence: number;
  readonly warnings: readonly string[];
  readonly requires_jurisdiction: boolean;
  readonly counts: SectionCounts;
}

export type Refused = { readonly ok: false; readonly refused: LookupRefusal };

export type SearchOutcome =
  | {
      readonly ok: true;
      readonly results: readonly SearchResultItem[];
      /** Det finnes flere treff enn de som vises (`limit`), eller flere fagområder enn søket tar med. */
      readonly more_results?: true;
      readonly uncovered_domains: readonly string[];
      readonly uncovered_jurisdictions: readonly string[];
    }
  | Refused;

export type ReadOutcome =
  | {
      readonly ok: true;
      readonly expert: {
        readonly expert_id: string;
        readonly version_id: string;
        readonly title: string;
        readonly domain: string;
        readonly jurisdictions: readonly string[];
        readonly language: string;
        readonly risk_class: ExpertRisk;
        readonly scope: PackScope;
        readonly protected: boolean;
      };
      readonly section: LookupSection;
      readonly offset: number;
      readonly total_units: number;
      readonly next_offset: number | null;
      readonly units: readonly LookupUnit[];
      readonly removed_units?: number;
      readonly freshness: LookupFreshness;
      readonly high_risk?: LookupHighRisk;
    }
  | Refused;

const EXPERT_ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const VERSION_ID = /^exv1_[a-f0-9]{64}$/;
const DEFAULT_SEARCH_LIMIT = 3;
const MAX_SEARCH_LIMIT = 5;
const DEFAULT_PAGE_UNITS = 12;
const MAX_QUERY_DOMAINS = 5;
const MAX_QUERY_JURISDICTIONS = 8;
/** Ruterens grense for antall domener i ett kall. */
const MAX_ROUTED_DOMAINS = 100;
/** Så mange versjoners kompileringsutfall huskes; fylles det, tømmes hukommelsen. */
const MAX_REMEMBERED_VERSIONS = 500;
const RISK_RANK: Readonly<Record<ExpertRisk, number>> = { low: 0, medium: 1, high: 2 };

/**
 * WP-EX4 på lasteren (`JARVIS_EXPERT_VERIFY=on`): kontrollen ved bruk (`checkPackForUse(...).withheld`). En lagret versjon der kompileringen fjernet noe (`compile_changed`) holdes tilbake i sin helhet, som ved publisering og eksport.
 * Foreldet kilde og utløpt råkildevindu er bare advarsler og holder ingenting tilbake. Kaster støtteregelen, nekter lasteren versjonen.
 */
export function verificationAtUse(support: SupportEvaluator): NonNullable<LookupDeps["excludeAtUse"]> {
  // Kompileringskontrollen avhenger bare av den lagrede teksten og avtrykket (`now` valideres kun), så et avklart utfall huskes per innhold. Kunne den ikke kjøres, huskes ingenting. Kontrollen av claims (utløp) kjøres hver gang.
  const remembered = new Map<string, boolean>();
  const changed = (version: UseVersion, now: Date): boolean => {
    const key = `${version.compile_report_digest}\n${sha256Hex(version.canonical_json)}`;
    const known = remembered.get(key);
    if (known !== undefined) return known;
    const refusal = compileRefusalOf(version, now);
    if (refusal?.code === "verification_unavailable") return true;
    if (remembered.size >= MAX_REMEMBERED_VERSIONS) remembered.clear();
    remembered.set(key, refusal !== null);
    return refusal !== null;
  };
  return (pack, now, version) => (changed(version, now) ? { pack_blocked: true, sources: [], items: [] } : checkPackForUse(pack, { now, support }).withheld);
}

const refuse = (refused: LookupRefusal): Refused => ({ ok: false, refused });
const isRisk = (value: unknown): boolean => (RISK_CLASSES as readonly unknown[]).includes(value);
const isStringList = (value: unknown, max: number): boolean => Array.isArray(value) && value.length <= max && value.every((v) => typeof v === "string" && v.length <= 80);
const inRange = (value: unknown, min: number, max: number): boolean => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const validQuery = (q: { readonly risk_class?: unknown; readonly jurisdictions?: unknown }): boolean =>
  (q.risk_class === undefined || isRisk(q.risk_class)) && (q.jurisdictions === undefined || isStringList(q.jurisdictions, MAX_QUERY_JURISDICTIONS));

const validRead = (q: ReadQuery): boolean =>
  typeof q.expert_id === "string" && EXPERT_ID.test(q.expert_id) && (LOOKUP_SECTIONS as readonly unknown[]).includes(q.section) && (q.version_id === undefined || (typeof q.version_id === "string" && VERSION_ID.test(q.version_id))) &&
  (q.offset === undefined || inRange(q.offset, 0, 1_000_000)) && (q.limit === undefined || inRange(q.limit, 1, MAX_PAGE_UNITS)) && validQuery(q);

const validSearch = (q: SearchQuery): boolean =>
  (q.domains === undefined || (isStringList(q.domains, MAX_QUERY_DOMAINS) && q.domains.every((d) => EXPERT_ID.test(d)))) && (q.limit === undefined || inRange(q.limit, 1, MAX_SEARCH_LIMIT)) && validQuery(q);

/** Synlighet for brukerens rom, kanal og referanser. Scope-arter uten en kilde i denne leveransen (empire, forretningsenhet, restricted) er aldri synlige. */
function visibleTo(entry: CatalogEntry, caller: LookupCaller, person: RouterCaller): boolean {
  switch (entry.scope.kind) {
    case "global":
      return true;
    case "company":
      return caller.protected_channel && caller.memory_space === "business" && entry.scope.owner_ref === person.company_ref;
    case "private":
      return caller.protected_channel && caller.memory_space === "personal" && entry.scope.owner_ref === person.user_ref;
    default:
      return false;
  }
}

/** Hvorfor ruteren avviste (rekkefølgen her bestemmer hva brukeren får vite: tilgang først, så tilbakekalling, rettigheter, risiko, jurisdiksjon, ferskhet). */
function refusalOfCodes(codes: readonly string[]): LookupRefusal {
  const has = (code: string): boolean => codes.includes(code);
  if (has("scope_not_entitled") || has("step_up_required") || has("not_published")) return "not_available";
  if (has("recalled")) return "recalled";
  if (has("rights_expired") || has("rights_incompatible")) return "rights";
  if (has("risk_below_task")) return "risk_below_task";
  if (has("jurisdiction_mismatch")) return "jurisdiction_mismatch";
  if (has("freshness_blocked")) return "not_fresh";
  return "not_available";
}

interface Member {
  readonly refs: RouterCaller;
  readonly entries: readonly CatalogEntry[];
}

/** Brukerens MC-referanser (fra medlemskapet) og katalogoppføringene hen kan se. `null` når hen ikke er et brukbart medlem av tenanten. */
async function memberView(deps: LookupDeps, caller: LookupCaller): Promise<Member | null> {
  const refs = await deps.scopes.routerCallerFor(caller.tenant_id, caller.person_id);
  if (refs.user_ref === null) return null;
  const catalog = await buildCatalog(deps, caller.tenant_id);
  return { refs, entries: catalog.entries.filter((e) => visibleTo(e, caller, refs)) };
}

interface Opened {
  readonly loaded: LoadedVersion;
  readonly view: PackView;
}

/** Laster versjonen på nytt (full re-verifisering) og bygger visningen; en lukket årsak når den ikke kan vises. */
async function open(deps: LookupDeps, caller: LookupCaller, member: Member, versionId: string, now: Date): Promise<Opened | LookupRefusal> {
  let loaded: LoadedVersion;
  try {
    loaded = await loadVersion(deps, caller.tenant_id, versionId);
  } catch {
    return "integrity";
  }
  if (loaded.state !== "published") return loaded.state === "recalled" ? "recalled" : "not_available";
  let exclusions: UseExclusions | undefined;
  if (deps.excludeAtUse !== undefined) {
    let answer: unknown;
    try {
      answer = deps.excludeAtUse(loaded.pack, now, {
        expert_id: loaded.pack.expert.expert_id,
        version_id: versionId,
        canonical_json: loaded.row.canonical_json,
        compile_report_digest: loaded.row.compile_report_digest
      });
    } catch {
      return "unsafe_content";
    }
    if (!isUseExclusions(answer)) return "unsafe_content";
    exclusions = answer;
  }
  const built = viewOfPack(loaded.pack, { now, company_ref: member.refs.company_ref, user_ref: member.refs.user_ref, protected_channel: caller.protected_channel, ...(exclusions === undefined ? {} : { exclusions }) });
  if (!built.ok) return built.reason;
  return { loaded, view: built.view };
}

export async function searchExpertPacks(deps: LookupDeps, caller: LookupCaller, query: SearchQuery = {}): Promise<SearchOutcome> {
  if (!validSearch(query)) return refuse("invalid_query");
  const now = deps.clock.now();
  const member = await memberView(deps, caller);
  if (member === null) return { ok: true, results: [], uncovered_domains: [], uncovered_jurisdictions: [] };
  const risk = query.risk_class ?? "low";
  const jurisdictions = [...new Set(query.jurisdictions ?? [])];
  if (risk === "high" && jurisdictions.length === 0) return refuse("jurisdiction_required");
  const asked = [...new Set(query.domains ?? [])];
  const domains = asked.length > 0 ? asked : [...new Set(member.entries.map((e) => e.domain))].sort().slice(0, MAX_ROUTED_DOMAINS);
  if (domains.length === 0) return { ok: true, results: [], uncovered_domains: [], uncovered_jurisdictions: jurisdictions };
  const decision = routeExperts({ task_id: "lookup", domains, jurisdictions, risk_class: risk }, member.entries, { now, caller: member.refs, output_scope: "private", max_packs: member.entries.length });
  if (decision.refusal !== null) return refuse("invalid_query");
  // ALLE valgte pakker åpnes: dekningen regnes av det som faktisk KAN åpnes, ikke av det det ble plass til i lista.
  const openable: SearchResultItem[] = [];
  for (const selection of decision.selected) {
    const opened = await open(deps, caller, member, selection.version_id, now);
    if (typeof opened === "string") continue;
    const { pack } = opened.loaded;
    openable.push({
      expert_id: selection.expert_id,
      version_id: selection.version_id,
      title: opened.view.title,
      domain: selection.domain,
      jurisdictions: [...pack.expert.jurisdictions],
      risk_class: selection.risk_class,
      scope: selection.scope_kind,
      protected: opened.view.protected_pack,
      freshness_state: selection.freshness.state,
      confidence: selection.freshness.policy.confidence_multiplier,
      warnings: [...selection.visible_warnings],
      requires_jurisdiction: selection.risk_class === "high",
      counts: countsOfView(opened.view)
    });
  }
  const results = openable.slice(0, query.limit ?? DEFAULT_SEARCH_LIMIT);
  const domainsCut = asked.length === 0 && new Set(member.entries.map((e) => e.domain)).size > MAX_ROUTED_DOMAINS;
  return {
    ok: true,
    results,
    ...(openable.length > results.length || domainsCut ? { more_results: true as const } : {}),
    uncovered_domains: asked.filter((d) => !openable.some((r) => r.domain === d)),
    uncovered_jurisdictions: jurisdictions.filter((j) => !openable.some((r) => jurisdictionCovers(r.jurisdictions, j, risk !== "high")))
  };
}

export async function readExpertPack(deps: LookupDeps, caller: LookupCaller, query: ReadQuery): Promise<ReadOutcome> {
  if (!validRead(query)) return refuse("invalid_query");
  const now = deps.clock.now();
  const member = await memberView(deps, caller);
  const entry = member?.entries.find((e) => e.expert_id === query.expert_id);
  if (member === null || entry === undefined) return refuse("not_available");
  if (query.version_id !== undefined && query.version_id !== entry.version_id) return refuse("version_not_current");
  const asked = query.risk_class ?? "low";
  const risk: ExpertRisk = RISK_RANK[asked] >= RISK_RANK[entry.risk_class] ? asked : entry.risk_class;
  const jurisdictions = [...new Set(query.jurisdictions ?? [])];
  const decision = routeExperts({ task_id: "lookup", domains: [entry.domain], jurisdictions, risk_class: risk }, [entry], { now, caller: member.refs, output_scope: "private", max_packs: 1 });
  if (decision.refusal !== null) return refuse(decision.refusal === "high_risk_requires_jurisdiction" ? "jurisdiction_required" : "invalid_query");
  const selection = decision.selected[0];
  if (selection === undefined) return refuse(refusalOfCodes(decision.rejected[0]?.codes ?? []));
  // Ruteren godtar at pakken dekker NOEN av de spurte jurisdiksjonene. Ved høy risiko gjentas listen i svaret (`high_risk.jurisdictions`), så da må ALLE være dekket (uten GLOBAL-fallback).
  if (risk === "high" && !jurisdictions.every((j) => jurisdictionCovers(entry.jurisdictions, j, false))) return refuse("jurisdiction_mismatch");
  const opened = await open(deps, caller, member, entry.version_id, now);
  if (typeof opened === "string") return refuse(opened);
  const { pack } = opened.loaded;
  const section = query.section;
  const offset = query.offset ?? 0;
  const page: ContentPage = pageOfSection(opened.view, { section, offset, limit: query.limit ?? DEFAULT_PAGE_UNITS }, now, deps.cloudSafeUnit);
  let recorded = false;
  try {
    recorded = await deps.recordUse({
      tenant_id: caller.tenant_id,
      person_id: caller.person_id,
      memory_space: caller.memory_space,
      task_id: caller.task_id,
      session_id: caller.session_id,
      expert_id: entry.expert_id,
      version_id: entry.version_id,
      section,
      units: page.units.length,
      risk_class: risk,
      company_ref: member.refs.company_ref
    });
  } catch {
    recorded = false;
  }
  if (recorded !== true) return refuse("usage_not_recorded");
  // Versjonen kan ha blitt tilbakekalt etter at den ble lastet: tilstanden leses på nytt rett før levering (bruksraden blir stående).
  let current: LoadedVersion;
  try {
    current = await loadVersion(deps, caller.tenant_id, entry.version_id);
  } catch {
    return refuse("integrity");
  }
  if (current.state !== "published") return refuse(current.state === "recalled" ? "recalled" : "not_available");
  const { freshness } = selection;
  const confidence = freshness.policy.confidence_multiplier;
  return {
    ok: true,
    expert: {
      expert_id: entry.expert_id,
      version_id: entry.version_id,
      title: opened.view.title,
      domain: entry.domain,
      jurisdictions: [...pack.expert.jurisdictions],
      language: pack.expert.language,
      risk_class: pack.expert.risk_class,
      scope: pack.expert.scope.kind,
      protected: opened.view.protected_pack
    },
    section,
    offset,
    total_units: page.total_units,
    next_offset: page.next_offset,
    units: page.units,
    ...(page.removed_units === 0 ? {} : { removed_units: page.removed_units }),
    freshness: { state: freshness.state, last_verified_at: freshness.last_verified_at, age_days: freshness.age_days, window_days: freshness.window_days, warning: freshness.policy.visible_warning, confidence },
    ...(risk === "high"
      ? {
          high_risk: {
            jurisdictions,
            // den eldste datoen blant claimene bak svaret: aldri nyere enn det eldste grunnlaget
            as_of: [...opened.view.pack.claims.map((c) => c.as_of)].sort()[0] ?? "",
            last_verified_at: freshness.last_verified_at,
            confidence,
            escalation: "professional_verification" as const
          }
        }
      : {})
  };
}
