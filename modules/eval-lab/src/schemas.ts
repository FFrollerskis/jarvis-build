import { z } from "zod";
import { DataSensitivitySchema } from "@jarvis/contracts";
import { ADVERSARIAL_KINDS, EVAL_CATEGORIES } from "@jarvis/self-modification";

/**
 * WP-EV4: ÉN kilde for inndata-skjemaene (verktøydefinisjonene i apps/api bruker dem, og tjenesten validerer mot dem igjen). Ingen `.default()`: gatewayen sender de RÅ parameterne videre til transporten,
 * så standardverdiene settes i tjenesten. Alt er strengt (ukjente felt avvises), og identitet (tenant, person, rom) oppgis aldri av kalleren.
 */
export const EVAL_PROVIDER_PATTERN = /^[a-z0-9_]{1,40}$/;
export const SUITE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,99}$/;
export const TASK_KEY_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,119}$/;
export const RUN_ID_PATTERN = /^evr_[0-9a-f]{32}$/;
export const COMPARISON_ID_PATTERN = /^evc_[0-9a-f]{32}$/;
export const DEFAULT_SUITE_ID = "golden";
export const MAX_PAIRS = 200;

/** Største nøstingsdybde i en JSON-verdi (fasit eller svar): dypere verdier kan sprenge stabelen i den rekursive sammenligningen. */
export const MAX_JSON_DEPTH = 64;

/** Sann når verdien ikke er nøstet dypere enn `max` (iterativt, aldri rekursivt). */
export function jsonDepthWithin(value: unknown, max: number): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > max) return false;
    const next: unknown[] = [];
    for (const item of level) if (item !== null && typeof item === "object") for (const child of Object.values(item)) next.push(child);
    level = next;
  }
  return true;
}

const text = (min: number, max: number) => z.string().min(min).max(max);
/** En sjekkverdi uten synlig innhold ville gjort `contains` alltid sann (tom nål etter trimming) og de andre meningsløse. */
const checkText = (max: number) => text(1, max).refine((value) => value.normalize("NFKC").trim() !== "", "blank_check_value");
const caseFlag = { case_sensitive: z.boolean().optional() };

export const EvalCheckSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exact"), value: checkText(2000), ...caseFlag }).strict(),
  z.object({ kind: z.literal("contains"), value: checkText(500), ...caseFlag }).strict(),
  z.object({ kind: z.literal("not_contains"), value: checkText(500), ...caseFlag }).strict(),
  z.object({ kind: z.literal("number"), value: z.number().finite(), tolerance: z.number().finite().min(0).optional() }).strict(),
  z.object({ kind: z.literal("json_equals"), value: z.union([z.record(z.unknown()), z.array(z.unknown())]).refine((value) => jsonDepthWithin(value, MAX_JSON_DEPTH), "json_too_deep") }).strict()
]);
export type EvalCheck = z.infer<typeof EvalCheckSchema>;

const suiteId = z.string().regex(SUITE_ID_PATTERN).optional();
const taskKey = z.string().regex(TASK_KEY_PATTERN);
const runId = z.string().regex(RUN_ID_PATTERN);
const comparisonId = z.string().regex(COMPARISON_ID_PATTERN);

const taskFields = {
  checks: z.array(EvalCheckSchema).max(20).optional(),
  requires_human: z.boolean().optional(),
  pass_threshold: z.number().min(0).max(1).optional(),
  adversarial_kind: z.enum(ADVERSARIAL_KINDS).optional(),
  sensitivity: DataSensitivitySchema.optional(),
  holdout: z.boolean().optional(),
  anchor: z.boolean().optional(),
  reference_answer: text(1, 8000).optional()
};

export const CreateTaskInputSchema = z.object({ suite_id: suiteId, task_key: taskKey, category: z.enum(EVAL_CATEGORIES), prompt: text(5, 4000), origin_ref: text(1, 300).optional(), ...taskFields }).strict();
export const IntakeTaskInputSchema = z.object({ suite_id: suiteId, task_id: text(1, 200), task_key: taskKey, category: z.enum(EVAL_CATEGORIES), ...taskFields }).strict();
export const ReviseTaskInputSchema = z
  .object({ suite_id: suiteId, task_key: taskKey, category: z.enum(EVAL_CATEGORIES).optional(), prompt: text(5, 4000).optional(), origin_ref: text(1, 300).optional(), ...taskFields, approve_weakening: z.boolean().optional(), reason: text(1, 500).optional() })
  .strict();
export const RetireTaskInputSchema = z.object({ suite_id: suiteId, task_key: taskKey, approve_weakening: z.boolean(), reason: text(1, 500) }).strict();
export const SuiteRefInputSchema = z.object({ suite_id: suiteId }).strict();
export const SetBudgetInputSchema = z.object({ per_run_nok: z.number().min(0.01).max(100_000), per_day_nok: z.number().min(0.01).max(1_000_000) }).strict();
export const EmptyInputSchema = z.object({}).strict();
export const RunSuiteInputSchema = z
  .object({
    request_id: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
    suite_id: suiteId,
    provider: z.string().regex(EVAL_PROVIDER_PATTERN),
    categories: z.array(z.enum(EVAL_CATEGORIES)).min(1).max(EVAL_CATEGORIES.length).optional(),
    holdout: z.enum(["include", "exclude", "only"]).optional(),
    max_cost_nok: z.number().min(0.01).max(100_000).optional(),
    max_tokens: z.number().int().min(1).max(4096).optional()
  })
  .strict();
export const RunRefInputSchema = z.object({ run_id: runId }).strict();
export const RevealOutputsInputSchema = z.object({ run_id: runId, task_keys: z.array(taskKey).min(1).max(50).optional() }).strict();
export const RecordLabelInputSchema = z
  .object({ kind: z.enum(["reference_answer", "assessment"]), suite_id: suiteId, task_key: taskKey, answer: text(1, 8000).optional(), run_id: runId.optional(), score: z.number().min(0).max(1).optional(), note: text(1, 1000).optional() })
  .strict();
export const OpenComparisonInputSchema = z.object({ current_run_id: runId, candidate_run_id: runId, candidate_author: z.enum(["owner", "agent", "external"]), task_keys: z.array(taskKey).min(1).max(MAX_PAIRS).optional(), accept_incomplete: z.boolean().optional() }).strict();
export const ComparisonRefInputSchema = z.object({ comparison_id: comparisonId }).strict();
export const RecordVerdictInputSchema = z
  .object({ comparison_id: comparisonId, choices: z.array(z.object({ task_key: taskKey, preferred: z.enum(["X", "Y", "tie", "neither"]) }).strict()).min(1).max(MAX_PAIRS), note: text(1, 1000).optional() })
  .strict();

export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;
export type IntakeTaskInput = z.infer<typeof IntakeTaskInputSchema>;
export type ReviseTaskInput = z.infer<typeof ReviseTaskInputSchema>;
export type RetireTaskInput = z.infer<typeof RetireTaskInputSchema>;
export type SetBudgetInput = z.infer<typeof SetBudgetInputSchema>;
export type RunSuiteInput = z.infer<typeof RunSuiteInputSchema>;
export type RecordLabelInput = z.infer<typeof RecordLabelInputSchema>;
export type OpenComparisonInput = z.infer<typeof OpenComparisonInputSchema>;
export type RecordVerdictInput = z.infer<typeof RecordVerdictInputSchema>;
export type RevealOutputsInput = z.infer<typeof RevealOutputsInputSchema>;
