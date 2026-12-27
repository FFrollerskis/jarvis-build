import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as barrel from "../src/index.ts";
import * as writer from "../src/writer.ts";
import { importsOf, isTestPath, ledgerEscapes, PKG, readFiles, rel, ROOT, walk, type EscapeKind } from "./support/ast.ts";

/**
 * WP-EV11 punkt 3: IMPORTGRAF-VAKT (AST). Skrive-flaten (`OutcomeRecorder`, oppbevaringsjobben) eksporteres ikke fra lese-flaten; bare LISTEDE kallere kan importere `@jarvis/outcome-ledger/writer`; `modules/{policy,tool-gateway}` importerer aldri
 * pakken; pakken importerer ingen leverandør-SDK og ikke `@jarvis/{growth,model-gateway,tool-gateway,policy}`; sletting av ledger-rader finnes kun i `retention.ts` og `modules/erasure/src/plan.ts`. En ny importør er en bevisst, synlig
 * endring i listene under (med begrunnelse i PR-en).
 */

/**
 * Den ENESTE produksjonsfilen utenfor pakken som får importere skrive-flaten (`@jarvis/outcome-ledger/writer`): koblingen, som bygger skriveren og oppbevaringsjobben. Første produsent (projektoren, `apps/api/src/outcome-ledger-projector.ts`) importerer
 * IKKE pakken: den får skriveren og leseren inn som porter (`OutcomeRecorderPort`, `OutcomeLedgerReader` fra kontrakten) og kan derfor ikke nå SQL-stien. `main.ts` importerer ALDRI pakken: den når den via koblingen. Listen er en LIKHET (ikke en delmengde): en fil som
 * slutter å importere, eller en ny som begynner, er en synlig endring her.
 */
const ALLOWED_WRITER_IMPORTERS: readonly string[] = ["apps/api/src/outcome-ledger-wiring.ts"];
/** Den ENESTE produksjonsfilen utenfor pakken som får importere lese-flaten (`@jarvis/outcome-ledger`). Likhet, ikke delmengde. */
const ALLOWED_READER_IMPORTERS: readonly string[] = ["apps/api/src/outcome-ledger-wiring.ts"];
/** Aldri, uansett liste og også i test: disse delene kan ikke avhenge av lageret (syklus, beslutningsvei eller eierskap til kilden). */
const NEVER_IMPORT_ROOTS = ["modules/policy", "modules/tool-gateway", "modules/core", "modules/erasure", "modules/growth", "modules/model-gateway", "packages/contracts"];

const PACKAGE_NAME = "@jarvis/outcome-ledger";
const isPackageSpecifier = (s: string): boolean => s === PACKAGE_NAME || s.startsWith(`${PACKAGE_NAME}/`);
/** En relativ sti som peker inn i pakkens kildekode (`../../outcome-ledger/src/...`). */
const isInternalPath = (s: string): boolean => /(^|\/)outcome-ledger\/src\//.test(s) || /(^|\/)outcome-ledger$/.test(s);

const SCOPE = ["apps", "modules", "packages", "ops", "infra"] as const;
const everything = readFiles(SCOPE).filter((f) => !f.path.startsWith("modules/outcome-ledger/"));
const production = everything.filter((f) => !isTestPath(f.path));
const outside = everything.filter((f) => f.text.includes("outcome-ledger") || f.text.includes("outcome_ledger"));

interface Hit {
  readonly file: string;
  readonly specifier: string;
  readonly typeOnly: boolean;
}

const hits: Hit[] = [];
for (const f of outside) {
  for (const ref of importsOf(f.text, f.path)) {
    if (ref.specifier !== null && (isPackageSpecifier(ref.specifier) || isInternalPath(ref.specifier))) hits.push({ file: f.path, specifier: ref.specifier, typeOnly: ref.typeOnly });
  }
}
const importersOf = (pred: (h: Hit) => boolean, filter: (path: string) => boolean = () => true): string[] => [...new Set(hits.filter((h) => pred(h) && filter(h.file)).map((h) => h.file))].sort();
const isWriterSpecifier = (s: string): boolean => s.startsWith(`${PACKAGE_NAME}/writer`) || /\/src\/(writer|recorder|retention|store)(\.ts)?$/.test(s);

describe("pakkens inngangspunkter", () => {
  it("er nøyaktig `.` (lese-flaten) og `./writer` (skrive-flaten)", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports).toEqual({ ".": "./src/index.ts", "./writer": "./src/writer.ts" });
  });

  it("lese-flaten (`src/index.ts`) re-eksporterer kun de lese-trygge filene, aldri recorder/store/retention/writer", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "index.ts"), "utf8"), "index.ts");
    expect(refs.map((r) => r.specifier).sort()).toEqual(["./causality.ts", "./errors.ts", "./experience.ts", "./export.ts", "./privacy.ts", "./reader.ts", "./retention-config.ts"]);
    for (const r of refs) expect(r.kind).toBe("export");
  });

  it("lese-flaten eksporterer ingen skrive-symboler (kjøretidsnavn)", () => {
    const names = Object.keys(barrel);
    for (const forbidden of ["OutcomeRecorder", "runOutcomeRetention", "insertExperiment", "insertDecision", "insertAction", "insertObservation", "updateExperimentStatus", "inScope", "canonicalJson", "sha256Hex"]) expect(names).not.toContain(forbidden);
    for (const name of names) expect(name, name).not.toMatch(/Recorder|^insert|^update|^delete|^runOutcomeRetention|^inScope/i);
  });

  it("skrive-flaten eksporterer kun skriveren og oppbevaringsjobben", () => {
    expect(Object.keys(writer).sort()).toEqual(["OutcomeRecorder", "runOutcomeRetention"]);
  });

  it("internt: store.ts importeres kun av export, reader, recorder og retention; recorder og retention kun av writer.ts", () => {
    const importers = (target: string): string[] => {
      const out: string[] = [];
      for (const file of walk(join(PKG, "src"))) {
        if (importsOf(readFileSync(file, "utf8"), file).some((r) => r.specifier === target)) out.push(rel(file).replace("modules/outcome-ledger/src/", ""));
      }
      return out.sort();
    };
    expect(importers("./store.ts")).toEqual(["export.ts", "reader.ts", "recorder.ts", "retention.ts"]);
    expect(importers("./recorder.ts")).toEqual(["writer.ts"]);
    expect(importers("./retention.ts")).toEqual(["writer.ts"]);
    expect(importers("./writer.ts")).toEqual([]);
  });

  it("lese-implementasjonene (reader, export) kaller ingen skrivefunksjon i SQL-laget", () => {
    for (const file of ["reader.ts", "export.ts"]) {
      const text = readFileSync(join(PKG, "src", file), "utf8");
      expect(text, file).not.toMatch(/store\.(insert|update)/);
      expect(text, file).not.toMatch(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\b[^"'`]*outcome_ledger/i);
    }
  });
});

describe("kilden er bundet ved konstruksjonen (F-A5)", () => {
  it("den eneste produksjonskonstruksjonen av skriveren er koblingen, og den binder skriveren til vekst-projektorens kilde; eierens inngang er ikke konstruert noe sted i produksjon", () => {
    const constructions = production.filter((f) => /\bnew\s+OutcomeRecorder\s*\(/.test(f.text)).map((f) => f.path);
    expect(constructions).toEqual(["apps/api/src/outcome-ledger-wiring.ts"]);
    const wiring = production.find((f) => f.path === "apps/api/src/outcome-ledger-wiring.ts")?.text ?? "";
    expect(wiring).toContain("new OutcomeRecorder(pool, { source: PROJECTOR_SOURCE })");
    const projector = production.find((f) => f.path === "apps/api/src/outcome-ledger-projector.ts")?.text ?? "";
    expect(projector).toContain('export const PROJECTOR_SOURCE = "growth_experiment_projector";');
    expect(production.filter((f) => /\bnew\s+OutcomeRecorder\s*\([^)]*owner_confirmed_entry/.test(f.text)).map((f) => f.path)).toEqual([]);
  });
});

describe("pakkens egne avhengigheter", () => {
  const sourceFiles = walk(join(PKG, "src"));
  const ALLOWED_EXTERNAL = new Set(["@jarvis/contracts", "@jarvis/core", "pg", "zod", "node:crypto"]);

  it("kildekoden importerer kun kontrakter, core, pg, zod og node:crypto (ingen leverandør-SDK, ingen annen modul)", () => {
    expect(sourceFiles.length).toBeGreaterThan(10);
    const unexpected: string[] = [];
    for (const file of sourceFiles) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) {
        const spec = ref.specifier;
        if (spec === null) unexpected.push(`${rel(file)}: beregnet ${ref.kind}`);
        else if (spec.startsWith(".")) {
          if (!/^\.\/[a-z-]+\.ts$/.test(spec)) unexpected.push(`${rel(file)}: ${spec}`);
        } else if (!ALLOWED_EXTERNAL.has(spec)) unexpected.push(`${rel(file)}: ${spec}`);
      }
    }
    expect(unexpected).toEqual([]);
  });

  it("importerer aldri growth, model-gateway, tool-gateway eller policy (heller ikke som type)", () => {
    for (const file of [...sourceFiles, ...walk(join(PKG, "test"))]) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) {
        expect(ref.specifier ?? "", rel(file)).not.toMatch(/@jarvis\/(growth|model-gateway|tool-gateway|policy)\b|\/modules\/(growth|model-gateway|tool-gateway|policy)\b/);
      }
    }
  });

  it("package.json deklarerer kun kontrakter, core, pg og zod som avhengigheter", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    expect(Object.keys(pkg["dependencies"] ?? {}).sort()).toEqual(["@jarvis/contracts", "@jarvis/core", "pg", "zod"]);
    expect(Object.keys(pkg["devDependencies"] ?? {}).sort()).toEqual(["@types/pg", "embedded-postgres"]);
    expect(pkg["peerDependencies"]).toBeUndefined();
    expect(pkg["optionalDependencies"]).toBeUndefined();
  });

  it("ingen beregnet (ikke-bokstavelig) dynamisk import eller require i pakkens kildekode", () => {
    for (const file of sourceFiles) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) expect(ref.specifier, `${rel(file)} ${ref.kind}`).not.toBeNull();
      expect(ledgerEscapes(readFileSync(file, "utf8"), file).filter((e) => e.kind !== "spelling_table" && e.kind !== "spelling_package"), rel(file)).toEqual([]);
    }
  });
});

describe("hvem importerer lageret", () => {
  it("NØYAKTIG de listede produksjonsfilene importerer skrive-flaten (`/writer`, recorder, retention, store): ingen flere, og ingen av dem har sluttet", () => {
    const writerImporters = importersOf((h) => isWriterSpecifier(h.specifier), (p) => !isTestPath(p));
    expect(writerImporters).toEqual([...ALLOWED_WRITER_IMPORTERS].sort());
  });

  it("NØYAKTIG de listede produksjonsfilene importerer lese-flaten (`@jarvis/outcome-ledger`): ingen flere, og ingen av dem har sluttet", () => {
    const readerImporters = importersOf((h) => !isWriterSpecifier(h.specifier), (p) => !isTestPath(p));
    expect(readerImporters).toEqual([...ALLOWED_READER_IMPORTERS].sort());
  });

  it("projektoren (første produsent) importerer ikke pakken i det hele tatt: skriveren og leseren kommer inn som porter, så den kan aldri nå SQL-stien", () => {
    const projector = readFiles(["apps"], /^outcome-ledger-projector\.ts$/);
    expect(projector.map((f) => f.path)).toEqual(["apps/api/src/outcome-ledger-projector.ts"]);
    for (const ref of importsOf(projector[0]?.text ?? "", "apps/api/src/outcome-ledger-projector.ts")) expect(ref.specifier ?? "", ref.kind).not.toMatch(/outcome-ledger/);
    expect(hits.filter((h) => h.file === "apps/api/src/outcome-ledger-projector.ts")).toEqual([]);
  });

  it("kun apps/api bruker pakken i produksjonskode (ingen annen modul, pakke eller app, og `main.ts` aldri direkte)", () => {
    const productionImporters = importersOf(() => true, (p) => !isTestPath(p));
    for (const file of productionImporters) expect(file.startsWith("apps/api/src/"), file).toBe(true);
    expect(productionImporters).not.toContain("apps/api/src/main.ts");
    expect(productionImporters).not.toContain("apps/api/src/server.ts");
  });

  it("policy, tool-gateway, core, erasure, growth, model-gateway og contracts importerer ALDRI pakken (verken i src eller test)", () => {
    for (const root of NEVER_IMPORT_ROOTS) expect(hits.filter((h) => h.file.startsWith(`${root}/`)), root).toEqual([]);
  });

  it("ingen annen pakke deklarerer pakken som avhengighet (package.json), bortsett fra apps/api", () => {
    const manifests = readFiles(["apps", "modules", "packages", "ops"], /^package\.json$/).filter((f) => !f.path.startsWith("modules/outcome-ledger/"));
    expect(manifests.length).toBeGreaterThan(10);
    const declaring: string[] = [];
    for (const m of manifests) {
      const json = JSON.parse(m.text) as Record<string, Record<string, string> | undefined>;
      for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) if (Object.keys(json[section] ?? {}).includes(PACKAGE_NAME)) declaring.push(`${m.path}:${section}`);
    }
    for (const d of declaring) expect(d.startsWith("apps/api/package.json:"), d).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------- skjulte veier inn og SQL-stien

/**
 * Filene utenfor pakken som får ha ledger-tabellenes eller revisjonenes NAVN som strengliteral, fil -> begrunnelse. Hver oppføring er en bevisst, synlig endring: en fil som kommer til tabellene rått går utenom modulen (og dens RLS-kontekst,
 * hemmelighetsskanning og revisjon). Ingen av testfilene under skriver eller leser tabellene utenom det de beviser.
 */
const TABLE_NAME_MENTIONS: Readonly<Record<string, string>> = {
  "packages/contracts/src/outcome-ledger.ts": "kontraktens ordforråd: eksportens `kind` og revisjonstypene bærer navnet (kontrakten eier navnene, ingen SQL)",
  "packages/contracts/test/outcome-ledger.test.ts": "kontraktstestene låser ordforrådet (eksportens kind) og avviser ukjente felt",
  "modules/erasure/src/plan.ts": "sletteplanen (Q-20) navngir de fire tabellene: sletting av rom, tenant og person er den ENESTE andre sletteveien (egen sti, barn før foreldre), og erasure kan aldri importere pakken",
  "modules/erasure/test/wpev11-outcome-ledger-erasure-db.test.ts": "erasure-testen seeder og teller radene med egne SQL-hjelpere mot tabellene (erasure kan aldri importere pakken, så testen kan ikke låne pakkens testhjelpere)",
  "modules/erasure/test/wpsecfix24-unlisted-rooms-db.test.ts": "testen for sletting på tvers av rom teller radene i slettingens tabeller med egne SQL-oppslag (erasure kan aldri importere pakken)",
  "apps/api/test/support/wpev11-db.ts": "DB-testenes felles hjelpere teller og leser lagerets rader med rå SQL via superbrukeren (omgår RLS med vilje): lageret kan ikke selv bevise at noe IKKE ble skrevet, og tenant-isolasjonen må observeres utenfra"
};
/** Produksjonskode (`src`) der beregnet dynamisk lasting (`import(x)`, `require(x)`, `createRequire`) aldri er tillatt, fil -> begrunnelse. TOM. */
const DYNAMIC_LOAD_EXCEPTIONS: Readonly<Record<string, string>> = {};
const inProductionScope = (path: string): boolean => /^apps\/[^/]+\/src\//.test(path) || NEVER_IMPORT_ROOTS.some((root) => path.startsWith(`${root}/src/`));

const importerFiles = new Set([...ALLOWED_WRITER_IMPORTERS, ...ALLOWED_READER_IMPORTERS]);
const escapesIn = (kinds: readonly EscapeKind[], files: ReadonlyArray<{ path: string; text: string }>, prefilter: RegExp): string[] => {
  const out: string[] = [];
  for (const f of files) {
    if (!prefilter.test(f.text)) continue;
    for (const e of ledgerEscapes(f.text, f.path)) if (kinds.includes(e.kind)) out.push(`${f.path}:${e.line}:${e.kind}`);
  }
  return out;
};

describe("skjulte veier inn: strengliteraler med lagerets navn og beregnet lasting", () => {
  it("ingen produksjonsfil utenfor pakken har pakkenavnet (eller en del av det) som strengliteral, med unntak av de listede importørene", () => {
    const files = production.filter((f) => !importerFiles.has(f.path));
    expect(escapesIn(["spelling_package"], files, /outcome/)).toEqual([]);
  }, 60_000);

  it("ingen testfil under de aldri-importerende delene har pakkenavnet som strengliteral", () => {
    const files = everything.filter((f) => NEVER_IMPORT_ROOTS.some((root) => f.path.startsWith(`${root}/`)));
    expect(files.length).toBeGreaterThan(100);
    expect(escapesIn(["spelling_package"], files, /outcome/)).toEqual([]);
  }, 60_000);

  it("ingen fil utenfor pakken har tabell- eller revisjonsnavnene (`outcome_ledger`) som strengliteral, med unntak av de listede", () => {
    const files = everything.filter((f) => TABLE_NAME_MENTIONS[f.path] === undefined);
    expect(escapesIn(["spelling_table"], files, /outcome_ledger/)).toEqual([]);
  }, 60_000);

  it("skanningen er ikke vakuøs, og unntakslisten råtner ikke: uten unntak finner den NØYAKTIG de listede filene (og ingen andre), hver med en begrunnelse", () => {
    const found = escapesIn(["spelling_table"], everything, /outcome_ledger/);
    expect([...new Set(found.map((h) => h.split(":")[0]))].sort()).toEqual(Object.keys(TABLE_NAME_MENTIONS).sort());
    for (const [path, reason] of Object.entries(TABLE_NAME_MENTIONS)) expect(reason.length, path).toBeGreaterThan(20);
    for (const path of Object.keys(DYNAMIC_LOAD_EXCEPTIONS)) expect(everything.some((f) => f.path === path), path).toBe(true);
  }, 60_000);

  it("ingen produksjonskode i appene og i delene som aldri kan avhenge av lageret laster noe beregnet (`import(x)`, `require(x)`, `createRequire`), med unntak av de listede", () => {
    const files = everything.filter((f) => inProductionScope(f.path) && !isTestPath(f.path) && DYNAMIC_LOAD_EXCEPTIONS[f.path] === undefined);
    expect(files.length).toBeGreaterThan(150);
    expect(files.some((f) => f.path.startsWith("apps/api/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("modules/core/src/"))).toBe(true);
    expect(escapesIn(["non_literal_import", "non_literal_require", "create_require"], files, /import\s*\(|require|createRequire/)).toEqual([]);
  }, 60_000);
});

/**
 * SQL-STIEN: INSERT og UPDATE mot ledger-tabellene finnes bare i `store.ts` (den ene skrivestien: hver rad hemmelighetsskannes først); DELETE bare i `retention.ts` og i slettingsplanen (`modules/erasure/src/plan.ts`); TRUNCATE aldri.
 * Skanningen leser rå tekst (SQL står i strenger og maler), og kommentarer teller med (en kommentar kan nevne en setning uten å kjøre den, men da skal den ikke se ut som SQL).
 */
describe("sletting og skriving av ledger-rader finnes kun der det er tillatt", () => {
  const sqlVerb = (verb: string): RegExp => new RegExp(`${verb}[^;"'\`]{0,40}\\boutcome_ledger_`, "i");
  const INSERT = sqlVerb("INSERT\\s+INTO\\s+(?:public\\.)?");
  const UPDATE = sqlVerb("UPDATE\\s+(?:ONLY\\s+)?(?:public\\.)?");
  const DELETE = sqlVerb("DELETE\\s+FROM\\s+(?:ONLY\\s+)?(?:public\\.)?");
  const TRUNCATE = sqlVerb("TRUNCATE\\s+(?:TABLE\\s+)?(?:ONLY\\s+)?(?:public\\.)?");
  const moduleSources = walk(join(PKG, "src")).map((file) => ({ path: rel(file), text: readFileSync(file, "utf8") }));
  const all = [...production, ...moduleSources];
  const filesWith = (re: RegExp): string[] => all.filter((f) => re.test(f.text)).map((f) => f.path).sort();

  it("INSERT bare i store.ts", () => {
    expect(filesWith(INSERT)).toEqual(["modules/outcome-ledger/src/store.ts"]);
  });

  it("UPDATE bare i store.ts (kun eksperimentets status)", () => {
    expect(filesWith(UPDATE)).toEqual(["modules/outcome-ledger/src/store.ts"]);
    const store = moduleSources.find((f) => f.path.endsWith("/store.ts"))?.text ?? "";
    expect(store.match(/UPDATE\s+outcome_ledger_/gi)).toHaveLength(1);
    expect(store).toMatch(/UPDATE outcome_ledger_experiments SET status = \$4 WHERE/);
  });

  it("DELETE bare i retention.ts og (listet) slettingsplanen", () => {
    const ALLOWED = ["modules/erasure/src/plan.ts", "modules/outcome-ledger/src/retention.ts"];
    for (const file of filesWith(DELETE)) expect(ALLOWED, file).toContain(file);
    expect(filesWith(DELETE)).toContain("modules/outcome-ledger/src/retention.ts");
  });

  it("TRUNCATE finnes ingen steder i produksjonskoden", () => {
    expect(filesWith(TRUNCATE)).toEqual([]);
  });

  it("detektorene er ikke vakuøse (de fanger setningene i alle former, også med public. og flere mellomrom)", () => {
    expect(INSERT.test("INSERT INTO outcome_ledger_actions (id)")).toBe(true);
    expect(INSERT.test("INSERT   INTO public.outcome_ledger_actions")).toBe(true);
    expect(UPDATE.test("UPDATE outcome_ledger_observations SET x = 1")).toBe(true);
    expect(UPDATE.test("UPDATE ONLY public.outcome_ledger_observations SET x = 1")).toBe(true);
    expect(DELETE.test("DELETE FROM outcome_ledger_decisions WHERE id = $1")).toBe(true);
    expect(DELETE.test("DELETE\n  FROM ONLY public.outcome_ledger_decisions")).toBe(true);
    expect(TRUNCATE.test("TRUNCATE TABLE outcome_ledger_decisions")).toBe(true);
    expect(TRUNCATE.test("TRUNCATE outcome_ledger_decisions")).toBe(true);
    expect(DELETE.test("DELETE FROM some_other_table WHERE x = 1")).toBe(false);
    expect(INSERT.test("SELECT * FROM outcome_ledger_actions")).toBe(false);
  });
});

/** Mutantfilene fra delta-reviewen: veier som vakten skal fange, hver for seg. */
const VARIANTS: ReadonlyArray<{ name: string; text: string; needs: readonly EscapeKind[] }> = [
  { name: "statisk import", text: 'import { PgOutcomeLedgerReader } from "@jarvis/outcome-ledger";\nexport const v1 = PgOutcomeLedgerReader;', needs: ["spelling_package"] },
  { name: "dynamisk import med bokstavelig spesifier", text: 'export async function v2(): Promise<unknown> {\n  return import("@jarvis/outcome-ledger/writer");\n}', needs: ["spelling_package"] },
  { name: "dynamisk import av en sammensatt spesifier (join)", text: 'export async function v3(): Promise<unknown> {\n  return import(["@jarvis", "outcome-ledger/writer"].join("/"));\n}', needs: ["spelling_package", "non_literal_import"] },
  {
    name: "dynamisk import av en variabel satt sammen av to deler",
    text: 'export async function v4(): Promise<unknown> {\n  const name = "@jarvis/outcome" + "-ledger/writer";\n  return import(name);\n}',
    needs: ["spelling_package", "non_literal_import"]
  },
  {
    name: "createRequire",
    text: 'import { createRequire } from "node:module";\n\nconst req = createRequire(import.meta.url);\nexport const v5 = req("@jarvis/outcome-ledger/writer") as unknown;',
    needs: ["spelling_package", "create_require"]
  },
  { name: "relativ sti inn i kildekoden", text: 'export * from "../../../modules/outcome-ledger/src/recorder.ts";', needs: ["spelling_package"] },
  { name: "re-eksport", text: 'export * from "@jarvis/outcome-ledger/writer";', needs: ["spelling_package"] }
];

/** Fiksturer der KUN ÉN vei er til stede (ingen annen vakt kan felle dem): hver detektor må stå på egne ben. */
const SINGLES: ReadonlyArray<{ name: string; text: string; kinds: readonly EscapeKind[] }> = [
  { name: "bare beregnet import (delene ligner ikke pakken)", text: 'const part = ["@jarvis", "outc" + "ome-led" + "ger/writer"].join("/");\nexport const f = () => import(part);', kinds: ["non_literal_import"] },
  { name: "bare beregnet require", text: 'declare const require: (name: string) => unknown;\nconst name = "a" + "b";\nexport const r = require(name);', kinds: ["non_literal_require"] },
  { name: "bare createRequire (importert og kalt, ingen bokstavelig pakke)", text: 'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const z = load(String(Date.now()));', kinds: ["create_require", "create_require"] },
  { name: "createRequire som medlem (`module.createRequire`)", text: 'import * as m from "node:module";\nexport const load = m.createRequire(import.meta.url);', kinds: ["create_require"] },
  { name: "bare pakkenavn som streng", text: 'export const name = "@jarvis/outcome-ledger";', kinds: ["spelling_package"] },
  { name: "bare tabellnavn i en SQL-streng", text: 'export const sql = "SELECT 1 FROM outcome_ledger_decisions";', kinds: ["spelling_table"] },
  { name: "tabellnavn i hodet av en mal", text: "export const t = (x: string) => `outcome_ledger_${x}`;", kinds: ["spelling_table"] },
  { name: "pakkenavn i en mal uten innsetting", text: "export const p = `@jarvis/outcome-ledger/writer`;", kinds: ["spelling_package"] },
  { name: "tabellnavn i halen av en mal", text: "export const t = (x: string) => `${x}_outcome_ledger`;", kinds: ["spelling_table"] },
  { name: "tabellnavn i midten av en mal", text: "export const t = (x: string, y: string) => `a${x}outcome_ledger${y}b`;", kinds: ["spelling_table"] },
  { name: "pakkenavn i midten av en mal", text: "export const p = (x: string, y: string) => `a${x}@jarvis/outcome-ledger${y}b`;", kinds: ["spelling_package"] },
  { name: "revisjonstype som streng", text: 'export const type = "outcome_ledger.recorded";', kinds: ["spelling_table"] }
];

/** Ting som IKKE er en vei inn og ikke skal felle vakten (kommentarer, bokstavelige imports av andre pakker, typeimporter). */
const HARMLESS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "en kommentar som nevner pakken og tabellene", text: '// se @jarvis/outcome-ledger/writer og outcome_ledger_decisions\n/* outcome_ledger */\nexport const x = 1;' },
  { name: "en annen pakke med liknende navn (outcome uten ledger)", text: 'import { outcome } from "./outcome.ts";\nexport const y = outcome;' },
  { name: "bokstavelig dynamisk import og typeimport av en annen pakke", text: 'export async function z(): Promise<unknown> {\n  const { chromium } = await import("playwright");\n  return chromium;\n}\nexport type B = import("playwright").Browser;' },
  { name: "bokstavelig require", text: 'declare const require: (name: string) => unknown;\nexport const fs = require("node:fs");' }
];

describe("vakten fanger de skjulte veiene (mutantfiler) og kun dem", () => {
  const importerHit = (text: string): boolean => importsOf(text, "variant.ts").some((r) => r.specifier !== null && (isPackageSpecifier(r.specifier) || isInternalPath(r.specifier)));

  it.each(VARIANTS.map((v) => ({ ...v })))("$name: felles av vakten", ({ text, needs }) => {
    const kinds = new Set(ledgerEscapes(text, "variant.ts").map((e) => e.kind));
    for (const kind of needs) expect(kinds.has(kind), kind).toBe(true);
    // og de som alltid ble fanget av importørlisten er det fortsatt
    if (needs.length === 1 && needs[0] === "spelling_package") expect(importerHit(text)).toBe(true);
  });

  it.each(SINGLES.map((v) => ({ ...v })))("$name: gir nøyaktig den ene veien", ({ text, kinds }) => {
    expect(ledgerEscapes(text, "single.ts").map((e) => e.kind)).toEqual([...kinds]);
  });

  it.each(HARMLESS.map((v) => ({ ...v })))("$name: gir ingen treff", ({ text }) => {
    expect(ledgerEscapes(text, "harmless.ts")).toEqual([]);
    expect(importerHit(text)).toBe(false);
  });

  it("treffene bærer linjenummer og slags, aldri selve strengen", () => {
    const found = ledgerEscapes('const a = 1;\nexport const sql = "SELECT 1 FROM outcome_ledger_decisions";\n', "line.ts");
    expect(found).toEqual([{ kind: "spelling_table", line: 2, what: "table" }]);
    expect(JSON.stringify(found)).not.toContain("SELECT");
  });
});

describe("vitest-aliasene (rotens vitest.config.ts)", () => {
  const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");

  it("har begge aliasene, med subpath-en FØR hovedinngangen (ellers sluker prefikset subpath-en)", () => {
    const writerAt = config.indexOf('"@jarvis/outcome-ledger/writer"');
    const mainAt = config.indexOf('"@jarvis/outcome-ledger"');
    expect(writerAt).toBeGreaterThan(-1);
    expect(mainAt).toBeGreaterThan(-1);
    expect(writerAt).toBeLessThan(mainAt);
    expect(config).toContain("modules/outcome-ledger/src/writer.ts");
    expect(config).toContain("modules/outcome-ledger/src/index.ts");
  });
});
