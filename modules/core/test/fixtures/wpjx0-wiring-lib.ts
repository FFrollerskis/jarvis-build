import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

/**
 * WP-JX0 (K3, vakt b): FIL-NIVÅ importsjekk for `BUILT_WIRED`. En evidensfil regnes som koblet først når (1) filen finnes, og (2) en kildefil UTENFOR modulen importerer noe som filen eksporterer: via pakkens inngang
 * (re-eksport-kjeden `export * from` og `export { a } from` følges fra inngangsfilen), eller direkte via en relativ sti til filen. Å importere pakken for et ANNET symbol gjør ikke filen koblet, og en fil som ikke
 * eksporteres fra inngangen (en intern hjelper) er ikke koblet av at pakken importeres. Namespace-import (`import * as x`), side-effekt-import, dynamisk import og `export *` fra pakken regnes som «alt»
 * (tekstbasert, ikke kallgraf). Apper er ikke biblioteker: en app-fil er koblet når appen startes av infrastrukturen (en infra-fil peker på katalogen) og en annen fil i appen importerer den (eller den er app-inngangen).
 */
export interface WiringSource {
  path: string;
  text: string;
}

interface Dep {
  spec: string;
  /** Importerte (opprinnelige) navn, eller «all» ved namespace-, side-effekt-, dynamisk import og `export *`. */
  names: Set<string> | "all";
  reexport: boolean;
  /** `export * as ns from`: navnet namespace-et eksponeres under. */
  ns?: string;
}

const CODE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const IMPORT_FROM = /\bimport\s+(?:type\s+)?([^;'"`]*?)\s*from\s*["']([^"']+)["']/g;
const IMPORT_BARE = /\bimport\s*["']([^"']+)["']/g;
const IMPORT_DYNAMIC = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
const EXPORT_FROM = /\bexport\s+(?:type\s+)?(\*(?:\s+as\s+([\w$]+))?|\{([^}]*)\})\s*from\s*["']([^"']+)["']/g;
const EXPORT_DECL = /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST = /\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/g;

const nameOf = (item: string): { orig: string; alias: string } | null => {
  const m = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(item);
  return m === null ? null : { orig: m[1] as string, alias: (m[2] ?? m[1]) as string };
};

/** Blanker kommentarer og strenginnhold som ikke er import-/eksportstier, så `// import x from "y"` ikke teller. Stier i anførselstegn beholdes (de trengs). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (_m, p: string) => p);
}

export function parseDeps(textRaw: string): Dep[] {
  const text = stripComments(textRaw);
  const out: Dep[] = [];
  for (const m of text.matchAll(IMPORT_FROM)) {
    const clause = (m[1] ?? "").trim();
    const spec = m[2] as string;
    if (clause.includes("*")) {
      out.push({ spec, names: "all", reexport: false });
      continue;
    }
    const names = new Set<string>();
    const brace = /\{([^}]*)\}/.exec(clause);
    const rest = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
    if (rest !== "") names.add("default");
    if (brace !== null) for (const part of (brace[1] ?? "").split(",")) {
      const n = nameOf(part);
      if (n !== null) names.add(n.orig);
    }
    out.push({ spec, names: names.size > 0 ? names : "all", reexport: false });
  }
  for (const m of text.matchAll(IMPORT_BARE)) out.push({ spec: m[1] as string, names: "all", reexport: false });
  for (const m of text.matchAll(IMPORT_DYNAMIC)) out.push({ spec: m[1] as string, names: "all", reexport: false });
  for (const m of text.matchAll(EXPORT_FROM)) {
    const spec = m[4] as string;
    if ((m[1] as string).startsWith("*")) out.push({ spec, names: "all", reexport: true, ...(m[2] !== undefined ? { ns: m[2] } : {}) });
    else {
      const names = new Set<string>();
      for (const part of (m[3] ?? "").split(",")) {
        const n = nameOf(part);
        if (n !== null) names.add(`${n.orig}\u0000${n.alias}`);
      }
      out.push({ spec, names, reexport: true });
    }
  }
  return out;
}

/** Navn filen selv eksporterer (deklarasjoner og `export { a, b as c }`; `default` ved `export default`). */
export function ownExports(textRaw: string): Set<string> {
  const text = stripComments(textRaw);
  const out = new Set<string>();
  for (const m of text.matchAll(EXPORT_DECL)) out.add(m[1] as string);
  for (const m of text.matchAll(EXPORT_LIST)) for (const part of (m[1] ?? "").split(",")) {
    const n = nameOf(part);
    if (n !== null) out.add(n.alias);
  }
  if (/\bexport\s+default\b/.test(text)) out.add("default");
  return out;
}

export interface WiringChecker {
  /** Er evidensfilen koblet til noe UTENFOR sin egen modul? Falsk for filer som ikke finnes. */
  isWired(evidencePath: string): boolean;
}

export function makeWiringChecker(root: string, sources: readonly WiringSource[], infraTexts: () => readonly string[]): WiringChecker {
  const byPath = new Map(sources.filter((s) => CODE_EXT.test(s.path)).map((s) => [s.path, s.text] as const));
  const depsCache = new Map<string, Dep[]>();
  const depsOf = (p: string): Dep[] => {
    let d = depsCache.get(p);
    if (d === undefined) {
      d = parseDeps(byPath.get(p) ?? "");
      depsCache.set(p, d);
    }
    return d;
  };
  const resolveRel = (from: string, spec: string): string | null => {
    if (!spec.startsWith(".")) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    const stem = base.replace(/\.(?:m|c)?js$/, "");
    for (const cand of [base, `${stem}.ts`, `${stem}.mts`, `${stem}.tsx`, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.mts`, `${base}/index.js`]) if (byPath.has(cand)) return cand;
    return null;
  };

  /** Navn (som sett utenfra) -> opprinnelsesfil, for en fil og alt den re-eksporterer. `ns`-eksporter gir en egen oppføring med alle filene under. */
  const exposedCache = new Map<string, { names: Map<string, string>; all: Set<string> }>();
  const exposed = (file: string, stack: readonly string[] = []): { names: Map<string, string>; all: Set<string> } => {
    const hit = exposedCache.get(file);
    if (hit !== undefined) return hit;
    const names = new Map<string, string>();
    const all = new Set<string>([file]);
    if (stack.includes(file)) return { names, all };
    for (const n of ownExports(byPath.get(file) ?? "")) names.set(n, file);
    for (const d of depsOf(file)) {
      if (!d.reexport) continue;
      const target = resolveRel(file, d.spec);
      if (target === null) continue;
      const sub = exposed(target, [...stack, file]);
      for (const f of sub.all) all.add(f);
      if (d.names === "all") {
        if (d.ns !== undefined) names.set(d.ns, `*${target}`);
        else for (const [n, o] of sub.names) if (n !== "default" && !names.has(n)) names.set(n, o);
      } else {
        for (const pair of d.names) {
          const [orig, alias] = pair.split("\u0000") as [string, string];
          names.set(alias, sub.names.get(orig) ?? target);
        }
      }
    }
    const res = { names, all };
    exposedCache.set(file, res);
    return res;
  };

  const packageEntries = (modRoot: string): Array<{ spec: string; file: string }> => {
    let pkg: { name?: string; exports?: unknown; main?: string } = {};
    try {
      pkg = JSON.parse(readFileSync(join(root, modRoot, "package.json"), "utf8")) as typeof pkg;
    } catch {
      return [];
    }
    if (typeof pkg.name !== "string") return [];
    const out: Array<{ spec: string; file: string }> = [];
    const add = (key: string, target: unknown): void => {
      const t = typeof target === "string" ? target : typeof target === "object" && target !== null ? ((target as Record<string, unknown>)["default"] ?? (target as Record<string, unknown>)["import"] ?? (target as Record<string, unknown>)["types"]) : undefined;
      if (typeof t !== "string") return;
      const file = posix.normalize(posix.join(modRoot, t));
      out.push({ spec: key === "." ? (pkg.name as string) : `${pkg.name}${key.slice(1)}`, file });
    };
    if (typeof pkg.exports === "string") add(".", pkg.exports);
    else if (typeof pkg.exports === "object" && pkg.exports !== null) for (const [k, v] of Object.entries(pkg.exports as Record<string, unknown>)) add(k, v);
    else if (typeof pkg.main === "string") add(".", pkg.main);
    return out;
  };

  return {
    isWired(evidencePath: string): boolean {
      if (!byPath.has(evidencePath)) return false;
      const m = /^(apps|modules|packages)\/([^/]+)\/(.+)$/.exec(evidencePath);
      if (m === null) return false;
      const modRoot = `${m[1]}/${m[2]}`;
      const inside = (p: string): boolean => p.startsWith(`${modRoot}/`);
      if (m[1] === "apps") {
        const startedByInfra = infraTexts().some((t) => t.includes(`apps/${m[2]}`));
        if (!startedByInfra) return false;
        const base = posix.basename(evidencePath).replace(/\.[^.]+$/, "");
        if (/^(?:main|server|index|app|worker-main)$/.test(base)) return true;
        return [...byPath.keys()].some((p) => p !== evidencePath && inside(p) && depsOf(p).some((d) => resolveRel(p, d.spec) === evidencePath));
      }
      const outsideFiles = [...byPath.keys()].filter((p) => !inside(p));
      // 1) direkte importert utenfra (relativ sti til filen)
      if (outsideFiles.some((p) => depsOf(p).some((d) => resolveRel(p, d.spec) === evidencePath))) return true;
      // 2) via pakkens inngang: re-eksport-kjeden må eksponere noe fra filen, og en utenforliggende fil må importere et av de navnene
      for (const entry of packageEntries(modRoot)) {
        if (!byPath.has(entry.file)) continue;
        const ex = exposed(entry.file);
        const mine = new Set<string>();
        for (const [name, origin] of ex.names) if (origin === evidencePath || (origin.startsWith("*") && exposed(origin.slice(1)).all.has(evidencePath))) mine.add(name);
        if (mine.size === 0) continue;
        for (const p of outsideFiles) {
          for (const d of depsOf(p)) {
            if (d.spec !== entry.spec) continue;
            if (d.names === "all") return true;
            if (d.reexport) {
              for (const pair of d.names) if (mine.has(pair.split("\u0000")[0] as string)) return true;
            } else for (const n of d.names) if (mine.has(n)) return true;
          }
        }
      }
      return false;
    }
  };
}
