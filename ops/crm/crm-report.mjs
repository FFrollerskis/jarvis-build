#!/usr/bin/env node
// WP-JX4a (HF5 JX-4 del a, JX4-04): RAPPORTMAL for CRM-inventaret. Lager en norsk Markdown-rapport fra `inventory.json` og en HÅNDUTFYLT `mapping.json`. Verktøyet forhåndsutfyller ALT som `undecided` og AVGJØR INGENTING: avgjørelsene (reuse, extract, rewrite, reject) og eiergodkjenningen er eierens.
//   node ops/crm/crm-report.mjs --inventory <inventory.json> --out <mappe> [--source <mappe>] --init-mapping          (skriver et tomt mapping.json: alle moduler undecided)
//   node ops/crm/crm-report.mjs --inventory <inventory.json> --out <mappe> [--source <mappe>] [--mapping <mapping.json>] [--intended <sti>]... [--licence-decided <modul>]... [--history-accepted] [--data-dumps-accepted]   (skriver report.md)
// Ubetrodd inndata: inventaret valideres strengt, mapping.json er LUKKET (kun kjente felt, avgjørelser, årsakskoder og risikonivåer; målkomponent må finnes i config/program/components; en avgjørelse krever en eiergodkjenning med synlig tekst; en hemmelighet i notat eller godkjenning og en gjentatt JSON-nøkkel avvises) og all tekst fra dem kommer ut escapet (Markdown og HTML) og skannet av den FELLES hemmelighetsskanneren.
// Rapporten viser: tellinger, moduler med avgjørelse, tabell-/API-kandidater (Business Graph-feltene står TOMME: kartlegging mot Business Graph er JX4b), lisenser, hemmelighetsfunn (antall og stier, aldri verdier), importgatens dom og hva som IKKE er analysert.
// Verktøyet importerer, kopierer og flytter ingenting. Utdata skrives aldri over en eksisterende fil og aldri inne i kilden, repoet eller et git-arbeidstre. Exit: 0 = skrevet, 2 = nektet eller kan ikke kjøre (ingenting skrevet).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CATEGORIES,
  DECISIONS,
  NOT_ANALYSED,
  REASON_CODES,
  REPO_ROOT,
  RISKS,
  ToolError,
  assertNoSecrets,
  canonicalJson,
  defaultIo,
  ensureOutputDir,
  errCode,
  isEntrypoint,
  loadSharedScanner,
  makeSafeText,
  parseFlags,
  planOutput,
  planSource,
  readJsonFile,
  replanOutput,
  requireScanner,
  secretKinds,
  writeNewFile
} from "./crm-common.mjs";
import { GATE_REASON_TEXT, evaluateGate, normaliseOptions } from "./crm-import-gate.mjs";
import { validateInventory } from "./crm-inventory.mjs";

export const MAPPING_FILE = "mapping.json";
export const REPORT_FILE = "report.md";
export const MAPPING_SCHEMA_VERSION = "1.0.0";
const MAX_INVENTORY_BYTES = 256 * 1024 * 1024;
const MAX_MAPPING_BYTES = 4 * 1024 * 1024;
const MAX_NOTE = 500;
const MAX_APPROVAL = 200;
/** Høyst så mange rader per liste i rapporten (resten summeres): rapporten skal kunne leses av en person. */
const ROW_CAP = 200;
const ENTRY_KEYS = ["decision", "target_component", "reason_code", "risk", "note", "owner_approval"];
const DECISIONS_WITH_TARGET = new Set(["reuse", "extract", "rewrite"]);
/**
 * Minst ett synlig tegn: ikke kontroll-, format- eller skilletegn (`\p{C}` og `\p{Z}` dekker også alt `\s` står for), ikke kombinasjonstegn (`\p{M}`), ikke tegn som Unicode selv kaller ignorerbare (`\p{Default_Ignorable_Code_Point}`: hangulfyllere,
 * variasjonsvelgere, kombinerende grafemforbinder) og ikke de to som tegnes tomme uten å være noen av delene (U+2800 blankt braille-mønster og U+FFFC objekt-erstatningstegn). En godkjenning av bare mellomrom eller usynlige tegn er ingen godkjenning.
 */
const VISIBLE_TEXT = /[^\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800\uFFFC]/u;

export class MappingError extends ToolError {
  /** @param {string} message */
  constructor(message) {
    super("mapping_invalid", message, 2);
    this.name = "MappingError";
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Markdown-escaping

const BACKSLASH = String.fromCharCode(92);
const ENTITIES = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&#39;"]]);
const isAsciiAlnum = (c) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
/** ASCII-tegnsetting (0x21-0x7e som ikke er bokstav eller siffer): kan escapes med omvendt skråstrek i CommonMark. */
const isAsciiPunct = (c) => c >= 0x21 && c <= 0x7e && !isAsciiAlnum(c);
const LINE_BREAK = /^[\r\n\p{Zl}\p{Zp}]$/u;

/**
 * Gjør tekst fra en ubetrodd kilde til REN tekst i Markdown (og HTML): `& < > " '` blir entiteter, all øvrig ASCII-tegnsetting får omvendt skråstrek foran (CommonMark: hver ASCII-tegnsetting kan escapes), og linjeskift flates til mellomrom.
 * Dermed kan hverken markdown (lenker, bilder, overskrifter, tabellkanter, kodeblokker) eller HTML skrives inn via en sti, et notat eller et tabellnavn.
 */
export function escapeMd(text) {
  let out = "";
  for (const ch of String(text)) {
    const entity = ENTITIES.get(ch);
    if (entity !== undefined) {
      out += entity;
      continue;
    }
    if (isAsciiPunct(ch.codePointAt(0))) out += BACKSLASH + ch;
    else if (LINE_BREAK.test(ch)) out += " ";
    else out += ch;
  }
  return out;
}

const ENTITY_CHARS = new Map([...ENTITIES].map(([ch, entity]) => [entity, ch]));
const ENTITY_NAMES = [...ENTITY_CHARS.keys()];

/**
 * Det en Markdown-leser ser av tekst fra `escapeMd`: hver entitet og hver omvendt skråstrek foran ASCII-tegnsetting blir tegnet selv, i ÉN gjennomgang (`&amp;lt;` blir `&lt;`, ikke `<`; en omvendt skråstrek foran noe annet står som den er). Linjeskift kommer ikke tilbake (de er flatet til mellomrom).
 * Kun for siste port: skanneren er blind for en hemmelighet som escapingen har brutt opp (`ghp\_...`) og for en sammensetning som først ser ut som `navn: verdi` når tegnene er satt tilbake, så den må også se teksten slik en leser ser den.
 */
export function unescapeMd(text) {
  const s = String(text);
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    // (en omvendt skråstrek helt til slutt har ingen etterfølger: `charCodeAt` gir NaN, som ikke er tegnsetting)
    if (ch === BACKSLASH && isAsciiPunct(s.charCodeAt(i + 1))) {
      i += 1;
      out += s[i];
    } else if (ch === "&") {
      const entity = ENTITY_NAMES.find((e) => s.startsWith(e, i));
      if (entity === undefined) out += ch;
      else {
        out += ENTITY_CHARS.get(entity);
        i += entity.length - 1;
      }
    } else out += ch;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Komponentregisteret og mapping.json

/** Alle `component_id`-er i config/program/components (målkomponenten i en avgjørelse MÅ finnes her). Kan registeret ikke leses, feiler verktøyet lukket. */
export function loadComponentIds(repoRoot = REPO_ROOT) {
  const dir = join(repoRoot, "config", "program", "components");
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch (e) {
    throw new ToolError("components_unreadable", `komponentregisteret kan ikke leses (${errCode(e)})`);
  }
  const ids = new Set();
  for (const name of names) {
    let json;
    try {
      json = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (e) {
      throw new ToolError("components_unreadable", `en komponentfil kan ikke leses som JSON (${errCode(e)})`);
    }
    const id = json !== null && typeof json === "object" ? json.component_id : undefined;
    if (typeof id !== "string" || id.length === 0) throw new ToolError("components_unreadable", "en komponentfil mangler component_id");
    ids.add(id);
  }
  if (ids.size === 0) throw new ToolError("components_unreadable", "komponentregisteret er tomt");
  return ids;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function exactKeys(obj, keys, where) {
  if (!isObj(obj)) throw new MappingError(`${where}: forventet et objekt`);
  const have = Object.keys(obj);
  if (have.length !== keys.length || !keys.every((k) => Object.hasOwn(obj, k))) throw new MappingError(`${where}: feil sett av felt (alle ${keys.length} påkrevd, ingen ekstra)`);
}

/** En tom oppføring: alt `undecided`, ingen målkomponent, tom eiergodkjenning. Verktøyet fyller aldri ut noe annet. */
export function emptyEntry() {
  return { decision: "undecided", target_component: null, reason_code: null, risk: null, note: "", owner_approval: "" };
}

/** Skjelettet for `--init-mapping`: ett `undecided`-innslag per modul i inventaret, bundet til inventarets innholdshash. */
export function initialMapping(inventory) {
  const inv = validateInventory(inventory);
  const modules = {};
  for (const m of inv.modules) Object.defineProperty(modules, m.id, { value: emptyEntry(), enumerable: true, writable: true, configurable: true });
  return { schema_version: MAPPING_SCHEMA_VERSION, inventory_content_hash: inv.content_hash, modules };
}

function validateEntry(e, where, componentIds) {
  exactKeys(e, ENTRY_KEYS, where);
  if (!DECISIONS.includes(e.decision)) throw new MappingError(`${where}.decision: utenfor listen`);
  if (typeof e.note !== "string" || e.note.length > MAX_NOTE) throw new MappingError(`${where}.note: må være tekst på høyst ${MAX_NOTE} tegn`);
  if (typeof e.owner_approval !== "string" || e.owner_approval.length > MAX_APPROVAL) throw new MappingError(`${where}.owner_approval: må være tekst på høyst ${MAX_APPROVAL} tegn`);
  if (e.target_component !== null && typeof e.target_component !== "string") throw new MappingError(`${where}.target_component: må være tekst eller null`);
  if (e.reason_code !== null && !REASON_CODES.includes(e.reason_code)) throw new MappingError(`${where}.reason_code: utenfor listen`);
  if (e.risk !== null && !RISKS.includes(e.risk)) throw new MappingError(`${where}.risk: utenfor listen`);
  if (DECISIONS_WITH_TARGET.has(e.decision)) {
    if (e.target_component === null || !componentIds.has(e.target_component)) throw new MappingError(`${where}.target_component: finnes ikke i config/program/components`);
    if (e.reason_code === null) throw new MappingError(`${where}.reason_code: påkrevd for ${e.decision}`);
    if (e.risk === null) throw new MappingError(`${where}.risk: påkrevd for ${e.decision}`);
  } else {
    if (e.target_component !== null) throw new MappingError(`${where}.target_component: må være null for ${e.decision}`);
    if (e.decision === "reject" && e.reason_code === null) throw new MappingError(`${where}.reason_code: påkrevd for reject`);
  }
  // en avgjørelse er eierens: uten en eiergodkjenning med synlig tekst er den ikke tatt (undecided trenger ingen)
  if (e.decision !== "undecided" && !VISIBLE_TEXT.test(e.owner_approval)) throw new MappingError(`${where}.owner_approval: påkrevd for ${e.decision}`);
  return { decision: e.decision, target_component: e.target_component, reason_code: e.reason_code, risk: e.risk, note: e.note, owner_approval: e.owner_approval };
}

/**
 * mapping.json er håndskrevet fritekst: en hemmelighet i `note` eller `owner_approval` skal ikke redigeres bort i det stille mens filen beholder den i klartekst, den skal AVVISES (exit 2, ingenting skrevet). Meldingen har feltsti og funntyper, aldri verdien.
 * Ser kun på tekstfelt innenfor lengdetaket (resten avvises av `applyMapping`); feil form og ukjente felt er også `applyMapping` sin jobb. Kalles av `main` før `applyMapping`.
 */
export function assertMappingFreeOfSecrets(scanner, raw) {
  requireScanner(scanner);
  if (!isObj(raw) || !isObj(raw.modules)) return;
  Object.keys(raw.modules).forEach((id, i) => {
    const entry = raw.modules[id];
    if (!isObj(entry)) return;
    for (const [field, max] of [["note", MAX_NOTE], ["owner_approval", MAX_APPROVAL]]) {
      const value = entry[field];
      if (typeof value !== "string" || value.length > max) continue;
      const kinds = secretKinds(scanner, value);
      if (kinds.length > 0) throw new MappingError(`mapping.modules nr. ${i + 1}.${field}: ligner en hemmelighet (${kinds.join(", ")}); fjern den fra mapping.json`);
    }
  });
}

/**
 * Slår inventaret og en håndutfylt mapping (`raw`, eller null) sammen til én rad per modul, i inventarets rekkefølge. Moduler som ikke står i mapping får en `undecided`-rad (`prefilled: true`).
 * Kaster `MappingError` ved ukjent modul, ukjent eller ekstra felt, avgjørelse eller kode utenfor listene, ukjent målkomponent, en avgjørelse uten eiergodkjenning eller en mapping for et annet inventar. Meldingene har kun feltstier, aldri verdier.
 */
export function applyMapping(inventory, raw, componentIds) {
  const inv = validateInventory(inventory);
  const byId = new Map();
  if (raw !== null) {
    exactKeys(raw, ["schema_version", "inventory_content_hash", "modules"], "mapping");
    if (raw.schema_version !== MAPPING_SCHEMA_VERSION) throw new MappingError("mapping.schema_version: ukjent versjon");
    if (raw.inventory_content_hash !== inv.content_hash) throw new MappingError("mapping.inventory_content_hash: mappingen hører til et annet inventar (lag en ny med --init-mapping)");
    if (!isObj(raw.modules)) throw new MappingError("mapping.modules: forventet et objekt");
    const known = new Set(inv.modules.map((m) => m.id));
    Object.keys(raw.modules).forEach((id, i) => {
      if (!known.has(id)) throw new MappingError(`mapping.modules nr. ${i + 1}: modul-id finnes ikke i inventaret`);
      byId.set(id, validateEntry(raw.modules[id], `mapping.modules nr. ${i + 1}`, componentIds));
    });
  }
  return inv.modules.map((m) => {
    const e = byId.get(m.id);
    return e === undefined ? { id: m.id, ...emptyEntry(), prefilled: true } : { id: m.id, ...e, prefilled: false };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Rapporten

const NOT_ANALYSED_TEXT = Object.freeze({
  git_history: "Git-historikk er ikke skannet (kun filene i arbeidskatalogen).",
  binary_contents: "Innholdet i binære filer er ikke skannet (kun navn, størrelse og magiske bytes; hash kun for filer på minst 4096 byte som ikke er datadumper).",
  archives_not_opened: "Arkiver (zip, tar og lignende) er ikke åpnet.",
  runtime_behaviour: "Kjøretidsoppførsel er ikke undersøkt: ingenting fra mappen er kjørt, installert eller importert.",
  semantic_meaning: "Betydningen av kode, tabeller og felt er ikke tolket: kategorier og kandidater er mønstre og navn.",
  external_services: "Eksterne tjenester og integrasjoner er ikke undersøkt.",
  database_contents: "Databaseinnhold (dumper, sqlite og lignende) er ikke lest som data.",
  symlink_targets_not_followed: "Symlenker er aldri fulgt (kun registrert).",
  pruned_directories_not_entered: "Kataloger for avhengigheter, byggutdata og versjonskontroll er ikke vandret inn i."
});
const LICENCE_STATUS_TEXT = Object.freeze({
  declared_known: "deklarert og kjent (på listen over vanlige lisens-id-er)",
  declared_unknown: "deklarert, men ikke en kjent lisens-id (uttrykk, UNLICENSED eller fritekst: ikke tolket)",
  file_only: "kun lisensfil (innholdet er ikke tolket)",
  missing: "ingen lisens funnet"
});

/**
 * Selve Markdown-teksten (norsk, deterministisk: ingen tidsstempler). `rows` fra `applyMapping`, `verdict` fra `evaluateGate`. All tekst fra inventaret og mappingen går gjennom skanneren og `escapeMd`.
 * @param {{ inventory: any, rows: any[], verdict: any, scanner: any, mappingGiven: boolean }} input
 */
export function renderReport({ inventory, rows, verdict, scanner, mappingGiven }) {
  requireScanner(scanner);
  const inv = inventory;
  const redact = (s) => scanner.scanForSecrets(String(s)).text;
  const safeFree = makeSafeText(scanner, 2 * MAX_NOTE);
  const path = (p) => escapeMd(redact(p));
  const free = (s) => escapeMd(safeFree(s));
  const code = (s) => escapeMd(String(s));
  const num = (n) => String(n);
  const mod = (id) => (id === "." ? `${path(id)} (kilderoten)` : path(id));
  /** Innholdshashen er validert som `sha256:` + 64 hex-tegn: den vises i en kodespenn (kopierbar uten omvendte skråstreker), alt annet escapes. */
  const hash = (h) => (/^sha256:[0-9a-f]{64}$/.test(h) ? `\`${h}\`` : code(h));
  const table = (headers, body) => [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...body.map((r) => `| ${r.join(" | ")} |`)];
  const capped = (list, render) => {
    const shown = list.slice(0, ROW_CAP).map(render);
    return list.length > ROW_CAP ? [...shown, `... og ${list.length - ROW_CAP} til (se inventory.json)`] : shown;
  };
  const L = [];
  const t = inv.totals;
  const decided = rows.filter((r) => r.decision !== "undecided");
  const perDecision = DECISIONS.map((d) => `${d} ${rows.filter((r) => r.decision === d).length}`).join(", ");

  L.push("# CRM-inventar: rapport (JX4a)", "");
  L.push("> Maskinelt utkast. Verktøyet har kun talt og listet kandidater fra inventaret: det tolker ikke innholdet og avgjør ingenting. Avgjørelsene i seksjon 2 er eierens og står som undecided til de er fylt ut i mapping.json. Ingenting er importert, kopiert eller flettet (det hører til JX4b).", "");
  L.push(`- Inventarhash: ${hash(inv.content_hash)}`, `- Skjemaversjon: ${code(inv.schema_version)}`, "");

  L.push("## 1. Tellinger", "");
  L.push(
    ...table(
      ["Mål", "Antall"],
      [
        ["Filer", num(t.files)],
        ["Byte (sum av filstørrelser)", num(t.bytes)],
        ["Byte lest og skannet", num(t.bytes_read)],
        ["Moduler", num(inv.modules.length)],
        ["Symlenker (aldri fulgt)", num(t.symlinks)],
        ["Kataloger ikke vandret inn i", num(t.pruned_dirs)],
        ["Spesialfiler (aldri åpnet)", num(t.special_files)],
        ["Ulesbare oppføringer", num(t.unreadable)],
        ["Filer som ikke ble lest", num(t.unscanned)],
        ["Filer der per-fil-hash er tilbakeholdt (små filer, datadumper, funn)", num(inv.files.filter((f) => f.flags.includes("sha256_withheld")).length)],
        ["Hemmelighetsfunn (kun sti, linje og type)", num(t.findings)]
      ]
    ),
    ""
  );
  L.push("Filer per kategori:", "");
  L.push(...table(["Kategori", "Antall"], CATEGORIES.map((c) => [code(c), num(inv.categories[c])])), "");
  if (inv.truncated) {
    L.push("**Inventaret er AVKORTET** av minst ett tak: det som ligger utenfor takene er ikke med og ikke vurdert.", "");
    L.push(...table(["Tak nådd", "Antall"], inv.truncation.map((x) => [code(x.reason), num(x.count)])), "");
  } else L.push("Inventaret er ikke avkortet av noe tak.", "");

  L.push("## 2. Moduler og avgjørelser", "");
  L.push(`Avgjørelser: ${perDecision}. Moduler som ikke står i mapping.json og er forhåndsutfylt som undecided: ${rows.filter((r) => r.prefilled).length} av ${rows.length}. Avgjørelser (ikke undecided) uten eiergodkjenning: ${decided.filter((r) => r.owner_approval === "").length}.`, "");
  if (!mappingGiven) L.push("mapping.json ble ikke oppgitt: alle moduler står som undecided.", "");
  const modById = new Map(inv.modules.map((m) => [m.id, m]));
  L.push(
    ...table(
      ["Modul", "Filer", "Språk", "Rammeverk", "Avgjørelse", "Målkomponent", "Årsakskode", "Risiko", "Eiergodkjenning", "Notat"],
      rows.map((r) => {
        const m = modById.get(r.id);
        const langs = Object.entries(m.languages).map(([k, v]) => `${code(k)} (${v})`).join(", ");
        return [mod(r.id), num(m.files), langs, m.frameworks.map(code).join(", "), code(r.decision), r.target_component === null ? "(ikke satt)" : code(r.target_component), r.reason_code === null ? "(ikke satt)" : code(r.reason_code), r.risk === null ? "(ikke satt)" : code(r.risk), r.owner_approval === "" ? "(tom)" : free(r.owner_approval), r.note === "" ? "" : free(r.note)];
      })
    ),
    ""
  );
  const retired = inv.modules.filter((m) => m.possibly_retired.length > 0);
  if (retired.length > 0) {
    L.push("Mulig utgåtte deler (kun navnetegn i stinavn, ikke vurdert):", "");
    for (const m of retired) L.push(`- ${mod(m.id)}: ${m.possibly_retired.slice(0, 20).map(path).join(", ")}${m.possibly_retired.length > 20 ? ` ... og ${m.possibly_retired.length - 20} til` : ""}`);
    L.push("");
  }

  L.push("## 3. Tabell- og API-kandidater", "");
  L.push("Kandidater er mønsterfunn (CREATE TABLE i SQL-filer, API-definisjonsfiler, rutemønstre i kildefiler): ingenting er tolket. Feltet Business Graph-felt står bevisst TOMT: kartleggingen mot Business Graph hører til JX4b.", "");
  const withCandidates = inv.modules.filter((m) => m.table_candidates.length > 0 || m.api_definition_files.length > 0 || m.route_pattern_count > 0);
  if (withCandidates.length === 0) L.push("Ingen tabell- eller API-kandidater funnet i inventaret.", "");
  for (const m of withCandidates) {
    L.push(`### Modul: ${mod(m.id)}`, "");
    if (m.table_candidates.length > 0) {
      L.push(...table(["Tabellkandidat", "Fil", "Linje", "Business Graph-felt"], m.table_candidates.slice(0, ROW_CAP).map((c) => [escapeMd(redact(c.name)), path(c.path), num(c.line), ""])));
      if (m.table_candidates.length > ROW_CAP) L.push("", `... og ${m.table_candidates.length - ROW_CAP} til (se inventory.json)`);
      L.push("");
    }
    if (m.api_definition_files.length > 0) {
      L.push(...table(["API-definisjonsfil", "Business Graph-felt"], m.api_definition_files.slice(0, ROW_CAP).map((p) => [path(p), ""])));
      if (m.api_definition_files.length > ROW_CAP) L.push("", `... og ${m.api_definition_files.length - ROW_CAP} til (se inventory.json)`);
      L.push("");
    }
    L.push(`Rutemønstre i kildefiler (antall, ikke tolket): ${num(m.route_pattern_count)}`, "");
  }

  L.push("## 4. Lisenser", "");
  L.push(...table(["Modul", "Status", "Lisensfelt (som skrevet)", "Lisensfiler"], inv.modules.map((m) => [mod(m.id), code(m.licence_status), m.licence_fields.length === 0 ? "(ingen)" : m.licence_fields.map((f) => `${path(f.manifest)}: ${escapeMd(redact(f.value))}`).join("; "), m.licence_files.length === 0 ? "(ingen)" : m.licence_files.map(path).join(", ")])), "");
  L.push("Statuskoder:", "");
  for (const [k, v] of Object.entries(LICENCE_STATUS_TEXT)) L.push(`- ${code(k)}: ${v}`);
  L.push("", "Lisenser tolkes ikke av verktøyet: alt som ikke er en kjent lisens-id er ukjent og krever eierens beslutning før import.", "");

  L.push("## 5. Hemmelighetsfunn", "");
  const kinds = new Map();
  for (const f of inv.secret_findings) kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1);
  const candidates = inv.files.filter((f) => f.category === "secret_candidate");
  L.push(`Antall funn: ${num(inv.secret_findings.length)} (kun sti, linjenummer og type: selve verdien er aldri lagret). Filer med nøkkel-/credential-lignende navn: ${num(candidates.length)}.`, "");
  if (kinds.size > 0) {
    L.push(...table(["Type", "Antall"], [...kinds.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, n]) => [code(k), num(n)])), "");
    L.push(...table(["Sti", "Linje", "Type"], inv.secret_findings.slice(0, ROW_CAP).map((f) => [path(f.path), f.line === 0 ? "navn" : num(f.line), code(f.kind)])));
    if (inv.secret_findings.length > ROW_CAP) L.push("", `... og ${inv.secret_findings.length - ROW_CAP} til (se inventory.json)`);
    L.push("");
  }
  if (candidates.length > 0) {
    L.push("Nøkkel-/credential-lignende filnavn (innholdet er ikke vurdert som hemmelighet, men filen skal ikke importeres):", "");
    for (const line of capped(candidates, (f) => `- ${path(f.path)}`)) L.push(line);
    L.push("");
  }

  L.push("## 6. Importgate", "");
  L.push(`Dom: **${verdict.verdict}**`, "");
  L.push(`Omfang: ${verdict.scope.intended === null ? "hele inventaret" : `${verdict.scope.intended.length} valgte stier`}; filer i omfang: ${num(verdict.scope.files_in_scope)}; moduler i omfang: ${num(verdict.scope.modules_in_scope)}.`, "");
  if (verdict.reasons.length > 0) L.push(...table(["Kode", "Alvor", "Antall", "Beskrivelse", "Eksempler"], verdict.reasons.map((r) => [code(r.code), code(r.severity), num(r.count), escapeMd(GATE_REASON_TEXT[r.code]), r.examples.map(path).join(", ")])), "");
  else L.push("Ingen årsaker: ingen kjent sperre i inventaret.", "");
  const d = verdict.decisions_applied;
  L.push(`Eierbeslutninger brukt i dommen: lisens besluttet for ${num(d.licence_decided.length)} moduler; versjonshistorikk akseptert: ${d.history_accepted ? "ja" : "nei"}; datadumper akseptert: ${d.data_dumps_accepted ? "ja" : "nei"}.`, "");
  L.push("Gaten er en teknisk kontroll av inventaret, ikke en godkjenning: import krever eierens eksplisitte godkjenning og hører til JX4b.", "");

  L.push("## 7. Ikke analysert", "");
  for (const c of NOT_ANALYSED) if (inv.not_analysed.includes(c)) L.push(`- ${NOT_ANALYSED_TEXT[c]}`);
  L.push("");
  if (inv.pruned_dirs.length > 0) {
    L.push("Kataloger som ikke er vandret inn i:", "");
    L.push(...table(["Sti", "Type"], inv.pruned_dirs.slice(0, ROW_CAP).map((p) => [path(p.path), code(p.kind)])));
    if (inv.pruned_dirs.length > ROW_CAP) L.push("", `... og ${inv.pruned_dirs.length - ROW_CAP} til (se inventory.json)`);
    L.push("");
  }
  if (inv.symlinks.length > 0) {
    const byClass = new Map();
    for (const s of inv.symlinks) byClass.set(s.class, (byClass.get(s.class) ?? 0) + 1);
    L.push(`Symlenker (aldri fulgt): ${[...byClass.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, n]) => `${code(k)} ${n}`).join(", ")}.`, "");
  }
  const unread = inv.files.filter((f) => f.content === "unread");
  if (unread.length > 0) {
    L.push("Filer som ikke ble lest (for store, tak nådd eller lesefeil):", "");
    for (const line of capped(unread, (f) => `- ${path(f.path)}`)) L.push(line);
    L.push("");
  }
  if (inv.unreadable.length > 0 || inv.special_files.length > 0) {
    L.push(`Ulesbare oppføringer: ${num(inv.unreadable.length)}; spesialfiler (FIFO, socket, enhet): ${num(inv.special_files.length)}.`, "");
  }
  return `${L.join("\n").trimEnd()}\n`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kommandolinje

export const USAGE = `bruk: node ops/crm/crm-report.mjs --inventory <inventory.json> --out <mappe> [--source <mappe>] --init-mapping
       node ops/crm/crm-report.mjs --inventory <inventory.json> --out <mappe> [--source <mappe>] [--mapping <mapping.json>] [--intended <sti>]... [--licence-decided <modul>]... [--history-accepted] [--data-dumps-accepted]
  --inventory         inventory.json fra crm-inventory.mjs
  --out               utdatamappen (utenfor kilden, repoet og git-arbeidstrær; en eksisterende fil overskrives aldri)
  --source            valgfri kildemappen inventaret er laget fra (utenfor repoet): --out kontrolleres også mot den, selv om inventaret kommer fra en annen mappe
  --init-mapping      skriv et tomt mapping.json (alle moduler undecided) i stedet for en rapport
  --mapping           den håndutfylte mapping.json; utelatt = alle moduler undecided
  --intended, --licence-decided, --history-accepted, --data-dumps-accepted   som for importgaten (dommen i rapporten regnes med de samme valgene)
Exit: 0 skrevet, 2 nektet eller kan ikke kjøre.
`;
const SPEC = { values: { "--inventory": "once", "--mapping": "once", "--out": "once", "--source": "once", "--intended": "many", "--licence-decided": "many" }, bools: ["--init-mapping", "--history-accepted", "--data-dumps-accepted", "--help"] };

/** Kommandoen. `deps` er kun for tester (skanner, repo-rot, komponent-id-er). Aldri et unntak ut: hver feil blir en lukket melding og exit 2. */
export async function main(argv, io = defaultIo(), deps = {}) {
  try {
    const flags = parseFlags(argv, SPEC);
    if (flags.has("--help")) {
      io.out(USAGE);
      return 0;
    }
    const invPath = flags.get("--inventory");
    const out = flags.get("--out");
    if (invPath === undefined || out === undefined) throw new ToolError("usage", "--inventory og --out må oppgis begge");
    const init = flags.has("--init-mapping");
    if (init && ["--mapping", "--intended", "--licence-decided", "--history-accepted", "--data-dumps-accepted"].some((f) => flags.has(f))) throw new ToolError("usage", "--init-mapping kan ikke kombineres med de andre valgene");
    const gateOptions = { intended: flags.get("--intended"), licenceDecided: flags.get("--licence-decided"), historyAccepted: flags.has("--history-accepted"), dataDumpsAccepted: flags.has("--data-dumps-accepted") };
    normaliseOptions(gateOptions);
    const scanner = requireScanner(deps.scanner !== undefined ? deps.scanner : await loadSharedScanner());
    const inventory = validateInventory(readJsonFile(invPath, MAX_INVENTORY_BYTES, "inventaret"));
    const sourceReal = flags.has("--source") ? planSource(flags.get("--source"), deps.repoRoot) : undefined;
    const outCtx = { sourceReal, sourceId: inventory.source_id, repoRoot: deps.repoRoot };
    const outDir = planOutput(out, outCtx);
    if (init) {
      const text = canonicalJson(initialMapping(inventory));
      assertNoSecrets(scanner, text, MAPPING_FILE);
      replanOutput(out, outCtx, outDir);
      ensureOutputDir(outDir);
      writeNewFile(outDir, MAPPING_FILE, text);
      io.out(`Tomt ${MAPPING_FILE} skrevet (${inventory.modules.length} moduler, alle undecided). Fyll det ut for hånd: verktøyet avgjør ingenting.\n`);
      return 0;
    }
    const mappingGiven = flags.has("--mapping");
    const raw = mappingGiven ? readJsonFile(flags.get("--mapping"), MAX_MAPPING_BYTES, "mapping.json") : null;
    if (raw !== null) assertMappingFreeOfSecrets(scanner, raw);
    const componentIds = deps.componentIds !== undefined ? deps.componentIds : loadComponentIds(deps.repoRoot);
    const rows = applyMapping(inventory, raw, componentIds);
    const verdict = evaluateGate(inventory, gateOptions);
    const text = renderReport({ inventory, rows, verdict, scanner, mappingGiven });
    assertNoSecrets(scanner, text, "rapporten");
    // escapingen kan skjule en hemmelighet for skanneren (`ghp\_...`): teksten skannes også slik en leser ser den
    assertNoSecrets(scanner, unescapeMd(text), "rapporten (uescapet)");
    replanOutput(out, outCtx, outDir);
    ensureOutputDir(outDir);
    writeNewFile(outDir, REPORT_FILE, text);
    io.out(`Rapport skrevet: ${REPORT_FILE}\n`);
    io.out(`Moduler: ${rows.length}, avgjort: ${rows.filter((r) => r.decision !== "undecided").length}, importgate: ${verdict.verdict}\n`);
    return 0;
  } catch (e) {
    if (e instanceof ToolError) {
      io.err(`${e.message}\n`);
      return e.exitCode;
    }
    io.err(`uventet feil (${e !== null && typeof e === "object" && typeof e.name === "string" ? e.name.slice(0, 40) : "ukjent"})\n`);
    return 2;
  }
}

if (isEntrypoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
