import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PKG, ROOT, importsOf, rel, srcFiles, testFiles, walkFiles } from "./ast-helpers.ts";

/**
 * K10 (b, d): vakter som leser HELE repoet. (b) Ingen parallell ACL-/credential-/identitetsmodell i databasen (regresjonsvakt for senere pakker: ingen migrasjon her).
 * (d) Syklusvern: `modules/tool-gateway`, `modules/policy` og `modules/core` (og alt annet i pakkens avhengighetsslutning) importerer ALDRI `@jarvis/expertise`
 * (expertise -> self-modification -> tool-gateway ville gitt en syklus), og ingen har importert pakken ennaa (rent bibliotek, ingen runtime-kobling).
 */
const SQL_DIR = join(ROOT, "modules", "core", "src", "db", "migrations");

/** Tabellene planen (kap. 19) navngir for ekspertlaget. Enhver ANNEN `expert*`-tabell maa vurderes bevisst (legg til her med begrunnelse). */
const PLANNED_EXPERT_TABLES: ReadonlySet<string> = new Set(["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_jobs", "expert_job_costs", "expert_recall_events", "expert_usage_events"]);

/** Navn som signaliserer en parallell ACL-/credential-/identitets-/tenancy-modell. Delord (underscore-avgrenset). */
const PARALLEL_MODEL_WORD = /(?:^|_)(?:acl|acls|credential|credentials|secret|secrets|identity|identities|principal|principals|role|roles|member|members|membership|memberships|permission|permissions|grant|grants|policy|policies|session|sessions|token|tokens|apikey|apikeys|key|keys|vault|tenant|tenants|org|orgs|organization|organizations)(?:_|$)/;

function createdTables(): Array<{ file: string; table: string }> {
  const out: Array<{ file: string; table: string }> = [];
  for (const f of readdirSync(SQL_DIR).filter((n) => n.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(SQL_DIR, f), "utf8")
      .replace(/--[^\n]*/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of sql.matchAll(/\bCREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[a-z_]+"?\.)?"?([a-z_][a-z0-9_]*)"?/gi)) out.push({ file: f, table: m[1]!.toLowerCase() });
  }
  return out;
}

describe("K10(b): ingen nye ACL-/credential-/identitetstabeller (regresjonsvakt for senere pakker)", () => {
  const tables = createdTables();

  it("fant migrasjoner og tabeller aa sjekke (vakten er ikke tom)", () => {
    expect(tables.length).toBeGreaterThan(100);
    expect(tables.some((t) => t.table === "capabilities")).toBe(true);
  });

  it("alle `expert*`-tabeller er blant de planlagte, og ingen av dem ser ut som en ACL-/credential-/identitetsmodell", () => {
    const expertTables = tables.filter((t) => /^expert/.test(t.table));
    expect(expertTables.filter((t) => !PLANNED_EXPERT_TABLES.has(t.table)).map((t) => `${t.file}: ${t.table}`)).toEqual([]);
    expect(expertTables.filter((t) => PARALLEL_MODEL_WORD.test(t.table.replace(/^expert(?:s|ise)?_?/, ""))).map((t) => `${t.file}: ${t.table}`)).toEqual([]);
  });

  it("ingen tabell med et ekspert-/empire-/EX-navn er en parallell ACL-/credential-/identitetstabell", () => {
    const suspicious = tables.filter((t) => /(?:^|_)(?:expert|experts|expertise|empire)(?:_|$)/.test(t.table) && PARALLEL_MODEL_WORD.test(t.table.replace(/^(?:expert|experts|expertise|empire)_?/, "")));
    // `empire_sessions` er planlagt av MC-E2 (grant-register, ikke EX) og er ikke en EX-tabell; det er den eneste tillatte.
    expect(suspicious.map((t) => t.table).filter((t) => t !== "empire_sessions")).toEqual([]);
  });

  it("moenstrene treffer det de skal (positiv kontroll) og ikke planlagte tabeller", () => {
    for (const name of ["acl", "expert_acl", "credentials", "role_assignments", "api_keys", "identity_links", "tenant_members", "session_tokens"]) {
      expect(PARALLEL_MODEL_WORD.test(name.replace(/^expert_?/, "")), name).toBe(true);
    }
    for (const name of ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_jobs", "expert_job_costs", "expert_recall_events", "expert_usage_events"]) {
      expect(PARALLEL_MODEL_WORD.test(name.replace(/^expert(?:s|ise)?_?/, "")), name).toBe(false);
    }
  });

  it("pakken har ingen migrasjon: ingen SQL-fil i pakkemappen, og ingen migrasjon skapes av pakken", () => {
    expect(walkFiles(PKG, /\.sql$/)).toEqual([]);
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

/** Alle filer under `<pakke>/src` som nevner `@jarvis/expertise` (forhaandsfilter paa tekst; bekreftes av AST). */
function importersOfExpertise(dir: string): string[] {
  const hits: string[] = [];
  for (const f of walkFiles(join(dir, "src"), /\.(ts|mts|mjs|js)$/)) {
    if (!readFileSync(f, "utf8").includes("@jarvis/expertise")) continue;
    if (importsOf(f).some((i) => i.specifier === "@jarvis/expertise" || i.specifier.startsWith("@jarvis/expertise/"))) hits.push(rel(f));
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

  it("ingen pakke i repoet importerer @jarvis/expertise ennaa (baseline = tom; senere EX-pakker utvider den BEVISST naar de kobler inn)", () => {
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

  it("ingen importerer pakken via sti til kildefilene heller (dybdeimport forbi barrelen)", () => {
    const deep: string[] = [];
    for (const info of packages.values()) {
      if (info.name === "@jarvis/expertise") continue;
      for (const f of walkFiles(join(info.dir, "src"), /\.(ts|mts|mjs|js)$/)) {
        if (!readFileSync(f, "utf8").includes("modules/expertise")) continue;
        if (importsOf(f).some((i) => /modules\/expertise/.test(i.specifier))) deep.push(rel(f));
      }
    }
    expect(deep).toEqual([]);
  });
});

describe("K10: kildehygiene (ingen usynlige eller tvetydige tegn i pakkens filer)", () => {
  // Tillatt utover ASCII: norske bokstaver og noen typografiske tegn i kommentarer. ALT annet (usynlige, retnings-, kontroll-, kombinerende og homoglyf-tegn) er forbudt i kilden:
  // spesialtegn i tester bygges fra kodepunkter. (Trojan Source / skjult tegn-vakt; et skjult tegn i en kommentar eller streng kan endre hva koden ser ut til aa gjoere.)
  const ALLOWED_NON_ASCII = new Set([..."æøåÆØÅéÉ«»–—’‘“”…×→←≤≥≠·•§°"]);

  it("ingen kontrolltegn (utenom linjeskift/tab) og ingen uvanlige ikke-ASCII-tegn i src/, test/ eller package.json", () => {
    const all = [...srcFiles(), ...testFiles(), join(PKG, "package.json"), join(PKG, "tsconfig.json")];
    expect(all.length).toBeGreaterThan(30);
    const bad: string[] = [];
    for (const f of all) {
      const text = readFileSync(f, "utf8");
      let line = 1;
      for (const ch of text) {
        const cp = ch.codePointAt(0)!;
        if (ch === "\n") line += 1;
        const control = (cp < 0x20 && ch !== "\n" && ch !== "\t") || cp === 0x7f;
        const odd = cp > 0x7f && !ALLOWED_NON_ASCII.has(ch);
        if (control || odd) bad.push(`${rel(f)}:${line} U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
