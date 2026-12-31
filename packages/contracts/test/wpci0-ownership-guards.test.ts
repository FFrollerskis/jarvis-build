import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ciSkipFindings } from "../../../ops/acceptance/test/ci-skip-guard.mjs";
import { manifestWeakenings } from "../src/program/frozen-rules.ts";
import { collectRepoFacts, loadProgramData } from "../src/program/fs-loader.ts";
import { scanProgramIndex } from "../src/program/scan.ts";
import { ComponentShardSchema, type ComponentShard, type Manifest, type PlanId } from "../src/program/schema.ts";
import { cleanWorld, planned, shard, toScanInput, type World } from "./program-index-fixtures.ts";
import {
  CI_ALLOWED_CORE_NAMES,
  CI_ALLOWED_EXTERNAL_PACKAGES,
  CI_ALLOWED_JARVIS_PACKAGES,
  CI_ALLOWED_NODE_BUILTINS,
  CI_CONVENTION_ROOTS,
  CI_FORBIDDEN_GLOBALS,
  CI_FORBIDDEN_PROCESS_MEMBERS,
  CI_IMPORT_ALLOWANCES,
  CI_PRODUCED_EVENTS,
  EV_CAPABILITY_TABLES,
  boundaryViolations,
  ciCodeFiles,
  ciTableNameProblem,
  columnProblem,
  evCapabilityFiles,
  exportedNames,
  forbiddenUsages,
  importRefs,
  packageRootOf,
  shardProblems,
  unclaimedConventionRoots
} from "./wpci0-ownership-lib.ts";

/**
 * WP-CI0 K7: NEGATIVE EIERSKAPS- OG AUTORITETSVAKTER (D-CI-01/19/20, DoD «EV-18 ownership», «JX ownership», «Authority invariant»). Læringslaget er en projeksjon over andres sannhet: det eier ingen ACTIVE-tilstand, ingen credential-,
 * policy-, autoritets-, tak- eller kill-switch-flate, ingen JX/EV/EX/MC-sannhetskilde, og importerer aldri autoritets- eller leverandørkode. Hver regel har TO ledd: (1) en repo-vakt som AKTIVERES AUTOMATISK når `ci.*`-skjervene får kode
 * eller tabeller (i dag er det kun `ci.contracts`), og (2) SELVTEST-fixturer som beviser at regelen feller en forbudt skjerv/kodefil (ellers er vakten vakuøs: «ingen funn» ville vært sant også med en ødelagt regel).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const data = loadProgramData(ROOT);
const facts = collectRepoFacts(ROOT, data.manifest);
const ciShards = data.components.filter((c) => c.component_id.startsWith("ci."));
const byId = new Map(data.components.map((c) => [c.component_id, c]));
const cloneManifest = (): Manifest => structuredClone(data.manifest);
const rulesOf = (world: World): string[] => scanProgramIndex(toScanInput(world)).map((f) => f.id);
const idsOf = (world: World, rule: string): string[] => scanProgramIndex(toScanInput(world)).filter((f) => f.rule === rule).map((f) => f.id);

/** Rene verdener over det VIRKELIGE manifestet (så selvtestene feller de ekte reglene, ikke en kopi): kun skjerver og tabeller varierer, så ett funn betyr nøyaktig den ene regelen. */
function worldWith(shards: ComponentShard[], tables: Array<{ name: string; columns: string[]; definition?: string }> = []): World {
  const w = cleanWorld();
  for (const t of tables) w.repo.tables.set(t.name, { name: t.name, created_in: "900_ci.sql", columns: t.columns, definition_text: t.definition ?? t.columns.join(", ") });
  return { manifest: structuredClone(data.manifest), repo: w.repo, components: [...w.components.filter((c) => !shards.some((s) => s.component_id === c.component_id)), ...shards] };
}

function readRepo(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

describe("K7a: ingen ci_*-tabell eller -kolonne kan bære ACTIVE-tilstand (PGA no_active_state uendret)", () => {
  it("det virkelige manifestet svekker ingen minimumsregel", () => {
    expect(manifestWeakenings(data.manifest)).toEqual([]);
    expect(data.manifest.no_active_state).toMatchObject({ table_prefix: "ci_", forbidden_literal_pattern: "active", forbidden_column_pattern: "^(active|is_active|activated|activated_at|activation[a-z_]*)$" });
  });

  it("selvtest: hver svekkelse av ACTIVE-regelen, prefikset, eierskapet eller de eksklusive navnene gir en melding", () => {
    const variants: Array<[string, (m: Manifest) => void]> = [
      ["literalmønster endret", (m) => { m.no_active_state.forbidden_literal_pattern = "actve"; }],
      ["literalmønster fjernet", (m) => { m.no_active_state.forbidden_literal_pattern = "(?!)"; }],
      ["kolonnemønster endret", (m) => { m.no_active_state.forbidden_column_pattern = "^(is_active)$"; }],
      ["tabellprefiks endret", (m) => { m.no_active_state.table_prefix = "cx_"; }],
      ["ci_-prefikset fjernet", (m) => { m.reserved_prefixes = m.reserved_prefixes.filter((p) => p.prefix !== "ci_"); }],
      ["ci_-eierne utvidet", (m) => { for (const p of m.reserved_prefixes) if (p.prefix === "ci_") p.owner_patterns = [".*"]; }],
      ["evneregisterregelen fjernet", (m) => { m.exclusive_names = m.exclusive_names.filter((r) => r.id !== "single-capability-registry"); }],
      ["evneregisterets mønster endret", (m) => { for (const r of m.exclusive_names) if (r.id === "single-capability-registry") r.pattern = "^never$"; }],
      ["evneregisterets eiere utvidet", (m) => { for (const r of m.exclusive_names) if (r.id === "single-capability-registry") r.allowed_owner_patterns = ["^ev\\.capability-registry$", "^ci\\."]; }],
      ["JX-regelen fjernet", (m) => { m.exclusive_names = m.exclusive_names.filter((r) => r.id !== "jx-truth-stores"); }],
      ["JX-eierne utvidet", (m) => { for (const r of m.exclusive_names) if (r.id === "jx-truth-stores") r.allowed_owner_patterns = ["^jx\\.", "^ci\\."]; }],
      ["nytt unntak for et CI-eid JX-navn", (m) => { for (const r of m.exclusive_names) if (r.id === "jx-truth-stores") r.exceptions = [...(r.exceptions ?? []), { table: "commitments_ci", owner: "ci.experience-ledger", reason: "forsøk på å legge et JX-navn hos læringslaget" }]; }],
      ["dekningsrot krympet", (m) => { m.coverage.workspace_roots = ["apps", "modules"]; }]
    ];
    for (const [label, mutate] of variants) {
      const m = cloneManifest();
      mutate(m);
      expect(manifestWeakenings(m).length, label).toBeGreaterThan(0);
    }
    expect(manifestWeakenings(cloneManifest())).toEqual([]);
  });

  it("selvtest: skanneren feller en ci_-tabell med ACTIVE som literal (alle skrivemåter), som enum-verdi, som dollar-sitert tekst og som kolonne; og lar andre ord være", () => {
    const flagged = (definition: string, columns = ["tenant_id", "status"]): string[] => idsOf(worldWith([], [{ name: "ci_probe", columns, definition }]), "active_state_in_learning_table");
    for (const literal of ["'active'", "'ACTIVE'", "'Active'", "' active '"]) expect(flagged(`status text CHECK (status IN ('candidate', ${literal}))`), literal).toEqual(["active_state_in_learning_table:ci_probe:literal"]);
    expect(flagged("status ci_state_t\nENUM ci_state_t ('candidate', 'active')")).toEqual(["active_state_in_learning_table:ci_probe:literal"]);
    expect(flagged("status text DEFAULT $$ACTIVE$$")).toEqual(["active_state_in_learning_table:ci_probe:literal"]);
    expect(flagged("status text DEFAULT $tag$active$tag$")).toEqual(["active_state_in_learning_table:ci_probe:literal"]);
    for (const column of ["active", "is_active", "activated", "activated_at", "activation_state", "Activation_Time"]) expect(flagged("tenant_id text", ["tenant_id", column]), column).toEqual([`active_state_in_learning_table:ci_probe.${column}`]);
    for (const harmless of ["'inactive'", "'candidate'", "'deactivated'", "'reactive'"]) expect(flagged(`status text CHECK (status IN (${harmless}))`), harmless).toEqual([]);
    for (const column of ["inactive_since", "proactive", "deactivation_reason", "status"]) expect(flagged("tenant_id text", ["tenant_id", column]), column).toEqual([]);
    // En tabell utenfor prefikset er ikke dekket av denne regelen (det er prefiksreglen sitt ansvar å holde læringstabellene under ci_).
    expect(idsOf(worldWith([], [{ name: "other_probe", columns: ["is_active"] }]), "active_state_in_learning_table")).toEqual([]);
  });

  it("repo-vakt: ingen ci_-tabell i migrasjonene har en ACTIVE-literal eller -kolonne (aktiv når CI1a legger til tabeller), og skanningen av det virkelige repoet gir ingen slik funn", () => {
    const na = data.manifest.no_active_state;
    const literal = new RegExp(`^(?:${na.forbidden_literal_pattern})$`, "i");
    const column = new RegExp(na.forbidden_column_pattern, "i");
    const hits: string[] = [];
    for (const [name, info] of facts.tables) {
      if (!name.startsWith(na.table_prefix)) continue;
      for (const m of info.definition_text.matchAll(/'((?:[^']|'')*)'/g)) if (literal.test((m[1] as string).replace(/''/g, "'").trim())) hits.push(`${name}:literal`);
      for (const c of info.columns) if (column.test(c)) hits.push(`${name}.${c}`);
    }
    expect(hits).toEqual([]);
    expect(scanProgramIndex({ manifest: data.manifest, components: data.components, repo: facts }).filter((f) => f.rule === "active_state_in_learning_table")).toEqual([]);
  });
});

describe("K7b: kode under en ci.*-komponent kan KUN importere det allow-listen tillater (importgraf via TypeScript-parseren)", () => {
  const FILE = "modules/learning/src/probe.ts";
  /** Pakkenavnene bygges ved kjøring: selve filen skal ikke inneholde et dynamisk bygget pakkenavn som tekst (Empire-tripwiren B-L5). */
  const SCOPE = ["@jar", "vis"].join("");
  const jarvis = (name: string): string => `${SCOPE}/${name}`;
  const forms = (spec: string): Array<[string, string]> => [
    ["import", `import { x } from "${spec}";`],
    ["import type", `import type { X } from "${spec}";`],
    ["side-effekt", `import "${spec}";`],
    ["export { }", `export { x } from "${spec}";`],
    ["export *", `export * from "${spec}";`],
    ["import()", `const m = await import("${spec}");`],
    ["require()", `const m = require("${spec}");`],
    ["import x = require()", `import m = require("${spec}");`],
    ["import-type", `type T = import("${spec}").T;`],
    ["mal-literal", `const m = await import(\`${spec}\`);`],
    ["createRequire", `createRequire(import.meta.url)("${spec}");`],
    ["require.resolve", `require.resolve("${spec}");`]
  ];
  /** Importformene som ikke er `createRequire` (den formen er selv alltid et brudd: `forbidden_global`). */
  const plainForms = (spec: string): Array<[string, string]> => forms(spec).filter(([form]) => form !== "createRequire");
  const rulesFor = (code: string, file = FILE): string[] => boundaryViolations(file, code).map((v) => v.rule);
  const importOf = (spec: string, names = "x"): string => `import { ${names} } from "${spec}";`;
  const workspaceNames = (): string[] =>
    ["modules", "packages", "apps"].flatMap((dir) =>
      readdirSync(join(ROOT, dir), { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(ROOT, dir, d.name, "package.json")))
        .map((d) => (JSON.parse(readRepo(`${dir}/${d.name}/package.json`)) as { name: string }).name)
    );

  it("repo-vakt: ingen kodefil under en ci.*-komponent bryter importgrensen (aktiv for ci.contracts i dag, og for hver ny modul skjervene registrerer)", () => {
    const files = ciCodeFiles(ROOT, data.components);
    expect(files).toEqual(expect.arrayContaining(["packages/contracts/src/learning-events.ts", "packages/contracts/src/learning-phases.ts", "packages/contracts/src/task-family.ts"]));
    expect(files.length).toBeGreaterThanOrEqual(3);
    const violations = files.flatMap((f) => boundaryViolations(f, readRepo(f)));
    expect(violations.map((v) => `${v.file}:${v.line} ${v.rule} ${v.specifier}`)).toEqual([]);
    expect(CI_IMPORT_ALLOWANCES).toEqual([]);
  });

  it("repo-vakt: læringskode kan ikke ligge utenfor en registrert ci.*-komponent (konvensjonsrøtter som finnes må dekkes av en kodesti)", () => {
    expect(unclaimedConventionRoots(ciShards, facts.path_exists)).toEqual([]);
    expect(CI_CONVENTION_ROOTS.length).toBeGreaterThanOrEqual(3);
  });

  it("selvtest: en konvensjonsrot som finnes uten en ci.*-kodesti blir funnet; en rot som ikke finnes, en kodesti hos en annen eier og en delvis sti teller ikke som dekning (OG01: vakten er ikke vakuøs)", () => {
    const exists = (p: string): boolean => p === "modules/learning" || p === "packages/learning";
    const learning = shard("ci.a", { code_paths: ["modules/learning/src"] });
    const foreign = shard("jx.a", { code_paths: ["packages/learning"] });
    expect(unclaimedConventionRoots([learning, foreign], exists)).toEqual(["packages/learning"]);
    expect(unclaimedConventionRoots([], exists)).toEqual(["modules/learning", "packages/learning"]);
    expect(unclaimedConventionRoots([learning, shard("ci.b", { code_paths: ["packages/learning/"] })], exists)).toEqual([]);
    expect(unclaimedConventionRoots([learning], () => false)).toEqual([]);
    expect(unclaimedConventionRoots([shard("ci.c", { code_paths: ["modules"] })], exists)).toEqual(["packages/learning"]);
    expect(unclaimedConventionRoots([shard("ci.d", { code_paths: ["modules/learning-other"] })], exists)).toEqual(["modules/learning", "packages/learning"]);
    expect(unclaimedConventionRoots([learning], exists, ["modules/learning", "modules/ukjent"])).toEqual([]);
  });

  it("allow-listen er pinnet og har ingen spøkelsesoppføringer: zod, kontraktene og kjernen, seks navn fra kjernen, og Node-moduler uten prosess, nettverk, filsystem eller kodekjøring", () => {
    expect([...CI_ALLOWED_EXTERNAL_PACKAGES]).toEqual(["zod"]);
    expect([...CI_ALLOWED_JARVIS_PACKAGES]).toEqual([jarvis("contracts"), jarvis("core")]);
    expect([...CI_ALLOWED_CORE_NAMES]).toEqual(["clipRedacted", "createPool", "redactForLog", "scanForSecrets", "scanStructuredForSecrets", "withTenantTransaction"]);
    expect([...CI_ALLOWED_NODE_BUILTINS]).toEqual(["assert", "assert/strict", "buffer", "crypto", "events", "path", "path/posix", "perf_hooks", "string_decoder", "timers", "timers/promises", "url", "util"]);
    for (const list of [CI_ALLOWED_EXTERNAL_PACKAGES, CI_ALLOWED_JARVIS_PACKAGES, CI_ALLOWED_CORE_NAMES, CI_ALLOWED_NODE_BUILTINS, CI_FORBIDDEN_GLOBALS, CI_FORBIDDEN_PROCESS_MEMBERS]) expect(Object.isFrozen(list)).toBe(true);
    for (const name of CI_ALLOWED_NODE_BUILTINS) {
      expect(builtinModules, name).toContain(name.split("/")[0]);
      for (const spec of [`node:${name}`, name]) for (const [form, code] of plainForms(spec)) expect(rulesFor(code), `${spec} (${form})`).toEqual([]);
    }
  });

  it("selvtest: hver forbudt pakke i hver importform feller vakten med riktig regel", () => {
    const forbidden: Array<[string, string]> = [
      ["@jarvis/policy", "policy"],
      ["@jarvis/policy/src/policy-gateway.ts", "policy"],
      ["@jarvis/owner-controls", "owner_controls"],
      ["@jarvis/tool-gateway", "tool_gateway"],
      ["@jarvis/tool-gateway/src/gateway.ts", "tool_gateway"],
      ["@jarvis/self-modification", "self_modification"],
      ["@jarvis/provider-adapters", "provider_adapters"],
      ["@jarvis/core/testing", "core_testing"],
      ["openai", "vendor_sdk"],
      ["@anthropic-ai/sdk", "vendor_sdk"],
      ["stripe", "vendor_sdk"],
      ["googleapis", "vendor_sdk"],
      ["@aws-sdk/client-s3", "vendor_sdk"],
      ["@slack/web-api", "vendor_sdk"],
      ["langfuse", "vendor_sdk"],
      ["@infisical/sdk", "vendor_sdk"],
      ["node-fetch", "vendor_sdk"],
      ["pg", "vendor_sdk"]
    ];
    for (const [spec, rule] of forbidden) {
      for (const [form, code] of forms(spec)) expect(rulesFor(code), `${spec} (${form})`).toContain(rule);
    }
  });

  it("selvtest: relative dypimporter inn i forbudte moduler og hvelv-/credential-filer feller vakten (stien løses fra filens plassering), også med store bokstaver", () => {
    const cases: Array<[string, string, string]> = [
      ["modules/learning/src/probe.ts", "../../policy/src/policy-gateway.ts", "policy"],
      ["modules/learning/src/probe.ts", "../../../modules/policy/src/index.ts", "policy"],
      ["modules/learning/src/probe.ts", "../../Policy/src/index.ts", "policy"],
      ["modules/learning/src/deep/probe.ts", "../../../owner-controls/src/index.ts", "owner_controls"],
      ["modules/learning/src/probe.ts", "../../tool-gateway/src/gateway.ts", "tool_gateway"],
      ["modules/learning/src/probe.ts", "../../self-modification/src/service.ts", "self_modification"],
      ["modules/learning/src/probe.ts", "../../../packages/provider-adapters/src/index.ts", "provider_adapters"],
      ["modules/learning/src/probe.ts", "../../core/src/platform-secrets/registry.ts", "vault_credentials"],
      ["modules/learning/src/probe.ts", "../../business/src/credential.ts", "vault_credentials"],
      ["modules/learning/src/probe.ts", "../../tool-gateway/src/infisical-transport.ts", "tool_gateway"],
      ["modules/learning/src/probe.ts", "../../core/src/services/vault-client.ts", "vault_credentials"],
      ["apps/api/src/learning-probe.ts", "../../../modules/policy/src/index.ts", "policy"],
      ["packages/contracts/src/learning-probe.ts", "../../../modules/owner-controls/src/index.ts", "owner_controls"],
      ["packages/contracts/src/learning-probe.ts", "./program/gates.ts", "program_index"],
      ["modules/learning/src/probe.ts", "../../../packages/contracts/src/program/fs-loader.ts", "program_index"]
    ];
    for (const [file, spec, rule] of cases) {
      for (const [form, code] of forms(spec)) expect(rulesFor(code, file), `${file} -> ${spec} (${form})`).toContain(rule);
    }
  });

  it("selvtest (allow-liste): en relativ import utenfor SAMME pakke feller vakten (en sti omgår ikke pakke-allow-listen), mens søsken, dypere filer og stier som går ut og inn igjen er lov", () => {
    const cross: Array<[string, string]> = [
      ["modules/learning/src/probe.ts", "../../situations/src/index.ts"],
      ["modules/learning/src/probe.ts", "../../../packages/contracts/src/index.ts"],
      ["modules/learning/src/probe.ts", "../../../apps/api/src/main.ts"],
      ["modules/learning/src/probe.ts", "../../../../../x.ts"],
      ["packages/contracts/src/learning-probe.ts", "../../../modules/core/src/index.ts"],
      ["modules/learning/src/probe.ts", "../../learning-other/src/x.ts"]
    ];
    for (const [file, spec] of cross) for (const [form, code] of plainForms(spec)) expect(rulesFor(code, file), `${file} -> ${spec} (${form})`).toContain("relative_cross_package");
    for (const spec of ["./sibling.ts", "../src/other.ts", "./deep/inner.ts", "../../learning/src/x.ts", "./data.json"]) for (const [form, code] of plainForms(spec)) expect(rulesFor(code), `${spec} (${form})`).toEqual([]);
    expect(packageRootOf("modules/learning/src/x.ts")).toBe("modules/learning");
    expect(packageRootOf("packages/contracts/src/x.ts")).toBe("packages/contracts");
    expect(packageRootOf("apps/api/src/x.ts")).toBe("apps/api");
    expect(packageRootOf("ops/acceptance/x.mjs")).toBe("ops");
    expect(rulesFor(importOf("..\\\\..\\\\policy\\\\src\\\\index.ts"))).toEqual(["invalid_path"]);
  });

  it("selvtest (allow-liste): kjernens navn er et LUKKET sett; hvelvnavn og hvert autoritetsnavn fra reviewerens probe (økter, godkjenninger, enheter, eierautoritet) feller vakten", () => {
    for (const name of ["SecretProvider", "InfisicalSecretProvider", "PlatformVaultPort", "CredentialStore", "createVaultClient", "PlatformSecretRegistry", "SigningKeyRing"]) expect(rulesFor(importOf("@jarvis/core", name)), name).toContain("vault_credentials");
    for (const name of ["SessionGrantService", "PgApprovalStore", "DeviceEnrollmentService", "createEnrollmentTicket", "TelegramOwnerAuthority", "authorizeProvenDevice", "provisionBusinessTenant", "runMigrations", "EventWriter", "ConfirmationStore"]) {
      for (const [form, code] of [["import", importOf("@jarvis/core", name)], ["import type", `import type { ${name} } from "@jarvis/core";`], ["export { }", `export { ${name} } from "@jarvis/core";`], ["omdøpt", importOf("@jarvis/core", `${name} as Harmless`)]] as const) {
        expect(rulesFor(code), `${name} (${form})`).toContain("core_name_not_allowed");
      }
    }
    expect(rulesFor('import { scanForSecrets as scan, scanStructuredForSecrets, clipRedacted, redactForLog, withTenantTransaction, createPool } from "@jarvis/core";')).toEqual([]);
    expect(rulesFor('import { scanForSecrets, SessionGrantService } from "@jarvis/core";')).toEqual(["core_name_not_allowed"]);
    expect(rulesFor('import { SecretProvider as Ok } from "@jarvis/core";')).toContain("vault_credentials");
    expect(rulesFor("type T = import(\"@jarvis/core\").SessionGrantService;")).toEqual(["core_name_not_allowed"]);
    expect(rulesFor("type T = import(\"@jarvis/core\").scanForSecrets;")).toEqual([]);
    expect(rulesFor('import * as core from "@jarvis/core";')).toContain("core_namespace");
    expect(rulesFor('export * from "@jarvis/core";')).toContain("core_namespace");
    expect(rulesFor('import core from "@jarvis/core";')).toContain("core_namespace");
    expect(rulesFor('import "@jarvis/core";')).toContain("core_namespace");
    expect(rulesFor('export {} from "@jarvis/core";')).toContain("core_namespace");
    expect(rulesFor("type T = import(\"@jarvis/core\");")).toContain("core_namespace");
    expect(rulesFor('const core = await import("@jarvis/core");')).toContain("core_namespace");
    expect(rulesFor('const core = require("@jarvis/core");')).toContain("core_namespace");
    expect(rulesFor(importOf("@jarvis/core/src/index.ts", "scanForSecrets"))).toEqual(["core_subpath"]);
  });

  it("e2e mot kjernens VIRKELIGE barrel: HVER eksport utenom de seks navnene er et brudd, og de seks finnes (ingen spøkelsesoppføringer); alle reviewerens navn finnes og feller", () => {
    const names = exportedNames("modules/core/src/index.ts", readRepo);
    expect([...names].filter((n) => n.startsWith("(*)")), "alle export * er relative og utvidet").toEqual([]);
    expect(names.size).toBeGreaterThan(150);
    for (const allowed of CI_ALLOWED_CORE_NAMES) expect(names.has(allowed), `${allowed} finnes i kjernen`).toBe(true);
    for (const name of ["SessionGrantService", "PgApprovalStore", "DeviceEnrollmentService", "createEnrollmentTicket", "TelegramOwnerAuthority", "authorizeProvenDevice"]) expect(names.has(name), `${name} finnes i kjernens barrel`).toBe(true);
    const escaped = [...names].filter((n) => n !== "default" && !CI_ALLOWED_CORE_NAMES.includes(n) && boundaryViolations(FILE, importOf("@jarvis/core", n)).length === 0);
    expect(escaped).toEqual([]);
    for (const allowed of CI_ALLOWED_CORE_NAMES) expect(boundaryViolations(FILE, importOf("@jarvis/core", allowed)), allowed).toEqual([]);
  });

  it("selvtest av eksportleseren: deklarasjoner, navngitte og omdøpte eksporter, export * (rekursivt), export * as, typer, standard og en eksport fra en pakke (markør)", () => {
    const files: Record<string, string> = {
      "m/index.ts": 'export * from "./a.ts"; export { z as zz, y } from "./b.ts"; export * as ns from "./c.ts"; export type { T } from "./d.ts"; export * from "ekstern"; export const own = 1;',
      "m/a.ts": 'export function f() {} export class K {} export interface I {} export type A = 1; export enum E { a } export const { d1, d2: renamed } = obj; export const [e1] = arr; const hidden = 1; export { hidden as shown }; export * from "./a2.ts";',
      "m/a2.ts": "export const deep = 1;",
      "m/b.ts": "export const z = 1; export const y = 2; export const notReexported = 3;",
      "m/c.ts": "export const inner = 1;",
      "m/d.ts": "export type T = 1;"
    };
    const names = exportedNames("m/index.ts", (p) => files[p] ?? "");
    expect([...names].sort()).toEqual(["(*) ekstern", "A", "E", "I", "K", "T", "d1", "deep", "e1", "f", "ns", "own", "renamed", "shown", "y", "zz"].sort());
    expect([...exportedNames("m/index.ts", () => "export default function () {}")]).toEqual(["default"]);
    expect([...exportedNames("m/x.ts", () => 'export * from "./x.ts"; export const a = 1;')]).toEqual(["a"]);
  });

  it("selvtest (allow-liste): kun roten av kontraktene er lov (ikke dypimport), ingen annen @jarvis-pakke er lov (også pakker ingen har tenkt på), og zod er den eneste eksterne", () => {
    expect(rulesFor(importOf(jarvis("contracts")))).toEqual([]);
    for (const sub of ["src/index.ts", "src/program/gates.ts", "scripts/program-index.ts"]) expect(rulesFor(importOf(`${jarvis("contracts")}/${sub}`)), sub).toEqual(["contracts_subpath"]);
    expect(rulesFor(importOf(`${jarvis("contracts")}/src/vault-store.ts`))).toEqual(["vault_credentials"]);
    for (const name of ["governance", "consent", "executive", "finance", "health", "comms", "connector-sdk", "tasks", "watchdog", "situations", "incidents", "erasure", "model-gateway", "memory", "knowledge", "expertise", "empire", "nytt-modul-ingen-har-tenkt-pa"]) {
      for (const [form, code] of plainForms(jarvis(name))) expect(rulesFor(code), `${name} (${form})`).toEqual(["package_not_allowed"]);
    }
    expect(rulesFor(importOf(`${jarvis("situations")}/src/vault-client.ts`))).toEqual(["vault_credentials"]);
    for (const spec of ["zod", "zod/v4"]) for (const [form, code] of plainForms(spec)) expect(rulesFor(code), `${spec} (${form})`).toEqual([]);
    for (const spec of ["pg", "pg-pool", "@types/pg", "undici", "ws", "axios"]) expect(rulesFor(importOf(spec)), spec).toEqual(["vendor_sdk"]);
  });

  it("e2e mot de VIRKELIGE arbeidsområdepakkene: alle unntatt kontraktene og kjernen er avvist (ingen pakke kan importeres uten en bevisst endring av allow-listen)", () => {
    const names = workspaceNames();
    expect(names.length).toBeGreaterThan(30);
    for (const required of ["governance", "consent", "finance", "health", "comms", "executive", "connector-sdk", "tasks", "watchdog"]) expect(names, required).toContain(jarvis(required));
    expect(names).toEqual(expect.arrayContaining([jarvis("contracts"), jarvis("core")]));
    const allowed = new Set<string>(CI_ALLOWED_JARVIS_PACKAGES);
    const SPECIFIC = new Set(["policy", "owner_controls", "tool_gateway", "self_modification", "provider_adapters"]);
    for (const name of names) {
      const rules = rulesFor(importOf(name));
      if (allowed.has(name)) continue;
      expect(rules.length, name).toBe(1);
      expect(rules[0] === "package_not_allowed" || SPECIFIC.has(rules[0] as string) || rules[0] === "vendor_sdk", `${name}: ${rules.join(",")}`).toBe(true);
    }
    // Kontraktene kan importeres, og kjernen kun med navn fra det lukkede settet.
    expect(rulesFor(importOf(jarvis("contracts")))).toEqual([]);
    expect(rulesFor(importOf(jarvis("core"), "scanForSecrets"))).toEqual([]);
  });

  it("selvtest (allow-liste): Node-moduler er et lukket sett; prosess-, nettverks- og kodemoduler har egen regel, og filsystem, OS og resten er ikke-tillatte (med og uten node:-prefiks, og med understi)", () => {
    const processOrEgress = ["child_process", "worker_threads", "cluster", "net", "dgram", "http", "https", "http2", "tls", "dns", "dns/promises", "vm", "module", "inspector", "repl"];
    const notAllowed = ["fs", "fs/promises", "os", "readline", "stream", "zlib", "v8", "tty", "process", "async_hooks", "diagnostics_channel", "trace_events", "wasi", "constants", "console"];
    for (const name of processOrEgress) for (const spec of [`node:${name}`, name]) for (const [form, code] of plainForms(spec)) expect(rulesFor(code), `${spec} (${form})`).toContain("process_or_egress_builtin");
    for (const name of notAllowed) for (const spec of [`node:${name}`, name]) for (const [form, code] of plainForms(spec)) expect(rulesFor(code), `${spec} (${form})`).toContain("node_builtin_not_allowed");
    for (const spec of ["node:test", "node:sqlite", "node:sea"]) expect(rulesFor(importOf(spec)), spec).toEqual(["node_builtin_not_allowed"]);
    // Reviewerens p10-former: prosess, tråd, klynge og nettverk.
    expect(rulesFor('import { fork } from "node:child_process"; fork("x.js");')).toEqual(["process_or_egress_builtin"]);
    expect(rulesFor('import { Worker } from "node:worker_threads"; new Worker("x.js");')).toEqual(["process_or_egress_builtin"]);
    expect(rulesFor('import cluster from "node:cluster"; cluster.fork();')).toEqual(["process_or_egress_builtin"]);
    expect(rulesFor('import net from "node:net"; net.connect(1);')).toEqual(["process_or_egress_builtin"]);
    // Ingen tillatt modul står også på de forbudte listene.
    for (const name of CI_ALLOWED_NODE_BUILTINS) expect([...processOrEgress, ...notAllowed], name).not.toContain(name);
  });

  it("selvtest (utgangs- og kjøringsflater uten import): global fetch/WebSocket/XMLHttpRequest/EventSource, eval, new Function, createRequire, globalThis-tilgang og process.getBuiltinModule/binding/dlopen er brudd", () => {
    const usage = (code: string): Array<[string, string]> => forbiddenUsages(FILE, code).map((v) => [v.rule, v.specifier]);
    const cases: Array<[string, string, string]> = [
      ["fetch-kall", 'await fetch("x");', "fetch"],
      ["fetch som verdi", "const f = fetch; f(1);", "fetch"],
      ["fetch som argument", "run(fetch);", "fetch"],
      ["fetch som kortform i objekt", "const o = { fetch };", "fetch"],
      ["fetch i uttrykk", "const f = options.fetch ?? fetch;", "fetch"],
      ["WebSocket", 'const w = new WebSocket("x");', "WebSocket"],
      ["XMLHttpRequest", "const r = new XMLHttpRequest();", "XMLHttpRequest"],
      ["EventSource", 'const s = new EventSource("x");', "EventSource"],
      ["eval", 'eval("1");', "eval"],
      ["new Function", 'new Function("return 1")();', "Function"],
      ["Function uten new", 'Function("return 1")();', "Function"],
      ["importScripts", 'importScripts("x");', "importScripts"],
      ["createRequire", "const r = createRequire(url);", "createRequire"],
      ["globalThis.fetch", 'globalThis.fetch("x");', "globalThis.fetch"],
      ["window.fetch", 'window.fetch("x");', "window.fetch"],
      ["self.WebSocket", 'new self.WebSocket("x");', "self.WebSocket"],
      ["global.eval", 'global.eval("1");', "global.eval"],
      ["globalThis med streng", 'globalThis["fetch"]("x");', "globalThis.fetch"],
      ["globalThis med beregnet nøkkel", "globalThis[name]('x');", "globalThis[(beregnet)]"],
      ["process.getBuiltinModule", 'process.getBuiltinModule("node:child_process");', "process.getBuiltinModule"],
      ["process med streng", 'process["getBuiltinModule"]("node:net");', "process.getBuiltinModule"],
      ["process.binding", 'process.binding("natives");', "process.binding"],
      ["process.dlopen", "process.dlopen(m, f);", "process.dlopen"],
      ["process.mainModule", 'process.mainModule.require("x");', "process.mainModule"],
      ["process med beregnet nøkkel", "process[key]();", "process[(beregnet)]"]
    ];
    for (const [label, code, specifier] of cases) expect(usage(code).map(([, s]) => s), label).toContain(specifier);
    for (const [label, code] of cases) expect(usage(code).every(([rule]) => rule === "forbidden_global" || rule === "computed_specifier"), label).toBe(true);
    // Indirekte require: en alias kan ingen statisk analyse følge.
    expect(usage('(0, require)("x");')).toEqual([["computed_specifier", "(indirekte require)"]]);
    expect(usage('const r = require; r("x");')).toEqual([["computed_specifier", "(indirekte require)"]]);
    expect(usage('const r = module.require; r("x");')).toEqual([["computed_specifier", "(indirekte require)"]]);
    expect(usage("const r = [require];")).toEqual([["computed_specifier", "(indirekte require)"]]);
    expect(CI_FORBIDDEN_GLOBALS).toEqual(["EventSource", "Function", "WebSocket", "XMLHttpRequest", "createRequire", "eval", "fetch", "importScripts"]);
    expect(CI_FORBIDDEN_PROCESS_MEMBERS).toEqual(["_linkedBinding", "binding", "dlopen", "getBuiltinModule", "mainModule"]);
    // En tillatelse (fil, spesifikator, begrunnelse) slipper aldri en utgangs-/kjøringsflate igjennom.
    const waive = [{ file: FILE, specifier: "fetch", reason: "begrunnelse (D-nnn)" }];
    expect(boundaryViolations(FILE, 'await fetch("x");', waive).map((v) => v.rule)).toEqual(["forbidden_global"]);
  });

  it("selvtest (utgangs- og kjøringsflater): navn som bare ligner, egenskapsnøkler, typeposisjon, deklarasjoner, kommentarer og strenger er IKKE brudd", () => {
    const clean = [
      "client.fetch(1); const o = { fetch: 1, eval: 2, Function: 3, WebSocket: 4 };",
      "type F = Function; let g: Function | undefined; type T = typeof fetch;",
      "interface I { fetch(): void; eval: string; XMLHttpRequest?: number }",
      "class C { fetch() { return 1; } static eval = 2; }",
      "const { fetch: f, eval: e } = obj; f(); e();",
      "enum E { fetch, eval }",
      "function refetch() {} refetch(); const fetchPage = 1; const evaluate = 2; const myFunction = 3; export const fetchers = [];",
      '// fetch(x) og eval(y) i en kommentar\n/* new WebSocket("x") og globalThis.fetch */\nexport const a = 1;',
      'const s = "fetch(x) og eval(y) og process.getBuiltinModule"; const t = `globalThis.fetch`; const u = \'new Function("x")\';',
      "process.env.NODE_ENV; process.platform; process.nextTick(() => 1); globalThis.structuredClone(1); const x = process.cwd();",
      "const { require: needed } = options; const config = { require: 1 };",
      "const a = [1, 2, 3].map((x) => x * 2);"
    ];
    for (const code of clean) expect(forbiddenUsages(FILE, code).map((v) => `${v.rule}:${v.specifier}`), code).toEqual([]);
  });

  it("selvtest: createRequire-aliaset (reviewerens p02/p10-form) er ikke lenger et hull: importen, kallet på createRequire og kallet på aliaset feller, og aliasets spesifikator klassifiseres", () => {
    const code = (target: string): string => `import { createRequire } from "node:module"; const r = createRequire(import.meta.url); r("${target}");`;
    const rules = rulesFor(code(jarvis("policy")));
    expect(rules).toEqual(expect.arrayContaining(["policy", "forbidden_global", "process_or_egress_builtin"]));
    // Et kall på aliaset med en beregnet spesifikator er computed_specifier (ingen statisk analyse ser målet).
    expect(rulesFor('import { createRequire } from "node:module"; const req = createRequire(import.meta.url); const m = req(name);')).toEqual(expect.arrayContaining(["computed_specifier", "forbidden_global"]));
    // createRequire via en namespace-import eller via process.getBuiltinModule er også brudd.
    expect(rulesFor('import * as mod from "node:module"; const r = mod.createRequire(import.meta.url); r("zod");')).toEqual(expect.arrayContaining(["process_or_egress_builtin"]));
    expect(rulesFor('const mod = process.getBuiltinModule("node:module"); const r = mod.createRequire(import.meta.url);')).toEqual(expect.arrayContaining(["forbidden_global"]));
    // Selv en navngitt ikke-tillatt pakke via aliaset blir sett: aliaset er en require-funksjon.
    expect(boundaryViolations(FILE, `const r = createRequire(url); r("${jarvis("governance")}");`).map((v) => v.rule)).toEqual(expect.arrayContaining(["package_not_allowed", "forbidden_global"]));
  });

  it("selvtest: det er parseren som avgjør, ikke tekstsøk: kommentarer, strenger og navn som ligner gir ingen treff", () => {
    for (const code of [
      '// import { x } from "@jarvis/policy";',
      '/* import "@jarvis/tool-gateway"; */',
      'const s = "@jarvis/policy";',
      "const t = `@jarvis/owner-controls`;",
      'const doc = "require(\\"openai\\")";',
      'log("import(\'stripe\')");',
      "const policy = { name: 'policy' };",
      "type X = { from: string }; const o = { import: 1, require: 2 };"
    ]) {
      expect(rulesFor(code), code).toEqual([]);
    }
    // ...men ligner-navnet @jarvis/policy-notes er en annen pakke (utenfor allow-listen), ikke @jarvis/policy.
    expect(rulesFor('import { x } from "@jarvis/policy-notes";')).toEqual(["package_not_allowed"]);
    expect(rulesFor('import { x } from "@jarvis/policy-notes";')).not.toContain("policy");
  });

  it("selvtest: en beregnet spesifikator kan ingen statisk analyse se, og er derfor selv et brudd i læringskode (lukket feil)", () => {
    // Eksempelkoden settes sammen ved kjøring, slik at selve testfilen ikke inneholder et dynamisk bygget pakkenavn som tekst (Empire-tripwiren B-L5 feller det).
    const withScope = (source: string): string => source.replace("<scope>", "@jarvis/");
    expect(rulesFor(withScope("const m = await import(`<scope>${name}`);"))).toContain("computed_specifier");
    expect(rulesFor("const m = await import(name);")).toContain("computed_specifier");
    expect(rulesFor(withScope('const m = require("<scope>" + name);'))).toContain("computed_specifier");
    expect(rulesFor("const m = require(name);")).toContain("computed_specifier");
    expect(rulesFor("const m = module.require(name);")).toContain("computed_specifier");
    expect(rulesFor("const load = (s) => import(s);")).toContain("computed_specifier");
  });

  it("selvtest: en absolutt sti, en lastbar adresse (file:, data:, https:) og en sti med omvendt skråstrek er egne brudd: importen kan peke hvor som helst, også utenfor repoet", () => {
    expect(rulesFor('import x from "/etc/hosts";')).toEqual(["absolute_path"]);
    expect(rulesFor('const x = require("/opt/lib/mod.js");')).toEqual(["absolute_path"]);
    for (const spec of ["file:///opt/lib/mod.js", "data:text/javascript,export default 1", "https://eksempel.invalid/mod.js", "http://eksempel.invalid/mod.js"]) expect(rulesFor(importOf(spec)), spec).toEqual(["url_specifier"]);
    expect(rulesFor('await import("data:text/javascript,export default 1");')).toEqual(["url_specifier"]);
    expect(rulesFor(importOf("..\\\\x.ts"))).toEqual(["invalid_path"]);
  });

  it("selvtest: trippel-skråstrek-direktiver (`/// <reference types|path>`) er importer: en forbudt pakke eller en sti ut av pakken feller, ambiente node-typer er lov", () => {
    expect(rulesFor(`/// <reference types="${jarvis("policy")}" />\nexport const a = 1;`)).toEqual(["policy"]);
    expect(rulesFor('/// <reference types="stripe" />')).toEqual(["vendor_sdk"]);
    expect(rulesFor('/// <reference path="../../policy/src/index.ts" />')).toEqual(["policy"]);
    expect(rulesFor('/// <reference path="../../situations/src/index.ts" />')).toEqual(["relative_cross_package"]);
    expect(rulesFor('/// <reference types="node" />')).toEqual([]);
    expect(rulesFor('/// <reference path="./sibling.d.ts" />')).toEqual([]);
  });

  it("selvtest: en eksplisitt tillatelse (fil, spesifikator, begrunnelse) er den ENE måten å slippe en import igjennom, og den er synlig", () => {
    const allow = [{ file: "modules/learning/src/probe.ts", specifier: "@jarvis/tool-gateway", reason: "begrunnelse (D-nnn) som en eier har godkjent" }];
    expect(boundaryViolations(FILE, 'import { x } from "@jarvis/tool-gateway";', allow)).toEqual([]);
    expect(boundaryViolations(FILE, 'import { x } from "@jarvis/policy";', allow).map((v) => v.rule)).toEqual(["policy"]);
    expect(boundaryViolations("modules/learning/src/other.ts", 'import { x } from "@jarvis/tool-gateway";', allow).map((v) => v.rule)).toEqual(["tool_gateway"]);
    expect(boundaryViolations(FILE, 'import { x } from "@jarvis/tool-gateway";', [{ ...allow[0] as object, reason: "" } as never]).map((v) => v.rule)).toEqual(["tool_gateway"]);
    // Også en pakke utenfor allow-listen kan slippes igjennom på samme måte (synlig, begrunnet, per fil).
    const modelGateway = [{ file: FILE, specifier: jarvis("model-gateway"), reason: "begrunnelse (D-nnn) som en eier har godkjent" }];
    expect(boundaryViolations(FILE, importOf(jarvis("model-gateway")), modelGateway)).toEqual([]);
    expect(boundaryViolations(FILE, importOf(jarvis("memory")), modelGateway).map((v) => v.rule)).toEqual(["package_not_allowed"]);
  });

  it("selvtest av importskanneren: navn, former, linjenummer, typekvalifikator, createRequire-alias og trippel-skråstrek-direktiver", () => {
    const refs = importRefs("x.ts", ['import a, { b as c, type D } from "m1";', 'import * as n from "m2";', 'import type { T } from "m3";', 'import "m4";', 'export { e } from "m5";', 'export * from "m6";', 'const x = await import("m7");', 'const y = require("m8");'].join("\n"));
    expect(refs.map((r) => [r.specifier, r.kind, r.line])).toEqual([["m1", "static", 1], ["m2", "static", 2], ["m3", "type", 3], ["m4", "side_effect", 4], ["m5", "export", 5], ["m6", "export", 6], ["m7", "dynamic", 7], ["m8", "require", 8]]);
    expect(refs[0]?.names).toEqual(["default", "b", "D"]);
    expect(refs[1]?.namespace).toBe(true);
    expect(refs[5]?.namespace).toBe(true);
    expect(refs[4]?.names).toEqual(["e"]);
    const typed = importRefs("t.ts", 'type A = import("p1").Foo.Bar; type B = import("p2");');
    expect(typed.map((r) => [r.specifier, r.names, r.namespace])).toEqual([["p1", ["Foo"], false], ["p2", [], true]]);
    const aliased = importRefs("a.ts", 'const r = createRequire(url);\nr("p3");\nconst s = ns.createRequire(url);\ns(name);');
    expect(aliased.map((r) => [r.specifier, r.kind, r.line])).toEqual([["p3", "require", 2], [null, "require", 4]]);
    const refsDirective = importRefs("d.ts", '/// <reference types="p4" />\n/// <reference path="./p5.d.ts" />\nexport const a = 1;');
    expect(refsDirective.map((r) => [r.specifier, r.kind, r.line])).toEqual([["p4", "reference", 1], ["./p5.d.ts", "reference", 2]]);
  });

  it("e2e i et temp-tre (reviewerens p07-form): vaktene biter for ALL kode under en ikke-planlagt ci.*-komponent i alle filtyper, og hopper over tester, bygg og avhengigheter; en planlagt skjerv har ingen kode å skanne", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ci0-k7b-"));
    const write = (rel: string, text: string): void => {
      mkdirSync(join(tmp, dirname(rel)), { recursive: true });
      writeFileSync(join(tmp, rel), text);
    };
    const policy = jarvis("policy");
    const scanned: Record<string, string> = {
      "a.ts": `import { x } from "${policy}";\n`,
      "b.mts": `import { x } from "${policy}";\n`,
      "c.cts": `const x = require("${policy}");\n`,
      "d.tsx": `import { x } from "${policy}";\n`,
      "e.js": `const x = require("${policy}");\n`,
      "f.mjs": `import { x } from "${policy}";\n`,
      "g.cjs": `const x = require("${policy}");\n`,
      "h.jsx": `import { x } from "${policy}";\n`,
      "deep/nested/i.ts": `export * from "${policy}";\n`,
      "net.ts": 'export const get = (u: string) => fetch(u);\n',
      "alias.ts": `import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);\nexport const p = r("${policy}");\n`,
      "ref.ts": `/// <reference types="${policy}" />\nexport const a = 1;\n`,
      "ok.ts": 'import { z } from "zod";\nimport { scanForSecrets } from "@jarvis/core";\nexport const s = z.string();\nexport const f = scanForSecrets;\n'
    };
    for (const [file, text] of Object.entries(scanned)) write(`modules/learning/src/${file}`, text);
    const skipped = ["x.ts.txt", "y.json", "dist/h.ts", "node_modules/i.ts", "foo.spec.ts", "__tests__/j.ts", "test/k.ts", "l.d.ts"];
    for (const file of skipped) write(`modules/learning/src/${file}`, `import { x } from "${policy}";\nfetch("x");\n`);
    write("modules/learning/test/k.ts", `import { x } from "${policy}";\n`);
    const expectedFiles = Object.keys(scanned).map((f) => `modules/learning/src/${f}`).sort();
    const sim = (state: ComponentShard["runtime_state"]): ComponentShard => shard("ci.sim", { runtime_state: state, code_paths: ["modules/learning"] });
    for (const state of ["built_unwired", "dormant", "active", "degraded", "frozen"] as const) {
      const files = ciCodeFiles(tmp, [sim(state)]);
      expect(files, state).toEqual(expectedFiles);
      const violations = files.flatMap((f) => boundaryViolations(f, readFileSync(join(tmp, f), "utf8")));
      const byFile = new Map<string, string[]>();
      for (const v of violations) byFile.set(v.file, [...(byFile.get(v.file) ?? []), v.rule]);
      expect([...byFile.keys()].sort(), state).toEqual(expectedFiles.filter((f) => !f.endsWith("/ok.ts")));
      for (const [file, rules] of byFile) {
        if (file.endsWith("/net.ts")) expect(rules, file).toEqual(["forbidden_global"]);
        else if (file.endsWith("/alias.ts")) expect(rules.sort(), file).toEqual(["forbidden_global", "policy", "process_or_egress_builtin"].sort());
        else expect(rules, file).toEqual(["policy"]);
      }
    }
    // En PLANLAGT skjerv har ingen kode å skanne, og skjemaet forbyr kodestier der (derfor er det ingen vakt å utelate).
    expect(ciCodeFiles(tmp, [planned("ci.sim", { code_paths: ["modules/learning"] })])).toEqual([]);
    expect(ComponentShardSchema.safeParse(planned("ci.sim")).success).toBe(true);
    const withCode = ComponentShardSchema.safeParse({ ...planned("ci.sim"), code_paths: ["modules/learning"] });
    expect(withCode.success).toBe(false);
    expect(withCode.success ? [] : withCode.error.issues.map((i) => i.path.join("."))).toContain("code_paths");
    // Skjerven kan ikke gjemme autoritetskode under en ci.*-komponent: en skjerv som tar modules/policy som kodesti gir brudd (importer inn i egen og andre autoritetsmoduler).
    const stolen = ciCodeFiles(ROOT, [shard("ci.sim", { code_paths: ["modules/policy"] })]);
    expect(stolen.length).toBeGreaterThan(5);
    expect(stolen.slice(0, 60).flatMap((f) => boundaryViolations(f, readRepo(f))).length).toBeGreaterThan(0);
  });
});

describe("K7c: ingen ci.*-tabell har kolonner for credential, secret, policy, autoritet, tak eller kill-switch", () => {
  it("selvtest: hver forbudt kolonnetype feller regelen med årsak", () => {
    const bad: Array<[string, string]> = [
      ["credential", "credential"], ["credentials_json", "credential"], ["vault_path", "vault"], ["keychain_id", "vault"], ["secret", "secret"], ["client_secret", "secret"], ["secret_ref", "secret"],
      ["password", "password"], ["passphrase", "password"], ["api_key", "api_key"], ["apikey", "api_key"], ["private_key", "private_key"], ["signing_key", "private_key"], ["encryption_key", "private_key"],
      ["token", "token_value"], ["access_token", "token_value"], ["refresh_token", "token_value"], ["bearer_token", "token_value"], ["session_token", "token_value"], ["token_secret", "secret"],
      ["policy", "policy_state"], ["policies", "policy_state"], ["policy_rules", "policy_state"], ["policy_json", "policy_state"], ["policy_override", "policy_state"],
      ["authority", "authority_state"], ["authority_level", "authority_state"], ["authority_grants", "authority_state"], ["permissions", "authority_state"], ["grants", "authority_state"], ["allowlist", "authority_state"], ["deny_list", "authority_state"],
      ["caps", "caps"], ["cap", "caps"], ["spend_caps", "caps"], ["tenant_cap", "caps"], ["authority_cap", "caps"], ["kill_switch", "kill_switch"], ["killswitch_state", "kill_switch"], ["tenant_kill_switch", "kill_switch"]
    ];
    for (const [column, reason] of bad) expect(columnProblem(column), column).toBe(reason);
  });

  it("selvtest: referanser og vanlige læringskolonner er lov (policy_version, tokens_used, budsjett-tak for læringskjøringer, ref til en autoritetsavgjørelse)", () => {
    for (const ok of ["policy_version", "policy_ref", "policy_id", "authority_decision_ref", "tokens_used", "token_count", "tokens_in", "cap_ingest_minutes", "budget_cap", "learning_cap_nok", "task_id", "tenant_id", "memory_space_id", "outcome_state", "evidence_ref", "ev_capability_id", "hindsight_boundary", "created_at"]) expect(columnProblem(ok), ok).toBeNull();
  });

  it("selvtest: tabellnavn utenfor ci_, og navn som røper en JX/EV/EX/MC-sannhetskilde eller et konkurrerende evneregister, feller regelen", () => {
    for (const bad of ["learning_x", "ci", "cix_y", "experiences", "CI_experiences", "ci_", "ci_commitments", "ci_commitment_state", "ci_reminders", "ci_impact", "ci_impacts", "ci_impact_ledger", "ci_knowledge_gap", "ci_knowledge_gaps", "ci_workspace", "ci_workspaces", "ci_crm_outcomes", "ci_calls", "ci_skill_registry", "ci_capability_registry", "ci_capabilities_registry", "ci_skills_register", "ci_active_skills_registry"]) {
      expect(ciTableNameProblem(bad), bad).not.toBeNull();
    }
    for (const ok of ["ci_experiences", "ci_outcome_evidence", "ci_missed_opportunities", "ci_session_deltas", "ci_human_knowledge", "ci_conflicts", "ci_skill_learning", "ci_skill_evidence", "ci_import_quarantine", "ci_dependencies", "ci_recalls", "ci_relational_models", "ci_learning_runs", "ci_learning_economics"]) expect(ciTableNameProblem(ok), ok).toBeNull();
  });

  it("repo-vakt: alle ci_-tabeller som finnes i migrasjonene har lovlige navn og kolonner (aktiv når CI1a legger til tabeller), og alle PLANLAGTE ci_-tabeller har lovlige navn", () => {
    const real = [...facts.tables.values()].filter((t) => t.name.startsWith("ci_"));
    for (const t of real) {
      expect(ciTableNameProblem(t.name), t.name).toBeNull();
      for (const c of t.columns) expect(columnProblem(c), `${t.name}.${c}`).toBeNull();
    }
    const planned_ = ciShards.flatMap((c) => c.state_store.planned_tables);
    // WP-EV11 (PCF-2-04): `ci_outcome_evidence` er ikke lenger planlagt her (utfallsevidens eies av `ev.outcome-ledger`, og CI-1 leser den via leseporten), så gulvet gikk bevisst fra 14 til 13.
    // WP-CI1a: erfaringsregisteret har bygd tre av dem (migrasjon 255): de står nå i `tables` og sjekkes i `real`-løkken over, så gulvet for PLANLAGTE gikk bevisst fra 13 til 10.
    expect(real.map((t) => t.name)).toEqual(expect.arrayContaining(["ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks"]));
    expect(planned_.length).toBeGreaterThanOrEqual(10);
    expect(planned_).not.toContain("ci_outcome_evidence");
    for (const t of planned_) expect(ciTableNameProblem(t), t).toBeNull();
  });
});

describe("K7d: ingen ci.*-komponent eier tabell, hendelse eller fil som tilhører JX/EV/EX/MC (skannerens *_multi_owner), og ingen ny prosess", () => {
  it("repo-vakt: skanningen av det virkelige repoet har ingen eierskapsfunn som gjelder en ci.*-komponent eller en ci_-tabell", () => {
    const rules = new Set(["table_multi_owner", "planned_table_multi_owner", "event_multi_owner", "file_multi_owner", "exclusive_name_violation", "reserved_prefix_violation", "runtime_table_conflict", "table_orphan", "migration_duplicate_create"]);
    const findings = scanProgramIndex({ manifest: data.manifest, components: data.components, repo: facts });
    const involved = findings.filter((f) => rules.has(f.rule) && (f.component_id?.startsWith("ci.") === true || /(?:^|[:.])ci_/.test(f.subject) || /(?:^|:)ci\./.test(f.subject)));
    expect(involved.map((f) => f.id)).toEqual([]);
    // Det eneste en ci.*-komponent sender ut er det HF6 selv eier.
    const out = ciShards.flatMap((c) => c.events_out.map((e) => e.type)).sort();
    expect(out).toEqual([...CI_PRODUCED_EVENTS].sort());
  });

  it("repo-vakt: hver ci.*-skjerv følger skjervreglene (risikotak, ingen compose-tjeneste, bare ci_-tabeller, bare egne hendelser, bare filer under config/learning, ev_capability_id-avhengighet)", () => {
    const users = new Set(ciShards.flatMap((s) => (evCapabilityFiles(ROOT, s).length > 0 || s.state_store.planned_tables.some((t) => EV_CAPABILITY_TABLES.includes(t)) ? [s.component_id] : [])));
    for (const s of ciShards) expect(shardProblems(s, users), s.component_id).toEqual([]);
    expect(ciShards.length).toBeGreaterThanOrEqual(8);
  });

  it("selvtest: en ci.*-komponent som tar en JX-eid tabell, en JX-eid hendelse eller en JX-eid fil gir *_multi_owner (skannerens egne funn)", () => {
    const jx = shard("jx.store", { code_paths: ["modules/jx"], state_store: { tables: ["t_jx"], files: ["config/jx/store.json"] }, events_out: [{ type: "CommitmentClosed", schema_version: "1.0.0", status: "active", idempotency: "per hendelse", contract_ref: "modules/jx/src/e.ts" }] });
    const ci = shard("ci.thief", { canonical_owner: { plan: "HF6" }, code_paths: ["modules/learning"], risk: { authority_domain: "learning" }, state_store: { tables: ["t_jx"], files: ["config/jx/store.json"] }, events_out: [{ type: "CommitmentClosed", schema_version: "1.0.0", status: "active", idempotency: "per hendelse", contract_ref: "modules/learning/src/e.ts" }] });
    const w = worldWith([jx, ci], [{ name: "t_jx", columns: ["tenant_id"] }]);
    w.repo.workspace_dirs.push("modules/jx", "modules/learning");
    expect(idsOf(w, "table_multi_owner")).toEqual(["table_multi_owner:t_jx"]);
    expect(idsOf(w, "event_multi_owner")).toEqual(["event_multi_owner:CommitmentClosed"]);
    expect(idsOf(w, "file_multi_owner")).toEqual(["file_multi_owner:state:config/jx/store.json"]);
    // Kontrollen: uten ci.thief er verdenen ren for disse reglene.
    const clean = worldWith([jx], [{ name: "t_jx", columns: ["tenant_id"] }]);
    clean.repo.workspace_dirs.push("modules/jx");
    expect(rulesOf(clean).filter((r) => /multi_owner/.test(r))).toEqual([]);
  });

  it("selvtest: et konkurrerende evneregister eller JX-sannhetskilde i en ci.*-skjerv (planlagt tabell) gir exclusive_name_violation, og en planlagt tabell begge navngir gir planned_table_multi_owner", () => {
    const base = (planned_tables: string[]): World => worldWith([planned("ci.probe", { canonical_owner: { plan: "HF6" }, state_store: { planned_tables } })]);
    expect(idsOf(base(["ci_skill_registry"]), "exclusive_name_violation")).toEqual(["exclusive_name_violation:single-capability-registry:ci_skill_registry"]);
    expect(idsOf(base(["capability_registry"]), "exclusive_name_violation")).toEqual(["exclusive_name_violation:single-capability-registry:capability_registry"]);
    expect(idsOf(base(["commitments_ci"]), "exclusive_name_violation")).toEqual(["exclusive_name_violation:jx-truth-stores:commitments_ci"]);
    expect(idsOf(base(["impact_scores", "workspace_index"]), "exclusive_name_violation").length).toBe(2);
    expect(idsOf(base(["ci_experiences"]), "exclusive_name_violation")).toEqual([]);
    const jxStore = planned("jx.store", { canonical_owner: { plan: "HF6" }, state_store: { planned_tables: ["knowledge_gaps"] } });
    const thief = planned("ci.thief", { canonical_owner: { plan: "HF6" }, state_store: { planned_tables: ["knowledge_gaps"] } });
    expect(idsOf(worldWith([jxStore, thief]), "planned_table_multi_owner")).toEqual(["planned_table_multi_owner:knowledge_gaps"]);
    // Tabellnavn utenfor det reserverte prefikset hos en ci.*-skjerv er ikke et skannerfunn; den regelen er ciTableNameProblem (testet over).
    expect(idsOf(base(["learning_x"]), "reserved_prefix_violation")).toEqual([]);
    expect(ciTableNameProblem("learning_x")).not.toBeNull();
  });

  it("selvtest: et ci_-prefiks hos en annen eier gir reserved_prefix_violation (læringstabellene tilhører læringskomponentene)", () => {
    const w = worldWith([planned("jx.probe", { canonical_owner: { plan: "HF5" }, state_store: { planned_tables: ["ci_sneak"] } })]);
    expect(idsOf(w, "reserved_prefix_violation")).toEqual(["reserved_prefix_violation:ci_sneak"]);
  });

  it("selvtest: skjervreglene feller hver forbudte skjerv (tjeneste, tabell utenfor ci_, fremmed hendelse, fil utenfor config/learning, for høyt tak)", () => {
    const none = new Set<string>();
    const ok = planned("ci.ok", { canonical_owner: { plan: "HF6" }, risk: { authority_domain: "learning", max_action_class: "none" }, state_store: { planned_tables: ["ci_x"] }, events_out: [{ type: "EvalRequested", schema_version: null, status: "planned", idempotency: null, contract_ref: null }] });
    expect(shardProblems(ok, none)).toEqual([]);
    const probe = (overrides: Parameters<typeof planned>[1]): string[] => shardProblems(planned("ci.bad", { canonical_owner: { plan: "HF6" }, ...overrides }), none);
    expect(probe({ state_store: { services: ["ny-prosess"] } })).toEqual(expect.arrayContaining([expect.stringMatching(/tjeneste|prosess/)]));
    expect(probe({ state_store: { planned_tables: ["learning_x"] } })).toEqual(expect.arrayContaining([expect.stringMatching(/learning_x/)]));
    expect(probe({ state_store: { planned_tables: ["ci_commitments"] } })).toEqual(expect.arrayContaining([expect.stringMatching(/ci_commitments/)]));
    expect(probe({ events_out: [{ type: "CommitmentClosed", schema_version: null, status: "planned", idempotency: null, contract_ref: null }] })).toEqual(expect.arrayContaining([expect.stringMatching(/CommitmentClosed/)]));
    expect(probe({ state_store: { files: ["config/program/manifest.json"] } })).toEqual(expect.arrayContaining([expect.stringMatching(/config\/program\/manifest\.json/)]));
    expect(probe({ risk: { max_action_class: "B" } })).toEqual(expect.arrayContaining([expect.stringMatching(/max_action_class/)]));
  });
});

describe("K7e: bruk av ev_capability_id krever avhengighet til ev.capability-registry (D-CI-19: ett evneregister)", () => {
  it("repo-vakt: tabellene planen lar bære ev_capability_id hører til en skjerv som avhenger av evneregisteret", () => {
    expect([...EV_CAPABILITY_TABLES]).toEqual(["ci_skill_evidence", "ci_skill_learning"]);
    for (const table of EV_CAPABILITY_TABLES) {
      const owner = ciShards.find((s) => [...s.state_store.tables, ...s.state_store.planned_tables].includes(table));
      expect(owner, table).toBeDefined();
      expect(owner?.dependencies.map((d) => d.component_id), `${owner?.component_id} bruker ev_capability_id (${table})`).toContain("ev.capability-registry");
    }
  });

  it("repo-vakt: hver ci.*-komponent som bruker ev_capability_id i kode (utenom kontraktfilene som bare NAVNGIR feltet de leser) eller i en ci_-tabell har avhengigheten", () => {
    for (const s of ciShards) {
      const usesInCode = evCapabilityFiles(ROOT, s);
      const usesInTables = [...s.state_store.tables].filter((t) => facts.tables.get(t)?.columns.includes("ev_capability_id") === true);
      if (usesInCode.length + usesInTables.length > 0) expect(s.dependencies.map((d) => d.component_id), `${s.component_id}: ${[...usesInCode, ...usesInTables].join(", ")}`).toContain("ev.capability-registry");
    }
    // ci.contracts NAVNGIR feltet (konsument-minimum for CapabilityStateChanged) men har ingen avhengighet til det PLANLAGTE registeret: kontraktfilene er unntatt, ellers ville en bygd komponent avhengig av en planlagt gitt et skannerfunn.
    const contracts = byId.get("ci.contracts");
    expect(contracts?.dependencies.map((d) => d.component_id)).not.toContain("ev.capability-registry");
    expect(evCapabilityFiles(ROOT, contracts as ComponentShard)).toEqual([]);
  });

  it("selvtest: kode utenfor kontraktfilene som nevner ev_capability_id (identifikator, egenskap, streng) fanges; kontraktfiler og kommentarer gjør det ikke; med avhengighet er skjerven ok", () => {
    const codeShard = (dep: boolean): ComponentShard => shard("ci.skills", { canonical_owner: { plan: "HF6" }, risk: { authority_domain: "learning" }, code_paths: ["modules/learning"], contract: { files: ["modules/learning/src/index.ts"], fingerprint: `sha256:${"1".repeat(64)}` }, dependencies: dep ? [{ component_id: "ev.capability-registry", min: "0.1.0", max: "0.x" }] : [] });
    const probe = (text: string, file = "modules/learning/src/skills.ts", withDep = false): string[] => {
      const s = codeShard(withDep);
      const files = evCapabilityFiles(ROOT, s, { listFiles: () => [file, "modules/learning/src/index.ts"], read: (f) => (f === file ? text : "export const x = 1;") });
      return shardProblems(s, new Set(files.length > 0 ? [s.component_id] : []));
    };
    for (const text of ["const id = row.ev_capability_id;", "const o = { ev_capability_id: 1 };", 'const k = "ev_capability_id";', "function ev_capability_id() {}", "type T = { ev_capability_id: string };", "const { ev_capability_id } = row;"]) {
      expect(probe(text).some((p) => /ev_capability_id/.test(p)), text).toBe(true);
      expect(probe(text, "modules/learning/src/skills.ts", true), `${text} (med avhengighet)`).toEqual([]);
    }
    for (const text of ["// ev_capability_id i en kommentar", "/* ev_capability_id */ export const a = 1;", "const x = evCapabilityId;", "const y = ev_capability;", "const z = 'ev_capability_ids';"]) expect(probe(text), text).toEqual([]);
    // En kontraktfil (i contract.files) er unntatt.
    const s = codeShard(false);
    expect(evCapabilityFiles(ROOT, s, { listFiles: () => ["modules/learning/src/index.ts"], read: () => "export type X = { ev_capability_id: string };" })).toEqual([]);
  });

  it("selvtest: en ci_-tabell med kolonnen ev_capability_id uten avhengighet feller skjervreglene", () => {
    const s = shard("ci.skills2", { canonical_owner: { plan: "HF6" }, risk: { authority_domain: "learning" }, code_paths: ["modules/learning2"], state_store: { tables: ["ci_skill_learning"] } });
    expect(shardProblems(s, new Set([s.component_id])).some((p) => /ev_capability_id/.test(p))).toBe(true);
    expect(shardProblems({ ...s, dependencies: [{ component_id: "ev.capability-registry", min: "0.1.0", max: "0.x" }] }, new Set([s.component_id])).some((p) => /ev_capability_id/.test(p))).toBe(false);
  });
});

describe("K7f: max_action_class for ci.* er none eller A (læringslaget utfører ingen handlinger)", () => {
  it("repo-vakt: alle ci.*-skjerver har none eller A, og authority_domain learning", () => {
    for (const s of ciShards) {
      expect(["none", "A"], s.component_id).toContain(s.risk.max_action_class);
      expect(s.risk.authority_domain, s.component_id).toBe("learning");
    }
  });

  it("selvtest: B, C og D feller regelen, none og A gjør det ikke; en annen autoritetsdomene feller også", () => {
    for (const cls of ["B", "C", "D"] as const) expect(shardProblems(planned("ci.x", { canonical_owner: { plan: "HF6" }, risk: { max_action_class: cls, authority_domain: "learning" } }), new Set()).some((p) => /max_action_class/.test(p)), cls).toBe(true);
    for (const cls of ["none", "A"] as const) expect(shardProblems(planned("ci.x", { canonical_owner: { plan: "HF6" }, risk: { max_action_class: cls, authority_domain: "learning" } }), new Set()), cls).toEqual([]);
    for (const domain of ["policy", "tools", "identity", "infra", "self_change", "finance"] as const) expect(shardProblems(planned("ci.x", { canonical_owner: { plan: "HF6" }, risk: { max_action_class: "none", authority_domain: domain } }), new Set()).some((p) => /authority_domain/.test(p)), domain).toBe(true);
  });

  it("selvtest: en ci.*-komponent som en annen plan eier (HF1-HF5) feller eierregelen; HF6 gjør det ikke", () => {
    const owned = (plan: PlanId): string[] => shardProblems(planned("ci.x", { canonical_owner: { plan }, risk: { max_action_class: "none", authority_domain: "learning" } }), new Set());
    const others = Array.from({ length: 5 }, (_, i) => `HF${i + 1}` as Exclude<PlanId, "HF6">);
    for (const plan of others) expect(owned(plan).some((p) => /eies av HF6/.test(p)), plan).toBe(true);
    expect(owned("HF6")).toEqual([]);
    expect(ciShards.every((s) => s.canonical_owner.plan === "HF6")).toBe(true);
  });
});

describe("hjelpere er ikke vakuøse og leser det virkelige repoet", () => {
  it("ciCodeFiles ser kontraktfilene, utelater tester, og en planlagt skjerv har ingen kode", () => {
    const files = ciCodeFiles(ROOT, data.components);
    for (const f of files) expect(f, f).not.toMatch(/(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\./);
    const synthetic = ciCodeFiles(ROOT, [{ ...(byId.get("ci.contracts") as ComponentShard), code_paths: ["packages/contracts/test"] }]);
    expect(synthetic).toEqual([]);
    const dir = ciCodeFiles(ROOT, [{ ...(byId.get("ci.contracts") as ComponentShard), code_paths: ["packages/contracts/src/program"] }]);
    expect(dir.length).toBeGreaterThan(10);
    expect(dir.every((f) => f.startsWith("packages/contracts/src/program/"))).toBe(true);
    expect(ciCodeFiles(ROOT, [byId.get("ci.practice") as ComponentShard])).toEqual([]);
    // WP-CI1a: erfaringsregisteret er bygd, så kodevaktene (K7b) gjelder nå hele modulen (uten tester).
    const learning = ciCodeFiles(ROOT, [byId.get("ci.experience-ledger") as ComponentShard]);
    expect(learning).toContain("modules/learning/src/index.ts");
    expect(learning.every((f) => f.startsWith("modules/learning/src/"))).toBe(true);
  });

  it("selvtestverdenene bruker det virkelige manifestet (ikke en kopi): ACTIVE-regelen og prefiksene er de samme", () => {
    const w = worldWith([]);
    expect(w.manifest.no_active_state).toEqual(data.manifest.no_active_state);
    expect(w.manifest.reserved_prefixes).toEqual(data.manifest.reserved_prefixes);
    expect(w.manifest.exclusive_names).toEqual(data.manifest.exclusive_names);
  });
});

describe("meta-vakt (L1): ingen CI0-testfil er skippet, utsatt eller betinget", () => {
  it("ingen wpci0-testfil har describe/it/test med skip, todo, only, fails, skipIf eller runIf (en skippet eierskapsvakt gir en grønn, tom kjøring); filene vokter hverandre", () => {
    expect(ciSkipFindings(ROOT)).toEqual([]);
  });
});
