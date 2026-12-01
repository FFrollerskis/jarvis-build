import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo-roten (modules/empire/test/support -> fire nivåer opp). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

export interface SourceFile {
  /** Sti relativ til repo-roten, med `/` som skilletegn. */
  readonly path: string;
  readonly text: string;
}

const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", ".git", "var", "coverage"]);
const SCANNED_FILE = /(\.(ts|tsx|mts|cts|js|mjs|cjs)|(^|\/)package\.json|(^|\/)tsconfig[^/]*\.json)$/;

function walk(directory: string, out: string[]): void {
  for (const name of readdirSync(directory)) {
    if (SKIPPED_DIRECTORIES.has(name)) continue;
    const full = join(directory, name);
    const info = statSync(full);
    if (info.isDirectory()) walk(full, out);
    else if (info.isFile()) out.push(full);
  }
}

/** Leser alle kildefiler (ts/js/json-konfig) under rotkatalogene og de oppgitte enkeltfilene. Mangler en katalog (f.eks. en pakke som ikke finnes ennå), hoppes den over. */
export function readRepoFiles(directories: readonly string[], singleFiles: readonly string[] = []): SourceFile[] {
  const absolute: string[] = [];
  for (const directory of directories) {
    try {
      walk(join(ROOT, directory), absolute);
    } catch {
      // Katalogen finnes ikke: ingenting å skanne.
    }
  }
  for (const file of singleFiles) absolute.push(join(ROOT, file));
  const out: SourceFile[] = [];
  for (const file of absolute) {
    const path = relative(ROOT, file).split(sep).join("/");
    if (!SCANNED_FILE.test(path)) continue;
    try {
      out.push({ path, text: readFileSync(file, "utf8") });
    } catch {
      // Uleselig fil (fjernet underveis): hoppes over.
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Fjerner linje- og blokkommentarer, men beholder strenger (en `//` i `"https://..."` er ikke en kommentar). Brukes av kildevaktene så en kommentar som
 * NEVNER et forbudt API ikke gir falsk alarm, mens kode som BRUKER det gjør det. Med `blankQuotedStrings` tømmes også innholdet i `"..."`- og `'...'`-strenger (en
 * streng som inneholder teksten `Date.now()` er ikke et kall); malstrenger (backtick) beholdes, fordi `${...}` i dem er kode.
 */
export function stripComments(source: string, options: { readonly blankQuotedStrings?: boolean } = {}): string {
  const blank = options.blankQuotedStrings === true;
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i] as string;
    const d = source[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const drop = blank && c !== "`";
      out += c;
      i += 1;
      while (i < n && source[i] !== c) {
        if (source[i] === "\\") {
          if (!drop) out += source[i] as string;
          i += 1;
        }
        if (!drop) out += source[i] ?? "";
        i += 1;
      }
      out += c;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Ordene i et navn (camelCase, PascalCase og SCREAMING_SNAKE), med små bokstaver. */
export function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

/** Mønstre som betyr at en fil BRUKER empire-pakken: pakkenavnet (også dypimport og dynamisk import) eller en relativ sti inn i `modules/empire`. */
export const EMPIRE_REFERENCE_PATTERNS: readonly RegExp[] = [
  /["'`]@jarvis\/empire(?:\/[^"'`]*)?["'`]/,
  /["'`](?:[^"'`]*\/)?modules\/empire(?:\/[^"'`]*)?["'`]/,
  /["'`](?:\.\.?\/)+(?:[^"'`]*\/)?empire\/(?:src|test)(?:\/[^"'`]*)?["'`]/
];

/** Stiene (utenfor `modules/empire/`) som refererer til empire-pakken. */
export function findEmpireReferences(files: readonly SourceFile[]): string[] {
  return files
    .filter((file) => !file.path.startsWith("modules/empire/"))
    .filter((file) => EMPIRE_REFERENCE_PATTERNS.some((pattern) => pattern.test(file.text)))
    .map((file) => file.path);
}

/** Bare-spesifikasjonene (pakkenavn og node:-moduler) en kildefil importerer, fra importsetninger, `export ... from`, dynamisk `import()` og `require()`. */
export function importSpecifiers(code: string): string[] {
  const specs = new Set<string>();
  for (const m of code.matchAll(/(?:^|[\n;{}])\s*(?:import|export)\s[^"'`;]*?from\s+["']([^"']+)["']/g)) specs.add(m[1] as string);
  for (const m of code.matchAll(/(?:^|[\n;{}])\s*import\s+["']([^"']+)["']/g)) specs.add(m[1] as string);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) specs.add(m[1] as string);
  for (const m of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) specs.add(m[1] as string);
  return [...specs].sort();
}
