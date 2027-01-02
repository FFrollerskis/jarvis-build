import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { CACHE_REGISTER_PATH, ORG_STATUSES } from "./mc8b-cache-register.ts";
import { REGISTER_PATH as RETRIEVAL_REGISTER_PATH } from "./mc8b-retrieval-register.ts";
import { ROOT, sourceFilesUnder } from "./mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA8): lesing og kontroll av `config/security/isolation-matrix.json`. Ren logikk (ingen sideeffekter utenom filleseren som kan byttes ut), slik at selvtestene kan mate den med
 * syntetiske registre, tabellklasser og testfiler og vise at hver regel faktisk feller.
 *
 * Matrisen er MASKINLESBAR og enkel (SYS1b og MC13d leser den): `surfaces[]` med `id`, `status` (PROVEN_HERMETIC | PARTIAL | NOT_BUILT), `proof`, `tests`, `gaps`, `limits`, `not_verified`.
 * «PROVEN_HERMETIC» betyr bevist i hermetiske tester (embedded Postgres, ingen ekte leverandør eller NAS) og er IKKE verifisert i drift: det som trenger et ekte miljø står i `not_verified`.
 *
 * Reglene (hver har en kode i feilteksten):
 *  X1 format: skjema, kjente nøkler, unike id-er, gyldig status, de påkrevde flatene finnes;
 *  X2 tester: hver oppførte testfil finnes, ligger der vitest plukker den opp, har testtilfeller og er ikke betingelsesløst hoppet over;
 *  X3 statusens ærlighet: PROVEN_HERMETIC uten hull, PARTIAL med hull og minst ett bevis, NOT_BUILT uten tester og med en begrunnelse;
 *  X4 retrieval: hver inngang i retrieval-registeret hører til nøyaktig én flate, hver PARTIAL-inngang er et hull i flaten sin, og hver skannerrot er tildelt en flate;
 *  X5 tabeller: koblede tabeller finnes og er ORG_OWNED; en retrieval-flates tabeller er NØYAKTIG de ORG-tabellene kilden dens leser/skriver (en ny tabell i retrieval-koden feller vakten);
 *  X6 cache: hver org-avhengige cache i cache-registeret har en kjent status, og hver DEFERRED-cache er et hull i `cache_keys`;
 *  X7 logger: rå console-kall i baselinen er et hull i `logs`, og hullet forsvinner først når baselinen er tom;
 *  X8 forankring: den pinnede statusen og kjernebeviset (ankertester) per flate står fast (en oppgradering er en synlig endring i testkoden, ikke bare i JSON-en);
 *  X9 registre: hvert oppførte register finnes og har riktig skjema-id.
 */
export const MATRIX_PATH = "config/security/isolation-matrix.json";
export const MATRIX_SCHEMA = "jarvis.isolation-matrix/1";
export const MATRIX_STATUSES = ["PROVEN_HERMETIC", "PARTIAL", "NOT_BUILT"] as const;
export type MatrixStatus = (typeof MATRIX_STATUSES)[number];

/** Flatene briefen krever (+ de MC-8b selv la til). En flate kan ikke fjernes stille. */
export const REQUIRED_SURFACES = [
  "db_escape", "memory_retrieval", "knowledge_retrieval", "vision_retrieval", "conversation_context_retrieval", "object_storage", "secret_resolution",
  "org_session_tampering", "cache_keys", "policy_rules", "logs", "restore", "cross_org_shares", "domain_module_reads"
] as const;
/** Flater som dekker ALLE ORG_OWNED-tabeller på klassenivå (database-/restore-beviset), ikke med en liste. Kun disse får `all_org_owned`. */
export const WHOLE_DATABASE_SURFACES: readonly string[] = ["db_escape", "restore"];

export const LOG_BASELINE_PATH = "config/security/log-sink-baseline.json";
export const RUNBOOK_PATH = "docs/runbooks/WPMC8B_ISOLATION_PROOF.md";
const REGISTER_SCHEMAS: Readonly<Record<string, string>> = {
  [RETRIEVAL_REGISTER_PATH]: "jarvis.retrieval-register/1",
  [CACHE_REGISTER_PATH]: "jarvis.cache-register/1",
  [LOG_BASELINE_PATH]: "jarvis.log-sink-baseline/1"
};

export interface MatrixGap {
  /** Valgfri peker: en retrieval-inngang (`memory:MemoryJsonExporter`), en cache-rad (`fil::symbol`) eller en fil (`config/security/log-sink-baseline.json`). */
  ref?: string;
  text: string;
  followup?: string;
}
export interface MatrixSurface {
  id: string;
  title: string;
  owner_wp: string;
  status: MatrixStatus;
  wiring: string;
  proof: string;
  tests: string[];
  registers?: string[];
  retrieval?: { entry_id_prefixes: string[]; scan_paths: string[] };
  tables?: { all_org_owned?: boolean; names?: string[] };
  gaps: MatrixGap[];
  limits: string[];
  not_verified: string[];
}
export interface Matrix {
  schema: string;
  wp: string;
  description: string;
  runbook?: string;
  statuses: string[];
  surfaces: MatrixSurface[];
}

/** Det den pinnede (i testkoden, ikke i JSON) sannheten om en flate er: status og kjernebeviset som alltid skal stå i `tests`. */
export interface PinnedSurface {
  status: MatrixStatus;
  anchors: readonly string[];
}

export interface MatrixInputs {
  retrievalEntries: ReadonlyArray<{ id: string; status: string }>;
  retrievalScan: { roots: readonly string[]; files: readonly string[] };
  cacheRows: ReadonlyArray<{ id: string; status: string }>;
  logRawSites: Readonly<Record<string, number>>;
  /** tabell -> klasse (ORG_OWNED, USER_OWNED, PLATFORM, GLOBAL), slik MC8a løser dem. */
  classes: ReadonlyMap<string, string>;
  /** ORG-tabellene som SQL-literalene under disse stiene nevner. */
  tablesReferenced: (paths: readonly string[]) => ReadonlySet<string>;
  /** Filtekst relativt til repo-roten, `undefined` = filen finnes ikke. */
  fileText: (rel: string) => string | undefined;
  /** Skjema-id for et register (`undefined` = filen finnes ikke eller har ingen). */
  registerSchema: (rel: string) => string | undefined;
}
export interface MatrixOptions {
  pinned?: Readonly<Record<string, PinnedSurface>>;
  /** Kontrollér at runbooken nevner hver flate (settes når runbooken finnes). */
  checkRunbook?: boolean;
}

export function loadMatrix(): Matrix {
  return JSON.parse(readFileSync(join(ROOT, MATRIX_PATH), "utf8")) as Matrix;
}

export function readText(rel: string): string | undefined {
  const abs = join(ROOT, rel);
  return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
}

/**
 * Tabellnavnene en SQL-literal nevner: `FROM|JOIN|INTO|UPDATE [ONLY] [public.]<tabell>`. Begrensning (dokumentert i runbooken): en tabell som settes inn i SQL-en fra en konstant (`FROM ${table}`) eller
 * bygges av tegnkoder sees ikke; en hel streng som bare ER et tabellnavn teller bevisst ikke (ordlister og sti-segmenter gir falske treff). Skanneren er en snubletråd for en NY tabell i retrieval-koden, ikke et bevis.
 */
const SQL_TABLE_REF = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:ONLY\s+)?(?:public\.)?"?([a-z][a-z0-9_]*)"?/gi;

export function tablesInSourceText(rel: string, text: string, candidates: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const take = (literal: string): void => {
    for (const match of literal.matchAll(SQL_TABLE_REF)) {
      const name = (match[1] as string).toLowerCase();
      if (candidates.has(name)) found.add(name);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      take(node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      take([node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" "));
      node.templateSpans.forEach((span) => visit(span.expression));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Kildefilene (ikke tester) under stiene, og ORG-tabellene de nevner i SQL. */
export function liveTablesReferenced(candidates: ReadonlySet<string>): (paths: readonly string[]) => Set<string> {
  return (paths) => {
    const found = new Set<string>();
    for (const file of [...new Set(paths.flatMap((p) => sourceFilesUnder(p)))]) {
      const text = readText(file);
      if (text === undefined) continue;
      for (const table of tablesInSourceText(file, text, candidates)) found.add(table);
    }
    return found;
  };
}

/** Samme mønster som `vitest.config.ts`: kun disse filene kjøres av `pnpm test`/CI. */
const VITEST_INCLUDE = [/^(?:apps|packages|modules)\/[^/]+\/test\/.+\.test\.ts$/, /^ops\/[^/]+\/test\/.+\.test\.mjs$/];
const TEST_CASE = /\b(?:it|test)\s*\(|\b(?:it|test)\.each\b/;
const UNCONDITIONAL_SKIP = /\b(?:it|test|describe)\.(?:skip|todo)\b|\b(?:xit|xtest|xdescribe)\s*\(/;
const RETRIEVAL_ID_FORM = /^(?:memory|knowledge|vision|conversation-graph|core|context|commitments|tool|app):/;
const CACHE_ID_FORM = /^[A-Za-z0-9_./-]+\.ts::/;
const SURFACE_KEYS = new Set(["id", "title", "owner_wp", "status", "wiring", "proof", "tests", "registers", "retrieval", "tables", "gaps", "limits", "not_verified"]);
const TOP_KEYS = new Set(["schema", "wp", "description", "runbook", "statuses", "surfaces"]);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

/** Alle brudd mellom matrisen og virkeligheten (tom liste = grønt). */
export function checkMatrix(matrix: Matrix, inputs: MatrixInputs, options: MatrixOptions = {}): string[] {
  const problems: string[] = [];
  const surfaces = Array.isArray(matrix.surfaces) ? matrix.surfaces : [];

  // ---- X1: format ----
  if (matrix.schema !== MATRIX_SCHEMA) problems.push(`X1: ukjent skjema ${String(matrix.schema)}`);
  if (matrix.wp !== "WP-MC8b") problems.push("X1: wp må være WP-MC8b");
  if (typeof matrix.description !== "string" || matrix.description.trim().length < 40) problems.push("X1: description mangler");
  if (JSON.stringify(matrix.statuses) !== JSON.stringify([...MATRIX_STATUSES])) problems.push("X1: statuses må være nøyaktig PROVEN_HERMETIC, PARTIAL, NOT_BUILT");
  for (const key of Object.keys(matrix)) if (!TOP_KEYS.has(key)) problems.push(`X1: ukjent toppnøkkel ${key}`);
  if (!Array.isArray(matrix.surfaces) || surfaces.length === 0) problems.push("X1: surfaces mangler");
  const ids = new Set<string>();
  for (const surface of surfaces) {
    const where = `flate ${String(surface.id)}`;
    if (typeof surface.id !== "string" || !/^[a-z][a-z0-9_]*$/.test(surface.id)) problems.push(`X1: ${where}: ugyldig id`);
    if (ids.has(surface.id)) problems.push(`X1: duplisert flate ${surface.id}`);
    ids.add(surface.id);
    for (const key of Object.keys(surface)) if (!SURFACE_KEYS.has(key)) problems.push(`X1: ${where}: ukjent nøkkel ${key}`);
    if (typeof surface.title !== "string" || surface.title.trim().length < 10) problems.push(`X1: ${where}: title mangler`);
    if (typeof surface.owner_wp !== "string" || !/^WP-[A-Za-z0-9-]+$/.test(surface.owner_wp)) problems.push(`X1: ${where}: owner_wp mangler`);
    if (!(MATRIX_STATUSES as readonly string[]).includes(surface.status)) problems.push(`X1: ${where}: ugyldig status ${String(surface.status)}`);
    if (typeof surface.wiring !== "string" || surface.wiring.trim().length < 10) problems.push(`X1: ${where}: wiring mangler`);
    if (typeof surface.proof !== "string" || surface.proof.trim().length < 40) problems.push(`X1: ${where}: proof mangler (minst 40 tegn)`);
    if (!isStringArray(surface.tests)) problems.push(`X1: ${where}: tests må være en liste med tekst`);
    if (!Array.isArray(surface.gaps)) problems.push(`X1: ${where}: gaps må være en liste`);
    if (!isStringArray(surface.limits)) problems.push(`X1: ${where}: limits må være en liste med tekst`);
    if (!isStringArray(surface.not_verified)) problems.push(`X1: ${where}: not_verified må være en liste med tekst`);
    for (const gap of Array.isArray(surface.gaps) ? surface.gaps : []) {
      if (typeof gap.text !== "string" || gap.text.trim().length < 20) problems.push(`X1: ${where}: et hull mangler tekst (minst 20 tegn)`);
      for (const key of Object.keys(gap)) if (!["ref", "text", "followup"].includes(key)) problems.push(`X1: ${where}: ukjent hull-nøkkel ${key}`);
      if (gap.followup !== undefined && (typeof gap.followup !== "string" || gap.followup.trim().length < 5)) problems.push(`X1: ${where}: ugyldig followup`);
    }
    for (const line of [...(isStringArray(surface.limits) ? surface.limits : []), ...(isStringArray(surface.not_verified) ? surface.not_verified : [])]) {
      if (line.trim().length < 15) problems.push(`X1: ${where}: for kort limits/not_verified-linje «${line}»`);
    }
  }
  for (const id of REQUIRED_SURFACES) if (!ids.has(id)) problems.push(`X1: den påkrevde flaten ${id} mangler`);
  const byId = new Map(surfaces.map((s) => [s.id, s]));

  // ---- X2: testfiler ----
  for (const surface of surfaces) {
    if (!isStringArray(surface.tests)) continue;
    const seen = new Set<string>();
    for (const test of surface.tests) {
      const where = `${surface.id}: ${test}`;
      if (seen.has(test)) problems.push(`X2: ${where} er oppført to ganger`);
      seen.add(test);
      if (test.startsWith("/") || test.includes("..") || test.includes("\\")) {
        problems.push(`X2: ${where} er ikke en repo-relativ sti`);
        continue;
      }
      if (!VITEST_INCLUDE.some((re) => re.test(test))) {
        problems.push(`X2: ${where} ligger ikke der vitest plukker opp tester (vitest.config.ts include)`);
        continue;
      }
      const text = inputs.fileText(test);
      if (text === undefined) problems.push(`X2: testfilen ${where} finnes ikke`);
      else {
        if (!TEST_CASE.test(text)) problems.push(`X2: ${where} har ingen testtilfeller (it/test)`);
        if (UNCONDITIONAL_SKIP.test(text)) problems.push(`X2: ${where} har en betingelsesløst hoppet over eller utsatt test (skip/todo)`);
      }
    }
  }

  // ---- X3: statusens ærlighet ----
  for (const surface of surfaces) {
    if (!Array.isArray(surface.gaps) || !isStringArray(surface.tests)) continue;
    const gaps = surface.gaps.length;
    const tests = surface.tests.length;
    if (surface.status === "PROVEN_HERMETIC") {
      if (tests === 0) problems.push(`X3: ${surface.id}: PROVEN_HERMETIC uten en eneste test`);
      if (gaps > 0) problems.push(`X3: ${surface.id}: PROVEN_HERMETIC kan ikke ha hull (${gaps} oppført): sett PARTIAL eller fjern hullet`);
    } else if (surface.status === "PARTIAL") {
      if (tests === 0) problems.push(`X3: ${surface.id}: PARTIAL uten en eneste test (da er flaten NOT_BUILT)`);
      if (gaps === 0) problems.push(`X3: ${surface.id}: PARTIAL uten hull (da er flaten PROVEN_HERMETIC)`);
    } else if (surface.status === "NOT_BUILT") {
      if (tests > 0) problems.push(`X3: ${surface.id}: NOT_BUILT kan ikke ha tester (${tests} oppført)`);
      if (gaps === 0) problems.push(`X3: ${surface.id}: NOT_BUILT uten begrunnelse (hull)`);
    }
  }

  // ---- X4: retrieval ----
  const retrievalSurfaces = surfaces.filter((s) => s.retrieval !== undefined);
  for (const surface of retrievalSurfaces) {
    const r = surface.retrieval as NonNullable<MatrixSurface["retrieval"]>;
    if (!isStringArray(r.entry_id_prefixes) || r.entry_id_prefixes.length === 0) problems.push(`X4: ${surface.id}: retrieval.entry_id_prefixes mangler`);
    if (!isStringArray(r.scan_paths) || r.scan_paths.length === 0) problems.push(`X4: ${surface.id}: retrieval.scan_paths mangler`);
    if (!(surface.registers ?? []).includes(RETRIEVAL_REGISTER_PATH)) problems.push(`X4: ${surface.id}: registers må nevne ${RETRIEVAL_REGISTER_PATH}`);
  }
  const ownerOfEntry = new Map<string, MatrixSurface>();
  for (const entry of inputs.retrievalEntries) {
    const owners = retrievalSurfaces.filter((s) => (s.retrieval?.entry_id_prefixes ?? []).some((p) => typeof p === "string" && p.length > 0 && entry.id.startsWith(p)));
    if (owners.length === 0) problems.push(`X4: retrieval-inngangen ${entry.id} er ikke koblet til noen flate (legg prefikset i en flates retrieval.entry_id_prefixes)`);
    else if (owners.length > 1) problems.push(`X4: retrieval-inngangen ${entry.id} hører til flere flater (${owners.map((o) => o.id).join(", ")})`);
    else ownerOfEntry.set(entry.id, owners[0] as MatrixSurface);
  }
  for (const surface of retrievalSurfaces) {
    for (const prefix of surface.retrieval?.entry_id_prefixes ?? []) {
      if (!inputs.retrievalEntries.some((e) => e.id.startsWith(prefix))) problems.push(`X4: ${surface.id}: prefikset ${prefix} treffer ingen retrieval-inngang (dødt prefiks)`);
    }
  }
  for (const entry of inputs.retrievalEntries) {
    const owner = ownerOfEntry.get(entry.id);
    if (owner === undefined || entry.status !== "PARTIAL") continue;
    if (owner.status === "PROVEN_HERMETIC") problems.push(`X4: ${owner.id} er PROVEN_HERMETIC men ${entry.id} er PARTIAL i retrieval-registeret`);
    if (!owner.gaps.some((g) => g.ref === entry.id)) problems.push(`X4: ${owner.id}: mangler hull med ref ${entry.id} (PARTIAL i retrieval-registeret)`);
  }
  for (const surface of surfaces) {
    for (const gap of Array.isArray(surface.gaps) ? surface.gaps : []) {
      if (typeof gap.ref !== "string" || !RETRIEVAL_ID_FORM.test(gap.ref)) continue;
      const entry = inputs.retrievalEntries.find((e) => e.id === gap.ref);
      if (entry === undefined) problems.push(`X4: ${surface.id}: hullet peker på ${gap.ref} som ikke finnes i retrieval-registeret`);
      else if (entry.status !== "PARTIAL") problems.push(`X4: ${surface.id}: hullet ${gap.ref} er ikke lenger PARTIAL i retrieval-registeret: fjern hullet`);
      else if (ownerOfEntry.get(gap.ref)?.id !== surface.id) problems.push(`X4: ${surface.id}: hullet ${gap.ref} hører til en annen flate`);
    }
  }
  const assigned = new Map<string, string[]>();
  for (const surface of retrievalSurfaces) for (const path of surface.retrieval?.scan_paths ?? []) assigned.set(path, [...(assigned.get(path) ?? []), surface.id]);
  const wanted = [...inputs.retrievalScan.roots, ...inputs.retrievalScan.files];
  for (const path of wanted) {
    const owners = assigned.get(path) ?? [];
    if (owners.length === 0) problems.push(`X4: skannerroten ${path} i retrieval-registeret er ikke tildelt noen flate`);
    else if (owners.length > 1) problems.push(`X4: skannerroten ${path} er tildelt flere flater (${owners.join(", ")})`);
  }
  for (const path of assigned.keys()) if (!wanted.includes(path)) problems.push(`X4: scan_paths ${path} står ikke i retrieval-registerets skannerroter`);

  // ---- X5: tabeller ----
  for (const surface of surfaces) {
    const tables = surface.tables;
    if (tables === undefined) continue;
    for (const key of Object.keys(tables)) if (key !== "all_org_owned" && key !== "names") problems.push(`X5: ${surface.id}: ukjent tables-nøkkel ${key}`);
    const names = tables.names ?? [];
    if (!isStringArray(names)) {
      problems.push(`X5: ${surface.id}: tables.names må være en liste med tekst`);
      continue;
    }
    if (tables.all_org_owned === true) {
      if (!WHOLE_DATABASE_SURFACES.includes(surface.id)) problems.push(`X5: ${surface.id}: all_org_owned er forbeholdt ${WHOLE_DATABASE_SURFACES.join(" og ")}`);
      if (names.length > 0) problems.push(`X5: ${surface.id}: all_org_owned og names kan ikke kombineres`);
    } else if (WHOLE_DATABASE_SURFACES.includes(surface.id)) problems.push(`X5: ${surface.id}: må ha tables.all_org_owned=true`);
    if (names.join("|") !== [...names].sort().join("|")) problems.push(`X5: ${surface.id}: tables.names må være sortert (samme rekkefølge gir lesbare diffs)`);
    if (new Set(names).size !== names.length) problems.push(`X5: ${surface.id}: duplisert tabell i tables.names`);
    for (const name of names) {
      const cls = inputs.classes.get(name);
      if (cls === undefined) problems.push(`X5: ${surface.id}: tabellen ${name} finnes ikke i klassifiseringen (omdøpt eller fjernet?)`);
      else if (cls !== "ORG_OWNED") problems.push(`X5: ${surface.id}: tabellen ${name} er ${cls}, ikke ORG_OWNED`);
    }
    if (surface.retrieval !== undefined) {
      const orgTables = new Set([...inputs.classes].filter(([, cls]) => cls === "ORG_OWNED").map(([name]) => name));
      const referenced = [...inputs.tablesReferenced(surface.retrieval.scan_paths ?? [])].filter((t) => orgTables.has(t));
      for (const table of referenced) {
        if (!names.includes(table)) problems.push(`X5: ${surface.id}: kilden leser/skriver ORG-tabellen ${table}, men den er ikke koblet (legg den i tables.names og dekk den med en test)`);
      }
      for (const name of names) {
        if (!referenced.includes(name)) problems.push(`X5: ${surface.id}: tables.names har ${name}, men ingen SQL i ${(surface.retrieval.scan_paths ?? []).join(", ")} nevner den (fjern den)`);
      }
      if (referenced.length === 0) problems.push(`X5: ${surface.id}: ingen ORG-tabeller funnet i kilden (skanneren er blind eller scan_paths er feil)`);
    } else if (tables.all_org_owned !== true && isStringArray(surface.tests)) {
      // En eksplisitt kobling uten en test som nevner tabellen er pynt: minst én av flatens tester må nevne den.
      const texts = surface.tests.map((t) => inputs.fileText(t) ?? "");
      for (const name of names) {
        const re = new RegExp(`\\b${name}\\b`);
        if (!texts.some((text) => re.test(text))) problems.push(`X5: ${surface.id}: ingen av flatens tester nevner tabellen ${name} (koblingen er pynt, fjern den eller legg til en test)`);
      }
    }
  }

  // ---- X6: cache ----
  const cacheSurface = byId.get("cache_keys");
  if (cacheSurface !== undefined) {
    if (!(cacheSurface.registers ?? []).includes(CACHE_REGISTER_PATH)) problems.push(`X6: cache_keys: registers må nevne ${CACHE_REGISTER_PATH}`);
    if (inputs.cacheRows.length === 0) problems.push("X6: cache-registeret har ingen org-avhengige rader (vakten er blind)");
    for (const row of inputs.cacheRows) {
      if (!(ORG_STATUSES as readonly string[]).includes(row.status)) problems.push(`X6: cache-raden ${row.id} har ukjent status ${row.status}`);
      if (row.status === "DEFERRED") {
        if (cacheSurface.status === "PROVEN_HERMETIC") problems.push(`X6: cache_keys er PROVEN_HERMETIC men ${row.id} er DEFERRED`);
        if (!cacheSurface.gaps.some((g) => g.ref === row.id)) problems.push(`X6: cache_keys: mangler hull med ref ${row.id} (DEFERRED i cache-registeret)`);
      }
    }
    for (const gap of cacheSurface.gaps) {
      if (typeof gap.ref !== "string" || !CACHE_ID_FORM.test(gap.ref)) continue;
      const row = inputs.cacheRows.find((r) => r.id === gap.ref);
      if (row === undefined) problems.push(`X6: cache_keys: hullet peker på ${gap.ref} som ikke finnes i cache-registeret`);
      else if (row.status !== "DEFERRED") problems.push(`X6: cache_keys: hullet ${gap.ref} er ikke lenger DEFERRED: fjern hullet`);
    }
  }
  for (const surface of surfaces) {
    if (surface.id === "cache_keys") continue;
    for (const gap of Array.isArray(surface.gaps) ? surface.gaps : []) if (typeof gap.ref === "string" && CACHE_ID_FORM.test(gap.ref)) problems.push(`X6: ${surface.id}: cache-hull (${gap.ref}) hører til cache_keys`);
  }

  // ---- X7: logger ----
  const logSurface = byId.get("logs");
  if (logSurface !== undefined) {
    if (!(logSurface.registers ?? []).includes(LOG_BASELINE_PATH)) problems.push(`X7: logs: registers må nevne ${LOG_BASELINE_PATH}`);
    const raw = Object.values(inputs.logRawSites).reduce((a, b) => a + b, 0);
    const hasGap = logSurface.gaps.some((g) => g.ref === LOG_BASELINE_PATH);
    if (raw > 0 && logSurface.status === "PROVEN_HERMETIC") problems.push(`X7: logs er PROVEN_HERMETIC men baselinen har ${raw} rå console-kall`);
    if (raw > 0 && !hasGap) problems.push(`X7: logs: mangler hull med ref ${LOG_BASELINE_PATH} (${raw} rå console-kall er DEFERRED)`);
    if (raw === 0 && hasGap) problems.push(`X7: logs: hullet for ${LOG_BASELINE_PATH} er ikke lenger sant (baselinen er tom): fjern det`);
  }

  // ---- X8: forankring (pinnet i testkoden) ----
  if (options.pinned !== undefined) {
    for (const [id, pin] of Object.entries(options.pinned)) {
      const surface = byId.get(id);
      if (surface === undefined) {
        problems.push(`X8: den pinnede flaten ${id} finnes ikke`);
        continue;
      }
      if (surface.status !== pin.status) problems.push(`X8: ${id}: status ${surface.status} avviker fra den pinnede ${pin.status} (en endring av status er en bevisst endring i testkoden)`);
      for (const anchor of pin.anchors) if (!isStringArray(surface.tests) || !surface.tests.includes(anchor)) problems.push(`X8: ${id}: kjernebeviset ${anchor} står ikke i tests`);
    }
    for (const surface of surfaces) if (options.pinned[surface.id] === undefined) problems.push(`X8: flaten ${surface.id} er ikke pinnet i testkoden (pin status og kjernebevis der)`);
  }

  // ---- X9: registre ----
  for (const surface of surfaces) {
    for (const path of surface.registers ?? []) {
      const expected = REGISTER_SCHEMAS[path];
      if (expected === undefined) problems.push(`X9: ${surface.id}: ukjent register ${path}`);
      else {
        const schema = inputs.registerSchema(path);
        if (schema === undefined) problems.push(`X9: ${surface.id}: registeret ${path} finnes ikke`);
        else if (schema !== expected) problems.push(`X9: ${surface.id}: ${path} har skjema ${schema}, ventet ${expected}`);
      }
    }
  }

  // ---- runbook ----
  if (options.checkRunbook === true) {
    const runbook = inputs.fileText(RUNBOOK_PATH);
    if (runbook === undefined) problems.push(`X1: runbooken ${RUNBOOK_PATH} finnes ikke`);
    else for (const surface of surfaces) if (!runbook.includes(`\`${surface.id}\``)) problems.push(`X1: runbooken ${RUNBOOK_PATH} nevner ikke flaten \`${surface.id}\``);
    if (matrix.runbook !== RUNBOOK_PATH) problems.push(`X1: matrisens runbook må peke på ${RUNBOOK_PATH}`);
  }
  return problems;
}
