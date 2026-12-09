// WP-CI0 (fiks-runde 1, L1): META-VAKT mot stille deaktivering av testene som bærer CI-0. En vakt som er `describe.skip`-et gir en GRØNN kjøring uten å ha sjekket noe. JX0 har en hardkodet liste (`skip-guard.mjs`, `GUARDED_TEST_FILES`); CI0 bruker
// OPPDAGELSE i stedet for en liste: hver fil som heter `wpci0-<navn>.test.(ts|mts|js|mjs)` under apps, modules, packages og ops er med, så en NY CI0-testfil er vaktet uten at noen husker å føre den inn (og en liste kan ikke råtne). Selve skanningen er JX0s
// `findSkips` (syntakstre, ikke tekstsøk: kommentarer og strenger som nevner `describe.skip` er ingen funn; `skip`, `todo`, `only`, `fails`, `skipIf`, `runIf`, `xit`, `fit`, beregnet tilgang og alias felles).
// Oppdagelse fanger ikke en SLETTET fil: `wpci0-skip-guard.test.mjs` pinner derfor et gulv av filer som MÅ finnes. Filene vokter hverandre: flere av CI0-testfilene kaller `ciSkipFindings` selv, så en `describe.skip` på én av dem feller de andre.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { findSkips } from "./skip-guard.mjs";

/** `wpci0-` etterfulgt av et navn og `.test.` med en kjørbar filendelse. Hjelpefiler (`wpci0-fixtures.ts`, `wpci0-*-lib.ts`) er ikke testfiler. */
export const CI_TEST_FILE = /^wpci0-[A-Za-z0-9-]+\.test\.(?:ts|mts|js|mjs)$/;
/** Rotkatalogene testfilene kan ligge i (vitest-konfigurasjonen leser `{apps,packages,modules}/*\/test` og `ops/*\/test`). */
export const CI_TEST_ROOTS = ["apps", "modules", "packages", "ops"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".git", "coverage"]);

function walk(root, rel, out) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const child = `${rel}/${entry.name}`;
    // En katalog følges kun hvis den er en ekte katalog (ingen symbolske lenker: ingen løkker). En lenke eller fil med testnavn er med (en lenke som ikke kan leses blir et funn).
    if (entry.isDirectory()) walk(root, child, out);
    else if ((entry.isFile() || entry.isSymbolicLink()) && CI_TEST_FILE.test(entry.name)) out.push(child);
  }
}

/** Alle CI0-testfilene (repo-relative, `/`-adskilt, sortert) under `root`. */
export function ciTestFiles(root) {
  const out = [];
  for (const dir of CI_TEST_ROOTS) walk(root, dir, out);
  return out.sort();
}

/** «fil: linje N: ...» for hver deaktivering, utsettelse eller betinging av en test i en CI0-testfil. Tom liste = ingen. En fil som ikke kan leses er selv et funn (fail closed). */
export function ciSkipFindings(root, files = ciTestFiles(root)) {
  const out = [];
  for (const rel of files) {
    let text;
    try {
      text = readFileSync(join(root, rel), "utf8");
    } catch {
      out.push(`${rel}: filen kan ikke leses`);
      continue;
    }
    for (const finding of findSkips(text, rel)) out.push(`${rel}: ${finding}`);
  }
  return out;
}
