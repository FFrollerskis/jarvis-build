import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as barrel from "../src/index.ts";
import * as usage from "../src/usage.ts";
import * as writer from "../src/writer.ts";
import {
  ambientUse,
  analyse,
  foldExpression,
  importsOf,
  PKG,
  readFiles,
  registryEscapes,
  ROOT,
  rel,
  stringsOf,
  walk,
  type AmbientKind,
  type Escape,
  type EscapeKind,
  type ImportRef,
  type RepoFile
} from "./support/ast.ts";

/**
 * WP-EX0b: IMPORTGRAF-VAKT (AST) og tripwires for ekspertregisteret. Samme metode som kapabilitetsregisterets (EV18): skrive-flaten (`./writer`) kan bare importeres av filene som listes under, lese-flaten har ingen skrivefunksjoner, `@jarvis/expertise` importeres
 * kun av adapteren, og delene som aldri kan avhenge av registeret (tool-gateway, policy, core, contracts, expertise, erasure) importerer det aldri. Registeret er DORMANT: inngangene er eier-CLI-en i `apps/api` (`expert-registry-{cli,main,wiring}.ts`) og,
 * fra WP-EX1, oppslaget bak de to lese-verktøyene (`expert-lookup-wiring.ts`, `JARVIS_EXPERT_LOOKUP` AV som standard). `main.ts` når registeret KUN gjennom den koblingsfilen; `server.ts` og `worker-main.ts` ikke i det hele tatt. Skrivefunksjonen
 * koblingsfilen får er bruksregisteret alene (`./usage`). En ny importør er en bevisst, synlig endring i listene under, aldri en stille import.
 *
 * Dette er TRIPWIRES, ikke en sikkerhetsgrense og ikke bevis. Vakten leser ferdig dekodede strengverdier fra syntakstreet (escape-sekvenser, og bokstavelige biter som er slått sammen med `+` eller står i en mal, er allerede én verdi), aldri rå kildetekst, og ALLE filer
 * analyseres (ingen forhåndsfiltrering på tekst). Den ser det kildekoden sier, ikke alt koden kan gjøre, og ikke verdier som først finnes under kjøring. Den virkelige grensen er databasens rettigheter og RLS (migrasjon 190); den siste kontrollen på kode er review av enhver ny import.
 */

/** De ENESTE filene utenfor pakken som får importere skrive-flaten (`@jarvis/expert-registry/writer`): eier-CLI-en. Ingen rute, ingen jobb, ingen modellverktøy. */
const ALLOWED_WRITER_IMPORTERS: readonly string[] = ["apps/api/src/expert-registry-cli.ts"];
/** De ENESTE filene utenfor pakken som får importere lese-flaten (`@jarvis/expert-registry`): CLI-en, prosessinngangen (flagg og klokke), portene bak evidens og publisering (kun typer), oppslagskoblingen (WP-EX1) og flytsuiten (ekte komposisjon mot Postgres). */
const ALLOWED_READER_IMPORTERS: readonly string[] = [
  "apps/api/src/expert-lookup-wiring.ts",
  "apps/api/src/expert-registry-cli.ts",
  "apps/api/src/expert-registry-main.ts",
  "apps/api/src/expert-registry-wiring.ts",
  "apps/api/test/wpex0b-expert-registry-flow.test.ts",
  // WP-EX4: portene bak verifikasjonen (kun typer fra lese-flaten)
  "apps/api/src/expert-verification.ts",
  // WP-EX1: koblingstesten pinner at verktøyets seksjoner og risikoklasser er registerets egne (ingen avvikende kopi i tool-gateway, som aldri får importere pakken)
  "apps/api/test/wpex1-expert-lookup-wiring.test.ts"
];
/** De ENESTE filene utenfor pakken som får bruksregisteret (`./usage`): oppslagskoblingen. */
const ALLOWED_USAGE_IMPORTERS: readonly string[] = ["apps/api/src/expert-lookup-wiring.ts"];
/** Filene utenfor pakken som får importere pakkens test-støtte (`test/support/*`): flytsuitene gjenbruker harnessen (samme mønster som øvrige flyttester i `apps/api/test`). Publiseringsflyten går kun gjennom CLI-en og portene (aldri pakkens kildekode direkte). */
const ALLOWED_SUPPORT_IMPORTERS: readonly string[] = [
  "apps/api/test/wpex0b-expert-registry-flow.test.ts",
  "apps/api/test/wpex0b-expert-registry-publish-flow.test.ts",
  "apps/api/test/wpex1-expert-lookup-flow.test.ts",
  "apps/api/test/wpex1-expert-lookup-wiring.test.ts",
  "apps/api/test/wpex4-expert-verify-flow.test.ts"
];
/** De ENESTE manifestene utenfor pakken som får deklarere pakken som avhengighet. */
const ALLOWED_DECLARERS: readonly string[] = ["apps/api/package.json"];
/** Aldri, uansett liste: disse delene kan ikke avhenge av registeret (syklus og beslutningsvei). `expertise` er det rene biblioteket (K10), `erasure` når tabellene kun via SQL-planen. */
const NEVER_IMPORT_ROOTS = ["modules/tool-gateway", "modules/policy", "modules/core", "packages/contracts", "modules/expertise", "modules/erasure"];

const PACKAGE_NAME = "@jarvis/expert-registry";
const WRITER_SPECIFIER = `${PACKAGE_NAME}/writer`;
const isPackageSpecifier = (s: string): boolean => s === PACKAGE_NAME || s.startsWith(`${PACKAGE_NAME}/`);
/** En relativ sti som peker inn i pakkens kildekode (`../../expert-registry/src/...`) eller til pakkekatalogen selv. */
const isInternalPath = (s: string): boolean => /(^|\/)expert-registry\/src\//.test(s) || /(^|\/)expert-registry$/.test(s);
/** En relativ sti som peker inn i pakkens test-støtte (`../../../modules/expert-registry/test/support/db.ts`). */
const isSupportPath = (s: string): boolean => /(^|\/)expert-registry\/test\/support\//.test(s);
const USAGE_SPECIFIER = `${PACKAGE_NAME}/usage`;
const isWriterSpecifier = (s: string): boolean => s.startsWith(WRITER_SPECIFIER) || /\/src\/(writer|service|store)(\.ts)?$/.test(s);
const isUsageSpecifier = (s: string): boolean => s.startsWith(USAGE_SPECIFIER) || /\/src\/usage(\.ts)?$/.test(s);
const isReaderSpecifier = (s: string): boolean => s === PACKAGE_NAME || /\/src\/(index|reader|chain|errors|flag|ports|projections|scope-resolver|validate|expertise-adapter|lookup|lookup-content)(\.ts)?$/.test(s);

const SCOPE = ["apps", "modules", "packages", "ops", "infra"] as const;
const everything = readFiles(SCOPE).filter((f) => !f.path.startsWith("modules/expert-registry/"));

interface Hit {
  readonly file: string;
  readonly specifier: string;
  readonly typeOnly: boolean;
}

/**
 * En fil og det vakten ser i den: importene og de skjulte veiene, begge fra samme syntakstre (dekodede verdier). Dette er den ENESTE veien en fil blir analysert på, og HVER fil analyseres: ingenting filtrerer på rå tekst først (en verdi kan skrives med
 * escape-sekvenser eller deles i biter, så rå tekst sier ikke hva verdien er).
 */
interface Scanned extends RepoFile {
  readonly imports: readonly ImportRef[];
  readonly escapes: readonly Escape[];
}
const scan = (files: readonly RepoFile[]): Scanned[] => files.map((f) => ({ ...f, ...analyse(f.text, f.path) }));

/** Importene av pakken (hovedinngang, subpath eller en sti inn i kildekoden) og av pakkens test-støtte; spesifieren er verdien etter dekoding og sammenslåing av bokstavelige biter. */
function importHitsOf(files: readonly Scanned[]): { readonly hits: Hit[]; readonly supportHits: Hit[] } {
  const hits: Hit[] = [];
  const supportHits: Hit[] = [];
  for (const f of files) {
    for (const ref of f.imports) {
      if (ref.specifier === null) continue;
      if (isPackageSpecifier(ref.specifier) || isInternalPath(ref.specifier)) hits.push({ file: f.path, specifier: ref.specifier, typeOnly: ref.typeOnly });
      if (isSupportPath(ref.specifier)) supportHits.push({ file: f.path, specifier: ref.specifier, typeOnly: ref.typeOnly });
    }
  }
  return { hits, supportHits };
}

interface RepoScan {
  readonly scanned: readonly Scanned[];
  readonly hits: readonly Hit[];
  readonly supportHits: readonly Hit[];
}
let repoScan: RepoScan | undefined;
/** Hele repoet analyseres første gang noen spør (alle filer parses, det tar noen sekunder) og gjenbrukes av alle testene i filen. */
const repo = (): RepoScan => {
  if (repoScan === undefined) {
    const scanned = scan(everything);
    repoScan = { scanned, ...importHitsOf(scanned) };
  }
  return repoScan;
};
beforeAll(() => {
  repo();
}, 120_000);

const srcFiles = walk(join(PKG, "src"));
const srcName = (file: string): string => rel(file).replace("modules/expert-registry/src/", "");

/** SQL som endrer data eller skjema (en lesespørring har ingen av dem). `SET LOCAL`/`set_config` er ikke med: de endrer ikke data. */
const WRITE_SQL = /\b(?:insert\s+into|update\s+[\w".]+\s+set|delete\s+from|truncate|alter\s+(?:table|role|policy|function)|drop\s+(?:table|policy|trigger|role|function|schema)|create\s+(?:table|role|policy|trigger|function|index)|grant\s|revoke\s)/i;

describe("pakkens inngangspunkter", () => {
  it("er nøyaktig `.` (lese-flaten), `./usage` (kun bruksregisteret) og `./writer` (skrive-flaten)", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports).toEqual({ ".": "./src/index.ts", "./usage": "./src/usage.ts", "./writer": "./src/writer.ts" });
  });

  it("lese-flaten (`src/index.ts`) re-eksporterer kun de lese-trygge filene, aldri service/store/writer/usage/projections", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "index.ts"), "utf8"), "index.ts");
    const specifiers = [...new Set(refs.map((r) => r.specifier))].sort();
    expect(specifiers).toEqual(["./chain.ts", "./errors.ts", "./expertise-adapter.ts", "./flag.ts", "./lookup-content.ts", "./lookup.ts", "./ports.ts", "./reader.ts", "./scope-resolver.ts", "./validate.ts"]);
    for (const forbidden of ["./service.ts", "./store.ts", "./writer.ts", "./usage.ts", "./lifecycle.ts", "./projections.ts"]) expect(specifiers).not.toContain(forbidden);
    for (const r of refs) expect(r.kind).toBe("export");
  });

  it("bruks-inngangen (`src/usage.ts`) er en ren re-eksport av akkurat `recordUsageEvent`", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "usage.ts"), "utf8"), "usage.ts");
    expect(refs.map((r) => [r.specifier, r.kind, [...r.names].sort()])).toEqual(expect.arrayContaining([["./lifecycle.ts", "export", ["recordUsageEvent"]]]));
    for (const r of refs) expect([r.specifier, r.kind]).toEqual(["./lifecycle.ts", "export"]);
    expect(Object.keys(usage)).toEqual(["recordUsageEvent"]);
  });

  it("lese-flaten eksporterer ingen skrive-symboler (kjøretidsnavn)", () => {
    const names = Object.keys(barrel);
    for (const forbidden of ["registerVersion", "quarantineRawText", "MAX_PACK_BYTES", "insertExpert", "insertVersion", "insertClaims", "insertSources", "insertTransition", "lockExpert", "inRegistryTx", "mapDatabaseError", "withTenantTransaction"]) {
      expect(names).not.toContain(forbidden);
    }
    for (const name of names) expect(name, name).not.toMatch(/^(insert|lock|register[A-Z]|quarantine|activate|approve|promote|seed|delete|update|write|publish|recall|set[A-Z])/);
  });

  it("lese-flatens kjøretidsnavn er nøyaktig den kjente listen (en ny eksport er en synlig endring her)", () => {
    const known = [
      "EXPERTISE_FLAG_NAME", "EXPERT_VERIFY_FLAG_NAME", "FRESHNESS_OUTCOMES", "GENESIS_HASH", "PACK_SCOPES", "PgScopeResolver", "RECALL_REASONS", "REGISTRY_ERROR_CODES", "RISK_CLASSES", "RegistryError", "TRANSITION_CHAIN_DOMAIN",
      "LOOKUP_SECTIONS", "buildCatalog", "companyRefOf", "exportVersion", "firstBrokenSeq", "freshnessSnapshotOf", "isPackScope", "isRegistryError", "listExperts", "onlyTenant", "parseExpertVerifyFlag", "parseExpertiseFlag",
      "previewRoute", "readExpertPack", "registryStatus", "searchExpertPacks", "showVersion", "stateOf", "systemClock", "tenantKnown", "transitionEntryHash", "verificationAtUse", "verifyRegistry"
    ];
    expect(Object.keys(barrel).sort()).toEqual([...known].sort());
  });

  it("skrive-flaten eksporterer kun registreringen, eval-evidensen, publiseringen, ferskhet, tilbakekalling, bruksregisteret, størrelsesgrensen og karantenehåndtaket", () => {
    expect(Object.keys(writer).sort()).toEqual([
      "MAX_PACK_BYTES", "preparePublication", "publishVersion", "quarantineRawText", "recallVersion", "recordFreshnessCheck", "recordUsageEvent", "registerEvalDossier", "registerVersion"
    ]);
  });

  it("leseren importerer kun lese-funksjoner (pluss transaksjonsgrensen) fra SQL-laget", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "reader.ts"), "utf8"), "reader.ts").filter((r) => r.specifier === "./store.ts");
    expect(refs).toHaveLength(1);
    // `inRegistryTx` er transaksjonsgrensen som fører hver databasefeil gjennom `mapDatabaseError`: ingen skriving i seg selv (eksportens revisjonsrad går via `writeAudit`)
    const allowed = [
      "allTransitions", "anchorRows", "chainRows", "claimRows", "findExpert", "findVersion", "inRegistryTx", "listExpertRows", "registryCounts", "registryTablesPresent", "sourceRows", "spaceForScope", "verifyInDatabase", "versionSummaryRows",
      "ClaimDbRow", "ExpertRow", "RegistryCounts", "RegistrySpace", "SourceDbRow", "TransitionDbRow", "VersionRow", "VersionSummaryRow"
    ];
    expect([...refs[0]!.names].sort()).toEqual([...allowed].sort());
    for (const name of refs[0]!.names) expect(name, name).not.toMatch(/^(insert|lock|delete|update)/);
  });

  it("internt: skrivestiene (service, evals, publish) nås kun via writer.ts, store.ts kun fra skrivestiene, rammen, reader.ts og (kun typen) validate.ts, og ingen importerer writer.ts", () => {
    const importers = (target: string): string[] => {
      const out: string[] = [];
      for (const file of srcFiles) {
        const refs = importsOf(readFileSync(file, "utf8"), file);
        if (refs.some((r) => r.specifier === target)) out.push(srcName(file));
      }
      return out.sort();
    };
    expect(importers("./service.ts")).toEqual(["writer.ts"]);
    expect(importers("./evals.ts")).toEqual(["publish.ts", "writer.ts"]);
    expect(importers("./publish.ts")).toEqual(["writer.ts"]);
    expect(importers("./lifecycle.ts")).toEqual(["usage.ts", "writer.ts"]);
    expect(importers("./usage.ts")).toEqual([]);
    expect(importers("./lookup.ts")).toEqual(["index.ts"]);
    expect(importers("./lookup-content.ts")).toEqual(["index.ts", "lookup.ts"]);
    expect(importers("./store.ts")).toEqual(["evals.ts", "lifecycle.ts", "publish.ts", "reader.ts", "service.ts", "validate.ts", "write-common.ts"]);
    expect(importers("./write-common.ts")).toEqual(["evals.ts", "lifecycle.ts", "publish.ts"]);
    expect(importers("./writer.ts")).toEqual([]);
    expect(importers("./verify-gate.ts")).toEqual(["lifecycle.ts", "lookup.ts", "publish.ts", "reader.ts", "service.ts"]);
    const validate = importsOf(readFileSync(join(PKG, "src", "validate.ts"), "utf8"), "validate.ts").filter((r) => r.specifier === "./store.ts");
    expect(validate).toHaveLength(1);
    expect(validate[0]!.typeOnly).toBe(true);
  });

  it("`@jarvis/expertise` importeres kun av adapteren (src og test i pakken), og adapteren inneholder kun re-eksporter derfra", () => {
    const importers: string[] = [];
    for (const file of walk(PKG)) {
      const refs = importsOf(readFileSync(file, "utf8"), file);
      if (refs.some((r) => r.specifier !== null && (r.specifier === "@jarvis/expertise" || r.specifier.startsWith("@jarvis/expertise/")))) importers.push(rel(file));
    }
    expect(importers).toEqual(["modules/expert-registry/src/expertise-adapter.ts"]);
    const adapter = importsOf(readFileSync(join(PKG, "src", "expertise-adapter.ts"), "utf8"), "expertise-adapter.ts");
    expect(adapter.length).toBeGreaterThan(0);
    for (const r of adapter) {
      expect(r.specifier).toBe("@jarvis/expertise");
      expect(r.kind).toBe("export");
    }
  });

  it("kildekoden importerer kun kjente pakker (ingen leverandør-SDK), `pg` kun som type, og kun `node:crypto` fra Node", () => {
    const external = new Set<string>();
    const relative = new Set<string>();
    for (const file of srcFiles) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) {
        expect(ref.specifier, `${rel(file)} ${ref.kind}`).not.toBeNull();
        const spec = ref.specifier as string;
        if (spec.startsWith(".")) {
          relative.add(spec);
          expect(spec.startsWith("./"), `${rel(file)}: ${spec} (pakken er flat: ingen import ut av src)`).toBe(true);
          expect(spec.endsWith(".ts"), `${rel(file)}: ${spec}`).toBe(true);
          continue;
        }
        external.add(spec);
        // pakken lager aldri sin egen pool (D-64/regel 3: leverandør bak adapter; poolen eies av inngangen): `pg` er kun en type
        if (spec === "pg") expect(ref.typeOnly, `${rel(file)}: pg må importeres som type`).toBe(true);
      }
    }
    expect([...external].sort()).toEqual(["@jarvis/contracts", "@jarvis/core", "@jarvis/expertise", "node:crypto", "pg"]);
    expect(relative.size).toBeGreaterThan(5);
  });

  it("ingen beregnet (ikke-bokstavelig) dynamisk import eller omgivelsesautoritet (process, globalThis, fetch, eval, Function, require) i pakkens kildekode", () => {
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const ref of importsOf(text, file)) expect(ref.specifier, `${rel(file)} ${ref.kind}`).not.toBeNull();
      expect(ambientUse(text, file).map((a) => `${rel(file)}:${a.line}:${a.kind}`), rel(file)).toEqual([]);
    }
  });

  it("SQL-skriving (INSERT/UPDATE/DELETE/DDL) finnes kun i store.ts; de øvrige filene har høyst lesespørringer", () => {
    for (const file of srcFiles) {
      const bad = stringsOf(readFileSync(file, "utf8"), file).filter((s) => WRITE_SQL.test(s.value));
      if (srcName(file) === "store.ts") expect(bad.length, "store.ts er skrivelaget").toBeGreaterThan(0);
      else expect(bad.map((s) => `${rel(file)}:${s.line}`), rel(file)).toEqual([]);
    }
  });
});

const importersOf = (list: readonly Hit[], pred: (h: Hit) => boolean): string[] => [...new Set(list.filter(pred).map((h) => h.file))].sort();

describe("hvem importerer registeret", () => {
  it("bare listede kallere importerer skrive-flaten (`/writer`, service, store)", () => {
    expect(importersOf(repo().hits, (h) => isWriterSpecifier(h.specifier))).toEqual([...ALLOWED_WRITER_IMPORTERS].sort());
  });

  it("bare listede kallere importerer lese-flaten (pakken er DORMANT: eier-CLI-en, oppslagskoblingen og flytsuiten)", () => {
    expect(importersOf(repo().hits, (h) => isReaderSpecifier(h.specifier))).toEqual([...ALLOWED_READER_IMPORTERS].sort());
  });

  it("portene bak verifikasjonen (`expert-verification.ts`) tar kun typer fra registeret, aldri verdier", () => {
    const own = repo().hits.filter((h) => h.file === "apps/api/src/expert-verification.ts");
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter((h) => !h.typeOnly)).toEqual([]);
  });

  it("bare oppslagskoblingen får bruksregisteret (`/usage`)", () => {
    expect(importersOf(repo().hits, (h) => isUsageSpecifier(h.specifier))).toEqual([...ALLOWED_USAGE_IMPORTERS].sort());
  });

  it("hver import av pakken er enten hovedinngangen, `/usage`, `/writer` eller en kjent intern fil: ingen ukjent subpath og ingen ukjent intern sti", () => {
    expect(repo().hits.length).toBeGreaterThan(0);
    expect(repo().hits.filter((h) => !isWriterSpecifier(h.specifier) && !isUsageSpecifier(h.specifier) && !isReaderSpecifier(h.specifier)).map((h) => `${h.file} -> ${h.specifier}`)).toEqual([]);
    expect(repo().hits.filter((h) => isPackageSpecifier(h.specifier) && h.specifier !== PACKAGE_NAME && h.specifier !== USAGE_SPECIFIER && h.specifier !== WRITER_SPECIFIER).map((h) => `${h.file} -> ${h.specifier}`)).toEqual([]);
  });

  it("de eneste importørene i apps/* er CLI-en, prosessinngangen og oppslagskoblingen i apps/api/src (og flytsuiten i apps/api/test)", () => {
    expect([...new Set(repo().hits.filter((h) => h.file.startsWith("apps/")).map((h) => h.file))].sort()).toEqual([...ALLOWED_READER_IMPORTERS].sort());
  });

  it("pakkens test-støtte importeres utenfra kun av flytsuiten", () => {
    expect([...new Set(repo().supportHits.map((h) => h.file))].sort()).toEqual([...ALLOWED_SUPPORT_IMPORTERS].sort());
  });

  it("tool-gateway, policy, core, contracts, expertise og erasure importerer ALDRI pakken (ingen syklus, ingen beslutningsvei)", () => {
    for (const root of NEVER_IMPORT_ROOTS) expect(repo().hits.filter((h) => h.file.startsWith(`${root}/`)), root).toEqual([]);
  });

  it("ingen annen pakke deklarerer pakken som avhengighet (package.json), kun apps/api", () => {
    const manifests = readFiles(["apps", "modules", "packages", "ops"], /^package\.json$/).filter((f) => !f.path.startsWith("modules/expert-registry/"));
    expect(manifests.length).toBeGreaterThan(10);
    const declarers: string[] = [];
    for (const m of manifests) {
      const json = JSON.parse(m.text) as Record<string, Record<string, string> | undefined>;
      if (["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((section) => Object.keys(json[section] ?? {}).includes(PACKAGE_NAME))) declarers.push(m.path);
    }
    expect(declarers.sort()).toEqual([...ALLOWED_DECLARERS].sort());
    const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) expect(Object.keys(root[section] ?? {}), `rot ${section}`).not.toContain(PACKAGE_NAME);
  });
});

const UNCONNECTED = ["server.ts", "main.ts", "worker-main.ts"] as const;
/** Brudd for api- og worker-inngangene (fra de analyserte filene): en import av pakken eller dens test-støtte, en streng som nevner pakken eller tabellene, og beregnet lasting. Verdiene er dekodet, så en escape-sekvens eller en sammensatt streng teller likt. */
const connectionProblems = (files: readonly Scanned[]): string[] => {
  const out: string[] = [];
  for (const name of UNCONNECTED) {
    const file = files.find((f) => f.path === `apps/api/src/${name}`);
    if (file === undefined) {
      out.push(`${name}: mangler`);
      continue;
    }
    const found = importHitsOf([file]);
    for (const h of [...found.hits, ...found.supportHits]) out.push(`${name}: importerer ${h.specifier}`);
    for (const e of file.escapes) out.push(`${name}:${e.line}:${e.kind}`);
  }
  return out;
};

/** Koblingsfilen (WP-EX1) er den ENESTE veien fra en tjeneste til registeret: hvem importerer den. */
const LOOKUP_WIRING = /(^|\/)expert-lookup-wiring(\.ts)?$/;
const importsLookupWiring = (files: readonly Scanned[]): string[] => [...new Set(files.filter((f) => f.imports.some((r) => r.specifier !== null && LOOKUP_WIRING.test(r.specifier))).map((f) => f.path))].sort();

describe("oppslagskoblingen (WP-EX1) nås kun fra main.ts", () => {
  it("kun main.ts (og flytsuitens/koblingstestens egne filer) importerer den; server.ts og worker-main.ts aldri", () => {
    expect(importsLookupWiring(repo().scanned).filter((p) => !p.startsWith("apps/api/test/"))).toEqual(["apps/api/src/main.ts"]);
  });
});

describe("api og worker er ikke koblet direkte", () => {
  it("server.ts, main.ts og worker-main.ts nevner hverken registeret, tabellene, flagget eller biblioteket (ingen rute, ingen jobb; modellverktøyene kommer kun gjennom koblingsfilen)", () => {
    for (const name of UNCONNECTED) {
      const text = readFileSync(join(ROOT, "apps", "api", "src", name), "utf8");
      expect(text.length, name).toBeGreaterThan(100);
      expect(text, name).not.toMatch(/expert-registry|expert_registry|JARVIS_EXPERTISE|@jarvis\/expertise/i);
      expect(stringsOf(text, name).filter((s) => /\bexpert_/i.test(s.value)).map((s) => `${name}:${s.line}`), name).toEqual([]);
    }
  });

  it("de tre inngangene har heller ingen import, streng eller beregnet lasting som når registeret når verdiene er dekodet (escape-sekvenser og sammensatte strenger teller likt)", () => {
    expect(connectionProblems(repo().scanned)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------- skjulte veier inn

/**
 * Filene utenfor pakken som får ha PAKKENAVNET som strengliteral uten å være importører: kildevakter som leser CLI-ens og inngangens tekst, bibliotekets egen importørvakt og containment-vakten (som lister denne testen som en sti, fordi testen selv nevner testharnessen). Ingen av dem
 * laster pakken. Hver har en begrunnelse; en ny fil her er en bevisst, synlig endring.
 */
const PACKAGE_NAME_MENTIONS: Readonly<Record<string, string>> = {
  "apps/api/test/wpex0b-expert-registry-cli.test.ts": "kildevakt: leser CLI-ens og inngangens tekst og asserterer at kun CLI-en importerer skrive-flaten (importlinjen som tekst); laster aldri pakken selv",
  "apps/api/test/wpex0b-expert-registry-publish-flow.test.ts": "publiseringsflyten: importerer kun pakkens test-støtte (relative stier) og går gjennom eier-CLI-en og de ekte portene; importerer aldri pakken direkte",
  "apps/api/test/wpex1-expert-lookup-flow.test.ts": "oppslagets flytsuite: importerer kun pakkens test-støtte (for å publisere syntetiske pakker) og går ellers gjennom main.ts som egen prosess; importerer aldri pakken direkte",
  "apps/api/test/wpex4-expert-verify-flow.test.ts": "verifikasjonsflyten (WP-EX4): importerer kun pakkens test-støtte (relative stier) og går gjennom eier-CLI-en og de ekte portene; importerer aldri pakken direkte",
  "modules/expertise/test/guards-repo.test.ts": "bibliotekets importørvakt (ALLOWED_IMPORTERS/ALLOWED_DECLARERS) lister den ene adapterfilen og den ene pakken som får bruke `@jarvis/expertise`; laster aldri registeret",
  "ops/security/check-containment.mjs": "containment-vakten: den eksakte listen over filer som får nevne testharnessen har denne testen som en sti (tekst); laster aldri pakken",
  "ops/security/test/check-containment.test.mjs": "containment-vaktens test låser den eksakte listen over filer som får nevne testharnessen; denne testen står der som en sti (tekst); laster aldri pakken",
  "modules/self-modification/src/constitution.ts": "beskyttelseslisten for selvmodifikasjon: tre filstier i pakken (de re-eksporterer E3-filer) står som sonder (tekst); laster aldri pakken",
  "modules/self-modification/test/ev0-e3pp-enforcement.test.ts": "testen for beskyttelseslisten: de tre samme filstiene (tekst); laster aldri pakken",
  "ops/security/sign-constitution.mjs": "speilet av beskyttelseslisten i signeringsverktøyet: de tre samme filstiene (tekst); laster aldri pakken"
};
/** For beskyttelseslistene er antallet nevninger festet: en ny nevning i en av filene feller vakten. */
const PINNED_PACKAGE_MENTIONS: Readonly<Record<string, number>> = {
  "modules/self-modification/src/constitution.ts": 3,
  "modules/self-modification/test/ev0-e3pp-enforcement.test.ts": 3,
  "ops/security/sign-constitution.mjs": 3
};
/**
 * Filene utenfor pakken som får ha de åtte TABELLNAVNENE som strengliteral. Ingen av dem er en skrivesti inn i registeret: slettingsplanen når radene kun via erasure-GUC-en og egne SQL-setninger (aldri via pakken), vaktene i `modules/expertise/test` lister
 * tabellene som «planlagt» og tester selve SQL-vakten, og flytsuiten teller rader som applikasjonsrollen og beviser at databasen avviser endring og sletting. Hver har en begrunnelse (en fil som kommer til tabellene rått går utenom modulen).
 */
const TABLE_NAME_MENTIONS: Readonly<Record<string, string>> = {
  "apps/api/test/wpex0b-expert-registry-flow.test.ts": "flytsuiten teller rader og beviser at databasen avviser UPDATE/DELETE fra applikasjonsrollen; admin-sonden `tamper` endrer rader kun for å bevise at verifiseringen ser det",
  "apps/api/test/wpex0b-expert-registry-publish-flow.test.ts": "publiseringsflyten leser overgangs- og evidensrader som observatør (admin) og beviser at applikasjonsrollen ikke kan sette inn `published` uten en forbrukt godkjenning; ingen annen skriving i registeret",
  "apps/api/test/wpex1-expert-lookup-flow.test.ts": "oppslagets flytsuite leser bruksradene som observatør (admin) etter et oppslag i den kjørende tjenesten, og beviser at flagget AV ikke skriver noen; ingen skriving utenom registerets egne testhjelpere",
  "apps/api/test/wpex1-expert-lookup-wiring.test.ts": "koblingstesten leser bruksradene som observatør (admin) og fjerner skriveretten midlertidig for å bevise at ingenting leveres uten bruksregistrering; ingen annen tilgang til registerets tabeller",
  "apps/api/test/wpex4-expert-verify-flow.test.ts": "verifikasjonsflyten (WP-EX4) teller versjons- og overgangsrader som observatør (admin) for å bevise at nektede pakker aldri lagres eller publiseres; ingen skriving i registeret",
  "modules/erasure/src/memory-data-plan.ts": "listen over tabeller med person- og minnebundne rader: claim- og kildeprojeksjonene slettes sammen med versjonen (erasure når tabellene kun via SQL-planen, aldri via pakken)",
  "modules/erasure/src/plan.ts": "slettingsplanen (DATA_ERASURE) sletter radene i de åtte tabellene med erasure-GUC-en satt; erasure har ingen import av registerpakken",
  "modules/expertise/test/guard-lib.ts": "`PLANNED_EXPERT_TABLES`: listen vakten bruker for å sikre at kun migrasjon 190 oppretter registertabellene",
  "modules/expertise/test/guards-fix2.test.ts": "selvtest av SQL-relasjonsvakten (A-E3): fiksturer med registertabellnavn; ingen spørring mot noen database",
  "modules/expertise/test/guards-repo.test.ts": "selvtest av SQL-vakten (analyzeTableName og SELECT INTO-fiksturer) og importørvakten; ingen spørring mot noen database"
};
/**
 * Produksjonskode der beregnet dynamisk lasting (`import(x)`, `require(x)`, `createRequire`) aldri er tillatt, fil -> { antall treff, begrunnelse }: `src` i ALLE apper, moduler og pakker (ikke bare de delene som aldri kan avhenge av registeret). I dag laster kun
 * testharnessen (`modules/system`, SYS1) noe beregnet, to steder, begge med en fast repo-sti som spesifier (aldri en verdi fra en kaller, aldri registeret). En listet fil slipper gjennom kun med NØYAKTIG det listede antallet treff: ett treff til i den, eller en
 * ny fil, må begrunnes her, synlig. `calls` fester den eksakte kallteksten (ett treff hver), så spesifieren ikke kan byttes ut uten at antallet endres.
 */
const DYNAMIC_LOAD_EXCEPTIONS: Readonly<Record<string, { readonly hits: number; readonly calls: readonly string[]; readonly why: string }>> = {
  "modules/system/src/log-scanner.ts": {
    hits: 1,
    calls: ['import(pathToFileURL(join(REPO_ROOT, "ops", "acceptance", "record-evidence.mjs")).href)'],
    why:"testharnessen (SYS1) laster evidensopptakerens regelsett (`ops/acceptance/record-evidence.mjs`) fra en fast repo-sti (`REPO_ROOT` pluss konstante segmenter) for å dele ett sett hemmelighetsmønstre; spesifieren er aldri en kallerverdi og peker aldri på registeret"
  },
  "modules/system/src/profile.ts": {
    hits: 1,
    calls: ["import(pathToFileURL(SERVICE_ENV_PATH).href)"],
    why:"testharnessen (SYS1) laster tjenestemanifestet (`infra/local/service-env.mjs`, en .mjs uten typedeklarasjon) fra en fast repo-sti (`SERVICE_ENV_PATH`); spesifieren er aldri en kallerverdi og peker aldri på registeret"
  }
};
const inProductionScope = (path: string): boolean => /^(apps|modules|packages)\/[^/]+\/src\//.test(path);

const importerFiles = new Set([...ALLOWED_WRITER_IMPORTERS, ...ALLOWED_READER_IMPORTERS, ...ALLOWED_USAGE_IMPORTERS]);
const escapesIn = (kinds: readonly EscapeKind[], files: readonly Scanned[]): string[] => {
  const out: string[] = [];
  for (const f of files) for (const e of f.escapes) if (kinds.includes(e.kind)) out.push(`${f.path}:${e.line}:${e.kind}`);
  return out;
};
const filesOf = (hitList: readonly string[]): string[] => [...new Set(hitList.map((h) => h.split(":")[0] as string))].sort();
const DYNAMIC_KINDS: readonly EscapeKind[] = ["non_literal_import", "non_literal_require", "create_require"];
/** Beregnet lasting i produksjonskode, uten de listede unntakene: en listet fil slipper gjennom kun med NØYAKTIG det listede antallet treff (ett til, og alle treffene i den meldes). */
const dynamicLoadsIn = (files: readonly Scanned[]): string[] => {
  const out: string[] = [];
  for (const f of files) {
    if (!inProductionScope(f.path)) continue;
    const hits = escapesIn(DYNAMIC_KINDS, [f]);
    if (DYNAMIC_LOAD_EXCEPTIONS[f.path]?.hits === hits.length) continue;
    out.push(...hits);
  }
  return out;
};

describe("skjulte veier inn: strengverdier med registerets navn og beregnet lasting", () => {
  it("ingen fil utenfor pakken har pakkenavnet (eller en sti inn i den) som strengverdi, med unntak av de listede importørene og unntakene", () => {
    const files = repo().scanned.filter((f) => !importerFiles.has(f.path) && PACKAGE_NAME_MENTIONS[f.path] === undefined);
    expect(escapesIn(["spelling_package"], files)).toEqual([]);
  }, 60_000);

  it("ingen fil utenfor pakken har tabellnavnene som strengverdi, med unntak av de listede", () => {
    const files = repo().scanned.filter((f) => TABLE_NAME_MENTIONS[f.path] === undefined);
    expect(escapesIn(["spelling_table"], files)).toEqual([]);
  }, 60_000);

  it("skanningen er ikke vakuøs: uten unntak finner den NØYAKTIG de listede filene (og ingen andre)", () => {
    const { scanned } = repo();
    expect(filesOf(escapesIn(["spelling_table"], scanned))).toEqual(Object.keys(TABLE_NAME_MENTIONS).sort());
    expect(filesOf(escapesIn(["spelling_package"], scanned.filter((f) => !importerFiles.has(f.path))))).toEqual(Object.keys(PACKAGE_NAME_MENTIONS).sort());
    for (const [path, mentions] of Object.entries(PINNED_PACKAGE_MENTIONS)) expect(escapesIn(["spelling_package"], scanned.filter((f) => f.path === path)), path).toHaveLength(mentions);
    // importørene selv har pakkenavnet som streng (importlinjen): skanningen ser dem alle når de ikke unntas
    expect(filesOf(escapesIn(["spelling_package"], scanned.filter((f) => importerFiles.has(f.path))))).toEqual([...importerFiles].sort());
  }, 60_000);

  it("unntakslistene råtner ikke: hver listet fil finnes, har faktisk treffet den er unntatt for, og en begrunnelse på minst 20 tegn", () => {
    const { scanned } = repo();
    for (const path of Object.keys(TABLE_NAME_MENTIONS)) {
      const file = scanned.find((f) => f.path === path);
      expect(file, path).toBeDefined();
      expect(file?.escapes.some((e) => e.kind === "spelling_table"), path).toBe(true);
      expect(TABLE_NAME_MENTIONS[path]?.length ?? 0, path).toBeGreaterThan(20);
    }
    for (const path of Object.keys(PACKAGE_NAME_MENTIONS)) {
      const file = scanned.find((f) => f.path === path);
      expect(file, path).toBeDefined();
      expect(file?.escapes.some((e) => e.kind === "spelling_package"), path).toBe(true);
      expect(PACKAGE_NAME_MENTIONS[path]?.length ?? 0, path).toBeGreaterThan(20);
      expect(importerFiles.has(path), `${path} er en importør og trenger ikke unntak`).toBe(false);
    }
    for (const [path, exception] of Object.entries(DYNAMIC_LOAD_EXCEPTIONS)) {
      const file = scanned.find((f) => f.path === path);
      expect(file, path).toBeDefined();
      // en liste som ikke lenger stemmer (lastingen er fjernet, eller en ny er kommet til) feller vakten: unntaket må rettes sammen med koden
      expect(escapesIn(DYNAMIC_KINDS, file === undefined ? [] : [file]).length, path).toBe(exception.hits);
      expect(exception.calls.length, path).toBe(exception.hits);
      for (const call of exception.calls) expect((file?.text.split(call).length ?? 1) - 1, `${path}: ${call}`).toBe(1);
      expect(exception.why.length, path).toBeGreaterThan(20);
    }
  });

  it("ingen produksjonskode (`src` i apps, modules og packages) laster noe beregnet (`import(x)`, `require(x)`, `createRequire`), med unntak av de listede", () => {
    const { scanned } = repo();
    const files = scanned.filter((f) => inProductionScope(f.path) && DYNAMIC_LOAD_EXCEPTIONS[f.path] === undefined);
    // vakten leser faktisk en bred mengde produksjonsfiler (ikke en tom mengde som alltid består), også i moduler utenfor de seks som aldri kan importere registeret
    expect(files.length).toBeGreaterThan(150);
    expect(files.some((f) => f.path.startsWith("apps/api/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("modules/core/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("modules/expertise/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("modules/erasure/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("modules/memory/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("packages/provider-adapters/src/"))).toBe(true);
    expect(dynamicLoadsIn(scanned)).toEqual([]);
  }, 60_000);
});

/** Skråstreken som innleder en escape-sekvens, laget ved kjøring: en fikstur med en ekte escape-sekvens skrives som tekst uten at denne filen selv inneholder en. */
const BS = String.fromCharCode(92);

/** Scopet satt sammen ved kjøring: en annen vakt leser hele repoets tekst og feller en fil der selve scopet står rett foran en dynamisk del. */
const JARVIS_SCOPE = "@jar" + "vis";

/** Fiksturer for detektoren: hver må felle vakten (som en importør, en stavemåte eller en beregnet lasting). */
const VARIANTS: ReadonlyArray<{ name: string; text: string; needs: readonly EscapeKind[] }> = [
  { name: "statisk import", text: 'import { PgScopeResolver } from "@jarvis/expert-registry";\nexport const v1 = PgScopeResolver;', needs: ["spelling_package"] },
  { name: "dynamisk import med bokstavelig spesifier", text: 'export async function v2(): Promise<unknown> {\n  return import("@jarvis/expert-registry/writer");\n}', needs: ["spelling_package"] },
  { name: "dynamisk import av en sammensatt spesifier (join)", text: 'export async function v3(): Promise<unknown> {\n  return import(["@jarvis", "expert-registry/writer"].join("/"));\n}', needs: ["spelling_package", "non_literal_import"] },
  {
    name: "dynamisk import av en variabel satt sammen av to deler (ingen del ligner pakken)",
    text: 'export async function v4(): Promise<unknown> {\n  const name = "@jarvis/expert-" + "registry/writer";\n  return import(name);\n}',
    needs: ["non_literal_import"]
  },
  {
    name: "createRequire",
    text: 'import { createRequire } from "node:module";\n\nconst req = createRequire(import.meta.url);\nexport const v5 = req("@jarvis/expert-registry/writer") as unknown;',
    needs: ["spelling_package", "create_require"]
  },
  { name: "relativ sti inn i kildekoden", text: 'export * from "../../../modules/expert-registry/src/service.ts";', needs: ["spelling_package"] },
  { name: "re-eksport", text: 'export * from "@jarvis/expert-registry/writer";', needs: ["spelling_package"] },
  { name: "relativ sti inn i test-støtten", text: 'export * from "../../../modules/expert-registry/test/support/db.ts";', needs: ["spelling_package"] },
  { name: "pakkenavnet med en hex-escape i importlinjen (verdien er pakkenavnet)", text: `import { registryStatus } from "@jarvis/expert${BS}x2dregistry";\nexport const v9 = registryStatus;`, needs: ["spelling_package"] },
  { name: "pakkenavnet med en unicode-escape i en dynamisk import", text: `export async function v10(): Promise<unknown> {\n  return import("@jarvis/expert${BS}u002dregistry/writer");\n}`, needs: ["spelling_package"] },
  { name: "dynamisk import av pakken med spesifieren slått sammen av to biter", text: 'export async function v11(): Promise<unknown> {\n  return import("@jarvis/expert" + "-registry/writer");\n}', needs: ["spelling_package"] },
  { name: "require av pakken med spesifieren slått sammen av to biter", text: 'declare const require: (name: string) => unknown;\nexport const v12 = require("@jarvis/expert" + "-registry");', needs: ["spelling_package"] },
  { name: "dynamisk import av pakken med spesifieren i en mal med bokstavelig innsetting", text: 'export async function v13(): Promise<unknown> {\n  return import(`' + JARVIS_SCOPE + '/${"expert-registry"}/writer`);\n}', needs: ["spelling_package"] },
  { name: "tabellnavnet delt i tre biter og slått sammen i en SQL-streng", text: 'export const v15 = "SELECT version_id FROM ex" + "pert_ver" + "sions WHERE tenant_id = $1";', needs: ["spelling_table"] },
  { name: "tabellnavnet i en mal med bokstavelige innsettinger", text: 'export const v16 = `SELECT 1 FROM ${"expert_"}${"claims"}`;', needs: ["spelling_table"] },
  { name: "tabellnavnet slått sammen i parentes og med typepåstand", text: 'export const v17 = ("SELECT 1 FROM expert_" + "evals") as string;', needs: ["spelling_table"] },
  { name: "tabellnavnet skrevet med en hex-escape for understreken", text: `export const v18 = "SELECT 1 FROM expert${BS}x5fsources";`, needs: ["spelling_table"] },
  { name: "tabellen experts i SQL-posisjon, delt i to biter", text: 'export const v19 = "SELECT 1 FROM " + "experts";', needs: ["spelling_table"] }
];

/** Fiksturer der KUN ÉN vei er til stede (ingen annen vakt kan felle dem): hver detektor må stå på egne ben. */
const SINGLES: ReadonlyArray<{ name: string; text: string; kinds: readonly EscapeKind[] }> = [
  { name: "bare beregnet import (delene ligner ikke pakken)", text: 'const part = ["@jarvis", "expert", "-regis", "try/writer"].join("");\nexport const f = () => import(part);', kinds: ["non_literal_import"] },
  { name: "bare beregnet import (spesifieren bygges av et funksjonskall)", text: 'const parts = ["..", "..", "somewhere", "src", "index.ts"];\nexport const f = (): Promise<unknown> => import(parts.join("/"));', kinds: ["non_literal_import"] },
  { name: "import med spesifieren i en mal med innsetting som ikke er bokstavelig", text: "export const f = (name: string): Promise<unknown> => import(`./plugins/${name}.ts`);", kinds: ["non_literal_import"] },
  { name: "pakkenavnet delt i to biter: nøyaktig ett treff (verdien, ikke bitene)", text: 'export const f = () => import("@jarvis/expert" + "-registry");', kinds: ["spelling_package"] },
  { name: "pakkenavnet delt i tre biter og slått sammen i en vanlig streng", text: 'export const name = "' + JARVIS_SCOPE + '/" + "expert" + "-regis" + "try/writer";', kinds: ["spelling_package"] },
  { name: "tabellnavnet delt i to biter der den første ender på prefikset: ett treff, ikke to", text: 'export const sql = "SELECT 1 FROM expert_" + "versions";', kinds: ["spelling_table"] },
  { name: "tabellnavnet i en mal med bokstavelige innsettinger: ett treff", text: 'export const sql = `SELECT 1 FROM ${"expert_"}${"claims"}`;', kinds: ["spelling_table"] },
  { name: "bare beregnet require", text: 'declare const require: (name: string) => unknown;\nconst name = "a" + "b";\nexport const r = require(name);', kinds: ["non_literal_require"] },
  { name: "bare createRequire (importert og kalt, ingen bokstavelig pakke)", text: 'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const z = load(String(Date.now()));', kinds: ["create_require", "create_require"] },
  { name: "createRequire som medlem (`module.createRequire`)", text: 'import * as m from "node:module";\nexport const load = m.createRequire(import.meta.url);', kinds: ["create_require"] },
  { name: "bare pakkenavn som streng", text: 'export const name = "@jarvis/expert-registry";', kinds: ["spelling_package"] },
  { name: "pakkenavn i en mal uten innsetting", text: "export const p = `@jarvis/expert-registry/writer`;", kinds: ["spelling_package"] },
  { name: "pakkenavn i midten av en mal", text: "export const p = (x: string, y: string) => `a${x}@jarvis/expert-registry${y}b`;", kinds: ["spelling_package"] },
  { name: "sti inn i pakkekatalogen som streng", text: 'export const path = "modules/expert-registry/src/store.ts";', kinds: ["spelling_package"] },
  { name: "bare tabellnavn i en SQL-streng", text: 'export const sql = "SELECT 1 FROM expert_versions";', kinds: ["spelling_table"] },
  { name: "tabellnavn med skjemaprefiks og anførselstegn", text: 'export const sql = \'SELECT 1 FROM "public"."expert_claims"\';', kinds: ["spelling_table"] },
  { name: "tabellnavn i hodet av en mal", text: "export const t = (x: string) => `SELECT 1 FROM expert_claims WHERE tenant_id = ${x}`;", kinds: ["spelling_table"] },
  { name: "tabellnavn i halen av en mal", text: "export const t = (x: string) => `${x}expert_evals`;", kinds: ["spelling_table"] },
  { name: "tabellnavn i midten av en mal", text: "export const t = (x: string, y: string) => `a${x}expert_usage_events${y}b`;", kinds: ["spelling_table"] },
  { name: "tabellnavn bygget av prefikset `expert_` og en variabel (mal)", text: "export const t = (kind: string) => `SELECT 1 FROM expert_${kind}`;", kinds: ["spelling_table"] },
  { name: "tabellnavn bygget av prefikset `expert_` og en variabel (sammensatt streng)", text: 'export const t = (kind: string) => "expert_" + kind;', kinds: ["spelling_table"] },
  { name: "den hash-kjedede overgangstabellen", text: 'export const sql = "SELECT seq FROM expert_version_transitions ORDER BY seq";', kinds: ["spelling_table"] },
  { name: "tilbakekallingstabellen", text: 'export const sql = "DELETE FROM expert_recall_events";', kinds: ["spelling_table"] },
  { name: "experts i SQL-posisjon (FROM)", text: 'export const sql = "SELECT expert_id FROM experts WHERE tenant_id = $1";', kinds: ["spelling_table"] },
  { name: "experts i SQL-posisjon (INSERT INTO, store bokstaver)", text: 'export const sql = "INSERT INTO EXPERTS (expert_id) VALUES ($1)";', kinds: ["spelling_table"] },
  { name: "experts i SQL-posisjon (UPDATE)", text: 'export const sql = "UPDATE experts SET domain = $1";', kinds: ["spelling_table"] },
  { name: "experts i SQL-posisjon (JOIN)", text: 'export const sql = "SELECT 1 FROM x JOIN experts e ON e.expert_id = x.expert_id";', kinds: ["spelling_table"] },
  { name: "experts med skjemaprefiks", text: 'export const sql = "SELECT 1 FROM public.experts";', kinds: ["spelling_table"] },
  { name: "experts med anførselstegn", text: 'export const sql = \'SELECT 1 FROM "experts"\';', kinds: ["spelling_table"] },
  { name: "TRUNCATE experts", text: 'export const sql = "TRUNCATE experts";', kinds: ["spelling_table"] }
];

/** Ting som IKKE er en vei inn og ikke skal felle vakten (kommentarer, søsterfiler med navn som ligner, vanlig engelsk, regulære uttrykk, bokstavelige imports av andre pakker). */
const HARMLESS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "en kommentar som nevner pakken og tabellene", text: '// se @jarvis/expert-registry/writer og expert_versions\n/* expert_claims, FROM experts */\nexport const x = 1;' },
  { name: "søsterfilene i apps/api/src (navn med bindestrek, ingen sti inn i pakken)", text: 'import { runExpertRegistryCli } from "./expert-registry-cli.ts";\nexport const y = runExpertRegistryCli;' },
  { name: "bokstavelig dynamisk import og typeimport av en annen pakke", text: 'export async function z(): Promise<unknown> {\n  const { chromium } = await import("playwright");\n  return chromium;\n}\nexport type B = import("playwright").Browser;' },
  { name: "bokstavelig require", text: 'declare const require: (name: string) => unknown;\nexport const fs = require("node:fs");' },
  { name: "ordet experts i vanlig tekst uten SQL-posisjon", text: 'export const label = "ask the experts";\nexport const key = "experts";' },
  { name: "regulært uttrykk som nevner tabellen (ikke en streng)", text: "export const re = /expert_versions/;" },
  { name: "en annen tabell med lignende navn", text: 'export const sql = "SELECT 1 FROM expert_versions_archive, expertise_notes, my_experts_view";' },
  { name: "biter som slås sammen men ikke danner et registernavn (SQL og en import av en lokal fil)", text: 'export const q = "SELECT 1 FROM " + "tenants";\nexport const load = (): Promise<unknown> => import("./local" + ".ts");' },
  { name: "en mal med bokstavelige innsettinger som ikke danner et registernavn", text: 'export const t = `a${"b"}c`;' },
  { name: "escape-sekvenser som ikke danner et registernavn", text: `export const s = "tab${BS}t, linjeskift${BS}n og ${BS}x41";` }
];

describe("vakten fanger de skjulte veiene (mutantfiler) og kun dem", () => {
  const importerHit = (text: string): boolean => importsOf(text, "variant.ts").some((r) => r.specifier !== null && (isPackageSpecifier(r.specifier) || isInternalPath(r.specifier) || isSupportPath(r.specifier)));

  it.each(VARIANTS.map((v) => ({ ...v })))("$name: felles av vakten", ({ text, needs }) => {
    const kinds = new Set(registryEscapes(text, "variant.ts").map((e) => e.kind));
    for (const kind of needs) expect(kinds.has(kind), kind).toBe(true);
    // og de som alltid ble fanget av importørlisten er det fortsatt
    if (needs.length === 1 && needs[0] === "spelling_package") expect(importerHit(text)).toBe(true);
  });

  it.each(SINGLES.map((v) => ({ ...v })))("$name: gir nøyaktig den ene veien", ({ text, kinds }) => {
    expect(registryEscapes(text, "single.ts").map((e) => e.kind)).toEqual([...kinds]);
  });

  it.each(HARMLESS.map((v) => ({ ...v })))("$name: gir ingen treff", ({ text }) => {
    expect(registryEscapes(text, "harmless.ts")).toEqual([]);
    expect(importerHit(text)).toBe(false);
  });

  it("treffene bærer linjenummer og slags, aldri selve strengen", () => {
    const found = registryEscapes('const a = 1;\nexport const sql = "SELECT 1 FROM expert_versions";\n', "line.ts");
    expect(found).toEqual([{ kind: "spelling_table", line: 2, what: "table" }]);
    expect(JSON.stringify(found)).not.toContain("SELECT");
  });

  it("den samlede analysen (`analyse`, som skanner hele repoet) gir nøyaktig det `importsOf` og `registryEscapes` gir hver for seg, for alle fiksturene", () => {
    for (const f of [...VARIANTS, ...SINGLES, ...HARMLESS]) {
      expect(analyse(f.text, "fixture.ts"), f.name).toEqual({ imports: importsOf(f.text, "fixture.ts"), escapes: registryEscapes(f.text, "fixture.ts") });
    }
  });
});

describe("sammenslåing av bokstavelige biter til én verdi", () => {
  const FOLDED: ReadonlyArray<{ code: string; value: string | null }> = [
    { code: '"a"', value: "a" },
    { code: "`a`", value: "a" },
    { code: '"a" + "b"', value: "ab" },
    { code: "'a' + `b` + \"c\"", value: "abc" },
    { code: '"a" + ("b" + "c")', value: "abc" },
    { code: '("a" + "b")', value: "ab" },
    { code: '("a" + "b") as const', value: "ab" },
    { code: '"a" satisfies string', value: "a" },
    { code: '<string>"a"', value: "a" },
    { code: '"a"!', value: "a" },
    { code: '`x${"y"}z`', value: "xyz" },
    { code: '`${"a"}${"b"}`', value: "ab" },
    { code: '`x${"y" + "z"}w`', value: "xyzw" },
    { code: '`x${`y${"z"}`}`', value: "xyz" },
    { code: '"a" + b', value: null },
    { code: 'a + "b"', value: null },
    { code: '"a" + 1', value: null },
    { code: '"a" - "b"', value: null },
    { code: '"a" + ("b" + c)', value: null },
    { code: "`x${y}z`", value: null },
    { code: '`x${"y" + z}`', value: null },
    { code: '["a", "b"].join("")', value: null },
    { code: '"a".concat("b")', value: null },
    { code: "b", value: null },
    { code: "1", value: null }
  ];

  it.each(FOLDED.map((c) => ({ ...c })))("$code gir $value", ({ code, value }) => {
    expect(foldExpression(code)).toBe(value);
  });
});

describe("selve skanningen (de samme funksjonene som kontrollerer repoet) ser veiene som ikke står i klartekst", () => {
  const synth = (files: Readonly<Record<string, string>>): Scanned[] => scan(Object.entries(files).map(([path, text]) => ({ path, text })));
  const CLEAN = "export const clean = 1;\n";
  const HEX_IMPORT = `import { registryStatus } from "@jarvis/expert${BS}x2dregistry";\nexport const probe = registryStatus;\n`;
  const SPLIT_IMPORT = 'export const probe = (): Promise<unknown> => import("@jarvis/expert" + "-registry");\n';
  const COMPUTED_IMPORT = 'const parts = ["..", "..", "somewhere", "src", "index.ts"];\nexport const probe = (): Promise<unknown> => import(parts.join("/"));\n';
  const SPLIT_TABLE = 'export const head = "SELECT version_id FROM ex" + "pert_ver" + "sions WHERE tenant_id = $1";\n';
  /** De to andre api-inngangene, rene (`connectionProblems` krever at alle tre finnes). */
  const cleanEntries = { "apps/api/src/main.ts": CLEAN, "apps/api/src/worker-main.ts": CLEAN } as const;

  it("en ren filmengde gir ingen treff i noen av kontrollene (fiksturene under er ikke vakuøse)", () => {
    const files = synth({ ...cleanEntries, "apps/api/src/server.ts": CLEAN, "modules/memory/src/zz.ts": CLEAN });
    expect(importHitsOf(files)).toEqual({ hits: [], supportHits: [] });
    expect(escapesIn(["spelling_package", "spelling_table", ...DYNAMIC_KINDS], files)).toEqual([]);
    expect(dynamicLoadsIn(files)).toEqual([]);
    expect(connectionProblems(files)).toEqual([]);
  });

  it("en import med escape-sekvens i pakkenavnet er en import av pakken: importørlistene, api-inngangene og delene som aldri kan importere den ser den", () => {
    const files = synth({ ...cleanEntries, "apps/api/src/server.ts": HEX_IMPORT, "modules/tool-gateway/src/zz.ts": HEX_IMPORT, "modules/memory/src/zz.ts": CLEAN });
    const { hits } = importHitsOf(files);
    expect(hits.map((h) => `${h.file} -> ${h.specifier}`)).toEqual(["apps/api/src/server.ts -> @jarvis/expert-registry", "modules/tool-gateway/src/zz.ts -> @jarvis/expert-registry"]);
    expect(importersOf(hits, (h) => isReaderSpecifier(h.specifier))).toEqual(["apps/api/src/server.ts", "modules/tool-gateway/src/zz.ts"]);
    expect(hits.filter((h) => NEVER_IMPORT_ROOTS.some((root) => h.file.startsWith(`${root}/`))).map((h) => h.file)).toEqual(["modules/tool-gateway/src/zz.ts"]);
    expect(connectionProblems(files)).toEqual(["server.ts: importerer @jarvis/expert-registry", "server.ts:1:spelling_package"]);
    expect(filesOf(escapesIn(["spelling_package"], files))).toEqual(["apps/api/src/server.ts", "modules/tool-gateway/src/zz.ts"]);
  });

  it("en dynamisk import med spesifieren slått sammen av biter er en import av pakken, ikke en ukjent beregnet lasting", () => {
    const files = synth({ ...cleanEntries, "apps/api/src/server.ts": SPLIT_IMPORT });
    const { hits } = importHitsOf(files);
    expect(hits.map((h) => `${h.file} -> ${h.specifier}`)).toEqual(["apps/api/src/server.ts -> @jarvis/expert-registry"]);
    expect(connectionProblems(files)).toEqual(["server.ts: importerer @jarvis/expert-registry", "server.ts:1:spelling_package"]);
    expect(dynamicLoadsIn(files)).toEqual([]);
  });

  it.each(UNCONNECTED.map((name) => ({ name })))("$name: en import av pakken akkurat i denne inngangen fanges (de to andre er rene)", ({ name }) => {
    const files = synth(Object.fromEntries(UNCONNECTED.map((n) => [`apps/api/src/${n}`, n === name ? HEX_IMPORT : CLEAN])));
    expect(connectionProblems(files)).toEqual([`${name}: importerer @jarvis/expert-registry`, `${name}:1:spelling_package`]);
  });

  it("beregnet lasting fanges i `src` i alle apper, moduler og pakker (ikke bare i de seks delene), og ikke i test- og skriptmapper", () => {
    const files = synth({
      "modules/memory/src/zz.ts": COMPUTED_IMPORT,
      "packages/provider-adapters/src/zz.ts": COMPUTED_IMPORT,
      "apps/web/src/zz.ts": COMPUTED_IMPORT,
      "modules/memory/test/zz.test.ts": COMPUTED_IMPORT,
      "modules/memory/scripts/zz.ts": COMPUTED_IMPORT
    });
    expect(dynamicLoadsIn(files)).toEqual(["modules/memory/src/zz.ts:2:non_literal_import", "packages/provider-adapters/src/zz.ts:2:non_literal_import", "apps/web/src/zz.ts:2:non_literal_import"]);
    expect(escapesIn(DYNAMIC_KINDS, files)).toHaveLength(5);
  });

  it("en listet unntaksfil slipper gjennom kun med NØYAKTIG det listede antallet beregnede lastinger: ett treff til i den, eller det samme i en annen fil i samme pakke, fanges", () => {
    const TWO_COMPUTED = `${COMPUTED_IMPORT}export const second = (): Promise<unknown> => import(parts.join("/"));\n`;
    const files = synth({ "modules/system/src/profile.ts": COMPUTED_IMPORT, "modules/system/src/log-scanner.ts": TWO_COMPUTED, "modules/system/src/other.ts": COMPUTED_IMPORT });
    expect(dynamicLoadsIn(files)).toEqual(["modules/system/src/log-scanner.ts:2:non_literal_import", "modules/system/src/log-scanner.ts:3:non_literal_import", "modules/system/src/other.ts:2:non_literal_import"]);
    // akkurat det listede antallet i begge listede filer gir ingen treff
    expect(dynamicLoadsIn(synth({ "modules/system/src/profile.ts": COMPUTED_IMPORT, "modules/system/src/log-scanner.ts": COMPUTED_IMPORT }))).toEqual([]);
  });

  it("alle tre slags beregnet lasting (import, require og createRequire) teller som beregnet lasting i produksjonskode", () => {
    const files = synth({
      "modules/policy/src/a.ts": COMPUTED_IMPORT,
      "modules/policy/src/b.ts": 'declare const require: (name: string) => unknown;\nexport const probe = require(String(Date.now()));\n',
      "modules/policy/src/c.ts": 'import { createRequire } from "node:module";\nexport const probe = createRequire(import.meta.url);\n'
    });
    expect(dynamicLoadsIn(files)).toEqual(["modules/policy/src/a.ts:2:non_literal_import", "modules/policy/src/b.ts:2:non_literal_require", "modules/policy/src/c.ts:1:create_require", "modules/policy/src/c.ts:2:create_require"]);
  });

  it("et tabellnavn delt i biter fanges i hele treet, også i en fil som ikke har ordet i klartekst", () => {
    const files = synth({ "modules/memory/src/zz.ts": SPLIT_TABLE, "modules/memory/src/ok.ts": CLEAN });
    expect(SPLIT_TABLE.includes("expert")).toBe(false);
    expect(escapesIn(["spelling_table"], files)).toEqual(["modules/memory/src/zz.ts:1:spelling_table"]);
  });

  it("pakkenavnet med en escape-sekvens i en vanlig streng (ikke en import) fanges som stavemåte", () => {
    const files = synth({ "modules/memory/src/zz.ts": `export const p = "expert${BS}x2dregistry/writer";\n`, "modules/memory/src/ok.ts": CLEAN });
    expect(escapesIn(["spelling_package"], files)).toEqual(["modules/memory/src/zz.ts:1:spelling_package"]);
  });
});

describe("strengtokener (SQL-skrivevakten og api-vakten)", () => {
  const valuesOf = (code: string): string[] => stringsOf(code, "t.ts").map((s) => s.value);

  it("biter slått sammen med pluss eller i en mal med bokstavelige innsettinger er ÉN verdi; det som ikke kan slås sammen beholder bitene", () => {
    expect(valuesOf('const a = "UPDATE x " + "SET a = 1";')).toEqual(["UPDATE x SET a = 1"]);
    expect(valuesOf('const b = `UPDATE ${"x"} SET a = 1`;')).toEqual(["UPDATE x SET a = 1"]);
    expect(valuesOf('const c = "UPDATE x " + y + " SET a = 1";')).toEqual(["UPDATE x ", " SET a = 1"]);
    expect(valuesOf("const d = `UPDATE ${y} SET a = 1`;")).toEqual(["UPDATE ", " SET a = 1"]);
  });

  it("en skrivesetning delt i biter ses av SQL-skrivevakten, og en ordinær lesing gjør det ikke", () => {
    expect(valuesOf('const q = "INSERT " + "INTO t (a) VALUES ($1)";').some((v) => WRITE_SQL.test(v))).toBe(true);
    expect(valuesOf('const q = "SELECT a FROM " + "t";').some((v) => WRITE_SQL.test(v))).toBe(false);
  });
});

const AMBIENT: ReadonlyArray<{ name: string; text: string; kinds: readonly AmbientKind[] }> = [
  { name: "process.env", text: 'export const flag = process.env["JARVIS_EXPERTISE"];', kinds: ["process"] },
  { name: "process med punkt", text: "export const cwd = process.cwd();", kinds: ["process"] },
  { name: "globalThis.process", text: "export const p = globalThis.process;", kinds: ["global_this"] },
  { name: "fetch", text: 'export const r = () => fetch("https://example.invalid/");', kinds: ["fetch"] },
  { name: "eval", text: 'export const e = () => eval("1 + 1");', kinds: ["eval"] },
  { name: "new Function", text: 'export const f = new Function("return 1");', kinds: ["function_ctor"] },
  { name: "Function uten new", text: 'export const g = Function("return 1")();', kinds: ["function_ctor"] },
  { name: "require", text: 'declare const require: (name: string) => unknown;\nexport const fs = require("node:fs");', kinds: ["require"] }
];

const AMBIENT_HARMLESS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "en egenskap som heter process", text: "const job = { process: 1 };\nexport const n = job.process;" },
  { name: "funksjoner med navn som ligner (fetchRows, evaluate)", text: "const fetchRows = () => 1;\nconst evaluate = () => 2;\nexport const a = fetchRows() + evaluate();" },
  { name: "kommentar og streng som nevner process.env", text: '// process.env.JARVIS_EXPERTISE\nexport const doc = "process.env, globalThis, fetch(), eval()";' },
  { name: "en egenskap som heter globalThis", text: "const holder = { globalThis: 1 };\nexport const v = holder.globalThis;" },
  { name: "et klassemedlem og en metode som heter globalThis", text: "export class Holder {\n  globalThis = 1;\n  other(): number {\n    return this.globalThis;\n  }\n}\nexport const o = { globalThis() { return 2; } };" }
];

describe("detektoren for omgivelsesautoritet", () => {
  it.each(AMBIENT.map((v) => ({ ...v })))("$name: gir nøyaktig det ene treffet", ({ text, kinds }) => {
    expect(ambientUse(text, "ambient.ts").map((a) => a.kind)).toEqual([...kinds]);
  });

  it.each(AMBIENT_HARMLESS.map((v) => ({ ...v })))("$name: gir ingen treff", ({ text }) => {
    expect(ambientUse(text, "harmless.ts")).toEqual([]);
  });
});

const WRITE_SQL_CASES: ReadonlyArray<{ sql: string; write: boolean }> = [
  { sql: "INSERT INTO expert_versions (a) VALUES ($1)", write: true },
  { sql: "update expert_versions set state = $1", write: true },
  { sql: "UPDATE public.experts SET domain = $1", write: true },
  { sql: "DELETE FROM expert_claims WHERE tenant_id = $1", write: true },
  { sql: "TRUNCATE expert_sources", write: true },
  { sql: "ALTER TABLE experts DISABLE TRIGGER ALL", write: true },
  { sql: "DROP TRIGGER x ON expert_versions", write: true },
  { sql: "CREATE TABLE y (a int)", write: true },
  { sql: "GRANT ALL ON experts TO PUBLIC", write: true },
  { sql: "SELECT 1 FROM tenants WHERE tenant_id = $1", write: false },
  { sql: "SELECT set_config('jarvis.memory_space_id', $1, true)", write: false },
  { sql: "SELECT 1 FROM person_tenants pt WHERE pt.person_id = $1", write: false }
];

describe("detektoren for SQL-skriving", () => {
  it.each(WRITE_SQL_CASES.map((v) => ({ ...v })))("$sql", ({ sql, write }) => {
    expect(WRITE_SQL.test(sql)).toBe(write);
  });
});

describe("vitest-aliasene (rotens vitest.config.ts)", () => {
  const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");

  it("har begge aliasene, med subpath-en FØR hovedinngangen (ellers sluker prefikset subpath-en)", () => {
    const writerAt = config.indexOf('"@jarvis/expert-registry/writer"');
    const mainAt = config.indexOf('"@jarvis/expert-registry"');
    expect(writerAt).toBeGreaterThan(-1);
    expect(mainAt).toBeGreaterThan(-1);
    expect(writerAt).toBeLessThan(mainAt);
    expect(config).toContain("modules/expert-registry/src/writer.ts");
    expect(config).toContain("modules/expert-registry/src/index.ts");
  });
});
