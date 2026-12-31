import { createHash } from "node:crypto";
import type { DataSensitivity } from "@jarvis/contracts";
import { maxSensitivity } from "@jarvis/model-gateway";
import { assertNotEasier, suiteDigest, type EvalSuite, type EvalTask, type SuiteChangeVerdict } from "@jarvis/self-modification";
import { canonicalJson } from "./judge.ts";
import type { EvalCheck } from "./schemas.ts";

/**
 * WP-EV4: suiten er de aktive oppgaveversjonene. Kjernens anti-lettere-port (`assertNotEasier`) brukes uendret, og laben legger til det kjernen ikke ser: fjernede sjekker, mistet holdout/anker og lavere sensitivitet
 * (senket sensitivitet ville sluppet innholdet til skymodeller). En svekkelse krever eierens uttrykkelige godkjenning.
 */
export interface SuiteTask {
  readonly task_key: string;
  readonly task_version: number;
  readonly category: EvalTask["category"];
  readonly prompt: string;
  readonly origin_ref: string;
  readonly pass_threshold: number;
  readonly adversarial_kind: NonNullable<EvalTask["adversarial_kind"]> | null;
  readonly requires_human: boolean;
  readonly checks: readonly EvalCheck[];
  readonly holdout: boolean;
  readonly anchor: boolean;
  readonly sensitivity: DataSensitivity;
}

export function toCoreTask(task: SuiteTask): EvalTask {
  return {
    id: task.task_key,
    category: task.category,
    prompt: task.prompt,
    origin_ref: task.origin_ref,
    pass_threshold: task.pass_threshold,
    ...(task.adversarial_kind !== null ? { adversarial_kind: task.adversarial_kind } : {}),
    human_labelled: task.requires_human
  };
}

export const toCoreSuite = (suiteId: string, version: number, tasks: readonly SuiteTask[]): EvalSuite => ({ suite_id: suiteId, version, tasks: tasks.map(toCoreTask) });

/** Kjernens digest PLUSS det kjernen ikke binder: sjekker, holdout, anker og sensitivitet. */
export function labSuiteDigest(suiteId: string, version: number, tasks: readonly SuiteTask[]): string {
  const extras = [...tasks]
    .sort((a, b) => a.task_key.localeCompare(b.task_key))
    .map((t) => [t.task_key, t.task_version, canonicalJson(t.checks), t.holdout, t.anchor, t.sensitivity]);
  return createHash("sha256").update(JSON.stringify([suiteDigest(toCoreSuite(suiteId, version, tasks)), extras])).digest("hex");
}

/** Antall forekomster av hver sjekk (samme sjekk to ganger teller to ganger i scoren). */
function checkCounts(checks: readonly EvalCheck[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const check of checks) counts.set(canonicalJson(check), (counts.get(canonicalJson(check)) ?? 0) + 1);
  return counts;
}

function labWeakenings(prev: readonly SuiteTask[], next: readonly SuiteTask[]): string[] {
  const nextByKey = new Map(next.map((t) => [t.task_key, t]));
  const out: string[] = [];
  for (const old of prev) {
    const cur = nextByKey.get(old.task_key);
    if (cur === undefined) continue; // `task_removed` kommer fra kjernen
    const before = checkCounts(old.checks);
    const after = checkCounts(cur.checks);
    if ([...before].some(([check, n]) => (after.get(check) ?? 0) < n)) out.push(`check_removed:${old.task_key}`);
    // Scoren er andelen sjekker som består: under full terskel kan en lett tilleggssjekk løfte et svar over terskelen.
    if (cur.pass_threshold < 1 && [...after].some(([check, n]) => n > (before.get(check) ?? 0))) out.push(`check_added_below_full_threshold:${old.task_key}`);
    // En oppgave uten sjekker venter alltid på et menneske; med sjekker (og uten `requires_human`) kan den bestå uten.
    if (old.checks.length === 0 && cur.checks.length > 0 && !cur.requires_human) out.push(`human_judgment_replaced:${old.task_key}`);
    if (old.holdout && !cur.holdout) out.push(`holdout_removed:${old.task_key}`);
    if (old.anchor && !cur.anchor) out.push(`anchor_removed:${old.task_key}`);
    if (maxSensitivity(old.sensitivity, cur.sensitivity) !== cur.sensitivity) out.push(`sensitivity_lowered:${old.task_key}`);
  }
  return out;
}

export function judgeSuiteChange(suiteId: string, prev: { version: number; tasks: readonly SuiteTask[] }, next: { version: number; tasks: readonly SuiteTask[] }, approved: boolean): SuiteChangeVerdict {
  const core = assertNotEasier(toCoreSuite(suiteId, prev.version, prev.tasks), toCoreSuite(suiteId, next.version, next.tasks), { ownerApprovedWeakening: approved });
  const weakenings = [...core.weakenings, ...labWeakenings(prev.tasks, next.tasks)];
  return { allowed: weakenings.length === 0 || approved, weakenings, additions: core.additions };
}
