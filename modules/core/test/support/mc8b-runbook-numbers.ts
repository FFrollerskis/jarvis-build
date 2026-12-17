import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadIsolationClasses } from "../../../../ops/backup/lib/post-restore-isolation.mjs";
import { RETRIEVAL_REPORT_DEFAULTS } from "../../src/isolation/retrieval-guard.ts";
import { loadCacheRegister } from "./mc8b-cache-register.ts";
import { LOG_BASELINE_PATH, RUNBOOK_PATH, loadMatrix } from "./mc8b-isolation-matrix.ts";
import { loadRegister } from "./mc8b-retrieval-register.ts";
import { ROOT } from "./mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (fiksrunde 2, F8): runbooken `docs/runbooks/WPMC8B_ISOLATION_PROOF.md` er en LEVENDE tekst som nevner tall andre filer eier (registre, baseline, matrise, MC8a-manifestet). Et tall i prosa som
 * ingen test leser blir feil uten at noen ser det (delta-reviewen fant et utdatert antall tester, mutanter og brudd). Regelen er derfor: et tall står i runbooken KUN når denne kontrollen låser det mot
 * kilden, eller når det er merket «målt» og uttrykkelig «ikke pinnet». Her er hver tallsetning en mal (`{nøkkel}` = et tall som skal være MÅLT fra repoet), og kontrollen feiler når:
 *  - en mal ikke står i runbooken (en tallsetning kan ikke forsvinne stille; fjerning er en synlig endring av malene her),
 *  - et tall i en mal står annerledes enn det målte (alle forekomster sjekkes, ikke bare den første),
 *  - merkingene som gjør de ikke-pinnede målingene ærlige («Om tallene i denne runbooken», «målt ... ikke pinnet» og faktoren i «det doble taket») er borte.
 * Målt: retrieval-registeret (innganger, WIRED/PARTIAL, hvitelistesymboler), loggbaselinen (rå kall og filer), matrisen (flater per status), cache-registeret (HELPER, INSTANCE_BOUND, DEFERRED),
 * MC8a-manifestet (baseline-unntak minus `tenant_index_missing`, som er ytelse) og vaktens konstanter (`RETRIEVAL_REPORT_DEFAULTS`: stilleperiode, rate-grense, tak, nedstengingsfrist; fiksrunde 3, F3).
 * Gulvet for antall lagringer leses fra den pinnede konstanten i cache-testen (den ER pinnet der).
 * En endret KODEverdi feller kontrollen like mye som en endret runbooktekst: begge sammenlignes med den målte verdien, så teksten og koden kan ikke drive fra hverandre uten at noen ser det.
 * ENHETER: `{nøkkel}` er et heltall slik runbooken skriver det. `{nøkkel:s}` er SEKUNDER slik runbooken skriver dem (heltall eller desimalkomma, `2,5`), målt mot en verdi i millisekunder (`shutdownDeadlineMs` = 2500).
 * Begrensning: kontrollen ser kun malene under; et nytt tall i en ny setning må få en mal her for å være låst (ellers er det merket «målt» eller fjernet, se hvordan §10 gjør det).
 * Tall skrevet med ord («det doble taket») leses ikke; faktoren står i en egen merking (`MARKERS`) og er låst av atferdstesten i `mc8b-retrieval-guard-bounds.test.ts`.
 */
export type FactKey =
  | "total" | "wired" | "rPartial" | "allow"
  | "raw" | "files"
  | "surfaces" | "proven" | "mPartial" | "notBuilt"
  | "helper" | "instanceBound" | "deferred" | "storesFloor"
  | "known"
  // vaktens konstanter: samme navn som feltene i `RETRIEVAL_REPORT_DEFAULTS` (ms der navnet sier det), målt direkte fra konstanten
  | "coalesceMs" | "maxCoalesceMs" | "maxFullReportsPerWindow" | "windowMs" | "maxPending"
  | "maxViolationsPerCall" | "maxBuckets" | "maxWindows" | "evictIntervalMs" | "shutdownDeadlineMs";
export type RunbookFacts = Readonly<Record<FactKey, number>>;

/** Enheten en mal leser: `n` = tallet slik det står; `s` = sekunder (heltall eller desimalkomma) som sammenlignes med en verdi i millisekunder. */
export type Unit = "n" | "s";
export interface TemplateGroup {
  key: FactKey;
  unit: Unit;
}

export interface NumberRule {
  id: string;
  /** Norsk setningsbit slik den står i runbooken; `{nøkkel}` er et tall som skal stemme med det målte, `{nøkkel:s}` et antall sekunder (se `Unit`). */
  template: string;
}

/** Hver tallsetning i runbooken (§1, §2, §4, §5, §6, §9, §10, §12, §12b, §12c). */
export const NUMBER_RULES: readonly NumberRule[] = [
  { id: "DA2-tabell", template: "`WIRED` for {wired} av {total} innganger; {rPartial} er `PARTIAL`" },
  { id: "DA2-register", template: "{total} innganger (WIRED {wired}, PARTIAL {rPartial})" },
  { id: "DA2-hviteliste", template: "hviteliste ({allow} symboler" },
  { id: "DA2-partialliste", template: "({rPartial}; kun RLS + eksplisitt SQL-filter" },
  { id: "Q-F", template: "koble de gjenstående {rPartial} PARTIAL-inngangene" },
  { id: "DA5-tabell", template: "{raw} rå `console.*`-kall i {files} filer" },
  { id: "DA5-prosa", template: "{raw} kall i {files} filer skriver ut" },
  { id: "Q-H", template: "de {raw} rå `console.*`-kallene" },
  { id: "DA8-tabell", template: "{proven} flater `PROVEN_HERMETIC`, {mPartial} `PARTIAL`, {notBuilt} `NOT_BUILT`" },
  { id: "DA8-prosa", template: "{surfaces} flater, hver med `status`" },
  { id: "cache-helper", template: "(bruker den delte nøkkelhjelperen; {helper})" },
  { id: "cache-forekomst", template: "(forekomsten er bundet til én org; {instanceBound})" },
  { id: "cache-deferred", template: "`DEFERRED` ({deferred})" },
  { id: "Q-G", template: "konvertere de {deferred} `DEFERRED` cachene" },
  { id: "cache-lagringer", template: "minst {storesFloor} lagringer" },
  { id: "MC8a-unntak-rapport", template: "(i dag {known}; tallet følger MC8a-manifestet" },
  { id: "MC8a-unntak-forventet", template: "isolation.known_exceptions: {known}" },
  { id: "MC8a-unntak-produksjon", template: "de {known} baseline-unntakene" },
  // Vaktens konstanter (fiksrunde 3, F3): en endret kodeverdi ELLER en endret runbooktekst feller. Hver setning har sin egen mal, slik at ingen av dem kan forsvinne eller drive stille.
  { id: "guard-stille-og-ventetid", template: "(standard {coalesceMs} ms; øvre ventetid {maxCoalesceMs:s} s)" },
  { id: "guard-fulle-per-vindu", template: "**{maxFullReportsPerWindow} fulle rapporter per {windowMs:s} s-vindu**" },
  { id: "guard-ventende-struping", template: "Utestående rapporter har tak på {maxPending};" },
  { id: "guard-nedstengingsfrist", template: "alle registrerte vakter innen {shutdownDeadlineMs:s} s" },
  { id: "guard-ventende-tak", template: "Høyst {maxPending} utestående rapporter" },
  { id: "guard-samlinger", template: "høyst {maxBuckets} samtidige samlede kall" },
  { id: "guard-vinduer", template: "høyst {maxWindows} samtidige rate-vinduer" },
  { id: "guard-opprydding", template: "`evictIntervalMs` = {evictIntervalMs:s} s" },
  { id: "guard-per-kall", template: "holder høyst {maxViolationsPerCall} enkeltovertredelser" },
  { id: "guard-plasser", template: "én av de {maxFullReportsPerWindow} plassene i vinduet" }
];

/** Tekstbiter som gjør de IKKE-pinnede målingene ærlige: uten dem står tallene i §10 og §12c som om en test låste dem. */
export const MARKERS: ReadonlyArray<{ id: string; text: string }> = [
  { id: "tallregel", text: "**Om tallene i denne runbooken (fiksrunde 2, F8):**" },
  { id: "malt-ikke-pinnet", text: "antall symboler med en lesing, målt i fiksrunde 2 og ikke pinnet av noen test" },
  { id: "doble-taket", text: "Faktoren to i «det doble taket» er en kodekonstant i `collect`" }
];

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Malen som regulært uttrykk (hvert `{nøkkel}` / `{nøkkel:s}` er en tallgruppe), nøklene i rekkefølge og enheten per gruppe. */
export function compileTemplate(template: string): { re: RegExp; keys: FactKey[]; groups: TemplateGroup[] } {
  const groups: TemplateGroup[] = [];
  const source = template
    .split(/(\{[A-Za-z]+(?::s)?\})/)
    .map((part) => {
      const found = /^\{([A-Za-z]+)(?::(s))?\}$/.exec(part);
      if (found === null) return escapeRe(part);
      const unit: Unit = found[2] === "s" ? "s" : "n";
      groups.push({ key: found[1] as FactKey, unit });
      return unit === "s" ? "(\\d+(?:,\\d+)?)" : "(\\d+)";
    })
    .join("");
  return { re: new RegExp(source, "g"), keys: groups.map((group) => group.key), groups };
}

/** Tallet slik runbooken skriver det, i målets enhet: `n` er heltallet selv, `s` er sekunder (heltall eller desimalkomma) omregnet til millisekunder. */
export function parseRunbookNumber(raw: string, unit: Unit): number {
  return unit === "s" ? Math.round(Number(raw.replace(",", ".")) * 1000) : Number(raw);
}

/** Motsatt vei (selvtestene skriver riktig og feil tekst med den): `2500` i enheten `s` blir `2,5`, `60000` blir `60`. */
export function renderRunbookNumber(value: number, unit: Unit): string {
  return unit === "s" ? String(value / 1000).replace(".", ",") : String(value);
}

/** Tallene i ett treff, i malens rekkefølge og målets enhet. */
export function readHit(groups: readonly TemplateGroup[], hit: RegExpMatchArray): number[] {
  return groups.map((group, index) => {
    const raw = hit[index + 1];
    if (raw === undefined) throw new Error(`malen har ingen tallgruppe ${index + 1} i treffet «${hit[0]}»`);
    return parseRunbookNumber(raw, group.unit);
  });
}

/** Malen med tall i stedet for nøklene (brukt av selvtestene til å lage riktig og feil tekst); `{nøkkel:s}` skrives i sekunder. */
export function fillTemplate(template: string, values: Readonly<Partial<Record<FactKey, number>>>): string {
  return template.replace(/\{([A-Za-z]+)(?::(s))?\}/g, (_all, key: string, unit: string | undefined) => {
    const value = values[key as FactKey];
    return value === undefined ? "undefined" : renderRunbookNumber(value, unit === "s" ? "s" : "n");
  });
}

/** Alle brudd mellom runbook-teksten og de målte tallene (tom liste = grønt). */
export function checkRunbookNumbers(runbook: string, facts: RunbookFacts, rules: readonly NumberRule[] = NUMBER_RULES, markers: ReadonlyArray<{ id: string; text: string }> = MARKERS): string[] {
  const problems: string[] = [];
  for (const rule of rules) {
    const { re, groups } = compileTemplate(rule.template);
    const hits = [...runbook.matchAll(re)];
    if (hits.length === 0) {
      problems.push(`${rule.id}: formuleringen «${rule.template}» står ikke i runbooken (en tallsetning kan ikke forsvinne stille; fjern malen i mc8b-runbook-numbers.ts i samme endring)`);
      continue;
    }
    for (const hit of hits) {
      const values = readHit(groups, hit);
      groups.forEach((group, index) => {
        const found = values[index];
        if (found !== facts[group.key]) problems.push(`${rule.id}: runbooken sier ${group.key}=${found}, målt ${facts[group.key]} («${hit[0]}»)`);
      });
    }
  }
  for (const marker of markers) {
    if (!runbook.includes(marker.text)) problems.push(`${marker.id}: merkingen «${marker.text}» står ikke i runbooken (tall som ingen test låser må være merket «målt» og «ikke pinnet»)`);
  }
  return problems;
}

const count = <T>(items: readonly T[], predicate: (item: T) => boolean): number => items.filter(predicate).length;

/** Måler tallene fra de levende filene. Kaster (testen feiler) hvis noe ikke kan leses, i stedet for å returnere 0. */
export function measureRunbookFacts(): RunbookFacts {
  const retrieval = loadRegister();
  const cache = loadCacheRegister();
  const matrix = loadMatrix();
  const log = JSON.parse(readFileSync(join(ROOT, LOG_BASELINE_PATH), "utf8")) as { raw_console_sites: Record<string, number> };
  const cacheTest = readFileSync(join(ROOT, "modules/core/test/mc8b-cache-register.test.ts"), "utf8");
  const floor = /storesFloor:\s*(\d+)/.exec(cacheTest)?.[1];
  if (floor === undefined) throw new Error("fant ikke den pinnede storesFloor i mc8b-cache-register.test.ts");
  return {
    total: retrieval.entries.length,
    wired: count(retrieval.entries, (e) => e.status === "WIRED"),
    rPartial: count(retrieval.entries, (e) => e.status === "PARTIAL"),
    allow: retrieval.allowlist.reduce((n, a) => n + a.symbols.length, 0),
    raw: Object.values(log.raw_console_sites).reduce((a, b) => a + b, 0),
    files: Object.keys(log.raw_console_sites).length,
    surfaces: matrix.surfaces.length,
    proven: count(matrix.surfaces, (s) => s.status === "PROVEN_HERMETIC"),
    mPartial: count(matrix.surfaces, (s) => s.status === "PARTIAL"),
    notBuilt: count(matrix.surfaces, (s) => s.status === "NOT_BUILT"),
    helper: count(cache.org_dependent, (e) => e.status === "HELPER"),
    instanceBound: count(cache.org_dependent, (e) => e.status === "INSTANCE_BOUND"),
    deferred: count(cache.org_dependent, (e) => e.status === "DEFERRED"),
    storesFloor: Number(floor),
    // samme utledning som flyt 2: baseline-unntakene minus `tenant_index_missing` (ytelse, bevisst ikke sjekket etter restore)
    known: count([...loadIsolationClasses().exceptions], (k) => !k.startsWith("tenant_index_missing|")),
    // vaktens konstanter leses direkte fra `RETRIEVAL_REPORT_DEFAULTS` (ikke kopiert hit): endrer noen en verdi i koden, feller runbook-kontrollen til teksten er rettet
    coalesceMs: RETRIEVAL_REPORT_DEFAULTS.coalesceMs,
    maxCoalesceMs: RETRIEVAL_REPORT_DEFAULTS.maxCoalesceMs,
    maxFullReportsPerWindow: RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow,
    windowMs: RETRIEVAL_REPORT_DEFAULTS.windowMs,
    maxPending: RETRIEVAL_REPORT_DEFAULTS.maxPending,
    maxViolationsPerCall: RETRIEVAL_REPORT_DEFAULTS.maxViolationsPerCall,
    maxBuckets: RETRIEVAL_REPORT_DEFAULTS.maxBuckets,
    maxWindows: RETRIEVAL_REPORT_DEFAULTS.maxWindows,
    evictIntervalMs: RETRIEVAL_REPORT_DEFAULTS.evictIntervalMs,
    shutdownDeadlineMs: RETRIEVAL_REPORT_DEFAULTS.shutdownDeadlineMs
  };
}

export function readRunbook(): string {
  return readFileSync(join(ROOT, RUNBOOK_PATH), "utf8");
}
