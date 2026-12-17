#!/usr/bin/env node
// WP-JX4a (HF5 JX-4 del a, JX4-08): IMPORTGATE for CRM-inventaret. Ren funksjon over et inventar (`inventory.json` fra crm-inventory.mjs) og en valgfri liste over stier som er TENKT importert: gir PASS, WARN eller FAIL med LUKKEDE årsakskoder.
//   node ops/crm/crm-import-gate.mjs --inventory <inventory.json> [--out <mappe> [--source <mappe>]] [--intended <sti>]... [--licence-decided <modul>]... [--history-accepted] [--data-dumps-accepted]
// Gaten LESER bare inventaret (ubetrodd inndata, validert strengt først: et ugyldig eller endret inventar gir FAIL `inventory_invalid`) og importerer, kopierer eller endrer ingenting. Den er en teknisk kontroll, ikke en godkjenning: også PASS betyr kun «ingen kjent sperre i inventaret».
// FAIL: secret_finding, build_output, dependency_cache, unknown_binary, symlink_out_of_root, unreadable_file, inventory_truncated, empty_inventory, inventory_invalid, intended_path_unmatched. WARN (krever eierens beslutning): unknown_licence, vcs_history_unscanned, copyleft_declared, data_dump_present.
// De to siste er heuristikker (lisens-id-en står i GPL-/LGPL-/AGPL-familien; filen er i kategorien datadump): ingen juridisk vurdering, og eieren avgjør.
// Aldri en stille tom PASS: et tomt omfang er FAIL, og et avkortet inventar er FAIL uansett omfang (innholdet utenfor takene er ukjent).
// Exit: 0 = PASS, 1 = FAIL, 3 = WARN (eierbeslutning mangler), 2 = kan ikke kjøre (ugyldig bruk, inventaret kan ikke leses, skanneren mangler).
import {
  GATE_FAIL_CODES,
  GATE_WARN_CODES,
  ToolError,
  assertNoSecrets,
  canonicalJson,
  defaultIo,
  ensureOutputDir,
  isEntrypoint,
  isSafeDisplayPath,
  isSafeModuleId,
  loadSharedScanner,
  parseFlags,
  planOutput,
  planSource,
  readJsonFile,
  replanOutput,
  requireScanner,
  writeNewFile
} from "./crm-common.mjs";
import { COPYLEFT_LICENCE_IDS, InventoryError, validateInventory } from "./crm-inventory.mjs";

export const GATE_TOOL = "jarvis-crm-import-gate";
export const GATE_FILE = "gate.json";
export const GATE_SCHEMA_VERSION = "1.0.0";
export const VERDICTS = Object.freeze(["PASS", "WARN", "FAIL"]);
/** Exit-koden per dom (2 er reservert for «kan ikke kjøre»). Kun PASS gir 0. */
export const EXIT_BY_VERDICT = Object.freeze({ PASS: 0, FAIL: 1, WARN: 3 });
const MAX_EXAMPLES = 10;
const MAX_INVENTORY_BYTES = 256 * 1024 * 1024;
const MAX_OPTION_ITEMS = 500;
/** Innholdsklasser som gaten nekter (binære filer som ikke er på listen over tillatte, eller der endelsen og de magiske bytene ikke stemmer). */
const UNKNOWN_BINARY = new Set(["binary_unknown", "binary_mismatch", "binary_disguised"]);
const COPYLEFT = new Set(COPYLEFT_LICENCE_IDS);

/** Forklaring per årsakskode (norsk, til kommandolinjen og rapporten). */
export const GATE_REASON_TEXT = Object.freeze({
  secret_finding: "hemmelighetsfunn i innhold eller navn, eller et nøkkel-/credential-lignende filnavn",
  build_output: "byggutdata (ferdig bygde filer eller byggkataloger)",
  dependency_cache: "avhengighetsbuffer (node_modules og tilsvarende)",
  unknown_binary: "binærfil som ikke er på listen over tillatte, eller der filendelsen ikke stemmer med innholdet",
  symlink_out_of_root: "symlenke som peker utenfor kilderoten eller ikke kan løses opp",
  unreadable_file: "fil eller katalog som ikke kunne leses (eller ikke er en vanlig fil)",
  inventory_truncated: "inventaret er avkortet av et tak og dermed ikke komplett",
  empty_inventory: "ingen filer i omfanget (tomt inventar)",
  inventory_invalid: "inventaret er ugyldig eller endret etter at det ble laget",
  intended_path_unmatched: "en valgt importsti finnes ikke i inventaret",
  unknown_licence: "modul uten kjent lisens (trenger eierens beslutning)",
  vcs_history_unscanned: "versjonshistorikk finnes i kilden og er ikke skannet (trenger eierens beslutning)",
  copyleft_declared: "modul med deklarert kopivenstre-lisens (GPL, LGPL eller AGPL): en heuristikk på lisens-id-en og ikke en juridisk vurdering; eieren avgjør",
  data_dump_present: "fil i kategorien datadump (data- eller eksportfil som kan bære personopplysninger): en heuristikk på navn og endelse og ikke en juridisk vurdering; eieren avgjør"
});

const OPTION_KEYS = ["intended", "licenceDecided", "historyAccepted", "dataDumpsAccepted"];

/**
 * Validerer og normaliserer valgene (kaster `ToolError("usage")`, aldri med verdien i meldingen).
 * `intended`: stier slik inventaret viser dem (en avsluttende «/» fjernes); utelatt = hele inventaret; en tom liste er en feil.
 * `licenceDecided`: modul-id-er eieren har tatt stilling til lisensen for (gjelder både ukjent og kopivenstre-lisens). `historyAccepted`: eieren har akseptert at versjonshistorikk ikke er skannet. `dataDumpsAccepted`: eieren har sett datadumpene i omfanget og tar dem med.
 */
export function normaliseOptions(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) throw new ToolError("usage", "ugyldige valg for gaten");
  for (const key of Object.keys(options)) if (!OPTION_KEYS.includes(key)) throw new ToolError("usage", "ukjent valg for gaten");
  const listOf = (value, what, check, normalise) => {
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OPTION_ITEMS) throw new ToolError("usage", `${what} må være en liste med 1 til ${MAX_OPTION_ITEMS} elementer`);
    const out = value.map((v, i) => {
      const n = typeof v === "string" ? normalise(v) : undefined;
      if (n === undefined || !check(n)) throw new ToolError("usage", `${what} nr. ${i + 1} er ikke en gyldig inventarsti`);
      return n;
    });
    return [...new Set(out)].sort();
  };
  const intended = listOf(options.intended, "--intended", isSafeDisplayPath, (v) => (v.endsWith("/") ? v.slice(0, -1) : v));
  const licenceDecided = listOf(options.licenceDecided, "--licence-decided", isSafeModuleId, (v) => v) ?? [];
  const historyAccepted = options.historyAccepted ?? false;
  if (typeof historyAccepted !== "boolean") throw new ToolError("usage", "historyAccepted må være sann/usann");
  const dataDumpsAccepted = options.dataDumpsAccepted ?? false;
  if (typeof dataDumpsAccepted !== "boolean") throw new ToolError("usage", "dataDumpsAccepted må være sann/usann");
  return { intended, licenceDecided, historyAccepted, dataDumpsAccepted };
}

/** Alle stier som er prefiks av `p` (a, a/b, a/b/c), inkludert `p` selv. */
function hasPrefixIn(p, set) {
  for (let end = p.indexOf("/"); ; end = p.indexOf("/", end + 1)) {
    if (set.has(end === -1 ? p : p.slice(0, end))) return true;
    if (end === -1) return false;
  }
}
function* prefixesOf(p) {
  for (let end = p.indexOf("/"); ; end = p.indexOf("/", end + 1)) {
    yield end === -1 ? p : p.slice(0, end);
    if (end === -1) return;
  }
}

function assemble(inv, opts, verdictBuckets, scope) {
  const reasons = [];
  const pushAll = (codes, severity) => {
    for (const code of codes) {
      const set = verdictBuckets.get(code);
      if (set === undefined || set.size === 0) continue;
      reasons.push({ code, severity, count: set.size, examples: [...set].sort().slice(0, MAX_EXAMPLES) });
    }
  };
  pushAll(GATE_FAIL_CODES, "FAIL");
  pushAll(GATE_WARN_CODES, "WARN");
  const verdict = reasons.some((r) => r.severity === "FAIL") ? "FAIL" : reasons.length > 0 ? "WARN" : "PASS";
  return {
    schema_version: GATE_SCHEMA_VERSION,
    tool: GATE_TOOL,
    inventory_content_hash: inv === null ? null : inv.content_hash,
    verdict,
    scope,
    decisions_applied: { licence_decided: opts.licenceDecided.slice(), history_accepted: opts.historyAccepted, data_dumps_accepted: opts.dataDumpsAccepted },
    reasons
  };
}

/**
 * Dommen over et inventar. Ren funksjon (ingen filsystem, ingen skriving). Et ugyldig inventar gir FAIL `inventory_invalid`; ugyldige VALG kaster `ToolError("usage")`.
 * Hver årsak har `count` = antall berørte stier (ikke antall funn) og `examples` = de ti første stiene i sortert rekkefølge (eller lukkede koder).
 */
export function evaluateGate(inventory, options = {}) {
  const opts = normaliseOptions(options);
  let inv;
  try {
    inv = validateInventory(inventory);
  } catch (e) {
    if (!(e instanceof InventoryError)) throw e;
    const buckets = new Map([["inventory_invalid", new Set([e.message])]]);
    return assemble(null, opts, buckets, { intended: opts.intended, files_in_scope: 0, modules_in_scope: 0 });
  }

  const intendedSet = opts.intended === null ? null : new Set(opts.intended);
  const inScope = (p) => intendedSet === null || hasPrefixIn(p, intendedSet);
  const prunedPaths = new Set(inv.pruned_dirs.map((d) => d.path));
  // En valgt sti UNDER en katalog vi ikke vandret inn i (node_modules/x) regnes som valgt innhold i den katalogen.
  const descended = new Set();
  if (opts.intended !== null) for (const i of opts.intended) for (const x of prefixesOf(i)) if (prunedPaths.has(x)) descended.add(x);
  const prunedInScope = (p) => inScope(p) || descended.has(p);

  const buckets = new Map();
  const hit = (code, path) => {
    let set = buckets.get(code);
    if (set === undefined) {
      set = new Set();
      buckets.set(code, set);
    }
    set.add(path);
  };

  const files = inv.files.filter((f) => inScope(f.path));
  const moduleIds = new Set(inv.modules.map((m) => m.id));
  for (const id of opts.licenceDecided) if (!moduleIds.has(id)) throw new ToolError("usage", "--licence-decided: ukjent modul");
  const scopedModules = new Set(files.map((f) => f.module));
  for (const f of files) {
    if (f.category === "secret_candidate") hit("secret_finding", f.path);
    if (f.category === "build_output") hit("build_output", f.path);
    if (f.category === "dependency_cache") hit("dependency_cache", f.path);
    if (UNKNOWN_BINARY.has(f.content)) hit("unknown_binary", f.path);
    if (f.content === "unread") hit("unreadable_file", f.path);
    if (f.category === "data_dump" && !opts.dataDumpsAccepted) hit("data_dump_present", f.path);
  }
  for (const s of inv.secret_findings) if (inScope(s.path)) hit("secret_finding", s.path);
  for (const s of inv.symlinks) if (inScope(s.path) && s.class !== "inside_root") hit("symlink_out_of_root", s.path);
  for (const u of inv.unreadable) if (inScope(u.path)) hit("unreadable_file", u.path);
  for (const s of inv.special_files) if (inScope(s.path)) hit("unreadable_file", s.path);
  for (const d of inv.pruned_dirs) {
    if (!prunedInScope(d.path)) continue;
    if (d.kind === "build_output") hit("build_output", d.path);
    else if (d.kind === "dependency_cache") hit("dependency_cache", d.path);
    else if (d.kind === "vcs_metadata" && !opts.historyAccepted) hit("vcs_history_unscanned", d.path);
  }
  if (inv.truncated) for (const t of inv.truncation) hit("inventory_truncated", `${t.reason}:${t.count}`);
  if (files.length === 0) hit("empty_inventory", ".");
  if (opts.intended !== null) {
    const known = new Set();
    for (const list of [inv.files, inv.symlinks, inv.special_files, inv.unreadable, inv.pruned_dirs]) for (const e of list) for (const x of prefixesOf(e.path)) known.add(x);
    for (const i of opts.intended) if (!known.has(i) && ![...prefixesOf(i)].some((x) => prunedPaths.has(x))) hit("intended_path_unmatched", i);
  }
  const decided = new Set(opts.licenceDecided);
  for (const m of inv.modules) if (scopedModules.has(m.id) && m.licence_status !== "declared_known" && !decided.has(m.id)) hit("unknown_licence", m.id);
  // Kopivenstre: en kjent id er ikke automatisk en trygg id. Enhver deklarert GPL-/LGPL-/AGPL-id i modulen gir WARN (også når en annen id i samme modul er ukjent), til eieren har tatt stilling.
  for (const m of inv.modules) if (scopedModules.has(m.id) && !decided.has(m.id) && m.licence_fields.some((f) => COPYLEFT.has(f.value.trim()))) hit("copyleft_declared", m.id);

  return assemble(inv, opts, buckets, { intended: opts.intended, files_in_scope: files.length, modules_in_scope: scopedModules.size });
}

/** Lesbar tekst for kommandolinjen. `redact` kjører hver sti/hvert eksempel gjennom skanneren (en hånd-redigert inventar kan ha en hemmelighet i en sti). */
export function renderVerdictText(verdict, redact = (s) => s) {
  const lines = [];
  lines.push(`Importgate-dom: ${verdict.verdict}`);
  lines.push(`Inventarhash: ${verdict.inventory_content_hash === null ? "(ukjent: inventaret er ugyldig)" : verdict.inventory_content_hash}`);
  lines.push(`Omfang: ${verdict.scope.intended === null ? "hele inventaret" : `${verdict.scope.intended.length} valgte stier`}; filer i omfang: ${verdict.scope.files_in_scope}; moduler i omfang: ${verdict.scope.modules_in_scope}`);
  for (const r of verdict.reasons) {
    lines.push(`${r.severity} ${r.code}: ${r.count} (${GATE_REASON_TEXT[r.code]})`);
    if (r.examples.length > 0) lines.push(`  eksempler: ${r.examples.map(redact).join(", ")}`);
  }
  const d = verdict.decisions_applied;
  lines.push(`Eierbeslutninger brukt: lisens besluttet for ${d.licence_decided.length} moduler; historikk akseptert: ${d.history_accepted ? "ja" : "nei"}; datadumper akseptert: ${d.data_dumps_accepted ? "ja" : "nei"}`);
  if (verdict.verdict === "PASS") lines.push("PASS er kun en teknisk kontroll av inventaret: ingenting er importert, og import krever eierens eksplisitte godkjenning (JX4b).");
  if (verdict.verdict === "WARN") lines.push("WARN: eieren må ta stilling (se over) og kjøre gaten på nytt med beslutningen; exit-koden er ikke 0.");
  return `${lines.join("\n")}\n`;
}

export const USAGE = `bruk: node ops/crm/crm-import-gate.mjs --inventory <inventory.json> [--out <mappe> [--source <mappe>]] [--intended <sti>]... [--licence-decided <modul>]... [--history-accepted] [--data-dumps-accepted]
  --inventory         inventory.json fra crm-inventory.mjs
  --out               valgfri utdatamappe for gate.json (utenfor kilden, repoet og git-arbeidstrær; en eksisterende gate.json overskrives aldri). Er inventaret ugyldig eller endret, finnes ingen pålitelig kilde-id: --out nektes da uten --source
  --source            valgfri kildemappen inventaret er laget fra (utenfor repoet): --out kontrolleres også mot den, selv om inventaret er ugyldig eller kommer fra en annen mappe
  --intended          en sti (slik inventaret viser den) som er tenkt importert; kan gjentas; utelatt = hele inventaret
  --licence-decided   modul-id eieren har tatt stilling til lisensen for (ukjent lisens og deklarert GPL/LGPL/AGPL); kan gjentas
  --history-accepted  eieren aksepterer at versjonshistorikk i kilden ikke er skannet
  --data-dumps-accepted  eieren har sett datadumpene (data- og eksportfiler) i omfanget og tar dem med
Exit: 0 PASS, 1 FAIL, 3 WARN (eierbeslutning mangler), 2 kan ikke kjøre.
`;
const SPEC = { values: { "--inventory": "once", "--out": "once", "--source": "once", "--intended": "many", "--licence-decided": "many" }, bools: ["--history-accepted", "--data-dumps-accepted", "--help"] };

/** Kommandoen. `deps` er kun for tester (skanner, repo-rot). Aldri et unntak ut: hver feil blir en lukket melding og exit 2. */
export async function main(argv, io = defaultIo(), deps = {}) {
  try {
    const flags = parseFlags(argv, SPEC);
    if (flags.has("--help")) {
      io.out(USAGE);
      return 0;
    }
    const invPath = flags.get("--inventory");
    if (invPath === undefined) throw new ToolError("usage", "--inventory må oppgis");
    const options = { intended: flags.get("--intended"), licenceDecided: flags.get("--licence-decided"), historyAccepted: flags.has("--history-accepted"), dataDumpsAccepted: flags.has("--data-dumps-accepted") };
    normaliseOptions(options);
    const scanner = requireScanner(deps.scanner !== undefined ? deps.scanner : await loadSharedScanner());
    const raw = readJsonFile(invPath, MAX_INVENTORY_BYTES, "inventaret");
    const verdict = evaluateGate(raw, options);
    const sourceReal = flags.has("--source") ? planSource(flags.get("--source"), deps.repoRoot) : undefined;
    let outDir = null;
    let outCtx;
    if (flags.has("--out")) {
      // Kilde-id kun fra et VALIDERT og forseglet inventar (dommen har da en innholdshash): et ugyldig eller endret inventar har ingen pålitelig kilde-id, og da skrives ingenting uten at kilden er oppgitt med --source.
      const sourceId = verdict.inventory_content_hash === null ? undefined : raw.source_id;
      if (sourceId === undefined && sourceReal === undefined) throw new ToolError("usage", "--out kan ikke kontrolleres mot kilden: inventaret er ugyldig eller endret (ingen pålitelig source_id). Rett inventaret, eller oppgi kildemappen med --source");
      outCtx = { sourceReal, sourceId, repoRoot: deps.repoRoot };
      outDir = planOutput(flags.get("--out"), outCtx);
    }
    const redact = (s) => scanner.scanForSecrets(String(s)).text;
    const safeVerdict = { ...verdict, reasons: verdict.reasons.map((r) => ({ ...r, examples: r.examples.map(redact) })), scope: { ...verdict.scope, intended: verdict.scope.intended === null ? null : verdict.scope.intended.map(redact) } };
    const text = renderVerdictText(safeVerdict);
    assertNoSecrets(scanner, text, "gate-teksten");
    if (outDir !== null) {
      const json = canonicalJson(safeVerdict);
      assertNoSecrets(scanner, json, GATE_FILE);
      replanOutput(flags.get("--out"), outCtx, outDir);
      ensureOutputDir(outDir);
      writeNewFile(outDir, GATE_FILE, json);
    }
    io.out(text);
    return EXIT_BY_VERDICT[verdict.verdict];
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
