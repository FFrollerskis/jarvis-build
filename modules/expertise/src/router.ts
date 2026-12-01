import { assessFreshness, type FreshnessAssessment, type FreshnessSnapshot, type FreshnessWarning } from "./freshness.ts";
import type { ExpertRisk, PackScopeRef } from "./pack-schema.ts";
import { isoToMs } from "./primitives.ts";
import { SCOPE_BREADTH, fitsCeiling, type PackScope, type ScopeCeiling } from "./scope.ts";

/**
 * WP-EX0c (K11, X10/X33, plan kap. 13): EXPERT ROUTER som ren funksjon. `routeExperts(task, catalog, ctx)` velger en kombinasjon av pakker ut fra domene, jurisdiksjon, risiko, scope og
 * freshness - og NEKTER recalled, rettighets-inkompatible og hoeyrisiko som er stale/unknown. Ruting velger kun kunnskap og lemper aldri paa scope, freshness, rettigheter eller verktoytillatelser:
 *  - ruteren gir ALDRI en rettighet (resultatet har ingen verktoey-, budsjett- eller tilgangsfelt),
 *  - hvem som er medlem/har roller avgjoeres av MC (opake referanser inn); ruteren sammenligner kun referanser (ingen parallell ACL),
 *  - hver avvisning har en eller flere AARSAKSKODER (forklarbart), og rekkefoelgen er deterministisk (ingen klokke, ingen tilfeldighet).
 */
export type RejectionCode =
  | "recalled"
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

/** Prioritet for den PRIMAERE aarsaken (foerst = viktigst): sikkerhet/tilgang foer relevans foer kapasitet. */
export const REJECTION_PRIORITY: readonly RejectionCode[] = [
  "task_refused",
  "recalled",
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
];

export type TaskRefusal = "no_domains" | "high_risk_requires_jurisdiction";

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
  /** Tidligste lisensutloep blant kildene (ISO), eller null. Fra og med dette tidspunktet er innholdet rettighets-ugyldig. */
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
  /** Maks antall pakker i resultatet. Standard 5. */
  max_packs?: number;
}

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

const RISK_RANK: Readonly<Record<ExpertRisk, number>> = { low: 0, medium: 1, high: 2 };
const FRESHNESS_ORDER: Readonly<Record<string, number>> = { fresh: 0, stale: 1, unknown: 2, monitor_failed: 3, recalled: 4 };
/** Strengeste av to risikoklasser: freshness-policyen vurderes mot BAADE oppgavens og pakkens risiko (en hoeyrisiko-pakke bruker aldri svekket freshness, selv paa et lavrisiko-spoersmaal). */
const maxRisk = (a: ExpertRisk, b: ExpertRisk): ExpertRisk => (RISK_RANK[a] >= RISK_RANK[b] ? a : b);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Dekker en pakkes jurisdiksjon oppgavens jurisdiksjon? Lik, eller pakken gjelder en overordnet region (`US` dekker `US-CA`). `GLOBAL` dekker kun naar `allowGlobalFallback`
 * (jurisdiksjonsnoeytral kunnskap; aldri nok for en hoeyrisiko-oppgave).
 */
export function jurisdictionCovers(packJurisdictions: readonly string[], taskJurisdiction: string, allowGlobalFallback: boolean): boolean {
  return packJurisdictions.some((j) => j === taskJurisdiction || taskJurisdiction.startsWith(`${j}-`) || (allowGlobalFallback && j === "GLOBAL"));
}

/** Er innholdet i bruk-konteksten tillatt for en pakke med scope? Sammenligner kun opake referanser. */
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
  }
}

const sortCodes = (codes: Iterable<RejectionCode>): RejectionCode[] => {
  const set = new Set(codes);
  return REJECTION_PRIORITY.filter((c) => set.has(c));
};

export function routeExperts(task: RouteTask, catalog: readonly CatalogEntry[], ctx: RouteContext): RouteDecision {
  const maxPacks = ctx.max_packs ?? 5;
  const nowMs = ctx.now.getTime();
  const taskRisk = task.risk_class;
  const domains = [...new Set(task.domains)];
  const jurisdictions = [...new Set(task.jurisdictions)];

  const refuse = (refusal: TaskRefusal): RouteDecision => ({
    task_id: task.task_id,
    refusal,
    selected: [],
    rejected: [...catalog]
      .sort((a, b) => cmp(a.expert_id, b.expert_id) || cmp(a.version_id, b.version_id))
      .map((e) => ({ expert_id: e.expert_id, version_id: e.version_id, codes: ["task_refused" as RejectionCode], primary: "task_refused" as RejectionCode })),
    uncovered_domains: domains,
    uncovered_jurisdictions: jurisdictions
  });
  if (domains.length === 0) return refuse("no_domains");
  // En hoeyrisiko-oppgave uten jurisdiksjon kan aldri rutes: svaret maa angi jurisdiksjon (plan kap. 18).
  if (taskRisk === "high" && jurisdictions.length === 0) return refuse("high_risk_requires_jurisdiction");

  interface Eligible {
    entry: CatalogEntry;
    assessment: FreshnessAssessment;
    domainIndex: number;
  }
  const eligible: Eligible[] = [];
  const rejections = new Map<string, Set<RejectionCode>>();
  const keyOf = (e: CatalogEntry): string => `${e.expert_id}\n${e.version_id}`;
  const reject = (e: CatalogEntry, code: RejectionCode): void => {
    const k = keyOf(e);
    const set = rejections.get(k) ?? new Set<RejectionCode>();
    set.add(code);
    rejections.set(k, set);
  };

  for (const entry of catalog) {
    const assessment = assessFreshness(entry.freshness, ctx.now, maxRisk(taskRisk, entry.risk_class));
    const domainIndex = domains.indexOf(entry.domain);
    const codes = new Set<RejectionCode>();

    if (assessment.state === "recalled") codes.add("recalled");
    if (!entry.published) codes.add("not_published");
    if (domainIndex < 0) codes.add("domain_mismatch");
    // Jurisdiksjon: minst en av oppgavens jurisdiksjoner maa dekkes. For hoeyrisiko kreves eksplisitt dekning (GLOBAL er ikke nok), ellers er GLOBAL en gyldig fallback.
    const high = taskRisk === "high";
    if (jurisdictions.length > 0 && !jurisdictions.some((j) => jurisdictionCovers(entry.jurisdictions, j, !high))) codes.add("jurisdiction_mismatch");
    const eligibility = scopeEligibility(entry.scope, ctx.caller);
    if (eligibility === "not_entitled") codes.add("scope_not_entitled");
    if (eligibility === "step_up_required") codes.add("step_up_required");
    if (RISK_RANK[entry.risk_class] < RISK_RANK[taskRisk]) codes.add("risk_below_task");
    // Rettigheter: utloept lisens, og pakker hvis rettigheter ikke daekker scopet svaret kan vises i.
    if (entry.rights_valid_until !== null) {
      const until = isoToMs(entry.rights_valid_until);
      if (until === null || until <= nowMs) codes.add("rights_expired");
    }
    if (!fitsCeiling(ctx.output_scope, entry.rights_ceiling)) codes.add("rights_incompatible");
    if (!assessment.policy.allowed && assessment.state !== "recalled") codes.add("freshness_blocked");

    if (codes.size > 0) {
      for (const c of codes) reject(entry, c);
      continue;
    }
    eligible.push({ entry, assessment, domainIndex });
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
  for (const e of eligible) if (!newest.has(e)) reject(e.entry, "superseded_version");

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

  const chosen = candidates.slice(0, Math.max(0, maxPacks));
  for (const c of candidates.slice(Math.max(0, maxPacks))) reject(c.entry, "over_limit");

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
  const rejected: Rejection[] = [...catalog]
    .filter((e) => rejections.has(keyOf(e)))
    .sort((a, b) => cmp(a.expert_id, b.expert_id) || cmp(a.version_id, b.version_id))
    .map((e) => {
      const codes = sortCodes(rejections.get(keyOf(e))!);
      return { expert_id: e.expert_id, version_id: e.version_id, codes, primary: codes[0]! };
    });

  return {
    task_id: task.task_id,
    refusal: null,
    selected,
    rejected,
    uncovered_domains: domains.filter((d) => !chosenDomains.has(d)),
    uncovered_jurisdictions: uncoveredJurisdictions
  };
}
