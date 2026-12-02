import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PKG, exportedNames, identifiersOf, rel, srcFiles } from "./ast-helpers.ts";
import {
  ALLOWED_EXTERNAL,
  CODE_FILE,
  FORBIDDEN_JARVIS,
  TEST_DOUBLE_NAME,
  VENDOR_SDK,
  analyzeExportedNames,
  analyzeImports,
  analyzePackageLayout,
  analyzePurity,
  isRelativeSpecifier,
  listFiles,
  moduleRefs,
  read,
  stringLiteralsOfText as strings
} from "./guard-lib.ts";

/**
 * K10 (a, c, e): tripwires som tar pakken i aa bryte planens anti-dupliseringskonstitusjon (D-EX-01) eller prosjektets adapterregler. ECHTE importgraf-/AST-sjekker (aldri regex over rakilde),
 * saa en kommentar eller en streng gir aldri falsk treff og en import ikke kan skjules bak formatering. Hver vakt har en POSITIV KONTROLL (fiks-runde 1, A-M6/B-M7): filutvalget daekker kjente filer
 * (alle kildefilendelser, ikke en fast liste), og analysatoren felle en syntetisk forbudt variant (og lar en ren variant vaere i fred), saa en vakt aldri kan vaere stille tom.
 */
const files = srcFiles();
const sources = new Map(files.map((f) => [f, read(f)]));
const allRefs = files.flatMap((f) => moduleRefs(sources.get(f)!).map((r) => ({ ...r, file: f })));

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});
const tmpTree = (tree: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "ex0ac-guard-"));
  tmpRoots.push(root);
  for (const [path, text] of Object.entries(tree)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
};

const PARALLEL_OWNER = /swarm|eval-?lab|freshness-?monitor|monitor-?loop|research-?orchestrator|policy-?gateway|authority-?plane|tenan(?:cy|t)-?(?:service|store|resolver)|identity-?(?:service|provider)|credential-?(?:store|pool|vault)|acl-?(?:service|store|table)|scheduler|cron|daemon/i;

describe("K10: filutvalget (en vakt over feil filer er stille tom)", () => {
  it("alle kildefilendelser skannes: .ts/.mts/.cts/.js/.mjs/.cjs, men ikke deklarasjonsfiler eller andre filtyper (positiv kontroll mot et syntetisk tre)", () => {
    const root = tmpTree({ "src/a.ts": "", "src/b.mjs": "", "src/c.cjs": "", "src/d.mts": "", "src/e.js": "", "src/f.cts": "", "src/sub/deep/g.ts": "", "src/h.d.ts": "", "src/i.d.mts": "", "src/j.json": "", "src/k.txt": "", "node_modules/x/l.ts": "", "src/m.tsx": "" });
    const found = listFiles(join(root, "src"), CODE_FILE).map((f) => f.slice(root.length + 1));
    expect(found).toEqual(["src/a.ts", "src/b.mjs", "src/c.cjs", "src/d.mts", "src/e.js", "src/f.cts", "src/sub/deep/g.ts"]);
    expect(listFiles(root, CODE_FILE).some((f) => f.includes("node_modules"))).toBe(false);
  });

  it("de faktiske kildefilene: alle 22+ modulene (inkludert EX0c-filene) er med", () => {
    const names = files.map((f) => basename(f));
    expect(files.length).toBeGreaterThanOrEqual(22);
    for (const must of ["index.ts", "primitives.ts", "pack-schema.ts", "router.ts", "freshness.ts", "recall.ts", "cache-key.ts", "funding.ts", "dependency-contract.ts", "eval-gate.ts", "scope-rights-suite.ts", "injection-port.ts", "compile-gate.ts"]) expect(names, must).toContain(must);
    expect(allRefs.length).toBeGreaterThan(40);
  });

  it("pakkeoppsettet: kun package.json, tsconfig.json, src, test og node_modules i roten, og kun .ts i src/ (ingen kode utenfor src/, ingen skjult .mjs)", () => {
    expect(analyzePackageLayout(PKG)).toEqual([]);
    // Positiv kontroll: en syntetisk pakkerot med en fil utenfor src/ og en .mjs i src/ felles.
    const bad = tmpTree({ "package.json": "{}", "tsconfig.json": "{}", "src/a.ts": "", "src/b.mjs": "", "test/t.ts": "", "zz-mut.ts": "", "lib/x.js": "" });
    expect(analyzePackageLayout(bad).sort()).toEqual(["src inneholder en annen filtype enn .ts: src/b.mjs", "uventet oppfoering i pakkeroten: lib", "uventet oppfoering i pakkeroten: zz-mut.ts"]);
    const clean = tmpTree({ "package.json": "{}", "tsconfig.json": "{}", "src/a.ts": "", "src/sub/b.ts": "", "test/t.ts": "" });
    expect(analyzePackageLayout(clean)).toEqual([]);
  });
});

describe("K10(a): ingen leverandor-SDK og kun godkjente avhengigheter", () => {
  it("hver fil i src/ har ingen funn: ingen import utenfor den lukkede listen (zod, contracts, self-modification, node:crypto), ingen leverandor-SDK, ingen forbudt @jarvis-pakke, ingen dynamisk import()/require()", () => {
    // Med filsti: ogsaa en RELATIV import som lander utenfor pakkens kilde (`../../<annen modul>/...`, `../../../node_modules/...`) er et funn (A-D6/H06/H07).
    const findings = files.flatMap((f) => analyzeImports(sources.get(f)!, ALLOWED_EXTERNAL, { file: f, root: join(PKG, "src") }).map((x) => `${rel(f)}:${x}`));
    expect(findings).toEqual([]);
  });

  it("positiv kontroll: analysatoren felle HVER forbudt variant (leverandor-SDK, absolutt sti, dynamisk import med literal/variabel/mal-streng, require, .cjs-require, type-only, export *) og lar rene importer vaere", () => {
    const forbidden: Array<[string, string]> = [
      ["leverandor-SDK openai", 'import OpenAI from "openai";\nexport const x = OpenAI;'],
      ["leverandor-SDK type-only", 'import type { A } from "@anthropic-ai/sdk";\nexport type B = A;'],
      ["pg", 'import { Pool } from "pg";\nexport const x = Pool;'],
      ["node:fs", 'import { readFileSync } from "node:fs";\nexport const x = readFileSync;'],
      ["createHmac faar lov fra node:crypto, men en ukjent node-modul gjoer det ikke", 'import { exec } from "node:child_process";\nexport const x = exec;'],
      ["@jarvis/policy", 'import { x } from "@jarvis/policy";\nexport const y = x;'],
      ["@jarvis/policy type-only", 'import type { Foo } from "@jarvis/policy";\nexport type Y = Foo;'],
      ["@jarvis/policy export *", 'export * from "@jarvis/policy";'],
      ["@jarvis/tool-gateway", 'import "@jarvis/tool-gateway";'],
      ["ukjent @jarvis-pakke", 'import "@jarvis/some-new-package";'],
      ["absolutt sti", 'import { x } from "/abs/path/mod.ts";\nexport const y = x;'],
      ["dynamisk import literal", 'export const x = (): Promise<unknown> => import("@jarvis/policy");'],
      ["dynamisk import uttrykksetning", 'import("@jarvis/policy");\nexport const x = 1;'],
      ["dynamisk import variabel", "export const x = (name: string): Promise<unknown> => import(name);"],
      // bygges sammensatt ved kjøring: kildeteksten til DENNE filen skal ikke selv inneholde et dynamisk bygget @jarvis/-pakkenavn (empire-tripwiren B-L5 skanner all tekst utenfor modules/empire)
      ["dynamisk import mal-streng", ["export const x = async (): Promise<unknown> => import(`@jarvis", "/${'poli' + 'cy'}`);"].join("")],
      ["require literal", 'declare const require: (n: string) => unknown;\nexport const x = require("fs");'],
      ["require variabel", "declare const require: (n: string) => unknown;\nexport const x = (n: string): unknown => require(n);"],
      ["import = require", 'import fs = require("fs");\nexport const x = fs;']
    ];
    for (const [name, code] of forbidden) expect(analyzeImports(code), name).not.toEqual([]);
    for (const clean of ['import { z } from "zod";\nexport const x = z;', 'import { createHash } from "node:crypto";\nexport const x = createHash;', 'import type { JsonValue } from "@jarvis/contracts";\nexport type X = JsonValue;', 'import { a } from "./a.ts";\nexport const x = a;', 'export * from "../up.ts";', '// import("x") i en kommentar\nconst s = "import(\'y\')";\nexport const x = s;']) {
      expect(analyzeImports(clean), clean).toEqual([]);
    }
  });

  it("relativ betyr ./ eller ../ (en absolutt sti er aldri relativ)", () => {
    expect(isRelativeSpecifier("./a.ts")).toBe(true);
    expect(isRelativeSpecifier("../a.ts")).toBe(true);
    for (const s of ["/abs/a.ts", ".hidden", "a.ts", "..", ".", "@jarvis/x", "node:fs"]) expect(isRelativeSpecifier(s), s).toBe(false);
  });

  it("leverandor-moenstrene og de forbudte pakkene treffer det de skal (positiv kontroll)", () => {
    for (const name of ["openai", "@anthropic-ai/sdk", "@google/genai", "pg", "@aws-sdk/client-s3", "ai", "stripe", "@supabase/supabase-js", "langchain/llms"]) expect(VENDOR_SDK.some((re) => re.test(name)), name).toBe(true);
    for (const name of ["zod", "@jarvis/contracts", "node:crypto", "./x.ts", "typescript"]) expect(VENDOR_SDK.some((re) => re.test(name)), name).toBe(false);
    expect(FORBIDDEN_JARVIS).toContain("@jarvis/policy");
    expect([...ALLOWED_EXTERNAL].sort()).toEqual(["@jarvis/contracts", "@jarvis/self-modification", "node:crypto", "zod"]);
  });

  it("alle eksterne avhengigheter koden bruker staar i `dependencies` (D-423), og `dependencies` har ingenting ekstra", async () => {
    const { readFileSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { dependencies: Record<string, string>; devDependencies?: Record<string, string>; scripts: Record<string, string> };
    const used = new Set(allRefs.map((i) => i.specifier).filter((s): s is string => s !== null && !isRelativeSpecifier(s) && !s.startsWith("node:")));
    expect([...used].sort()).toEqual(Object.keys(pkg.dependencies).sort());
    expect(Object.keys(pkg.scripts)).toEqual(["typecheck"]);
    expect(pkg.devDependencies).toBeUndefined();
  });
});

describe("K10(a/c): de to eneste utenforimportene er smale og navngitte", () => {
  it("@jarvis/self-modification importeres KUN fra injection-port.ts, og kun ingestRadarItem + sanitizeUntrustedText", () => {
    const sm = allRefs.filter((i) => i.specifier === "@jarvis/self-modification");
    expect(sm.map((i) => basename(i.file))).toEqual(["injection-port.ts"]);
    expect(sm[0]!.kind).toBe("import");
    expect([...sm[0]!.names].sort()).toEqual(["ingestRadarItem", "sanitizeUntrustedText"]);
  });

  it("node:crypto importeres kun for createHash (ingen tilfeldighet, ingen noekler) og kun fra canonical.ts og injection-port.ts", () => {
    const crypto = allRefs.filter((i) => i.specifier === "node:crypto");
    expect(crypto.map((i) => basename(i.file)).sort()).toEqual(["canonical.ts", "injection-port.ts"]);
    for (const i of crypto) expect(i.names, rel(i.file)).toEqual(["createHash"]);
  });

  it("@jarvis/contracts importeres kun for rene typer/skjema/hjelpere (canonicalStringify, JsonValue, CapabilityClass, DataSensitivitySchema)", () => {
    const contracts = allRefs.filter((i) => i.specifier === "@jarvis/contracts");
    expect(contracts.length).toBeGreaterThan(0);
    const names = new Set(contracts.flatMap((i) => i.names));
    expect([...names].sort()).toEqual(["CapabilityClass", "DataSensitivitySchema", "JsonValue", "canonicalStringify"]);
  });
});

describe("K10(c): pakken importerer ikke skrivende policy-/runtime-API", () => {
  it("ingen kodeidentifikator ser ut som en skrivende policy-/tilgangs-/audit-operasjon", () => {
    const WRITE_OP = /^(?:set|update|write|insert|delete|grant|revoke|approve|sign|issue|mint|rotate|persist|save|publish|execute|invoke|dispatch)(?:Policy|Policies|Grant|Grants|Capability|Capabilities|Tier|Constitution|Audit|Approval|Credential|Credentials|Secret|Secrets|Role|Roles|Acl|Token|Tokens|Tool|Tools|Memory|Budget)/;
    const hits: string[] = [];
    for (const f of files.filter((x) => x.endsWith(".ts"))) for (const id of identifiersOf(f)) if (WRITE_OP.test(id)) hits.push(`${rel(f)}: ${id}`);
    expect(hits).toEqual([]);
    // Positiv kontroll: moenstret treffer det det skal.
    for (const id of ["setPolicy", "grantTools", "writeAudit", "signApproval", "issueToken", "updateConstitution"]) expect(WRITE_OP.test(id), id).toBe(true);
    for (const id of ["evaluatePublication", "validateToolRequirements", "planRecall", "routeExperts", "assertFundingMatches"]) expect(WRITE_OP.test(id), id).toBe(false);
  });
});

describe("K10(e): ingen parallelle eiere (D-EX-01: EX legger kun til skjema, adaptere og policy)", () => {
  it("ingen filnavn eller eksportert navn ligner sverm, Eval Lab, freshness-monitor, orkestrator, Policy Gateway, tenancy-, identitets-, credential- eller ACL-tjeneste", () => {
    const names: string[] = [];
    for (const f of files.filter((x) => x.endsWith(".ts"))) {
      names.push(basename(f));
      for (const e of exportedNames(f)) names.push(`${basename(f)}#${e.name}`);
    }
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((n) => PARALLEL_OWNER.test(n))).toEqual([]);
    // Positiv kontroll.
    for (const n of ["swarm-runner.ts", "EvalLab", "FreshnessMonitor", "ResearchOrchestrator", "PolicyGateway", "tenancy-service", "CredentialStore", "AclService", "scheduler.ts", "cron.ts"]) expect(PARALLEL_OWNER.test(n), n).toBe(true);
    for (const n of ["freshness.ts", "evaluateFreshness", "router.ts", "recall.ts", "eval-gate.ts"]) expect(PARALLEL_OWNER.test(n), n).toBe(false);
  });

  it("D-396: ingen eksporterte testdobler (Fake*/Scripted*/InMemory*/Mock*/ProcessLocal*) i src/ - uansett om det er klasse, konstant eller funksjon", () => {
    const hits = files.flatMap((f) => analyzeExportedNames(sources.get(f)!).map((n) => `${basename(f)}#${n}`));
    expect(hits).toEqual([]);
    // Positiv kontroll: hver variant felles (klasse, konstant, funksjon, createX-fabrikk, ProcessLocal, store/smaa bokstaver), rene navn ikke.
    for (const code of [
      "export class InMemoryStore {}",
      "export const FakeCatalog = { lookup: () => null };",
      "export function createMockRouter(): number {\n  return 1;\n}",
      "export class ProcessLocalCache {}",
      "export const scriptedModel = 1;",
      "export const fakeClock = 1;",
      "export class ScriptedGateway {}",
      "export { a as MockThing };",
      "export default function buildFakeRegistry() {}",
      "export interface FakeShape { a: number }"
    ]) {
      expect(analyzeExportedNames(code), code).not.toEqual([]);
    }
    for (const clean of ["export const catalogFromEntries = 1;", "export class LayerViolationError {}", "export function routeExperts() {}", "const fakeButNotExported = 1;\nexport const x = fakeButNotExported;"]) expect(analyzeExportedNames(clean), clean).toEqual([]);
    expect(TEST_DOUBLE_NAME.test("InMemory")).toBe(true);
  });

  it("pakken er REN: ingen klokke, tilfeldighet, miljoe, nettverk, filsystem, timere, prosesser eller dynamisk kode - ogsaa via alias, destrukturering, element-tilgang og globalThis", () => {
    const findings = files.flatMap((f) => analyzePurity(sources.get(f)!).map((x) => `${rel(f)}:${x}`));
    expect(findings).toEqual([]);
  });

  it("positiv kontroll for renhetsvakten: HVER forbudt form felles, og lovlige former (new Date(x), Date.parse, instanceof Date, Math.floor, egenskaper med samme navn, kommentarer/strenger) felles ikke", () => {
    const forbidden: Array<[string, string]> = [
      ["Date.now", "export const x = (): number => Date.now();"],
      ['Date["now"]', 'export const x = (): number => Date["now"]();'],
      ["alias av Date", "const D = Date;\nexport const x = (): number => D.now();"],
      ["Date() som funksjon", "export const x = (): string => Date();"],
      ["new Date() uten argument", "export const x = (): Date => new Date();"],
      ["destrukturert Date", "const { now } = Date;\nexport const x = now;"],
      ["Math.random", "export const x = (): number => Math.random();"],
      ['Math["random"]', 'export const x = (): number => Math["random"]();'],
      ["alias av Math", "const M = Math;\nexport const x = M.random;"],
      ["destrukturert Math", "const { random } = Math;\nexport const x = random;"],
      ["process.env", "export const x = process.env;"],
      ['process["env"]', 'export const x = process["env"];'],
      ["destrukturert process", "const { env } = process;\nexport const x = env;"],
      ["process.argv", "export const x = process.argv;"],
      ["globalThis.fetch", "export const x = (): unknown => (globalThis as unknown as { fetch: (u: string) => unknown }).fetch('https://example.org');"],
      ["globalThis.setTimeout", "export const x = (): unknown => (globalThis as unknown as { setTimeout: (f: () => void, n: number) => unknown }).setTimeout(() => 1, 1);"],
      ["self.fetch", "export const x = (self as unknown as { fetch: unknown }).fetch;"],
      ["fetch()", "export const x = fetch('https://example.org');"],
      ["setTimeout", "export const x = setTimeout(() => 1, 1);"],
      ["setInterval", "export const x = setInterval(() => 1, 1);"],
      ["queueMicrotask", "export const x = queueMicrotask(() => 1);"],
      ["eval", "export const x = eval('1');"],
      ["new Function", "export const x = new Function('return 1');"],
      ["Function()", "export const x = Function('return 1');"],
      ["require", "declare const require: (n: string) => unknown;\nexport const x = require('fs');"],
      ["alias av require", "declare const require: (n: string) => unknown;\nconst r = require;\nexport const x = r('fs');"],
      ["dynamisk import literal", "export const x = import('@jarvis/policy');"],
      ["dynamisk import variabel", "export const x = (n: string) => import(n);"],
      ["dynamisk import mal-streng", ["export const x = async (n: string) => import(`@jarvis", "/${n}`);"].join("")],
      ["import.meta", "export const x = import.meta;"],
      ["console", "export const x = console.log(1);"],
      ["performance.now", "export const x = performance.now();"],
      ["global crypto", "export const x = crypto.randomUUID();"],
      ["XMLHttpRequest", "export const x = new XMLHttpRequest();"],
      ["WebSocket", "export const x = new WebSocket('wss://example.org');"],
      ["Worker", "export const x = new Worker('x.js');"],
      ["SharedArrayBuffer", "export const x = new SharedArrayBuffer(8);"],
      ["Atomics", "export const x = Atomics.load;"]
    ];
    for (const [name, code] of forbidden) expect(analyzePurity(code), name).not.toEqual([]);
    const clean: string[] = [
      "export const x = new Date(5);",
      "export const x = (ms: number): Date => new Date(ms);",
      "export const x = Date.parse('2026-01-01T00:00:00Z');",
      "export const x = Date.UTC(2026, 0, 1);",
      "export const x = (d: unknown): boolean => d instanceof Date;",
      "export const x = (d: Date): number => d.getTime();",
      "export const x = Math.floor(1.5) + Math.max(1, 2) + Math.min(3, 4);",
      "export const x = 'process globalThis fetch Date.now Math.random';",
      "// Date.now() og process.env i en kommentar\nexport const x = 1;",
      "export const o = { process: 1, fetch: 2, console: 3 };\nexport const y = o.process + o.fetch + o.console;",
      "export interface Shape { process: string; Date: number }"
    ];
    for (const code of clean) expect(analyzePurity(code), code).toEqual([]);
  });

  it("ingen feature-flagg eller miljoevariabler (pakken er et rent bibliotek uten runtime-kobling)", () => {
    const FLAG = /\bJARVIS_[A-Z0-9_]+\b|\bEV_EXPERT\w*\b/;
    const literals = files.flatMap((f) => strings(sources.get(f)!).map((s) => `${basename(f)}: ${s}`));
    expect(literals.filter((l) => FLAG.test(l))).toEqual([]);
    expect(FLAG.test("JARVIS_EXPERT_FLAG")).toBe(true);
    expect(FLAG.test("EV_EXPERT_X")).toBe(true);
    expect(strings('export const x = "JARVIS_EXPERT_FLAG"; // JARVIS_IN_COMMENT\nexport const y = `tmpl`;')).toEqual(["JARVIS_EXPERT_FLAG", "tmpl"]);
  });

  it("index.ts re-eksporterer hver kildefil (ingen skjult/doed modul), og ingen modul eksporterer to ganger det samme navnet", () => {
    const indexRefs = moduleRefs(sources.get(join(PKG, "src", "index.ts"))!).filter((i) => i.kind === "export").map((i) => i.specifier!.replace(/^\.\//, ""));
    const others = files.filter((f) => basename(f) !== "index.ts").map((f) => basename(f));
    expect([...new Set(indexRefs)].sort()).toEqual([...others].sort());
    const all = files.filter((f) => basename(f) !== "index.ts" && f.endsWith(".ts")).flatMap((f) => exportedNames(f).map((e) => e.name));
    const dup = all.filter((n, i) => all.indexOf(n) !== i);
    expect([...new Set(dup)]).toEqual([]);
  });
});
