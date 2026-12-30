import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../src/paths.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";
import { reach, type RepoView } from "./wiring-graph.ts";

/**
 * WP-CRIT1 AC1: «ingen produksjonsfil er bygget uten å være koblet». Regelen er ren (grafen, waiverne og komponentene gis inn), så vakten kan bevise den rød mot bevisste brudd.
 */

/** Kjørende sammensetninger og operatørinnganger. `apps/api/src/<x>-main.ts` legges til automatisk, men må (som alle) være nevnt i driften (infra/, ops/ eller docs/runbooks/). */
export const EXPLICIT_RUNTIME_ENTRIES: readonly string[] = [
  "apps/api/src/main.ts",
  "apps/api/src/worker-main.ts",
  "apps/voice-gateway/src/main.ts",
  "apps/browser-gateway/src/main.ts",
  "modules/watchdog/scripts/reapply-erasures.ts",
  "ops/job-runner/server.mjs",
  "ops/job-runner/egress-proxy.mjs"
];

/** CI- og lederverktøy. De gjør ikke kode koblet; de beviser bare hva en `tooling`-waiver dekker. */
export const TOOLING_ENTRIES: readonly string[] = [
  "packages/contracts/scripts/program-index.ts",
  "modules/core/scripts/check-schema-classes.ts",
  "modules/connector-sdk/scripts/report.ts",
  "ops/evolution/dependency-check.ts",
  "ops/evolution/project-status-block.ts",
  "ops/connector/new-connector.mjs"
];

/** Test-støtte (fakes og testverktøy) trenger ingen waiver, men ingen kjørende inngang får nå dem. Mappe (slutter med `/`) eller fil. */
export const TEST_SUPPORT: readonly string[] = [
  "modules/core/src/testing/",
  "modules/connector-sdk/src/testing.ts",
  "modules/connector-sdk/src/contract/",
  "modules/health/src/fake-source.ts",
  "modules/vision/src/fake-source.ts",
  "packages/provider-adapters/src/scripted.ts"
];

/** `frozen`-waivere gjelder bare disse mappene (D-397). */
export const FROZEN_DIRS: readonly string[] = ["modules/self-modification/src/"];

export const UNWIRED_KINDS = ["unwired", "tooling", "frozen"] as const;

export interface UnwiredWaiver extends WaiverRow {
  readonly id: string;
  readonly kind: (typeof UNWIRED_KINDS)[number];
  readonly files: readonly string[];
}
export interface ComponentWaiver extends WaiverRow {
  readonly id: string;
}
export interface UnwiredRegister {
  readonly schema_version: string;
  readonly waivers: readonly UnwiredWaiver[];
  readonly components: readonly ComponentWaiver[];
}
export interface ProgramComponentState {
  readonly id: string;
  readonly runtime_state: string;
}

export interface UnwiredInput {
  readonly view: RepoView;
  readonly register: UnwiredRegister;
  readonly components: readonly ProgramComponentState[];
  readonly rules: WaiverRules;
  /** Er inngangen nevnt i driften (compose, systemd, ops-skript eller runbook)? */
  readonly referenced: (entry: string) => boolean;
  /** Filene i `apps/web`, relativt til repoet. */
  readonly webFiles: readonly string[];
  readonly testSupport?: readonly string[];
}

export function programComponents(root: string = REPO_ROOT): ProgramComponentState[] {
  const dir = join(root, "config", "program", "components");
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((file) => {
    const component = JSON.parse(readFileSync(join(dir, file), "utf8")) as { component_id: string; runtime_state: string };
    return { id: component.component_id, runtime_state: component.runtime_state };
  });
}

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Nevnt som egen sti, ikke som del av et lengre navn (`export-main.ts` må ikke dekkes av `sanitized-export-main.ts`, `board.html` ikke av `dashboard.html`). */
export const mentionsPath = (text: string, path: string): boolean => new RegExp(`(?<![\\w.-])${escapeRe(path)}(?![\\w-])`).test(text);

/** Er inngangen nevnt i driftsteksten? Full sti, eller filnavnet for `*-main.ts` (slik compose og runbooker skriver dem). */
export const entryReferenced = (operations: string, entry: string): boolean =>
  mentionsPath(operations, entry) || (/-main\.ts$/.test(entry) && mentionsPath(operations, entry.slice(entry.lastIndexOf("/") + 1)));

/** Teksten driften kjenner: infra, ops (uten testmapper) og runbookene. */
export function operationalText(root: string = REPO_ROOT): string {
  const chunks: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "test") continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (/\.(?:ya?ml|sh|service|timer|json|md|mjs|ts|Dockerfile|ps1)$|Dockerfile/.test(entry.name)) chunks.push(readFileSync(join(root, child), "utf8"));
    }
  };
  for (const top of ["infra", "ops", "docs/runbooks"]) if (existsSync(join(root, top))) walk(top);
  return chunks.join("\n");
}

export const webFiles = (root: string = REPO_ROOT): string[] => readdirSync(join(root, "apps", "web")).sort().map((name) => `apps/web/${name}`);

export const isTestSupport = (file: string, testSupport: readonly string[] = TEST_SUPPORT): boolean =>
  testSupport.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));

export function runtimeEntries(view: RepoView): string[] {
  const operators = view.files.filter((f) => /^apps\/api\/src\/[^/]+-main\.ts$/.test(f));
  return [...new Set([...EXPLICIT_RUNTIME_ENTRIES, ...operators])].sort();
}

/** Filene med kjørende kode som ingen kjørende inngang når (uten test-støtten). */
export function unwiredFiles(view: RepoView, testSupport: readonly string[] = TEST_SUPPORT): { readonly files: readonly string[]; readonly problems: readonly string[]; readonly reached: ReadonlySet<string> } {
  const entries = runtimeEntries(view).filter((e) => view.has(e));
  const walked = reach(view, entries);
  const files = view.files.filter((f) => !walked.reached.has(f) && !isTestSupport(f, testSupport) && view.module(f).hasRuntime);
  return { files, problems: walked.problems, reached: walked.reached };
}

/** Alle brudd; tom liste = grønn. Hver kode har en negativ kontroll i vakten. */
export function unwiredViolations(input: UnwiredInput): string[] {
  const out: string[] = [];
  const { view, register, rules } = input;
  const testSupport = input.testSupport ?? TEST_SUPPORT;
  if (register.schema_version !== "1.0.0") out.push(`schema_version:${register.schema_version}`);

  for (const entry of runtimeEntries(view)) {
    if (!view.has(entry)) out.push(`entry_missing:${entry}`);
    else if (!input.referenced(entry)) out.push(`entry_unreferenced:${entry}`);
  }
  for (const entry of TOOLING_ENTRIES) if (!view.has(entry)) out.push(`entry_missing:${entry}`);

  const { files: unwired, problems, reached } = unwiredFiles(view, testSupport);
  for (const problem of problems) out.push(`graph:${problem}`);
  for (const file of reached) if (isTestSupport(file, testSupport)) out.push(`test_support_reached:${file}`);
  for (const entry of testSupport) if (!view.files.some((f) => isTestSupport(f, [entry]))) out.push(`test_support_stale:${entry}`);

  const tooling = reach(view, TOOLING_ENTRIES.filter((e) => view.has(e)));
  const production = new Set(view.files);
  const waived = new Set<string>();
  const ids = new Set<string>();
  for (const waiver of register.waivers) {
    if (ids.has(waiver.id)) out.push(`waiver_duplicate_id:${waiver.id}`);
    ids.add(waiver.id);
    out.push(...waiverRowViolations(waiver.id, waiver, rules));
    if (!(UNWIRED_KINDS as readonly string[]).includes(waiver.kind)) out.push(`waiver_bad_kind:${waiver.id}:${String(waiver.kind)}`);
    if (!Array.isArray(waiver.files) || waiver.files.length === 0) {
      out.push(`waiver_empty:${waiver.id}`);
      continue;
    }
    for (const file of waiver.files) {
      if (waived.has(file)) out.push(`waiver_duplicate_file:${file}`);
      waived.add(file);
      if (!production.has(file)) {
        out.push(`waiver_unknown_file:${waiver.id}:${file}`);
        continue;
      }
      if (isTestSupport(file, testSupport)) out.push(`waiver_on_test_support:${waiver.id}:${file}`);
      if (!view.module(file).hasRuntime) out.push(`waiver_no_runtime_code:${waiver.id}:${file}`);
      if (reached.has(file)) out.push(`waiver_stale_wired:${waiver.id}:${file}`);
      if (waiver.kind === "tooling" && !tooling.reached.has(file)) out.push(`waiver_not_tooling:${waiver.id}:${file}`);
      if (waiver.kind === "frozen" && !FROZEN_DIRS.some((dir) => file.startsWith(dir))) out.push(`waiver_not_frozen:${waiver.id}:${file}`);
    }
  }
  for (const file of unwired) if (!waived.has(file)) out.push(`unwired_without_waiver:${file}`);

  const declared = new Map(input.components.map((c) => [c.id, c.runtime_state]));
  const componentRows = new Set<string>();
  for (const row of register.components) {
    if (componentRows.has(row.id)) out.push(`waiver_duplicate_id:${row.id}`);
    componentRows.add(row.id);
    out.push(...waiverRowViolations(row.id, row, rules));
    if (declared.get(row.id) !== "built_unwired") out.push(`component_waiver_stale:${row.id}`);
  }
  for (const [id, state] of declared) if (state === "built_unwired" && !componentRows.has(id)) out.push(`component_without_waiver:${id}`);

  // En `import * as x`, `import()` eller `export * as` av en tønne tar ALT bak den, også ubrukte filer: meldes, så grafen ikke stilltiende regner dem koblet.
  for (const file of reached) {
    const info = view.module(file);
    for (const spec of [...info.imports.filter((i) => i.whole).map((i) => i.spec), ...info.dynamic, ...info.starAs.map((s) => s.spec)]) {
      const target = view.resolve(file, spec);
      if (typeof target === "string" && view.module(target).starExports.length > 0) out.push(`barrel_whole_import:${file}:${target}`);
    }
  }

  const served = servedWebFiles(view, reached, input.webFiles);
  for (const file of input.webFiles) if (!served.has(file)) out.push(`web_unreferenced:${file}`);
  return out;
}

const textCache = new WeakMap<object, readonly string[]>();
/** Strengene i en kildefil (kommentarer teller ikke). */
function literalsOf(view: RepoView, rel: string): readonly string[] {
  const info = view.module(rel);
  let found = textCache.get(info);
  if (found === undefined) {
    const out: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(rel, view.read(rel), ts.ScriptTarget.Latest, true));
    textCache.set(info, (found = out));
  }
  return found;
}

/**
 * Nettsidene har ingen import-graf inn. En fil i apps/web er nådd når en streng i kjørende api-kode peker på `web/<navn>`, eller en nådd side nevner den (transitivt: to sider som bare lenker hverandre teller ikke).
 */
export function servedWebFiles(view: RepoView, reached: ReadonlySet<string>, webFiles: readonly string[]): ReadonlySet<string> {
  const literals = [...reached].filter((f) => f.startsWith("apps/api/src/") && view.read(f).includes("web/")).flatMap((f) => literalsOf(view, f));
  const served = new Set(webFiles.filter((file) => literals.some((text) => mentionsPath(text, file.slice("apps/".length)))));
  const queue = [...served];
  for (let i = 0; i < queue.length; i += 1) {
    const page = view.read(queue[i] as string);
    for (const file of webFiles) {
      if (!served.has(file) && mentionsPath(page, file.slice("apps/web/".length))) {
        served.add(file);
        queue.push(file);
      }
    }
  }
  return served;
}

/** Fingeravtrykk-linjene for pinnen: hver waivet fil med type, eier og utløp, og hver komponentrad. */
export const unwiredDigestLines = (register: UnwiredRegister): string[] =>
  register.waivers.flatMap((w) => w.files.map((file) => `${file}|${w.kind}|${w.owner_wp}|${w.expires}`));
export const componentDigestLines = (register: UnwiredRegister): string[] => register.components.map((c) => `${c.id}|${c.owner_wp}|${c.expires}`);
