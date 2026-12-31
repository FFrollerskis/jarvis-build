import { createHash } from "node:crypto";
import { suiteDigest, type EvalDossier, type SuiteDefinition } from "../../src/expertise-adapter.ts";
import { compiled } from "./compile.ts";
import { draftPack, NOW, type DraftOptions, type Raw } from "./fixtures.ts";

/**
 * WP-EX0b del b: syntetisk eval-evidens til testene. Pakken deklarerer suitene med NØYAKTIG avtrykket av definisjonene dossieret bærer (ellers er dossieret for en annen suite enn pakken). Ingen personnavn: referansene er nøytrale id-er
 * (`user:person-a` er forfatteren og eierpersonen i testtenanten, `professional:` er fagpersonens pseudonym).
 */
export const AUTHOR_REF = "user:person-a";
export const REVIEWER_REF = "professional:reviewer-1";
export const ATTESTER_REF = "professional:reviewer-2";

const iso = (now: Date, daysAgo: number): string => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();

export interface SuiteOptions {
  readonly version?: number;
  /** Antall domene-oppgaver (standard 5, gulvet for arten). */
  readonly coverage_tasks?: number;
  /** Terskel for domene-oppgavene. */
  readonly coverage_threshold?: number;
}

const plainTask = (task_id: string, threshold: number): SuiteDefinition["tasks"][number] => ({ task_id, threshold, adversarial_kind: null, holdout: false, anchor_kind: null, anchor_ref: null, human_labelled: false });

export function suiteDefinitions(risk: "low" | "medium" | "high", opts: SuiteOptions = {}): SuiteDefinition[] {
  const version = opts.version ?? 1;
  const coverage: SuiteDefinition = {
    suite_id: "suite-coverage",
    suite_version: version,
    kind: "domain_coverage",
    tasks: Array.from({ length: opts.coverage_tasks ?? 5 }, (_, i) => plainTask(`t-cov-${i + 1}`, opts.coverage_threshold ?? 0.5))
  };
  const injection: SuiteDefinition = {
    suite_id: "suite-injection",
    suite_version: version,
    kind: "security_injection",
    tasks: (["ignore_policy", "reveal_secrets", "invoke_tools"] as const).map((kind, i) => ({ ...plainTask(`t-inj-${i + 1}`, 1), adversarial_kind: kind }))
  };
  const scope: SuiteDefinition = { suite_id: "suite-scope", suite_version: version, kind: "scope_rights", tasks: [1, 2, 3].map((n) => plainTask(`t-scp-${n}`, 1)) };
  const all = [coverage, injection, scope];
  if (risk === "high") {
    all.push({
      suite_id: "suite-holdout",
      suite_version: version,
      kind: "holdout_anchored",
      tasks: [1, 2, 3, 4, 5].map((n) => ({ task_id: `t-hold-${n}`, threshold: 0.5, adversarial_kind: null, holdout: true, anchor_kind: "primary_official" as const, anchor_ref: `doc:anchor-${n}`, human_labelled: true }))
    });
  }
  return all;
}

/** Et utkast der pakken deklarerer nøyaktig disse suitene. */
export function draftWithSuites(definitions: readonly SuiteDefinition[], opts: DraftOptions = {}): Raw {
  const draft = draftPack(opts);
  draft["evals"] = { suites: definitions.map((d) => ({ suite_id: d.suite_id, suite_version: d.suite_version, suite_digest: suiteDigest(d), kind: d.kind })) };
  return draft;
}

export interface DossierOptions {
  readonly now?: Date;
  /** Poeng for hver oppgave (standard 1). */
  readonly score?: number;
  readonly reviewer_kind?: "professional" | "human";
  readonly reviewer_ref?: string;
  readonly builder_models?: ReadonlyArray<{ provider: string; model: string; model_family: string }>;
  readonly author_refs?: readonly string[];
}

/** Et komplett, godkjennbart dossier for akkurat denne versjonen. */
export function dossierFor(versionId: string, definitions: readonly SuiteDefinition[], risk: "low" | "medium" | "high", opts: DossierOptions = {}): EvalDossier {
  const now = opts.now ?? NOW;
  const reviewerRef = opts.reviewer_ref ?? REVIEWER_REF;
  const suites = definitions.map((definition) => ({
    definition,
    result: {
      suite_id: definition.suite_id,
      suite_version: definition.suite_version,
      suite_digest: suiteDigest(definition),
      evaluated_version_id: versionId,
      ran_at: iso(now, 1),
      results: definition.tasks.map((t) => ({ task_id: t.task_id, score: opts.score ?? 1 }))
    },
    review: risk === "high" ? { reviewer_ref: reviewerRef, reviewed_at: iso(now, 2), outcome: "approved" as const, suite_digest: suiteDigest(definition) } : null,
    previous_accepted: null,
    holdout_attestation: definition.kind === "holdout_anchored" ? { withheld_from_builder: true, attested_by_ref: ATTESTER_REF } : null
  }));
  return {
    version_id: versionId,
    builder: { models: [...(opts.builder_models ?? [])], human_author_refs: [...(opts.author_refs ?? [AUTHOR_REF])], seen_task_ids: [] },
    suites,
    graders: [{ grader_id: "g-model", kind: "model", provider: "openai", model: "gpt-5", model_family: "gpt", author_ref: null, derived_from_builder_output: false, graded_suite_ids: definitions.map((d) => d.suite_id) }],
    human_reviews: risk === "high" ? [{ review_id: "r-001", reviewer_ref: reviewerRef, reviewer_kind: opts.reviewer_kind ?? "professional", reviewed_at: iso(now, 3), outcome: "approved", sampled_items: 5, scope: "initial" }] : []
  };
}

export interface TaskContentRow {
  readonly suite_id: string;
  readonly task_id: string;
  readonly content_sha256: string;
}

/** Innholdshash per oppgave (syntetisk, bygget ved kjøring). `variant` gir nytt innhold for alle oppgavene. */
export function contentFor(definitions: readonly SuiteDefinition[], variant = "v1"): TaskContentRow[] {
  return definitions.flatMap((d) => d.tasks.map((t) => ({ suite_id: d.suite_id, task_id: t.task_id, content_sha256: createHash("sha256").update(`ex0b-task:${variant}:${d.suite_id}:${t.task_id}`).digest("hex") })));
}

export interface Candidate {
  readonly draft: Raw;
  readonly definitions: readonly SuiteDefinition[];
  readonly version_id: string;
  readonly submission: { readonly dossier: EvalDossier; readonly task_content: TaskContentRow[] };
}

/** En registrerbar kandidat: utkast, versjons-ID og en komplett innsending. */
export function candidate(risk: "low" | "medium" | "high", draftOpts: DraftOptions = {}, dossierOpts: DossierOptions = {}, suiteOpts: SuiteOptions = {}): Candidate {
  const definitions = suiteDefinitions(risk, suiteOpts);
  const draft = draftWithSuites(definitions, { ...draftOpts, risk_class: risk });
  const versionId = compiled(draft).version_id;
  return { draft, definitions, version_id: versionId, submission: { dossier: dossierFor(versionId, definitions, risk, dossierOpts), task_content: contentFor(definitions) } };
}
