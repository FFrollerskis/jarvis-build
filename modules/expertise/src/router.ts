import { z } from "zod";
import { FreshnessSnapshotSchema, assessFreshness, type FreshnessAssessment, type FreshnessSnapshot, type FreshnessWarning } from "./freshness.ts";
import { PackScopeRefSchema, RISK_CLASSES, type ExpertRisk, type PackScopeRef } from "./pack-schema.ts";
import { ID_PATTERN, IdSchema, IsoDateTimeSchema, JurisdictionSchema, RefSchema, VERSION_ID_PATTERN, VersionIdSchema, assertValidNow, deepFreeze, isoToMs } from "./primitives.ts";
import { PACK_SCOPES, SCOPE_BREADTH, fitsCeiling, isPackScope, type PackScope, type ScopeCeiling } from "./scope.ts";

/**
 * WP-EX0c (K11, X10/X33, plan kap. 13): EXPERT ROUTER som ren funksjon. `routeExperts(task, catalog, ctx)` velger en kombinasjon av pakker ut fra domene, jurisdiksjon, risiko, scope og
 * freshness - og NEKTER recalled, rettighets-inkompatible og hoeyrisiko som er stale/unknown. Ruting velger kun kunnskap og lemper aldri paa scope, freshness, rettigheter eller verktoytillatelser:
 *  - ruteren gir ALDRI en rettighet (resultatet har ingen verktoey-, budsjett- eller tilgangsfelt),
 *  - hvem som er medlem/har roller avgjoeres av MC (opake referanser inn); ruteren sammenligner kun referanser (ingen parallell ACL),
 *  - hver avvisning har en eller flere AARSAKSKODER (forklarbart), og rekkefoelgen er deterministisk (ingen klokke, ingen tilfeldighet).
 *
 * Input er typet, men VALIDERES likevel i kjoeretiden (fiks-runde 1, B-M3): en ugyldig katalograd avvises (`invalid_entry`), en ugyldig oppgave/kaller/kontekst gir `refuse("invalid_input")`, to rader med samme
 * `version_id` avvises begge (`duplicate_catalog_row`, aldri «velg den egnede»; fiks-runde 2, I-B1: versjons-ID-en er en innholdshash som inkluderer ekspert-ID-en, saa samme versjon under to eksperter er en
 * ulovlig katalog, og `recalled` paa en av radene gjelder alle), og ugyldig `now` kaster `RangeError("invalid_now")`. Ingenting feiler aapent: en ukjent scope-art, risikoklasse eller
 * manglende `recalled` kan aldri gi en rutbar pakke. Rapporten ekkoer aldri raa id-tekst (F-B3): en rad uten GYLDIG id navngis `#<posisjon>`.
 *
 * KATALOGEN MAA VAERE TENANT-FORHAANDSFILTRERT av kalleren (B-L7): `rejected` lister `expert_id`/`version_id` for ALLE rader som ble gitt inn, ogsaa pakker kallerens organisasjon ikke eier
 * (`scope_not_entitled`). Gis ruteren en katalog med andre organisasjoners rader, kan avvisningslisten avsloere at de finnes. EX0b leverer en katalog begrenset til det kalleren kan vite om.
 * `Selection.freshness.policy.not_blocked` betyr «ikke blokkert av freshness», aldri en tillatelse (se `freshness.ts`).
 */
export type RejectionCode =
  | "recalled"
  | "invalid_entry"
  | "duplicate_catalog_row"
  | "not_published"
  | "domain_mismatch"
  | "jurisdiction_mismatch"
  | "scope_not_entitled"
  | "step_up_required"
  | "risk_below_task"
  | "rights_expired"
  | "rights_incompatible"
  | "freshness_blocked"
  | "superseded_version"
  | "over_limit"
  | "task_refused";

/**
 * Prioritet for den PRIMAERE aarsaken (foerst = viktigst): sikkerhet/tilgang foer relevans foer kapasitet. `recalled` staar foran `invalid_entry`/`duplicate_catalog_row` slik at en recalled versjon
 * alltid forklares som recalled. Frosset (en tom liste ville gitt avvisninger uten aarsak).
 */
export const REJECTION_PRIORITY: readonly RejectionCode[] = deepFreeze([
  "task_refused",
  "recalled",
  "invalid_entry",
  "duplicate_catalog_row",
  "not_published",
  "scope_not_entitled",
  "step_up_required",
  "rights_expired",
  "rights_incompatible",
  "freshness_blocked",
  "risk_below_task",
  "jurisdiction_mismatch",
  "domain_mismatch",
  "superseded_version",
  "over_limit"
] as const);

export type TaskRefusal = "no_domains" | "high_risk_requires_jurisdiction" | "invalid_input";

export interface RouteTask {
  task_id: string;
  /** Domener oppgaven trenger, i PRIORITERT rekkefoelge (fra en oppstroms klassifiserer). */
  domains: readonly string[];
  /** Jurisdiksjoner oppgaven gjelder (`NO`, `US-CA`, `EU` ...). */
  jurisdictions: readonly string[];
  risk_class: ExpertRisk;
}

/** Registerets projeksjon av en ekspertversjon (EX0b leverer den senere). Ruteren leser kun. */
export interface CatalogEntry {
  expert_id: string;
  version_id: string;
  domain: string;
  jurisdictions: readonly string[];
  /** Risikoklassen pakken ble EVALUERT og publisert paa (en lavrisiko-pakke kan ikke tjene en hoeyrisiko-oppgave). */
  risk_class: ExpertRisk;
  scope: PackScopeRef;
  /** Har versjonen passert publiseringsportene? */
  published: boolean;
  published_at: string;
  /** Bredeste scope innholdets rettigheter tillater (fra `deriveMaxPackScope` ved publisering). */
  rights_ceiling: ScopeCeiling;
  /** Tidligste lisensutloep blant kildene (ISO), eller null. Fra og med dette tidspunktet er innholdet rettighets-ugyldig. En verdi som ikke lar seg tolke regnes som utloept (fail-closed). */
  rights_valid_until: string | null;
  freshness: FreshnessSnapshot;
}

/** Hvem spoer og i hvilken organisasjonskontekst (opake MC-referanser; ruteren avgjoer ikke medlemskap, den sammenligner referanser). */
export interface RouterCaller {
  user_ref: string | null;
  company_ref: string | null;
  empire_ref: string | null;
  /** Forretningsenheter (innen `company_ref`) brukeren er medlem av. */
  bu_refs: readonly string[];
  /** Rollesett-referanser (`access_ref` paa restricted-pakker) brukeren har. */
  restricted_access_refs: readonly string[];
  /** Er step-up gjennomfoert for denne oekten (kreves for restricted)? */
  step_up_satisfied: boolean;
}

export interface RouteContext {
  now: Date;
  caller: RouterCaller;
  /** Scopet svaret kan vises/lagres i. En pakke hvis rettigheter ikke daekker dette scopet er rettighets-inkompatibel. */
  output_scope: PackScope;
  /** Maks antall pakker i resultatet (0..1000, avrundet ned). Standard 5. En ikke-endelig verdi er ugyldig input. */
  max_packs?: number;
}

/** Runtime-skjemaer (alle `.strict()`): typene over er den offentlige kontrakten, disse er grensen ruteren stoler paa. */
export const RouteTaskSchema = z
  .object({
    task_id: IdSchema,
    domains: z.array(IdSchema).max(100),
    jurisdictions: z.array(JurisdictionSchema).max(100),
    risk_class: z.enum(RISK_CLASSES)
  })
  .strict();

export const ScopeCeilingSchema = z.union([z.enum(PACK_SCOPES), z.literal("none")]);

export const CatalogEntrySchema = z
  .object({
    expert_id: IdSchema,
    version_id: VersionIdSchema,
    domain: IdSchema,
    jurisdictions: z.array(JurisdictionSchema).min(1).max(100),
    risk_class: z.enum(RISK_CLASSES),
    scope: PackScopeRefSchema,
    published: z.boolean(),
    published_at: IsoDateTimeSchema,
    rights_ceiling: ScopeCeilingSchema,
    rights_valid_until: z.string().max(64).nullable(),
    freshness: FreshnessSnapshotSchema
  })
  .strict();

export const RouterCallerSchema = z
  .object({
    user_ref: RefSchema.nullable(),
    company_ref: RefSchema.nullable(),
    empire_ref: RefSchema.nullable(),
    bu_refs: z.array(RefSchema).max(1000),
    restricted_access_refs: z.array(RefSchema).max(1000),
    step_up_satisfied: z.boolean()
  })
  .strict();

export interface Selection {
  expert_id: string;
  version_id: string;
  domain: string;
  scope_kind: PackScope;
  risk_class: ExpertRisk;
  /** Posisjon i resultatet (0 = foerst). */
  rank: number;
  freshness: FreshnessAssessment;
  /** Maa vises synlig sammen med innholdet (degradert konfidens). */
  visible_warnings: FreshnessWarning[];
}

export interface Rejection {
  /** Fra raden naar den har en GYLDIG id (kort, lukket tegnsett); ellers `#<posisjon>` (en rad uten gyldig id kan ikke navngis, og en ugyldig id ekkoes aldri: den kan vaere 200 000 tegn eller instruksjonslignende tekst). */
  expert_id: string;
  version_id: string;
  /** Alle aarsaker som gjelder, i prioritetsrekkefoelge. */
  codes: RejectionCode[];
  primary: RejectionCode;
}

export interface RouteDecision {
  task_id: string;
  /** Satt naar oppgaven selv ikke kan rutes (da er `selected` tom og alt avvist med aarsak `task_refused`). */
  refusal: TaskRefusal | null;
  selected: Selection[];
  rejected: Rejection[];
  /** Oppgavens domener ingen valgt pakke dekker (et GAP: grunnlag for anskaffelse). */
  uncovered_domains: string[];
  /** Oppgavens jurisdiksjoner ingen valgt pakke dekker (maa opplyses/eskaleres). */
  uncovered_jurisdictions: string[];
}

const RISK_RANK: Readonly<Record<ExpertRisk, number>> = deepFreeze({ low: 0, medium: 1, high: 2 });
const FRESHNESS_ORDER: Readonly<Record<string, number>> = deepFreeze({ fresh: 0, stale: 1, unknown: 2, monitor_failed: 3, recalled: 4 });
/** Strengeste av to risikoklasser: freshness-policyen vurderes mot BAADE oppgavens og pakkens risiko (en hoeyrisiko-pakke bruker aldri svekket freshness, selv paa et lavrisiko-spoersmaal). */
const maxRisk = (a: ExpertRisk, b: ExpertRisk): ExpertRisk => (RISK_RANK[a] >= RISK_RANK[b] ? a : b);

const MAX_PACKS_DEFAULT = 5;
const MAX_PACKS_LIMIT = 1000;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Dekker en pakkes jurisdiksjon oppgavens jurisdiksjon? Lik, eller pakken gjelder en overordnet region (`US` dekker `US-CA`). `GLOBAL` dekker kun naar `allowGlobalFallback`
 * (jurisdiksjonsnoeytral kunnskap; aldri nok for en hoeyrisiko-oppgave).
 */
export function jurisdictionCovers(packJurisdictions: readonly string[], taskJurisdiction: string, allowGlobalFallback: boolean): boolean {
  return packJurisdictions.some((j) => j === taskJurisdiction || taskJurisdiction.startsWith(`${j}-`) || (allowGlobalFallback && j === "GLOBAL"));
}

/** Er innholdet i bruk-konteksten tillatt for en pakke med scope? Sammenligner kun opake referanser. En ukjent scope-art er ALDRI berettiget (`default`). */
function scopeEligibility(scope: PackScopeRef, caller: RouterCaller): "ok" | "not_entitled" | "step_up_required" {
  switch (scope.kind) {
    case "global":
      return caller.user_ref !== null ? "ok" : "not_entitled";
    case "empire":
      return scope.owner_ref !== null && scope.owner_ref === caller.empire_ref ? "ok" : "not_entitled";
    case "company":
      return scope.owner_ref !== null && scope.owner_ref === caller.company_ref ? "ok" : "not_entitled";
    case "business_unit":
      return scope.company_ref !== null && scope.company_ref === caller.company_ref && scope.owner_ref !== null && caller.bu_refs.includes(scope.owner_ref) ? "ok" : "not_entitled";
    case "restricted": {
      const member = scope.company_ref !== null && scope.company_ref === caller.company_ref && scope.access_ref !== null && caller.restricted_access_refs.includes(scope.access_ref);
      if (!member) return "not_entitled";
      return caller.step_up_satisfied ? "ok" : "step_up_required";
    }
    case "private":
      return scope.owner_ref !== null && caller.user_ref !== null && scope.owner_ref === caller.user_ref ? "ok" : "not_entitled";
    default:
      return "not_entitled";
  }
}

const sortCodes = (codes: Iterable<RejectionCode>): RejectionCode[] => {
  const set = new Set(codes);
  return REJECTION_PRIORITY.filter((c) => set.has(c));
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Identiteten til en (mulig ugyldig) rad. `expert_id`/`version_id` er tekst-id-ene om de finnes, ellers `#<posisjon>`, og brukes KUN til duplikatkontroll (nokkel) - aldri i rapporten. `shown_*` er det rapporten
 * viser: id-en kun naar den er en gyldig id/versjons-id, ellers `#<posisjon>` (F-B3: ingen raa, lang eller instruksjonslignende tekst i `rejected`).
 */
function identityOf(raw: unknown, index: number): { expert_id: string; version_id: string; keyed: boolean; shown_expert_id: string; shown_version_id: string } {
  const expert = isRecord(raw) && typeof raw["expert_id"] === "string" ? raw["expert_id"] : null;
  const version = isRecord(raw) && typeof raw["version_id"] === "string" ? raw["version_id"] : null;
  return {
    expert_id: expert ?? `#${index}`,
    version_id: version ?? `#${index}`,
    keyed: expert !== null && version !== null,
    shown_expert_id: expert !== null && ID_PATTERN.test(expert) ? expert : `#${index}`,
    shown_version_id: version !== null && VERSION_ID_PATTERN.test(version) ? version : `#${index}`
  };
}

/** Sier raden (gyldig eller ikke) at versjonen er recalled? En ugyldig rad som selv sier `recalled: true` beholder det signalet. */
const claimsRecalled = (raw: unknown): boolean => isRecord(raw) && isRecord(raw["freshness"]) && raw["freshness"]["recalled"] === true;

export function routeExperts(task: RouteTask, catalog: readonly CatalogEntry[], ctx: RouteContext): RouteDecision {
  const nowMs = assertValidNow(ctx.now);
  type RowRef = { id: ReturnType<typeof identityOf>; index: number };
  const rows = catalog.map((raw, index) => ({ raw: raw as unknown, index, id: identityOf(raw, index) }));
  const rowKey = (r: RowRef): string => (r.id.keyed ? JSON.stringify([r.id.expert_id, r.id.version_id]) : `#${r.index}`);

  const rejections = new Map<string, { expert_id: string; version_id: string; codes: Set<RejectionCode> }>();
  const reject = (r: RowRef, code: RejectionCode): void => {
    const k = rowKey(r);
    const slot = rejections.get(k) ?? { expert_id: r.id.shown_expert_id, version_id: r.id.shown_version_id, codes: new Set<RejectionCode>() };
    slot.codes.add(code);
    rejections.set(k, slot);
  };
  const rejectedList = (): Rejection[] =>
    [...rejections.values()]
      .sort((a, b) => cmp(a.expert_id, b.expert_id) || cmp(a.version_id, b.version_id))
      .map((slot) => {
        const codes = sortCodes(slot.codes);
        return { expert_id: slot.expert_id, version_id: slot.version_id, codes, primary: codes[0]! };
      });

  const parsedTask = RouteTaskSchema.safeParse(task);
  const parsedCaller = RouterCallerSchema.safeParse(ctx.caller);
  const maxPacksGiven = ctx.max_packs;
  const maxPacksValid = maxPacksGiven === undefined || (typeof maxPacksGiven === "number" && Number.isFinite(maxPacksGiven));
  const contextValid = isPackScope(ctx.output_scope) && maxPacksValid;
  const taskIdOf = (raw: unknown): string => (isRecord(raw) && typeof raw["task_id"] === "string" && IdSchema.safeParse(raw["task_id"]).success ? raw["task_id"] : "");

  const refuse = (refusal: TaskRefusal, domains: string[], jurisdictions: string[]): RouteDecision => {
    for (const r of rows) reject(r, "task_refused");
    return { task_id: taskIdOf(task), refusal, selected: [], rejected: rejectedList(), uncovered_domains: domains, uncovered_jurisdictions: jurisdictions };
  };

  // Ugyldig oppgave, kaller eller kontekst: ingenting kan rutes (aldri en best-effort-tolkning av noe vi ikke forstaar).
  if (!parsedTask.success || !parsedCaller.success || !contextValid) return refuse("invalid_input", [], []);
  const taskData = parsedTask.data;
  const caller = parsedCaller.data;
  const maxPacks = maxPacksGiven === undefined ? MAX_PACKS_DEFAULT : Math.max(0, Math.min(MAX_PACKS_LIMIT, Math.floor(maxPacksGiven)));
  const taskRisk = taskData.risk_class;
  const domains = [...new Set(taskData.domains)];
  const jurisdictions = [...new Set(taskData.jurisdictions)];

  if (domains.length === 0) return refuse("no_domains", domains, jurisdictions);
  // En hoeyrisiko-oppgave uten jurisdiksjon kan aldri rutes: svaret maa angi jurisdiksjon (plan kap. 18).
  if (taskRisk === "high" && jurisdictions.length === 0) return refuse("high_risk_requires_jurisdiction", domains, jurisdictions);

  // Duplikater: to rader med samme `version_id` er tvetydige (aldri «velg den egnede»): ALLE rader for versjonen avvises, og recalled paa NOEN rad gjelder alle. NOEKKELEN ER VERSJONS-ID-EN ALENE (I-B1): den er en
  // innholdshash som inkluderer ekspert-ID-en, saa samme versjon under to eksperter er en ulovlig katalog, og en recalled versjon kan ellers rutes under den andre ekspertens navn.
  const copies = new Map<string, number>();
  const recalledVersions = new Set<string>();
  for (const r of rows) {
    if (!r.id.keyed) continue;
    copies.set(r.id.version_id, (copies.get(r.id.version_id) ?? 0) + 1);
    if (claimsRecalled(r.raw)) recalledVersions.add(r.id.version_id);
  }

  interface Eligible {
    entry: CatalogEntry;
    row: (typeof rows)[number];
    assessment: FreshnessAssessment;
    domainIndex: number;
  }
  const eligible: Eligible[] = [];

  for (const row of rows) {
    const parsed = CatalogEntrySchema.safeParse(row.raw);
    const duplicate = row.id.keyed && (copies.get(row.id.version_id) ?? 0) > 1;
    if (duplicate) {
      reject(row, "duplicate_catalog_row");
      if (recalledVersions.has(row.id.version_id)) reject(row, "recalled");
    }
    if (!parsed.success) {
      reject(row, "invalid_entry");
      if (claimsRecalled(row.raw)) reject(row, "recalled");
    }
    if (duplicate || !parsed.success) continue;
    const entry: CatalogEntry = parsed.data;
    const assessment = assessFreshness(entry.freshness, ctx.now, maxRisk(taskRisk, entry.risk_class));
    const domainIndex = domains.indexOf(entry.domain);
    const codes = new Set<RejectionCode>();

    if (assessment.state === "recalled") codes.add("recalled");
    if (!entry.published) codes.add("not_published");
    if (domainIndex < 0) codes.add("domain_mismatch");
    // Jurisdiksjon: minst en av oppgavens jurisdiksjoner maa dekkes. For hoeyrisiko kreves eksplisitt dekning (GLOBAL er ikke nok), ellers er GLOBAL en gyldig fallback.
    const high = taskRisk === "high";
    if (jurisdictions.length > 0 && !jurisdictions.some((j) => jurisdictionCovers(entry.jurisdictions, j, !high))) codes.add("jurisdiction_mismatch");
    const eligibility = scopeEligibility(entry.scope, caller);
    if (eligibility === "not_entitled") codes.add("scope_not_entitled");
    if (eligibility === "step_up_required") codes.add("step_up_required");
    if (RISK_RANK[entry.risk_class] < RISK_RANK[taskRisk]) codes.add("risk_below_task");
    // Rettigheter: utloept lisens, og pakker hvis rettigheter ikke daekker scopet svaret kan vises i.
    if (entry.rights_valid_until !== null) {
      const until = isoToMs(entry.rights_valid_until);
      if (until === null || until <= nowMs) codes.add("rights_expired");
    }
    if (!fitsCeiling(ctx.output_scope, entry.rights_ceiling)) codes.add("rights_incompatible");
    if (!assessment.policy.not_blocked && assessment.state !== "recalled") codes.add("freshness_blocked");

    if (codes.size > 0) {
      for (const c of codes) reject(row, c);
      continue;
    }
    eligible.push({ entry, row, assessment, domainIndex });
  }

  // Nyeste egnede versjon per ekspert; eldre egnede versjoner er `superseded_version` (aldri begge i samme resultat).
  const newestByExpert = new Map<string, Eligible>();
  for (const e of eligible) {
    const cur = newestByExpert.get(e.entry.expert_id);
    const newer = (a: Eligible, b: Eligible): boolean => {
      const am = isoToMs(a.entry.published_at) ?? 0;
      const bm = isoToMs(b.entry.published_at) ?? 0;
      return am !== bm ? am > bm : cmp(a.entry.version_id, b.entry.version_id) > 0;
    };
    if (cur === undefined || newer(e, cur)) newestByExpert.set(e.entry.expert_id, e);
  }
  const newest = new Set<Eligible>(newestByExpert.values());
  const candidates = eligible.filter((e) => newest.has(e));
  for (const e of eligible) if (!newest.has(e)) reject(e.row, "superseded_version");

  // Deterministisk rekkefoelge: oppgavens domeneprioritet, smalest scope foerst, ferskest foerst, nyeste, saa id-er.
  candidates.sort(
    (a, b) =>
      a.domainIndex - b.domainIndex ||
      SCOPE_BREADTH[a.entry.scope.kind] - SCOPE_BREADTH[b.entry.scope.kind] ||
      (FRESHNESS_ORDER[a.assessment.state] ?? 9) - (FRESHNESS_ORDER[b.assessment.state] ?? 9) ||
      (isoToMs(b.entry.published_at) ?? 0) - (isoToMs(a.entry.published_at) ?? 0) ||
      cmp(a.entry.expert_id, b.entry.expert_id) ||
      cmp(a.entry.version_id, b.entry.version_id)
  );

  const chosen = candidates.slice(0, maxPacks);
  for (const c of candidates.slice(maxPacks)) reject(c.row, "over_limit");

  const selected: Selection[] = chosen.map((c, rank) => ({
    expert_id: c.entry.expert_id,
    version_id: c.entry.version_id,
    domain: c.entry.domain,
    scope_kind: c.entry.scope.kind,
    risk_class: c.entry.risk_class,
    rank,
    freshness: c.assessment,
    visible_warnings: c.assessment.policy.visible_warning === null ? [] : [c.assessment.policy.visible_warning]
  }));

  const chosenDomains = new Set(chosen.map((c) => c.entry.domain));
  const high = taskRisk === "high";
  const uncoveredJurisdictions = jurisdictions.filter((j) => !chosen.some((c) => jurisdictionCovers(c.entry.jurisdictions, j, !high)));

  return {
    task_id: taskData.task_id,
    refusal: null,
    selected,
    rejected: rejectedList(),
    uncovered_domains: domains.filter((d) => !chosenDomains.has(d)),
    uncovered_jurisdictions: uncoveredJurisdictions
  };
}
