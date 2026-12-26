import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";

/**
 * Selvendring er frosset (D-397): ingen produksjonskode konstruerer `SelfModificationService`, registrerer verktøyene dens eller gir Telegram-polleren handlere for `/godkjenn` og `/avvis`.
 * Flyten EV-02 beviser oppførselen mot de ekte prosessene; denne skanneren beviser det som ikke kan observeres utenfra uansett hvor lenge man venter: at KODEVEIEN ikke finnes, og dermed at
 * ingen flaggkombinasjon kan åpne den (en kodevei som ikke finnes kan ikke slås på). Skanneren er en tekstskanning og beviser ikke alt (se «Avgrensning» i flyten): den finner import, konstruksjon,
 * verktøyregistrering og handlernøkler, ikke en kodevei bygget av biter eller via eval. Dessuten finner den tabellene selvendringen bruker (se `REQUESTS_TABLE` og `LEDGER_WRITE`), så en daglig jobb
 * som leser eller skriver dem ikke kan skjules av at flyten markerer jobbene som kjørt på forhånd (`settleDailySchedulers`). Hva den IKKE finner står i `frozen.guard.test.ts` og i runbooken.
 */

export interface ScannedSource {
  /** Sti relativt til repo-roten, med `/` som skilletegn. */
  readonly file: string;
  readonly text: string;
}

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist", "build", "coverage", ".git", "test", "tests", "__tests__", "fixtures", "generated"]);
const SOURCE_FILE = /\.(?:ts|tsx|mts|js|mjs)$/;
const SOURCE_ROOTS: readonly string[] = ["apps", "modules", "packages"];

/** Alle produksjonskilder: `apps/<x>/src`, `modules/<x>/src` og `packages/<x>/src` (rekursivt; test-, fixture- og byggemapper hoppes over). Sortert på sti. */
export function readProductionSources(root: string = REPO_ROOT): ScannedSource[] {
  const out: ScannedSource[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push({ file: `${prefix}${entry.name}`, text: readFileSync(join(dir, entry.name), "utf8") });
      }
    }
  };
  for (const top of SOURCE_ROOTS) {
    let packages: string[];
    try {
      packages = readdirSync(join(root, top), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch {
      continue;
    }
    for (const pkg of packages) {
      try {
        walk(join(root, top, pkg, "src"), `${top}/${pkg}/src/`);
      } catch {
        // pakken har ingen src-mappe
      }
    }
  }
  return out;
}

/** Filene i modulen som utfører noe (tjenesten, verktøy-transporten, GitHub-klientene). Resten av modulen (konstitusjon, endringsregister, evolusjonsregler) er rene regler. */
const MUTATING_FILES: readonly string[] = ["service.ts", "transport.ts", "github-client.ts"];
export const SELF_MODIFICATION_MODULE_DIR = "modules/self-modification/src/";

/** Navnene modulen eksporterer som verdier fra de utførende filene. Leses fra kilden, så en ny eksport følger med uten at noen husker det. */
export function selfModificationMutators(root: string = REPO_ROOT): string[] {
  const names = new Set<string>();
  for (const file of MUTATING_FILES) {
    const text = readFileSync(join(root, SELF_MODIFICATION_MODULE_DIR, file), "utf8");
    for (const match of text.matchAll(/^export\s+(?:async\s+)?(?:abstract\s+)?(?:class|function|const)\s+([A-Za-z_$][\w$]*)/gm)) names.add(match[1] as string);
  }
  return [...names].sort();
}

export interface FrozenScan {
  /** Brudd på den frosne tilstanden; tom = ingen funnet. Hver linje er `<art>:<fil>[:<navn>]`. */
  readonly findings: string[];
  /** Filene utenfor modulen som importerer fra den (beviser at skanneren faktisk så importene: de skal bare hente rene regler). */
  readonly importers: string[];
}

/** Spesifikatoren (pakkenavn eller relativ sti) i `from "..."`, `import("...")` og `require("...")` som nevner modulen. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(["'`])([^"'`\n]*self-modification[^"'`\n]*)\1/g;
const CONSTRUCT = /\bnew\s+SelfModificationService\b/;
const POLLER_HANDLER = /\b(?:approveSelfMod|rejectSelfMod)\b/;
const TOOL_REGISTRATION = /\btool_id\s*:\s*["'`]self_modification["'`]/;
/**
 * Tabellene selvendringen bruker. Utenfor modulen nevner INGEN produksjonskode forespørselstabellen (enhver omtale er et funn, også en ren lesing), og INGEN skriver til endringsregisteret.
 * Lesing av endringsregisteret er lovlig (kontrollsenteret og selvmodellen leser det) og er ikke et funn. Navnene settes sammen av biter, så skanneren ikke flagger sin egen kilde
 * (`modules/system/src` er også produksjonskilde).
 */
const REQUESTS = ["self", "modification", "requests"].join("_");
const REQUESTS_TABLE = new RegExp(`\\b${REQUESTS}\\b`);
/**
 * Den ENE bruken utenfor modulen: slettingen (docs/DATA_ERASURE.md §3) tømmer fritekstsammendraget til en slettet person, og slettekatalogen navngir tabellen. Unntaket gjelder nøyaktig disse hele literalene i nøyaktig disse
 * filene; enhver annen omtale (en annen kolonne, en lesing, den samme setningen i en annen fil) er fortsatt et funn.
 */
const ERASURE_MENTIONS: ReadonlyMap<string, string> = new Map([
  // Settes sammen av biter (ikke en mal med tabellnavnet): skrivevakten skal ikke lese denne linjen som en dynamisk skriving.
  ["modules/erasure/src/plan.ts", "`" + ["UPDATE", REQUESTS, "SET summary = '${REDACTED_TASK_GOAL}'"].join(" ") + "`"],
  ["modules/erasure/src/memory-data-plan.ts", `id: "self_modification_history", tables: ["${REQUESTS}"],`]
]);
const LEDGER_WRITE = new RegExp(`\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE(?:\\s+TABLE)?)\\s+(?:ONLY\\s+)?(?:"?\\w+"?\\.)?"?${["evolution", "change", "ledger"].join("_")}\\b`, "i");

export function scanFrozenSurface(files: readonly ScannedSource[], mutators: readonly string[]): FrozenScan {
  const denied = new Set(mutators);
  const findings: string[] = [];
  const importers: string[] = [];
  for (const { file, text } of files) {
    if (file.startsWith(SELF_MODIFICATION_MODULE_DIR)) continue;
    if (CONSTRUCT.test(text)) findings.push(`construct:${file}`);
    if (TOOL_REGISTRATION.test(text)) findings.push(`tool_registration:${file}`);
    const allowed = ERASURE_MENTIONS.get(file);
    if (REQUESTS_TABLE.test(allowed === undefined ? text : text.split(allowed).join(""))) findings.push(`request_table:${file}`);
    if (LEDGER_WRITE.test(text)) findings.push(`ledger_write:${file}`);
    if (file.startsWith("apps/") && POLLER_HANDLER.test(text)) findings.push(`poller_handler:${file}`);
    let imports = false;
    for (const match of text.matchAll(SPECIFIER)) {
      imports = true;
      if (!match[0].startsWith("from")) {
        findings.push(`dynamic_import:${file}`);
        continue;
      }
      const head = text.slice(0, match.index);
      const start = Math.max(head.lastIndexOf("\nimport"), head.lastIndexOf("\nexport"));
      const clause = head.slice(start < 0 ? 0 : start);
      if (clause.includes("*")) {
        findings.push(`namespace_import:${file}`);
        continue;
      }
      for (const name of clause.matchAll(/([A-Za-z_$][\w$]*)(?:\s+as\s+[A-Za-z_$][\w$]*)?/g)) {
        if (denied.has(name[1] as string)) findings.push(`import:${file}:${name[1] as string}`);
      }
    }
    if (imports) importers.push(file);
  }
  return { findings: [...new Set(findings)].sort(), importers };
}
