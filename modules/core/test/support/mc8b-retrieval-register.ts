import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENTRY_LITERAL, ROOT, scanFiles, sourceFilesUnder, type ScanResult } from "./mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA2): lesing og kontroll av `config/security/retrieval-register.json`. Ren logikk (ingen sideeffekter), slik at selvtestene kan mate den med syntetiske skanneresultater og vise at en NY lesing,
 * en ny guard-literal eller et fjernet symbol feller kontrollen. Registerformatet er enkelt og stabilt (SYS1b og MC13d leser det): `entries[]` (id, kind, file, symbols, guard_entries, scope, status, tests)
 * og `allowlist[]` (file, reason_code, justification, symbols).
 */
export type RegisterStatus = "WIRED" | "PARTIAL";
export interface RegisterEntry {
  id: string;
  kind: string;
  file: string;
  symbols: string[];
  guard_entries: string[];
  scope: string[];
  status: RegisterStatus;
  tests: string[];
  reason?: string;
  followup?: string;
  action?: string;
  delegates_to?: string[];
}
export interface AllowlistItem {
  file: string;
  reason_code: string;
  justification: string;
  symbols: string[];
}
export interface Register {
  schema: string;
  wp: string;
  scan: { roots: string[]; files: string[] };
  entries: RegisterEntry[];
  allowlist: AllowlistItem[];
}

export const REGISTER_PATH = "config/security/retrieval-register.json";
export const ALLOWED_REASON_CODES = ["WRITE_PATH", "SWEEP_MAINTENANCE", "SCHEMA_PROBE", "CONFIG_SCALAR", "INGESTION_INTERNAL", "AUTHZ_OR_WRITE_PATH", "AGGREGATE_OR_OPERATIONAL"] as const;

export function loadRegister(): Register {
  return JSON.parse(readFileSync(join(ROOT, REGISTER_PATH), "utf8")) as Register;
}

export function scanRegisterRoots(register: Register): ScanResult {
  const files = [...register.scan.roots.flatMap((r) => sourceFilesUnder(r)), ...register.scan.files];
  return scanFiles([...new Set(files)]);
}

/** Basisnavnet for en delspørring: `modul:Klasse.metode#ledd` er et ledd av `modul:Klasse.metode`. */
export const baseOf = (literal: string): string => literal.split("#")[0] as string;

/** Fullt skannet kilde-tekst per fil, til kontroll av at en literal faktisk står i kilden. */
function textOf(file: string): string {
  return existsSync(join(ROOT, file)) ? readFileSync(join(ROOT, file), "utf8") : "";
}

/**
 * Alle brudd mellom registeret og skanneresultatet (tom liste = grønt). Reglene:
 *  R1 skjema og felter; R2 unike id-er; R3 hver SELECT-bærende symbol er dekket av nøyaktig én rad (inngang eller hviteliste); R4 hvert registrert symbol finnes i filen;
 *  R5 hver guard-literal i kilden hører til en rad; R6 hver WIRED-rad har sine literaler i sin fil og eksisterende, relevante tester; R7 PARTIAL har grunn og oppfølging;
 *  R8 verktøyrader peker på en eksisterende fil/handling og på eksisterende rader (en PARTIAL-delegat gjør verktøyet PARTIAL).
 */
export function checkRegister(register: Register, scan: ScanResult, options: { skipTestFileChecks?: boolean } = {}): string[] {
  const problems: string[] = [];
  if (register.schema !== "jarvis.retrieval-register/1") problems.push("R1: ukjent skjema");
  const ids = new Set<string>();
  for (const entry of register.entries) {
    if (ids.has(entry.id)) problems.push(`R2: duplisert id ${entry.id}`);
    ids.add(entry.id);
    if (entry.status !== "WIRED" && entry.status !== "PARTIAL") problems.push(`R1: ${entry.id}: ugyldig status ${String(entry.status)}`);
    if (!Array.isArray(entry.symbols) || entry.symbols.length === 0) problems.push(`R1: ${entry.id}: mangler symboler`);
    if (!Array.isArray(entry.tests) || !Array.isArray(entry.guard_entries) || !Array.isArray(entry.scope) || entry.scope.length === 0) problems.push(`R1: ${entry.id}: mangler tests/guard_entries/scope`);
  }

  // R3: dekning
  const covered = new Map<string, string>();
  const claim = (file: string, symbol: string, by: string): void => {
    const key = `${file}::${symbol}`;
    const previous = covered.get(key);
    if (previous !== undefined && previous !== by) problems.push(`R3: ${key} er dekket av både ${previous} og ${by}`);
    covered.set(key, by);
  };
  // Verktøyrader peker på transportens `invoke` (en dispatcher uten egne spørringer) og kontrolleres av R8 i stedet; flere handlinger deler samme symbol.
  for (const entry of register.entries) {
    if (entry.kind === "tool") continue;
    for (const symbol of entry.symbols) claim(entry.file, symbol, entry.id);
  }
  for (const item of register.allowlist) {
    if (!(ALLOWED_REASON_CODES as readonly string[]).includes(item.reason_code)) problems.push(`R1: hviteliste ${item.file}: ukjent reason_code ${item.reason_code}`);
    if (typeof item.justification !== "string" || item.justification.trim().length < 20) problems.push(`R1: hviteliste ${item.file}: mangler begrunnelse`);
    for (const symbol of item.symbols) claim(item.file, symbol, `allowlist:${item.reason_code}`);
  }
  for (const select of scan.selects) {
    if (!covered.has(`${select.file}::${select.symbol}`)) problems.push(`R3: NY/uregistrert lesing ${select.file}:${select.line} ${select.symbol} (før den inn i retrieval-registeret eller hvitelisten med begrunnelse)`);
  }

  // R4: symboler finnes
  for (const [key, by] of covered) {
    if (!scan.declared.has(key)) problems.push(`R4: ${by} peker på symbolet ${key} som ikke finnes (slettet eller omdøpt)`);
  }

  // R5/R6: guard-literaler
  const registered = new Set(register.entries.flatMap((e) => e.guard_entries));
  const registeredBases = new Set([...registered].map(baseOf));
  for (const literal of scan.literals) {
    if (!registered.has(literal.literal) && !registeredBases.has(baseOf(literal.literal))) problems.push(`R5: guard-literal ${literal.literal} (${literal.file}:${literal.line}) hører ikke til noen rad`);
  }
  for (const entry of register.entries) {
    for (const literal of entry.guard_entries) {
      if (!ENTRY_LITERAL.test(literal)) problems.push(`R1: ${entry.id}: ${literal} har ikke gyldig inngangsnavn`);
      if (!scan.literals.some((l) => l.file === entry.file && l.literal === literal)) problems.push(`R6: ${entry.id}: literalen ${literal} står ikke i ${entry.file}`);
    }
    if (entry.status === "WIRED" && entry.kind !== "tool") {
      if (entry.guard_entries.length === 0) problems.push(`R6: ${entry.id}: WIRED uten guard_entries`);
    }
    if (entry.status === "WIRED") {
      if (entry.tests.length === 0) problems.push(`R6: ${entry.id}: WIRED uten test`);
      if (!options.skipTestFileChecks) {
        for (const test of entry.tests) {
          if (!existsSync(join(ROOT, test))) {
            problems.push(`R6: ${entry.id}: testfilen ${test} finnes ikke`);
            continue;
          }
          const text = textOf(test);
          if (entry.kind === "tool") {
            // Et verktøy er bevist først når testen faktisk kaller det: verktøynavn OG handling som siterte strenger (slik et ToolGateway-kall skrives).
            const tool = entry.id.replace(/^tool:/, "").split(".")[0] as string;
            if (!text.includes(`"${tool}"`) || !text.includes(`"${entry.action ?? ""}"`)) problems.push(`R6: ${entry.id}: testfilen ${test} kaller ikke verktøyet "${tool}" med handlingen "${entry.action ?? ""}"`);
          } else {
            const methods = entry.guard_entries.map((g) => baseOf(g).split(".").pop() as string);
            const needles = [...entry.guard_entries, ...methods, ...entry.symbols.map((s) => s.split(".").pop() as string)].filter((n) => n.length > 0);
            if (!needles.some((n) => text.includes(n))) problems.push(`R6: ${entry.id}: testfilen ${test} nevner verken inngangen, metoden eller symbolet`);
          }
        }
      }
    } else if (entry.status === "PARTIAL") {
      if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) problems.push(`R7: ${entry.id}: PARTIAL uten grunn`);
      if (typeof entry.followup !== "string" || entry.followup.trim().length < 10) problems.push(`R7: ${entry.id}: PARTIAL uten oppfølging`);
    }
  }

  // R8: verktøy
  const byId = new Map(register.entries.map((e) => [e.id, e]));
  for (const entry of register.entries.filter((e) => e.kind === "tool")) {
    const text = textOf(entry.file);
    if (text.length === 0) problems.push(`R8: ${entry.id}: filen ${entry.file} finnes ikke`);
    if (entry.action !== undefined && !text.includes(`"${entry.action}"`)) problems.push(`R8: ${entry.id}: handlingen "${entry.action}" står ikke i ${entry.file}`);
    if (!Array.isArray(entry.delegates_to) || entry.delegates_to.length === 0) problems.push(`R8: ${entry.id}: verktøyet delegerer ikke til noen rad`);
    for (const target of entry.delegates_to ?? []) {
      const delegate = byId.get(target);
      if (delegate === undefined) problems.push(`R8: ${entry.id}: delegaten ${target} finnes ikke`);
      else if (delegate.status === "PARTIAL" && entry.status === "WIRED") problems.push(`R8: ${entry.id}: WIRED verktøy delegerer til PARTIAL ${target}`);
    }
  }
  return problems;
}
