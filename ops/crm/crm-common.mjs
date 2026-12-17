// WP-JX4a (HF5 JX-4 del a): FELLES lukkede lister og hjelpere for CRM-verktøyene (inventar, importgate og rapport). Ren node: ingen avhengigheter, ingen nettverk.
// Verktøyene kjøres for hånd av en person og er IKKE koblet til kjøretiden: ingen rute, ingen verktøydefinisjon, ingen miljøvariabel og ingen kjøretidsimport av `ops/crm/`.
// Ubetrodd inndata: kildemappen er fiendtlig inntil det motsatte er vist. Ingen sti, intet filnavn og intet filinnhold får styre hva verktøyene gjør utover å bli REGISTRERT.
import { createHash } from "node:crypto";
import { closeSync, constants as fsc, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";

export const SCHEMA_VERSION = "1.0.0";
export const INVENTORY_TOOL = "jarvis-crm-inventory";
export const INVENTORY_FILE = "inventory.json";

/** LUKKET liste over filkategorier (rekkefølgen er grensesnittet: telleobjektet har alltid alle nøklene). */
export const CATEGORIES = Object.freeze(["source", "migration", "api_definition", "ui", "test", "config", "doc", "licence", "build_output", "dependency_cache", "binary", "data_dump", "secret_candidate", "unknown"]);
/** Kataloger som ikke vandres inn i: de registreres som én rad hver. */
export const PRUNE_KINDS = Object.freeze(["dependency_cache", "build_output", "vcs_metadata"]);
/** Innholdsklasse per fil. `unread` = filen ble ikke lest (for stor, tak nådd, lesefeil eller ikke en vanlig fil). */
export const CONTENT_CLASSES = Object.freeze(["text", "binary_allowed", "binary_unknown", "binary_mismatch", "binary_disguised", "unread"]);
export const FILE_FLAGS = Object.freeze(["sha256_withheld", "oversize_not_read", "total_cap_not_read", "read_error", "invalid_utf8", "utf16_text", "name_invalid_utf8", "name_escaped", "name_redacted", "empty"]);
export const TRUNCATION_REASONS = Object.freeze(["file_count_cap", "depth_cap", "file_size_cap", "total_bytes_cap", "findings_cap", "candidates_cap"]);
export const SYMLINK_CLASSES = Object.freeze(["inside_root", "outside_root", "unresolved"]);
export const SPECIAL_KINDS = Object.freeze(["fifo", "socket", "block_device", "char_device", "unknown"]);
export const UNREADABLE_KINDS = Object.freeze(["file", "directory"]);
export const LICENCE_STATUSES = Object.freeze(["declared_known", "declared_unknown", "file_only", "missing"]);
export const LANGUAGES = Object.freeze(["javascript", "typescript", "python", "ruby", "php", "java", "kotlin", "go", "rust", "csharp", "swift", "c_cpp", "shell", "sql"]);
export const FRAMEWORKS = Object.freeze(["express", "fastify", "koa", "nestjs", "nextjs", "nuxt", "react", "vue", "angular", "svelte", "prisma", "typeorm", "sequelize", "knex", "mongoose", "graphql", "django", "flask", "fastapi", "sqlalchemy", "rails", "sinatra", "laravel", "symfony", "spring_boot", "dotnet_aspnet"]);
/** Det verktøyet IKKE analyserer (lukkede koder; rapporten oversetter dem til tekst). Står i hvert inventar slik at en tom liste aldri kan leses som «alt ble sjekket». */
export const NOT_ANALYSED = Object.freeze(["git_history", "binary_contents", "archives_not_opened", "runtime_behaviour", "semantic_meaning", "external_services", "database_contents", "symlink_targets_not_followed", "pruned_directories_not_entered"]);

export const GATE_FAIL_CODES = Object.freeze(["secret_finding", "build_output", "dependency_cache", "unknown_binary", "symlink_out_of_root", "unreadable_file", "inventory_truncated", "empty_inventory", "inventory_invalid", "intended_path_unmatched"]);
export const GATE_WARN_CODES = Object.freeze(["unknown_licence", "vcs_history_unscanned", "copyleft_declared", "data_dump_present"]);

export const DECISIONS = Object.freeze(["reuse", "extract", "rewrite", "reject", "undecided"]);
export const REASON_CODES = Object.freeze(["domain_logic_reusable", "data_model_reusable", "api_contract_reusable", "duplicates_jarvis_component", "ui_only", "licence_unclear", "security_concern", "unmaintained", "framework_mismatch", "out_of_scope", "needs_owner_input"]);
export const RISKS = Object.freeze(["low", "medium", "high"]);

const MIB = 1024 * 1024;
/** Standardtak. Alle kan senkes eller hevdes på kommandolinjen (opp til de harde grensene); et nådd tak gir ALLTID en eksplisitt `truncated`-markering. «maxFiles» teller alle oppføringer (filer, kataloger, symlenker, spesialfiler), ikke bare vanlige filer. */
export const DEFAULT_LIMITS = Object.freeze({ maxDepth: 40, maxFiles: 50_000, maxFileBytes: 8 * MIB, maxTotalBytes: 256 * MIB, maxCandidates: 5_000, maxFindings: 5_000 });
export const HARD_LIMITS = Object.freeze({ maxDepth: 200, maxFiles: 1_000_000, maxFileBytes: 512 * MIB, maxTotalBytes: 16 * 1024 * MIB, maxCandidates: 100_000, maxFindings: 100_000 });

/** Feil med lukket kode og en melding som aldri ekkoer inndata (kun koder, tall og faste ord). `exitCode`: 2 = kan ikke kjøre (lukket feil). */
export class ToolError extends Error {
  /** @param {string} code @param {string} message @param {number} [exitCode] */
  constructor(code, message, exitCode = 2) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** Kun en lukket feilkode (`EACCES` ...) fra en systemfeil: meldingen til en systemfeil inneholder stier fra den fiendtlige mappen og vises aldri. */
export function errCode(e) {
  const c = e !== null && typeof e === "object" ? e.code : undefined;
  return typeof c === "string" && /^E[A-Z0-9_]{1,24}$/.test(c) ? c : "UNKNOWN";
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tegn og stier

const BACKSLASH = String.fromCharCode(92);
/** Alt som ikke skal stå rått i utdata: omvendt skråstrek, kontroll-, format-, bidi-, null-bredde-, privat bruk- og ikke tildelte tegn (`\p{C}`), linje-/avsnittsskilletegn og andre mellomrom enn vanlig blank (`\p{Z}`). */
const ESCAPE_RE = /[\p{C}\p{Z}]/gu;
const hex = (cp) => cp.toString(16);

/** Gjør et filnavn/en tekst trygg å vise: injektiv (omvendt skråstrek dobles, andre tegn skrives som u{hex} med omvendt skråstrek foran), så to ulike navn aldri får samme visning. */
export function escapeName(text) {
  // Rekkefølge: først dobles omvendt skråstrek, så skrives de øvrige tegnene som escape (de nye skråstrekene skal ikke dobles).
  return String(text)
    .replaceAll(BACKSLASH, BACKSLASH + BACKSLASH)
    .replace(ESCAPE_RE, (ch) => (ch === " " ? ch : `${BACKSLASH}u{${hex(ch.codePointAt(0))}}`));
}

/** Visning av et navn som IKKE er gyldig UTF-8: hver byte over 0x7e (og omvendt skråstrek) skrives som x{HH}, resten som den er. */
export function escapeBytes(buf) {
  let out = "";
  for (const b of buf) {
    if (b === 92) out += BACKSLASH + BACKSLASH;
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += `${BACKSLASH}x{${b.toString(16).padStart(2, "0")}}`;
  }
  return out;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LOSSY_UTF8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
/** Dekoder et navn: `text` er den rå (tapsbringende ved ugyldig UTF-8) teksten til klassifisering, `valid` om navnet var gyldig UTF-8. */
export function decodeName(buf) {
  try {
    return { text: STRICT_UTF8.decode(buf), valid: true };
  } catch {
    return { text: LOSSY_UTF8.decode(buf), valid: false };
  }
}

/** Er `child` lik `parent` eller under den? Rene strengsammenligninger på absolutte, normaliserte stier (ingen filsystemtilgang). */
export function isInsideOrEqual(child, parent) {
  if (child === parent) return true;
  const base = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(base);
}

/** En vist sti som kan stoles på i et inventar: ingen kontrolltegn, ingen tom, `.` eller `..` som ledd, ikke absolutt, høyst 4096 tegn. */
const UNSAFE_CHARS = /[\p{C}\p{Zl}\p{Zp}]/u;
export function isSafeDisplayPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 4096) return false;
  if (UNSAFE_CHARS.test(p) || p.startsWith("/")) return false;
  return p.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}
/** Modul-id: «.» (roten) eller en trygg visningssti. */
export const isSafeModuleId = (id) => id === "." || isSafeDisplayPath(id);
/** Fri tekst i et inventar (tabellnavn, lisensverdi): en streng uten kontrolltegn, høyst `max` tegn. */
export function isSafeText(s, max = 300) {
  return typeof s === "string" && s.length <= max && !UNSAFE_CHARS.test(s);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Hash og kanonisk JSON

export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) Object.defineProperty(out, k, { value: sortKeys(v[k]), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}
/** Kanonisk JSON: nøklene sorteres rekursivt, to mellomrom innrykk, avsluttende linjeskift. Samme data gir byte-lik tekst uavhengig av innsettingsrekkefølgen. */
export function canonicalJson(value) {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Hemmelighetsskanneren: ÉN felles (modules/core/src/services/secret-scan.ts), aldri en egen. Kan den ikke lastes, feiler verktøyet lukket.

const SCANNER_URL = new URL("../../modules/core/src/services/secret-scan.ts", import.meta.url);

/** Laster den felles skanneren (dynamisk import som `ops/connector/new-connector.mjs`). `null` = kunne ikke lastes (Node under 22.18 uten `--experimental-strip-types`, eller filen mangler): kalleren MÅ feile lukket. */
export async function loadSharedScanner(specifier = SCANNER_URL.href) {
  try {
    const mod = await import(specifier);
    if (typeof mod.scanForSecrets !== "function" || typeof mod.scanSecretSpans !== "function") return null;
    return { scanForSecrets: mod.scanForSecrets, scanSecretSpans: mod.scanSecretSpans };
  } catch {
    return null;
  }
}

export function requireScanner(scanner) {
  if (scanner === null || scanner === undefined || typeof scanner.scanForSecrets !== "function" || typeof scanner.scanSecretSpans !== "function") {
    throw new ToolError("scanner_unavailable", "hemmelighetsskanneren (modules/core/src/services/secret-scan.ts) kunne ikke lastes: bruk Node 22.18 eller nyere, eller kjør med `node --experimental-strip-types`. Verktøyet nekter å fortsette uten den");
  }
  return scanner;
}

const KIND_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** Skannerens funn-TYPER i en tekst (fast ordforråd, aldri den matchede teksten). En type utenfor ordforrådet gir «unknown_type»: et funn skjules aldri. */
export function secretKinds(scanner, text) {
  const findings = requireScanner(scanner).scanForSecrets(String(text)).findings;
  if (findings.length === 0) return [];
  const kinds = [...new Set(findings.map((f) => (KIND_RE.test(f.kind) ? f.kind : "unknown_type")))];
  return kinds.sort();
}

/** Kilde-nær tekst (tabellnavn, lisensverdi ...) til utdata: skann FØRST (redigér), kutt ETTERPÅ, så skriv kontrolltegn som escape. Aldri en rå verdi. */
export function makeSafeText(scanner, maxLen = 300) {
  requireScanner(scanner);
  return (value) => {
    const redacted = scanner.scanForSecrets(String(value)).text;
    const escaped = escapeName(redacted);
    return escaped.length > maxLen ? `${escaped.slice(0, maxLen)}...` : escaped;
  };
}

/** Siste port før skriving: finnes det fortsatt et funn i hele utdatateksten, skrives ingenting (kun typene i meldingen). */
export function assertNoSecrets(scanner, text, what) {
  const kinds = secretKinds(scanner, text);
  if (kinds.length > 0) throw new ToolError("output_contains_secret", `${what} inneholder noe som ligner en hemmelighet (${kinds.join(", ")}): ingenting er skrevet`);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kilde og utdatamappe

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Repoets rot og, i et git-arbeidstre, hovedutsjekken (`gitdir:` i `.git`-fila peker inn i hovedrepoets `.git/worktrees`). */
export function repoRootsOf(repoRoot = REPO_ROOT) {
  let real;
  try {
    real = realpathSync(repoRoot);
  } catch (e) {
    throw new ToolError("repo_unresolvable", `repoets rot kan ikke løses opp (${errCode(e)}): verktøyet nekter å fortsette uten å vite hvor repoet ligger`);
  }
  const roots = [real];
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(real, ".git"), "utf8"));
    if (m !== null) {
      const gitdir = realpathSync(resolve(real, (m[1] ?? "").trim()));
      const marker = `${sep}.git${sep}`;
      const at = gitdir.lastIndexOf(marker);
      if (at > 0) roots.push(gitdir.slice(0, at));
    }
  } catch {
    /* ikke et arbeidstre (en katalog heter .git), eller fila kan ikke leses: kun den ene roten */
  }
  return roots;
}

/** Validerer kildemappen og gir dens virkelige sti. Kilden MÅ ligge utenfor repoet (og ikke inneholde det). */
export function planSource(sourceArg, repoRoot = REPO_ROOT) {
  if (typeof sourceArg !== "string" || sourceArg.length === 0 || sourceArg.includes("\0")) throw new ToolError("usage", "--source må være en sti");
  let real;
  try {
    real = realpathSync(resolve(sourceArg));
  } catch (e) {
    throw new ToolError("source_unreadable", `kildemappen kan ikke leses (${errCode(e)})`);
  }
  let st;
  try {
    st = statSync(real);
  } catch (e) {
    throw new ToolError("source_unreadable", `kildemappen kan ikke leses (${errCode(e)})`);
  }
  if (!st.isDirectory()) throw new ToolError("source_not_directory", "kilden er ikke en mappe");
  for (const root of repoRootsOf(repoRoot)) {
    if (isInsideOrEqual(real, root)) throw new ToolError("source_in_repo", "kildemappen ligger inne i repoet: legg CRM-mappen utenfor repoet (kun lesbar) og oppgi den stien");
    if (isInsideOrEqual(root, real)) throw new ToolError("source_contains_repo", "kildemappen inneholder repoet: oppgi selve CRM-mappen, ikke en mappe over repoet");
  }
  return real;
}

const hasGitEntry = (dir) => {
  try {
    lstatSync(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
};

/**
 * Validerer utdatamappen FØR noe skrives: nektes inne i kilden, i repoet eller i et git-arbeidstre (en mappe eller en fil kalt `.git` i den eller en overliggende mappe). `sourceReal`/`sourceId` er kilden slik inventaret kjenner den
 * (sti eller sha256 av stien: inventaret lagrer aldri selve stien). Gir den virkelige målstien; mappen opprettes først av `ensureOutputDir`.
 */
export function planOutput(outArg, { sourceReal, sourceId, repoRoot = REPO_ROOT } = {}) {
  if (typeof outArg !== "string" || outArg.length === 0 || outArg.includes("\0")) throw new ToolError("usage", "--out må være en sti");
  const abs = resolve(outArg);
  let existing = abs;
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const up = dirname(existing);
      if (up === existing) throw new ToolError("output_unusable", "utdatamappen kan ikke plasseres");
      existing = up;
    }
  }
  let realExisting;
  try {
    realExisting = realpathSync(existing);
  } catch (e) {
    throw new ToolError("output_unusable", `utdatamappen kan ikke løses opp (${errCode(e)})`);
  }
  const target = resolve(realExisting, relative(existing, abs));
  if (sourceReal !== undefined && isInsideOrEqual(target, sourceReal)) throw new ToolError("output_inside_source", "utdatamappen ligger inne i kildemappen: kildemappen skal aldri skrives til");
  for (const root of repoRootsOf(repoRoot)) {
    if (isInsideOrEqual(target, root)) throw new ToolError("output_in_repo", "utdatamappen ligger inne i repoet: utdata inneholder eierens forretningsinformasjon og skal aldri til repoet");
  }
  for (let dir = target; ; dir = dirname(dir)) {
    if (sourceId !== undefined && sha256Hex(dir) === sourceId) throw new ToolError("output_inside_source", "utdatamappen ligger inne i kildemappen: kildemappen skal aldri skrives til");
    if (dir === realExisting || isInsideOrEqual(realExisting, dir)) {
      if (hasGitEntry(dir)) throw new ToolError("output_in_git_worktree", "utdatamappen ligger i et git-arbeidstre: utdata skal aldri havne i et repo");
    }
    if (dirname(dir) === dir) break;
  }
  return target;
}

/**
 * Gjør `planOutput`-sjekken på nytt RETT FØR utdatamappen opprettes og filen skrives: mappen kan være byttet mot en symlenke (til kilden eller repoet) i mellomtiden, og et inventar kan ta minutter å bygge. Målet må være nøyaktig det som ble planlagt første gang.
 * Et vindu på mikrosekunder gjenstår mellom denne sjekken og selve skrivingen (`O_NOFOLLOW` gjelder kun siste ledd), og det krever skriverett i utdatamappens forelder (PARTIAL). Å åpne mappen med `O_DIRECTORY|O_NOFOLLOW` og sjekke den med `fstat` er DEFERRED.
 */
export function replanOutput(outArg, ctx, planned) {
  if (planOutput(outArg, ctx) !== planned) throw new ToolError("output_changed", "utdatamappen er endret siden den ble sjekket: ingenting er skrevet");
}

/** Oppretter utdatamappen (modus 0700) først når alle sjekker er bestått. */
export function ensureOutputDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!statSync(dir).isDirectory()) throw new ToolError("output_unusable", "utdatamappen er ikke en mappe");
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError("output_unusable", `utdatamappen kan ikke opprettes (${errCode(e)})`);
  }
}

/** Skriver en NY fil (modus 0600, `O_EXCL`: aldri overskriving, aldri gjennom en symlenke). En halvskrevet fil fjernes igjen. */
export function writeNewFile(dir, name, text) {
  const target = join(dir, name);
  let fd;
  try {
    fd = openSync(target, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o600);
  } catch (e) {
    if (errCode(e) === "EEXIST") throw new ToolError("output_exists", `${name} finnes allerede: velg en ny utdatamappe eller fjern filen selv (verktøyet overskriver aldri)`);
    throw new ToolError("output_write_failed", `${name} kan ikke opprettes (${errCode(e)})`);
  }
  try {
    writeFileSync(fd, text, "utf8");
  } catch (e) {
    try {
      closeSync(fd);
      fd = undefined;
      unlinkSync(target);
    } catch {
      /* ryddingen av vår egen halvskrevne fil feilet: meldingen under er likevel sann */
    }
    throw new ToolError("output_write_failed", `${name} kunne ikke skrives ferdig (${errCode(e)})`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* allerede lukket */
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kommandolinje

/**
 * Streng parser: kun kjente valg, verdi påkrevd, ingen dubletter for enkeltvalg. Ukjente argumenter vises kun som plassering og lengde (et ukjent argument kan være en hel hemmelighet).
 * @param {string[]} argv @param {{ values: Record<string, "once"|"many">, bools: string[] }} spec
 */
export function parseFlags(argv, spec) {
  const out = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (typeof a !== "string" || !a.startsWith("--")) throw new ToolError("usage", `uventet argument nr. ${i + 1} (${String(a).length} tegn)`);
    if (spec.bools.includes(a)) {
      out.set(a, true);
      continue;
    }
    if (!Object.hasOwn(spec.values, a)) throw new ToolError("usage", `ukjent valg nr. ${i + 1} (${a.length} tegn)`);
    const v = argv[i + 1];
    if (typeof v !== "string" || v.startsWith("--")) throw new ToolError("usage", `${a} krever en verdi`);
    i += 1;
    if (spec.values[a] === "many") out.set(a, [...(out.get(a) ?? []), v]);
    else if (out.has(a)) throw new ToolError("usage", `${a} er oppgitt to ganger`);
    else out.set(a, v);
  }
  return out;
}

/** Heltall fra kommandolinjen: kun sifre, 1..tak. */
export function parseLimit(name, text, hard) {
  if (typeof text !== "string" || !/^[0-9]{1,15}$/.test(text)) throw new ToolError("usage", `${name} må være et positivt heltall`);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > hard) throw new ToolError("usage", `${name} må være mellom 1 og ${hard}`);
  return n;
}

/** En nøkkel skrevet med escape (`"\u0061"`) regnes som tegnene den står for. Feilformet tekst gir et uspesifisert svar, men aldri et unntak. */
function decodedKey(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

/**
 * Linjenummeret (fra 1) til den første nøkkelen som står to ganger i samme objekt i en JSON-tekst, ellers `null`. `JSON.parse` lar den SISTE verdien vinne i det stille: en gjentatt nøkkel i en håndskrevet mapping.json eller et redigert inventar kan skjule en verdi eller en avgjørelse.
 * Forutsetter tekst som `JSON.parse` har godtatt (annen tekst gir et uspesifisert svar, men aldri et unntak eller en evig løkke). Én gjennomgang uten rekursjon (ett nøkkelsett per åpent objekt), så dyp nøsting er trygt og kostnaden er lineær. Nøkkelen selv gjengis aldri.
 */
export function findDuplicateKey(text) {
  const s = String(text);
  const open = []; // per åpent objekt: settet av nøkler som er sett; per åpen liste: null
  let line = 1;
  let wantKey = false; // sann når neste tekst er en nøkkel (rett etter «{» og etter «,» i et objekt)
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 0x0a) line += 1;
    else if (c === 0x22) {
      let end = i + 1;
      while (end < s.length && s.charCodeAt(end) !== 0x22) end += s.charCodeAt(end) === 0x5c ? 2 : 1;
      if (wantKey) {
        const raw = s.slice(i + 1, end);
        const key = raw.includes("\\") ? decodedKey(raw) : raw;
        const seen = open[open.length - 1];
        if (seen.has(key)) return line;
        seen.add(key);
        wantKey = false;
      }
      i = end;
    } else if (c === 0x7b) {
      open.push(new Set());
      wantKey = true;
    } else if (c === 0x5b) {
      open.push(null);
      wantKey = false;
    } else if (c === 0x7d || c === 0x5d) {
      open.pop();
      wantKey = false;
    } else if (c === 0x2c) wantKey = open.length > 0 && open[open.length - 1] !== null;
  }
  return null;
}

/** Leser en JSON-fil med størrelsestak (en fil over taket leses aldri). En innledende byte-order-mark (U+FEFF) tåles: en mapping.json redigert for hånd i en Windows-editor får gjerne en. En nøkkel som står to ganger i samme objekt avvises (se `findDuplicateKey`). */
export function readJsonFile(path, maxBytes, what) {
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    throw new ToolError("input_unreadable", `${what} kan ikke leses (${errCode(e)})`);
  }
  if (!st.isFile()) throw new ToolError("input_unreadable", `${what} er ikke en vanlig fil`);
  if (st.size > maxBytes) throw new ToolError("input_too_large", `${what} er over ${maxBytes} byte: ikke lest`);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ToolError("input_unreadable", `${what} kan ikke leses (${errCode(e)})`);
  }
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    throw new ToolError("input_invalid", `${what} er ikke gyldig JSON`);
  }
  const duplicate = findDuplicateKey(body);
  if (duplicate !== null) throw new ToolError("input_invalid", `${what} har en duplikat nøkkel (linje ${duplicate}): hver nøkkel kan kun stå én gang i et objekt`);
  return value;
}

/** Er dette filen som ble startet (realpath på begge sider, så et kall via en symlenke også kjører kommandoen)? */
export function isEntrypoint(metaUrl) {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/** Standard I/O for kommandoene (injiserbar i tester). En full eller lukket stdout (ENOSPC, EPIPE) gir en lukket melding og exit 1 i stedet for et rått stakkspor fra en uhåndtert feilhendelse på strømmen. */
export const defaultIo = () => {
  process.stdout.once("error", (e) => {
    try {
      process.stderr.write(`kan ikke skrive til utskriften (${errCode(e)})\n`);
    } finally {
      process.exit(1);
    }
  });
  return { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };
};
