import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PKG, ROOT, rel, srcFiles, testFiles } from "./ast-helpers.ts";
import { CODE_FILE, PLANNED_EXPERT_TABLES, analyzeSql, analyzeTableName, listFiles, moduleRefs, read, sqlRelations, targetsExpertise } from "./guard-lib.ts";

/**
 * K10 (b, d): vakter som leser HELE repoet. (b) Ingen parallell ACL-/credential-/identitetsmodell i databasen: ALLE `*.sql`-filer i repoet (ikke bare kjernemigrasjonene) og alle tabellnavn med et
 * ekspert-/pakke-ord sammen med et acl/grant/credential/secret/role/permission-ord (regresjonsvakt for senere pakker: ingen migrasjon her). (d) Syklusvern: `modules/tool-gateway`, `modules/policy`
 * og `modules/core` (og alt annet i pakkens avhengighetsslutning) importerer ALDRI `@jarvis/expertise` - verken ved pakkenavn eller ved en relativ/absolutt sti som lander i pakken, ogsaa fra
 * `.cjs`/`.mjs`/`require` (expertise -> self-modification -> tool-gateway ville gitt en syklus), og ingen har importert pakken ennaa (rent bibliotek, ingen runtime-kobling).
 */
const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});
const tmpTree = (tree: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "ex0ac-guard-repo-"));
  tmpRoots.push(root);
  for (const [path, text] of Object.entries(tree)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
};

const sqlFilesUnder = (dir: string): string[] => listFiles(dir, /\.sql$/);

describe("K10(b): ingen nye ACL-/credential-/identitetstabeller (regresjonsvakt for senere pakker)", () => {
  const sqlFiles = sqlFilesUnder(ROOT);
  const relations = sqlFiles.flatMap((f) => sqlRelations(read(f)).map((table) => ({ file: rel(f), table })));

  it("fant ALLE SQL-filer i repoet (ikke bare kjernemigrasjonene) og tabeller aa sjekke (vakten er ikke tom)", () => {
    expect(sqlFiles.length).toBeGreaterThan(100);
    expect(relations.length).toBeGreaterThan(100);
    expect(relations.some((t) => t.table === "capabilities")).toBe(true);
    const dirs = new Set(sqlFiles.map((f) => rel(f).split("/").slice(0, -1).join("/")));
    expect(dirs.has("modules/core/src/db/migrations")).toBe(true);
    // SQL utenfor kjernemigrasjonene er med i utvalget (infra, ops): ellers kunne en ACL-tabell gjemme seg der.
    expect([...dirs].filter((d) => !d.startsWith("modules/core/src/db/migrations")).length).toBeGreaterThanOrEqual(2);
  });

  it("ingen tabell/visning i NOEN SQL-fil bryter reglene: kun planlagte expert*-tabeller, ingen ekspert-/pakke-tabell med ACL-/credential-ord, ingen parallell identitetsmodell", () => {
    const findings = sqlFiles.flatMap((f) => analyzeSql(read(f)).map((x) => `${rel(f)}: ${x}`));
    expect(findings).toEqual([]);
  });

  it("positiv kontroll for tabellvakten: HVER forbudt variant felles (expert_acl/-secrets/-credentials, ex_pack_grants, pack_acl_entries, credential_pool_expert, RENAME TO, view, dynamisk SQL, skjemaprefiks, anførselstegn), planlagte navn ikke", () => {
    const forbidden: Array<[string, string]> = [
      ["expert_acl", "CREATE TABLE expert_acl (id int);"],
      ["expert_secrets", "CREATE TABLE expert_secrets (id int);"],
      ["expert_credentials", "CREATE TABLE IF NOT EXISTS expert_credentials (id int);"],
      ["ex_pack_grants", "CREATE TABLE ex_pack_grants (id int);"],
      ["pack_acl_entries (uten expert-prefiks)", "CREATE TABLE pack_acl_entries (id int);"],
      ["credential_pool_expert", "CREATE TABLE credential_pool_expert (id int);"],
      ["expert_roles", "CREATE UNLOGGED TABLE expert_roles (id int);"],
      ["ukjent expert-tabell", "CREATE TABLE expert_widgets (id int);"],
      ["RENAME TO expert_grants", "CREATE TABLE zz_tmp (id int);\nALTER TABLE zz_tmp RENAME TO expert_grants;"],
      ["RENAME TO med IF EXISTS/ONLY", "ALTER TABLE IF EXISTS ONLY public.zz_tmp RENAME TO pack_permissions;"],
      ["visning", "CREATE OR REPLACE VIEW expert_grants_view AS SELECT 1;"],
      ["materialisert visning", "CREATE MATERIALIZED VIEW ex_pack_roles AS SELECT 1;"],
      ["dynamisk SQL", "DO $$ BEGIN EXECUTE 'CREATE TABLE expert_credentials (id int)'; END $$;"],
      ["skjemaprefiks og anførselstegn", 'CREATE TABLE public."expert_acl" (id int);'],
      ["store bokstaver", "CREATE TABLE EXPERT_ACL (id int);"],
      ["empire-tabell med identitetsmodell", "CREATE TABLE empire_credentials (id int);"]
    ];
    for (const [name, sql] of forbidden) expect(analyzeSql(sql), name).not.toEqual([]);
    const clean: Array<[string, string]> = [
      ["planlagte tabeller", [...PLANNED_EXPERT_TABLES].map((t) => `CREATE TABLE ${t} (id int);`).join("\n")],
      ["empire_sessions er det eneste tillatte (MC-E2)", "CREATE TABLE empire_sessions (id int);"],
      ["en vanlig tabell", "CREATE TABLE capabilities (id int);\nCREATE TABLE audit_events (id int);"],
      ["ex som del av et annet ord er ikke et ekspert-ord", "CREATE TABLE complex_roles (id int);"],
      ["pack uten ACL-ord", "CREATE TABLE pack_versions (id int);"],
      ["kommentar", "-- CREATE TABLE expert_acl (id int);\n/* CREATE TABLE expert_secrets (id int); */\nSELECT 1;"]
    ];
    for (const [name, sql] of clean) expect(analyzeSql(sql), name).toEqual([]);
    expect(analyzeTableName("experts")).toEqual([]);
    expect(analyzeTableName("expert_acl").length).toBeGreaterThan(0);
  });

  it("filutvalget er verifisert mot et syntetisk tre: nestede mapper, .sql under infra/ops og vilkaarlige undermapper tas med (og node_modules hoppes over)", () => {
    const root = tmpTree({ "a/b/c/deep.sql": "CREATE TABLE a (id int);", "infra/x.sql": "", "ops/y/z.sql": "", "node_modules/q/n.sql": "", "readme.md": "" });
    expect(sqlFilesUnder(root).map((f) => f.slice(root.length + 1))).toEqual(["a/b/c/deep.sql", "infra/x.sql", "ops/y/z.sql"]);
  });

  it("pakken har ingen migrasjon: ingen SQL-fil i pakkemappen, og ingen migrasjon skapes av pakken", () => {
    expect(sqlFilesUnder(PKG)).toEqual([]);
  });
});

interface PkgInfo {
  name: string;
  dir: string;
  deps: string[];
}

function workspacePackages(): Map<string, PkgInfo> {
  const out = new Map<string, PkgInfo>();
  for (const group of ["apps", "modules", "packages"]) {
    const base = join(ROOT, group);
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base)) {
      const file = join(base, d, "package.json");
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, "utf8")) as { name: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
      out.set(pkg.name, { name: pkg.name, dir: join(base, d), deps: [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})] });
    }
  }
  return out;
}

/**
 * Alle kodefiler i pakkemappen (src, test og skript; alle endelser `.ts/.mts/.cts/.js/.mjs/.cjs`; ikke node_modules/dist) som refererer pakken: bar `@jarvis/expertise`, eller en relativ/absolutt sti som
 * LANDER i `modules/expertise`. Forhaandsfilter paa tekst (case-insensitivt: en sti kan staa med annen skrivemaate paa et skiftefoelsomt filsystem); bekreftes av AST.
 */
function importersOfExpertise(dir: string): string[] {
  const hits: string[] = [];
  for (const f of listFiles(dir, CODE_FILE)) {
    const text = readFileSync(f, "utf8");
    if (!text.toLowerCase().includes("expertise")) continue;
    if (moduleRefs(text).some((r) => r.specifier !== null && targetsExpertise(f, r.specifier, PKG))) hits.push(rel(f));
  }
  return hits;
}

describe("K10(d): syklusvern og ingen runtime-kobling", () => {
  const packages = workspacePackages();
  const closure = ((): Set<string> => {
    const seen = new Set<string>();
    const queue = ["@jarvis/expertise"];
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      for (const dep of packages.get(name)?.deps ?? []) if (dep.startsWith("@jarvis/") && packages.has(dep)) queue.push(dep);
    }
    return seen;
  })();

  it("avhengighetsslutningen er som forventet (contracts + self-modification og alt de trekker inn), og inkluderer tool-gateway, policy og core", () => {
    expect(packages.has("@jarvis/expertise")).toBe(true);
    for (const name of ["@jarvis/contracts", "@jarvis/self-modification", "@jarvis/tool-gateway", "@jarvis/policy", "@jarvis/core"]) expect(closure.has(name), name).toBe(true);
  });

  it("INGEN pakke i slutningen (inkl. tool-gateway, policy, core) deklarerer eller importerer @jarvis/expertise (ingen syklus)", () => {
    const declares: string[] = [];
    const imports: string[] = [];
    for (const name of closure) {
      if (name === "@jarvis/expertise") continue;
      const info = packages.get(name);
      if (info === undefined) continue;
      if (info.deps.includes("@jarvis/expertise")) declares.push(name);
      imports.push(...importersOfExpertise(info.dir));
    }
    expect(declares).toEqual([]);
    expect(imports).toEqual([]);
    for (const name of ["@jarvis/tool-gateway", "@jarvis/policy", "@jarvis/core"]) expect(importersOfExpertise(packages.get(name)!.dir), name).toEqual([]);
  });

  it("ingen pakke i repoet importerer @jarvis/expertise ennaa - verken ved navn eller via en sti som lander i pakken (baseline = tom; senere EX-pakker utvider den BEVISST naar de kobler inn)", () => {
    const ALLOWED_IMPORTERS: readonly string[] = [];
    const ALLOWED_DECLARERS: readonly string[] = [];
    const importers: string[] = [];
    const declarers: string[] = [];
    for (const info of packages.values()) {
      if (info.name === "@jarvis/expertise") continue;
      importers.push(...importersOfExpertise(info.dir));
      if (info.deps.includes("@jarvis/expertise")) declarers.push(info.name);
    }
    expect(importers.sort()).toEqual([...ALLOWED_IMPORTERS]);
    expect(declarers.sort()).toEqual([...ALLOWED_DECLARERS]);
  });

  it("positiv kontroll for syklusvakten: bar import, relativ sti (opp til pakkeroten, til en enkeltfil, til index), absolutt sti, `.cjs`-require, dynamisk import, export-from og type-only treffer; urelaterte stier gjoer det ikke", () => {
    const importer = join(ROOT, "modules", "policy", "src", "x.ts");
    const hits: Array<[string, string]> = [
      ["bar", "@jarvis/expertise"],
      ["bar subpath", "@jarvis/expertise/src/router.ts"],
      ["relativ index", "../../expertise/src/index.ts"],
      ["relativ enkeltfil", "../../expertise/src/router.ts"],
      ["relativ pakkerot", "../../expertise"],
      ["relativ med omvei", "../../policy/../expertise/src/index.ts"],
      ["relativ med annen skrivemaate", "../../Expertise/src/index.ts"],
      ["absolutt sti", join(PKG, "src", "index.ts")]
    ];
    for (const [name, specifier] of hits) expect(targetsExpertise(importer, specifier, PKG), name).toBe(true);
    for (const specifier of ["../../expertise-other/src/index.ts", "./expertise.ts", "@jarvis/expertise-other", "../../core/src/index.ts", "zod", "node:fs", "/abs/elsewhere/mod.ts"]) expect(targetsExpertise(importer, specifier, PKG), specifier).toBe(false);
    // Hele kjeden fra kildetekst: refs -> treff, for ulike modulsyntakser (.cjs og .mjs bruker samme analyse).
    const sources: Array<[string, string]> = [
      ["cjs require", 'require("@jarvis/expertise");'],
      ["cjs require relativ", 'const x = require("../../expertise/src/index.ts");'],
      ["mjs import", 'import "../../expertise/src/index.ts";'],
      ["dynamisk import literal", 'export const x = () => import("../../expertise/src/index.ts");'],
      ["export from", 'export * from "@jarvis/expertise";'],
      ["type-only", 'import type { ExpertPack } from "@jarvis/expertise";']
    ];
    for (const [name, code] of sources) expect(moduleRefs(code).some((r) => r.specifier !== null && targetsExpertise(importer, r.specifier, PKG)), name).toBe(true);
    // Filutvalget: .cjs/.mjs under src/ tas med.
    const root = tmpTree({ "src/a.cjs": 'require("@jarvis/expertise");', "src/b.mjs": "", "src/sub/c.ts": "" });
    expect(listFiles(join(root, "src"), CODE_FILE).map((f) => f.slice(root.length + 1))).toEqual(["src/a.cjs", "src/b.mjs", "src/sub/c.ts"]);
  });

  it("ingen importerer pakken via sti til kildefilene heller (dybdeimport forbi barrelen): dekket av stiopploesningen over, ogsaa for relative stier", () => {
    const deep: string[] = [];
    for (const info of packages.values()) {
      if (info.name === "@jarvis/expertise") continue;
      for (const f of listFiles(info.dir, CODE_FILE)) {
        const text = readFileSync(f, "utf8");
        if (!text.toLowerCase().includes("expertise")) continue;
        if (moduleRefs(text).some((r) => r.specifier !== null && /expertise\/(?:src|test)\b/i.test(r.specifier))) deep.push(rel(f));
      }
    }
    expect(deep).toEqual([]);
  });
});

describe("K10: kildehygiene (ingen usynlige eller tvetydige tegn i pakkens filer)", () => {
  // Tillatt utover ASCII: norske bokstaver og noen typografiske tegn i kommentarer. ALT annet (usynlige, retnings-, kontroll-, kombinerende og homoglyf-tegn) er forbudt i kilden:
  // spesialtegn i tester bygges fra kodepunkter. (Trojan Source / skjult tegn-vakt; et skjult tegn i en kommentar eller streng kan endre hva koden ser ut til aa gjoere.)
  const ALLOWED_NON_ASCII = new Set([..."æøåÆØÅéÉ«»–—’‘“”…×→←≤≥≠·•§°"]);
  const badChars = (text: string, name: string): string[] => {
    const bad: string[] = [];
    let line = 1;
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (ch === "\n") line += 1;
      const control = (cp < 0x20 && ch !== "\n" && ch !== "\t") || cp === 0x7f;
      const odd = cp > 0x7f && !ALLOWED_NON_ASCII.has(ch);
      if (control || odd) bad.push(`${name}:${line} U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
    }
    return bad;
  };

  it("ingen kontrolltegn (utenom linjeskift/tab) og ingen uvanlige ikke-ASCII-tegn i src/, test/ eller package.json", () => {
    const all = [...srcFiles(), ...testFiles(), join(PKG, "package.json"), join(PKG, "tsconfig.json")];
    expect(all.length).toBeGreaterThan(30);
    const bad = all.flatMap((f) => badChars(readFileSync(f, "utf8"), rel(f)));
    expect(bad).toEqual([]);
  });

  it("positiv kontroll: usynlige, retnings-, kontroll- og homoglyf-tegn felles, norske bokstaver og vanlig tekst ikke", () => {
    const cp = String.fromCodePoint;
    for (const code of [0x200b, 0x200e, 0x202e, 0x2060, 0xfeff, 0x00ad, 0x0430, 0x0000, 0x001b, 0x007f, 0xe0041]) expect(badChars(`a${cp(code)}b`, "x"), `U+${code.toString(16)}`).toHaveLength(1);
    expect(badChars("blåbærsyltetøy og Ø: «sitat» – ok\n\ttab", "x")).toEqual([]);
  });
});
