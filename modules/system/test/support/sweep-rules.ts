import ts from "typescript";
import { dailyJobNames } from "../../src/scheduler.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";
import type { RepoView } from "./wiring-graph.ts";

/**
 * WP-CRIT1 AC10: hver planlagt kjøring har en flyt eller en bevist kjøring, ellers en waiver (`config/system/sweeps.json`).
 *
 * Jobbene kommer fra nødbremsregisteret (`config/security/kill-switch-routes.json`, api og worker) pluss `other_jobs` (andre prosesser).
 * BEVIS:
 *  - `flow_jobs`: daglige jobber som en flyt kjører (`runDailyJobs` venter på alle navnene i `dailyJobNames()` utenom de den nevner, altså filtrerer bort). Flytene kjøres manuelt (`pnpm test:system`), ikke av CI.
 *  - `tested_jobs` / `other_jobs`: en test i standardsuiten som KALLER funksjonen (AST-kall, ikke en streng eller kommentar, ikke i en `.skip`/`.todo`/`.skipIf`/`.runIf`-blokk), funksjonen må være navngitt
 *    i jobbens registreringsfil, og testen må importere registreringsfilen eller filen den kalte funksjonen er definert i (en urelatert test med et tilfeldig likt navn teller ikke).
 * PINNING: også bevisradene og `not_jobs` er fingeravtrykket (`sweepProofLines`), så et byttet eller nytt bevis er en synlig endring i testen.
 * GRENSE: statisk. Vakten viser at et kall finnes i en test, ikke at tidtakeren fyrte, og ikke at flyten er grønn. Kall bak `if` i testen, og løkker av typen `while (…) await vent()`, ses ikke.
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

const SKIPPED = /^(?:(?:describe|it|test|suite)(?:\.\w+)*\.(?:skip|todo|skipIf|runIf)(?:\.\w+)*|xit|xdescribe)$/;

/** Navnekjeden til en kalt funksjon uten argumentene: `describe.skipIf(c).each(t)` gir `describe.skipIf.each`. */
const calleeChain = (expression: ts.Expression): string =>
  ts.isCallExpression(expression) ? calleeChain(expression.expression)
  : ts.isTaggedTemplateExpression(expression) ? calleeChain(expression.tag)
  : ts.isPropertyAccessExpression(expression) ? `${calleeChain(expression.expression)}.${expression.name.text}`
  : ts.isIdentifier(expression) ? expression.text : "?";

/** Kalles `name` (funksjon, metode eller `new`) i filen utenfor en hoppet-over testblokk? */
export function callsUnskipped(view: RepoView, rel: string, name: string): boolean {
  const sf = source(view, rel);
  let found = false;
  const visit = (node: ts.Node, skipped: boolean): void => {
    if (found) return;
    let inside = skipped;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (ts.isCallExpression(node) && SKIPPED.test(calleeChain(node.expression))) inside = true;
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

/**
 * Jobbnavnene `runDailyJobs` nevner (i kroppen, eller i en toppnivå-konstant kroppen bruker), eller `undefined` når funksjonen ikke finnes. Et nevnt navn regnes som filtrert bort uansett hvordan
 * filteret er skrevet (`!==`, `!liste.includes`, `Set.has`, `continue`); en tekst som bare LIGNER et jobbnavn (prefiks) ses ikke.
 */
export function excludedFromDailyRun(view: RepoView, daily: readonly string[]): string[] | undefined {
  const sf = source(view, RUN_DAILY_PATH);
  let body: ts.Node | undefined;
  const constants = new Map<string, ts.Node>();
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === "runDailyJobs") body = statement.body;
    if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer !== undefined) constants.set(d.name.text, d.initializer);
  }
  if (body === undefined) return undefined;
  const mentioned = new Set<string>();
  const followed = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) mentioned.add(node.text);
    if (ts.isIdentifier(node) && !followed.has(node.text)) {
      followed.add(node.text);
      const initializer = constants.get(node.text);
      if (initializer !== undefined) visit(initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return daily.filter((name) => mentioned.has(name));
}

const flowFile = (flow: string): RegExp => new RegExp(`^${HARNESS_FLOWS}[^/]+/${flow.toLowerCase()}\\.flow\\.test\\.ts$`);

/** Navnet funksjonen har der den står: deklarasjon, metode, eller verdien til en konstant eller egenskap. */
const functionName = (node: ts.Node): string | undefined => {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name !== undefined && ts.isIdentifier(node.name)) return node.name.text;
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return undefined;
  const parent = node.parent;
  return (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) && ts.isIdentifier(parent.name) ? parent.name.text : undefined;
};

const mentionsIdentifier = (node: ts.Node, name: string): boolean => (ts.isIdentifier(node) && node.text === name) || (ts.forEachChild(node, (child) => (mentionsIdentifier(child, name) ? true : undefined)) ?? false);

/** En selvplanleggende `setTimeout`-løkke: kallet ligger i en navngitt funksjon og tidtakeren peker tilbake på den. */
export function selfRescheduling(view: RepoView, rel: string): boolean {
  if (!view.read(rel).includes("setTimeout")) return false;
  let found = false;
  const visit = (node: ts.Node, enclosing: readonly string[]): void => {
    if (found) return;
    const name = functionName(node);
    const names = name === undefined ? enclosing : [...enclosing, name];
    const callback = ts.isCallExpression(node) && lastName(node.expression) === "setTimeout" ? node.arguments[0] : undefined;
    if (callback !== undefined && names.some((n) => mentionsIdentifier(callback, n))) found = true;
    else ts.forEachChild(node, (child) => visit(child, names));
  };
  visit(source(view, rel), []);
  return found;
}

/** Filer i kjørende kode med egen tidtaker: `setInterval(` utenfor `modules/` (modulene dekkes av nødbremsvakten), eller en selvplanleggende `setTimeout`-løkke hvor som helst. */
export function timerFiles(view: RepoView, reached: ReadonlySet<string>): string[] {
  return [...reached]
    .filter((rel) => (!rel.startsWith("modules/") && view.read(rel).includes("setInterval") && callsUnskipped(view, rel, "setInterval")) || selfRescheduling(view, rel))
    .sort();
}

const callableCache = new WeakMap<object, ReadonlySet<string>>();
/** Funksjons-, metode- og klassenavn filen selv definerer. */
function definedCallables(view: RepoView, rel: string): ReadonlySet<string> {
  const info = view.module(rel);
  let found = callableCache.get(info);
  if (found !== undefined) return found;
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    const name = functionName(node);
    if (name !== undefined) names.add(name);
    if (ts.isClassDeclaration(node) && node.name !== undefined) names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source(view, rel));
  callableCache.set(info, (found = names));
  return found;
}

/** Filen som definerer det eksporterte navnet: filen selv, ellers gjennom re-eksport og `export *` (ikke hele tønnen). */
function definingFile(view: RepoView, rel: string, name: string, seen: Set<string>): string | undefined {
  if (seen.has(rel)) return undefined;
  seen.add(rel);
  const info = view.module(rel);
  if (info.exports.has(name)) return rel;
  const next = (spec: string, imported: string): string | undefined => {
    const target = view.resolve(rel, spec);
    return typeof target === "string" ? definingFile(view, target, imported, seen) : undefined;
  };
  const reexport = info.reexports.find((r) => r.exported === name);
  if (reexport !== undefined) return next(reexport.spec, reexport.imported);
  for (const spec of info.starExports) {
    const found = next(spec, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Verdibindingene `rel` importerer: navnet (`*` for hele modulen) og filen som definerer det. Typeimporter teller ikke. */
function boundImports(view: RepoView, rel: string): Array<{ readonly name: string; readonly file: string }> {
  const info = view.module(rel);
  const out: Array<{ name: string; file: string }> = [];
  for (const item of info.imports) {
    const target = view.resolve(rel, item.spec);
    if (typeof target !== "string") continue;
    if (item.whole) out.push({ name: "*", file: target });
    for (const name of item.names) out.push({ name, file: definingFile(view, target, name, new Set()) ?? target });
  }
  for (const spec of info.dynamic) {
    const target = view.resolve(rel, spec);
    if (typeof target === "string") out.push({ name: "*", file: target });
  }
  return out;
}

/**
 * Henger testen sammen med jobben? Den importerer en binding fra en fil registreringen selv bruker, og bindingen ER en av funksjonene, eller filen den er definert i har funksjonen.
 * (En urelatert test som kaller `push` på en liste oppfyller dette ikke.)
 */
export function testImportsSubject(view: RepoView, test: string, registration: readonly string[], calls: readonly string[]): boolean {
  const used = new Set([...registration, ...registration.flatMap((file) => boundImports(view, file).map((binding) => binding.file))]);
  return boundImports(view, test).some((binding) => used.has(binding.file) && calls.some((call) => binding.name === call || definedCallables(view, binding.file).has(call)));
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
  const excluded = excludedFromDailyRun(view, daily);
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
    const subject = [registration, ...(view.has(where) && where !== registration ? [where] : [])];
    if (tested.calls.length > 0 && !testImportsSubject(view, tested.test, subject, tested.calls)) out.push(`test_not_importing:${tested.job}`);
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
  const timers = timerFiles(view, input.reached);
  for (const file of timers) if (!covered.has(file)) out.push(`timer_unclassified:${file}`);
  for (const item of register.not_jobs) {
    if (!timers.includes(item.file)) out.push(`not_job_stale:${item.file}`);
    if (item.reason.trim().length < 20) out.push(`not_job_reason_short:${item.file}`);
  }
  return out;
}

export const sweepDigestLines = (register: SweepRegister): string[] => register.waivers.map((w) => `${w.job}|${w.owner_wp}|${w.expires}`);

/** Bevisradene (`tested_jobs`, `other_jobs`) og `not_jobs`: et byttet, nytt eller tomt bevis gir et annet fingeravtrykk. */
export const sweepProofLines = (register: SweepRegister): string[] => [
  ...[...register.tested_jobs, ...register.other_jobs].map((t) => `proof|${t.job}|${t.file ?? ""}|${t.via ?? ""}|${t.test}|${[...t.calls].sort().join("+")}`),
  ...register.not_jobs.map((n) => `not_job|${n.file}`)
];
