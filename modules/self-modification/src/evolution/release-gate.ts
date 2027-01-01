import { CHANGE_FREEZE_UNKNOWN_REASONS, evaluateChangeFreeze, type ChangeFreezeSignals, type ChangeFreezeVerdict } from "@jarvis/contracts";
import type { BudgetCaps, EvChangeClass } from "../constitution.ts";
import { minimumClassForKind, type ChangeKind } from "./change-kind.ts";
import { classRank } from "./common.ts";

/**
 * EV-8 (Evolution Masterplan v1.2 kap. 15): Shadow, Canary, Deploy & Rollback - BESLUTNINGSREGLENE (rene funksjoner). Selve
 * shadow-/staging-/canary-infrastrukturen og last-known-good-lagring er DEFERRED (krever staging og offsite). Denne porten avgjør KUN om en
 * utrulling får gå videre, må vente, eller må rulles tilbake - og kan aldri løsne eierens signerte budsjett.
 */
export type ReleaseStage = "shadow" | "staging" | "canary" | "full";

/** Signalene freeze-regelen vurderer og dommen den gir. Selve regelen ligger i `@jarvis/contracts` (`evaluateChangeFreeze`) og deles med verdikretsløpets daglige sveip (WP-EV8 del a): aldri en kopi her. */
export type SystemSignals = ChangeFreezeSignals;
export type FreezeVerdict = ChangeFreezeVerdict;

export interface DeployUsage {
  deploys_today: number;
  /** WP-EV0 (HF2 kap. 15): deploys i inneværende hele UTC-time. */
  deploys_this_hour: number;
  auto_merges_today: number;
}

/** Årsakene som betyr «kunne ikke måles» (samme liste som regelen selv). */
export const FREEZE_UNKNOWN_REASONS: readonly string[] = CHANGE_FREEZE_UNKNOWN_REASONS;

/** Change freeze: ustabilt system, hendelse, manglende observerbarhet eller kill switch. Ukjent utelukker ikke freeze; eneste vei til `frozen: false` er at alle innsignal er målt og friske (`evaluateChangeFreeze`). */
export function changeFreeze(s: SystemSignals): FreezeVerdict {
  return evaluateChangeFreeze(s);
}

export interface ReleaseRequest {
  change_class: EvChangeClass;
  kind: ChangeKind;
  stage: ReleaseStage;
  owner_approved: boolean;
  /** Er en last-known-good (image/config) lagret lokalt (og off-site der det finnes)? */
  last_known_good_stored: boolean;
  signals: SystemSignals;
  usage: DeployUsage;
  budget: Pick<BudgetCaps, "max_deploys_per_day" | "max_deploys_per_hour" | "max_auto_merges_per_day">;
  /** Har kandidaten bestått eval-porten (EV-4) og uavhengig review? */
  evals_passed: boolean;
  independent_review: boolean;
}

export interface ReleaseVerdict {
  allowed: boolean;
  /** Neste lovlige trinn (shadow -> staging -> canary -> full). */
  next_stage: ReleaseStage | null;
  needs_canary: boolean;
  reasons: string[];
}

/** Det eneste lovlige neste trinnet fra hvert trinn. Også utgivelsesregisteret (WP-EV8 del a) bruker denne tabellen: ingen egen kopi. */
export const NEXT_STAGE: Readonly<Record<ReleaseStage, ReleaseStage | null>> = Object.freeze({ shadow: "staging", staging: "canary", canary: "full", full: null });

/** Prompt-, personlighets- og ruting-endringer er minst E1 og MÅ gjennom canary før full utrulling; det samme gjelder alt over E0. */
export function needsCanary(kind: ChangeKind, change_class: EvChangeClass): boolean {
  return kind === "prompt" || kind === "personality" || kind === "routing" || change_class !== "E0";
}

/**
 * Innenfor grensen? Kun et endelig, ikke-negativt tall under en endelig grense er «innenfor» - alt annet (NaN, negativt, manglende, uendelig) er IKKE det
 * (fail-closed, WP-EV0): en forbruksmåling som ikke kunne leses skal aldri slippe en utrulling gjennom.
 */
function withinBudget(used: number, limit: number): boolean {
  return Number.isFinite(used) && Number.isFinite(limit) && used >= 0 && used < limit;
}

export function decideRelease(r: ReleaseRequest): ReleaseVerdict {
  const reasons: string[] = [];
  if (r.change_class === "E3") reasons.push("e3_forbidden");
  const freeze = changeFreeze(r.signals);
  if (freeze.frozen) reasons.push(...freeze.reasons.map((x) => `freeze:${x}`));
  if (!withinBudget(r.usage.deploys_today, r.budget.max_deploys_per_day)) reasons.push("deploy_budget_exhausted");
  if (!withinBudget(r.usage.deploys_this_hour, r.budget.max_deploys_per_hour)) reasons.push("deploy_hour_budget_exhausted");
  if (r.change_class === "E1" && !withinBudget(r.usage.auto_merges_today, r.budget.max_auto_merges_per_day)) reasons.push("auto_merge_budget_exhausted");
  if (!r.evals_passed) reasons.push("evals_not_passed");
  if (r.change_class !== "E0" && !r.independent_review) reasons.push("independent_review_missing");
  if (classRank(r.change_class) >= classRank("E2") && !r.owner_approved) reasons.push("owner_approval_missing");
  if (!r.last_known_good_stored) reasons.push("last_known_good_missing");
  const needs_canary = needsCanary(r.kind, r.change_class);
  // Gulvet pr. type er SAMME tabell som forslagsvalideringen (`KIND_MINIMUM_CLASS`); en ukjent type har gulv E3 og blokkerer alltid.
  const kindFloor = minimumClassForKind(r.kind);
  if (classRank(r.change_class) < classRank(kindFloor)) reasons.push(`kind_requires_at_least_${kindFloor.toLowerCase()}`);
  const next = NEXT_STAGE[r.stage];
  return { allowed: reasons.length === 0, next_stage: reasons.length === 0 ? next : null, needs_canary, reasons };
}

export interface RollbackSignals {
  eval_regression: boolean;
  error_rate: number;
  baseline_error_rate: number;
  latency_p95_ms: number;
  baseline_latency_p95_ms: number;
  cost_per_task_ore: number;
  baseline_cost_per_task_ore: number;
  data_quality_breach: boolean;
  security_alarm: boolean;
}

export interface RollbackVerdict {
  rollback: boolean;
  reasons: string[];
}

/** Automatisk tilbakerulling: eval-regresjon, feilspike, latens-brudd, kostspike, dataskvalitetsbrudd eller sikkerhetsalarm. */
export function shouldRollback(s: RollbackSignals): RollbackVerdict {
  const reasons: string[] = [];
  if (s.eval_regression) reasons.push("eval_regression");
  if (s.error_rate > Math.max(0.05, s.baseline_error_rate * 2)) reasons.push("error_spike");
  if (s.baseline_latency_p95_ms > 0 && s.latency_p95_ms > s.baseline_latency_p95_ms * 1.5) reasons.push("latency_breach");
  if (s.baseline_cost_per_task_ore > 0 && s.cost_per_task_ore > s.baseline_cost_per_task_ore * 2) reasons.push("cost_spike");
  if (s.data_quality_breach) reasons.push("data_quality_breach");
  if (s.security_alarm) reasons.push("security_alarm");
  return { rollback: reasons.length > 0, reasons };
}
