import ts from "typescript";
import { dailyJobNames } from "../../src/scheduler.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";
import type { RepoView } from "./wiring-graph.ts";

/**
 * WP-CRIT1 AC10: hver planlagt kjøring har en flyt eller en bevist kjøring, ellers en waiver (`config/system/sweeps.json`).
 *
 * Jobbene kommer fra nødbremsregisteret (`config/security/kill-switch-routes.json`, api og worker) pluss `other_jobs` (andre prosesser).
 * BEVIS:
 *  - `flow_jobs`: daglige jobber som en flyt kjører (`runDailyJobs` venter på alle navnene i `dailyJobNames()` utenom de den filtrerer bort). Flytene kjøres manuelt (`pnpm test:system`), ikke av CI.
 *  - `tested_jobs` / `other_jobs`: en test i standardsuiten som KALLER funksjonen (AST-kall, ikke en streng eller kommentar, ikke i en `.skip`/`.todo`-blokk), og funksjonen må være navngitt i jobbens registreringsfil.
 * GRENSE: statisk. Vakten viser at et kall finnes i en test, ikke at tidtakeren fyrte, og ikke at flyten er grønn.
 */

export const REGISTER_PATH = "config/security/kill-switch-routes.json";
export const FLOWS_PATH = "config/system/flows.json";
export const RUN_DAILY_PATH = "modules/system/test/support/full-flow.ts";
const TEST_IN_SUITE = /^(?:(?:apps|packages|modules)\/[^/]+\/test\/.+\.test\.ts|ops\/[^/]+\/test\/.+\.test\.mjs)$/;
const HARNESS_FLOWS = "modules/system/test/flows/";

export interface TestedJob {
  readonly job: string;
  readonly test: string;
  readonly calls: readonly string[];
  /** Produksjonsfilen der funksjonen kalles, når det ikke er registreringsfilen selv (den må importeres av den). */
  readonly via?: string;
  readonly file?: string;
}
export interface SweepRegister {
  readonly schema_version: string;
  readonly flow_jobs: { readonly flow: string; readonly jobs: readonly string[] };
  readonly tested_jobs: readonly TestedJob[];
  readonly other_jobs: readonly (TestedJob & { readonly file: string })[];
  readonly not_jobs: readonly { readonly file: string; readonly reason: string }[];
  readonly waivers: readonly (WaiverRow & { readonly id: string; readonly job: string })[];
}

interface RegisterJob {
  readonly job: string;
  readonly kind: string;
  readonly file: string;
}

export function registerJobs(view: RepoView): RegisterJob[] {
  return (JSON.parse(view.read(REGISTER_PATH)) as { jobs: RegisterJob[] }).jobs;
}

const source = (view: RepoView, rel: string): ts.SourceFile => ts.createSourceFile(rel, view.read(rel), ts.ScriptTarget.Latest, true, rel.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);

const constructionCache = new Map<string, number>();
function constructionsOf(file: { readonly file: string; readonly text: string }, name: string): number {
  if (!file.text.includes(name)) return 0;
  const key = `${name}:${file.text}`;
  const known = constructionCache.get(key);
  if (known !== undefined) return known;
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file.file, file.text, ts.ScriptTarget.Latest, true));
  constructionCache.set(key, count);
  return count;
}

const lastName = (expression: ts.Expression): string | undefined =>
  ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : undefined;

const SKIPPED = /^(?:(?:describe|it|test)(?:\.\w+)*\.(?:skip|todo)(?:\.\w+)*|xit|xdescribe)$/;

/** Kalles `name` (funksjon, metode eller `new`) i filen utenfor en hoppet-over testblokk? */
export function callsUnskipped(view: RepoView, rel: string, name: string): boolean {
  const sf = source(view, rel);
  let found = false;
  const visit = (node: ts.Node, skipped: boolean): void => {
    if (found) return;
    let inside = skipped;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (ts.isCallExpression(node) && SKIPPED.test(node.expression.getText(sf))) inside = true;
      if (!inside && lastName(node.expression) === name) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(sf, false);
  return found;
}

function identifiersOf(view: RepoView, rel: string): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source(view, rel));
  return names;
}

/** Navnene `runDailyJobs` filtrerer bort (`name !== "x"`), eller `undefined` når funksjonen ikke finnes. */
export function excludedFromDailyRun(view: RepoView): string[] | undefined {
  const sf = source(view, RUN_DAILY_PATH);
  let body: ts.Node | undefined;
  sf.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "runDailyJobs") body = node.body;
  });
  if (body === undefined) return undefined;
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken && ts.isStringLiteralLike(node.right)) out.push(node.right.text);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return out;
}

const flowFile = (flow: string): RegExp => new RegExp(`^${HARNESS_FLOWS}[^/]+/${flow.toLowerCase()}\\.flow\\.test\\.ts$`);

/** Filer i kjørende kode med et `setInterval(`-kall (strenger og kommentarer teller ikke). */
export function intervalFiles(view: RepoView, reached: ReadonlySet<string>): string[] {
  return [...reached]
    .filter((rel) => view.read(rel).includes("setInterval") && callsUnskipped(view, rel, "setInterval"))
    .sort();
}

export interface SweepInput {
  readonly view: RepoView;
  readonly reached: ReadonlySet<string>;
  readonly flowTestFiles: readonly string[];
  readonly apiSources: readonly { readonly file: string; readonly text: string }[];
  readonly register: SweepRegister;
  readonly rules: WaiverRules;
}

export function sweepViolations(input: SweepInput): string[] {
  const { view, register, rules } = input;
  const out: string[] = [];
  if (register.schema_version !== "1.0.0") out.push(`schema_version:${register.schema_version}`);
  const jobs = registerJobs(view);
  const byName = new Map(jobs.map((j) => [j.job, j]));
  const otherNames = new Set(register.other_jobs.map((j) => j.job));
  const daily = dailyJobNames(input.apiSources);
  for (const name of daily) if (!byName.has(name)) out.push(`daily_job_unregistered:${name}`);
  // Telles også på syntaks: en `new DailyScheduler(` med et ikke-literalt navn ville navneuttrekket ikke se.
  const constructed = input.apiSources.reduce((n, f) => n + constructionsOf(f, "DailyScheduler"), 0);
  const registered = jobs.filter((j) => j.kind === "daily").length;
  if (constructed !== registered) out.push(`daily_scheduler_count:${constructed}:${registered}`);

  const proven = new Map<string, number>();
  const note = (name: string): void => {
    proven.set(name, (proven.get(name) ?? 0) + 1);
    if (!byName.has(name) && !otherNames.has(name)) out.push(`job_unknown:${name}`);
  };

  const flow = register.flow_jobs.flow;
  const flows = (JSON.parse(view.read(FLOWS_PATH)) as { flows: { id: string; status: string; partialProof?: boolean }[] }).flows;
  const row = flows.find((f) => f.id === flow);
  if (row === undefined) out.push(`flow_missing:${flow}`);
  else if (row.status !== "tested" && row.partialProof !== true) out.push(`flow_not_proven:${flow}`);
  const flowFiles = input.flowTestFiles.filter((f) => flowFile(flow).test(f));
  if (flowFiles.length === 0) out.push(`flow_file_missing:${flow}`);
  else if (!flowFiles.some((f) => callsUnskipped(view, f, "runDailyJobs"))) out.push(`flow_no_daily_runner:${flow}`);
  const excluded = excludedFromDailyRun(view);
  if (excluded === undefined) out.push("run_daily_jobs_missing");
  for (const name of register.flow_jobs.jobs) {
    note(name);
    if (!daily.includes(name) || excluded?.includes(name) === true) out.push(`flow_job_not_run:${name}`);
  }

  for (const tested of [...register.tested_jobs, ...register.other_jobs]) {
    note(tested.job);
    if (!TEST_IN_SUITE.test(tested.test) || tested.test.startsWith(HARNESS_FLOWS)) out.push(`test_not_in_suite:${tested.job}:${tested.test}`);
    if (!view.has(tested.test)) {
      out.push(`test_missing:${tested.job}:${tested.test}`);
      continue;
    }
    if (tested.calls.length === 0) out.push(`test_no_calls_listed:${tested.job}`);
    const registration = tested.file ?? byName.get(tested.job)?.file;
    if (registration === undefined || !view.has(registration)) {
      out.push(`registration_missing:${tested.job}`);
      continue;
    }
    let where = registration;
    if (tested.via !== undefined) {
      where = tested.via;
      const imports = view.module(registration).imports.map((i) => view.resolve(registration, i.spec));
      if (!view.has(tested.via) || !imports.includes(tested.via)) out.push(`via_not_imported:${tested.job}:${tested.via}`);
    }
    const referenced = view.has(where) ? identifiersOf(view, where) : new Set<string>();
    for (const call of tested.calls) {
      if (!callsUnskipped(view, tested.test, call)) out.push(`test_no_call:${tested.job}:${call}`);
      if (!referenced.has(call)) out.push(`call_not_in_registration:${tested.job}:${call}`);
    }
  }

  const waived = new Set<string>();
  const ids = new Set<string>();
  for (const waiver of register.waivers) {
    if (ids.has(waiver.id)) out.push(`waiver_duplicate_id:${waiver.id}`);
    ids.add(waiver.id);
    out.push(...waiverRowViolations(waiver.id, waiver, rules));
    note(waiver.job);
    waived.add(waiver.job);
  }

  for (const name of [...byName.keys(), ...otherNames].sort()) {
    const count = proven.get(name) ?? 0;
    if (count === 0) out.push(`job_unproven:${name}`);
    else if (count > 1) out.push(`job_duplicate:${name}`);
  }

  const covered = new Set([...jobs.map((j) => j.file), ...register.other_jobs.map((j) => j.file), ...register.not_jobs.map((j) => j.file)]);
  const timers = intervalFiles(view, input.reached).filter((f) => !f.startsWith("modules/"));
  for (const file of timers) if (!covered.has(file)) out.push(`timer_unclassified:${file}`);
  for (const item of register.not_jobs) {
    if (!timers.includes(item.file)) out.push(`not_job_stale:${item.file}`);
    if (item.reason.trim().length < 20) out.push(`not_job_reason_short:${item.file}`);
  }
  return out;
}

export const sweepDigestLines = (register: SweepRegister): string[] => register.waivers.map((w) => `${w.job}|${w.owner_wp}|${w.expires}`);
