// WP-OPS2b (B4): rene, deterministiske sammenligninger av `pnpm-lock.yaml`, `pnpm-workspace.yaml` (også andre enn rotens), `.npmrc`, `.pnpmfile.cjs|mjs`, `.yarnrc*`, `.corepack.env`, npm-lockfiler,
// `binding.gyp`, `*.gypi`, symbolske lenker og sporede stier mellom to git-referanser. Brukes av `ops/evolution/dependency-check.ts`.
//
// WP-EV7: byggfilene sammenlignes også (registry-/speil-innstillinger, avslått TLS-kontroll, upinnet installasjon, basebilder; `build-files.ts`).
//
// INGEN registeroppslag, ingen nettverk og ingen kjøring av pnpm: kun sammenligning av filer som allerede ligger i repoet. SBOM, registerdata for nye pakker, installasjonsskript og proveniens ligger i
// `ops/supply/` (WP-EV7). Lesere er bevisst strenge (lockfilen: `lockfile-yaml.ts` og `lockfile.ts`): en fil som ikke kan tolkes sikkert gir en feil (exit 2 i skriptet), aldri «ingen funn».
//
// Hemmelighetsregel: verdien av en linje i `.npmrc` skrives ALDRI ut (heller ikke delvis, heller ikke URL-en); et funn nevner kun filsti, linjenummer og nøkkelens siste ledd.

import { posix } from "node:path";
import { compareBuildFiles } from "./build-files.ts";
import { SupplyFilesError, compareLockfiles, emptyImporterChanges, parseLockfile } from "./lockfile.ts";

export { SupplyFilesError, classifyLockEntry, parseLockfile, type LockEntry, type ParsedLockfile } from "./lockfile.ts";

export type FindingSeverity = "rejected" | "owner_review" | "info";

export interface SupplyFinding {
  /** Stabil, maskinlesbar kode (f.eks. `lockfile_only_change`). */
  code: string;
  path: string;
  severity: FindingSeverity;
  /** Kort norsk forklaring uten hemmeligheter. */
  detail: string;
}

export interface SupplyFiles {
  /** Innholdet i rotens `pnpm-lock.yaml`, eller null når filen ikke finnes. */
  lockfile: string | null;
  /** Innholdet i rotens `pnpm-workspace.yaml`, eller null. */
  workspace: string | null;
  /** Alle `.npmrc` på hvilket som helst nivå: sti → innhold. */
  npmrc: Readonly<Record<string, string>>;
  /** Alle `.pnpmfile.cjs|mjs` på hvilket som helst nivå: sti → innhold. */
  pnpmfiles: Readonly<Record<string, string>>;
  /** Alle `.yarnrc*` på hvilket som helst nivå: sti → innhold (yarn kan kjøre et repo-skript derfra, `yarnPath`). */
  yarnrc?: Readonly<Record<string, string>>;
  /** Alle `.corepack.env` på hvilket som helst nivå: sti → innhold. corepack leser den fra arbeidsmappen og oppover og bruker `COREPACK_*`-verdiene (bl.a. register og signaturnøkler) når den henter pnpm. */
  corepackEnv?: Readonly<Record<string, string>>;
  /** Alle `package-lock.json` og `npm-shrinkwrap.json` på hvilket som helst nivå: sti → innhold (`npm ci` installerer nøyaktig det de sier). */
  npmLockfiles?: Readonly<Record<string, string>>;
  /** Alle `pnpm-lock.yaml` og `pnpm-workspace.yaml` ANDRE enn de to i roten (undermappe, annen bokstavstørrelse, punktum/mellomrom bak): sti → innhold. De to i roten står i `lockfile`/`workspace`. */
  pnpmElsewhere?: Readonly<Record<string, string>>;
  /** Alle `package.json5`/`package.yaml`: pnpm leser dem som manifest, men package.json-kontrollen gjør det ikke. */
  manifests?: Readonly<Record<string, string>>;
  /** Alle `binding.gyp` på hvilket som helst nivå: sti → innhold. pnpm kjører `node-gyp rebuild` for en pakke uten `install`/`preinstall` som har filen. */
  bindingGyp?: Readonly<Record<string, string>>;
  /** Alle `*.gypi` på hvilket som helst nivå: sti → innhold. node-gyp tar `config.gypi` og `common.gypi` med av seg selv, og `binding.gyp` kan inkludere andre. */
  gypi?: Readonly<Record<string, string>>;
  /** Alle SPOREDE symbolske lenker: sti → lenkemålet (kun for sammenligning; skrives aldri ut). */
  symlinks?: Readonly<Record<string, string>>;
  /** Alle SPOREDE stier (indeksen eller treet; uversjonerte filer teller ikke). Kun head-siden brukes, til kontrollen av innsjekket `node_modules`. */
  tracked?: readonly string[];
  /** Alle git-submoduler (modus 160000 i indeksen eller treet). Kun head-siden brukes. */
  gitlinks?: readonly string[];
  /** WP-EV7: byggfilene (Dockerfile, compose, skall-skript, arbeidsflyter, env-filer, package.json, Makefile, systemd-enheter; `buildFileKind`): sti → innhold. */
  buildFiles?: Readonly<Record<string, string>>;
  /** WP-EV7: `config/ci/install-scripts.json` (hvilke pakker som får kjøre kode ved installasjon), rå tekst. */
  installAllowlist?: string | null;
}

export interface SupplyReport {
  findings: SupplyFinding[];
  /** `navn@versjon` som er nye i lockfilen (informasjon, sortert). */
  packages_added: string[];
  packages_removed: string[];
  lockfile_changed: boolean;
  workspace_changed: boolean;
  npmrc_changed: boolean;
  pnpmfile_changed: boolean;
  /** Minst én av filtypene er endret (også uten funn). */
  any_change: boolean;
}

export const EMPTY_SUPPLY_FILES: SupplyFiles = Object.freeze({ lockfile: null, workspace: null, npmrc: Object.freeze({}), pnpmfiles: Object.freeze({}), yarnrc: Object.freeze({}), corepackEnv: Object.freeze({}), npmLockfiles: Object.freeze({}), pnpmElsewhere: Object.freeze({}), manifests: Object.freeze({}), bindingGyp: Object.freeze({}), gypi: Object.freeze({}), symlinks: Object.freeze({}), tracked: Object.freeze([]), gitlinks: Object.freeze([]), buildFiles: Object.freeze({}), installAllowlist: null });

/** Nøkler (siste ledd, små bokstaver) som er legitimasjon i en `.npmrc`. En linje med en slik nøkkel AVVISES uansett verdi (også `${MILJØVARIABEL}`: legitimasjonsoppsett hører ikke hjemme i en innsjekket fil). */
export const NPMRC_CREDENTIAL_KEYS: readonly string[] = Object.freeze(["_auth", "_authtoken", "_password", "username", "password", "key", "keyfile", "cert", "certfile", "token", "auth", "otp", "tokenhelper"]);

const MAX_LIST = 30;

const lines = (text: string): string[] => text.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").split("\n");
const normalized = (text: string | null): string => (text === null ? "" : lines(text).map((l) => l.replace(/\s+$/, "")).join("\n").trimEnd());
/** Lockfiltekst til sammenligning: kun ledende BOM og CRLF er uten betydning (alt annet er en endring, og leseren vurderer den). */
const lockText = (text: string | null): string | null => (text === null ? null : text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
/** `.corepack.env` leses av corepack med `util.parseEnv`, som fjerner CR (en ensom CR er derfor IKKE et linjeskift) og lar et ledende BOM bli en del av første nøkkel: bare uendret tekst er uendret innhold. */
const rawText = (text: string): string => text;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// pnpm-workspace.yaml

const TOP_KEY = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:\s.*)?$/;

/** Toppnivå-nøkkel → normalisert innholdstekst. Kommentarer og tomme linjer ignoreres. Kaster for alt som ikke kan segmenteres sikkert (flere dokumenter, tab-innrykk, ukjent toppnivålinje). */
export function workspaceSections(text: string): Map<string, string> {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const [index, raw] of lines(text).entries()) {
    const line = raw.replace(/\s+$/, "");
    if (line === "" || /^\s*#/.test(line)) continue;
    if (/^(---|\.\.\.)(\s|$)/.test(line)) throw new SupplyFilesError("pnpm-workspace.yaml: flere YAML-dokumenter støttes ikke");
    if ((/^\s*/.exec(line)?.[0] ?? "").includes("\t")) throw new SupplyFilesError(`pnpm-workspace.yaml: tab i innrykk støttes ikke (linje ${index + 1})`);
    if (line.startsWith(" ") || line.startsWith("- ") || line === "-") {
      if (current === null) throw new SupplyFilesError(`pnpm-workspace.yaml: innrykket linje uten nøkkel (linje ${index + 1})`);
      current.push(line);
      continue;
    }
    const m = TOP_KEY.exec(line);
    if (!m) throw new SupplyFilesError(`pnpm-workspace.yaml: uventet toppnivålinje (linje ${index + 1})`);
    const key = m[1] as string;
    if (sections.has(key)) throw new SupplyFilesError(`pnpm-workspace.yaml: nøkkelen ${JSON.stringify(key)} står to ganger`);
    current = [line.slice(key.length + 1).trim()];
    sections.set(key, current);
  }
  return new Map([...sections.entries()].map(([k, v]) => [k, v.join("\n")]));
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Et workspace-glob som regulært uttrykk (`*` = ett ledd, `**` = vilkårlig mange). null for syntaks vi ikke forstår. */
function globRegExp(glob: string): RegExp | null {
  const clean = glob.replace(/^\.\//, "").replace(/\/+$/, "");
  if (clean === "" || /[?[\]{}()|\\]/.test(clean)) return null;
  const parts = clean.split("/");
  let source = "";
  for (const [i, part] of parts.entries()) {
    if (part === "**") {
      source += i === parts.length - 1 ? (i === 0 ? ".*" : "(?:/.*)?") : i === 0 ? "(?:.*/)?" : "(?:/.*)?/";
      continue;
    }
    if (part.includes("**")) return null;
    source += `${i > 0 && parts[i - 1] !== "**" ? "/" : ""}${part === "*" ? "[^/]+" : part.split("*").map(escapeRe).join("[^/]*")}`;
  }
  return new RegExp(`^${source}$`);
}

/** `packages:`-listen i pnpm-workspace.yaml som mønstre; null når listen har en form vi ikke forstår (da matcher ingenting). */
function workspacePatterns(workspace: string | null): { include: RegExp[]; exclude: RegExp[] } | null {
  const out: { include: RegExp[]; exclude: RegExp[] } = { include: [], exclude: [] };
  const section = workspace === null ? undefined : workspaceSections(workspace).get("packages");
  if (section === undefined) return out;
  const [inline = "", ...rows] = section.split("\n");
  if (inline !== "") return null;
  for (const row of rows) {
    const m = /^\s*-\s+(?:'([^']*)'|"([^"\\]*)"|([^\s#'"]+))(?:\s+#.*)?$/.exec(row);
    if (m === null) return null;
    const pattern = (m[1] ?? m[2] ?? m[3]) as string;
    const negated = pattern.startsWith("!");
    const re = globRegExp(negated ? pattern.slice(1) : pattern);
    if (re === null) return null;
    (negated ? out.exclude : out.include).push(re);
  }
  return out;
}

/** Mappene med `package.json` blant stiene i `manifests` (roten er `.`). */
export const packageDirsOf = (manifests: Readonly<Record<string, unknown>>): Set<string> => new Set(Object.keys(manifests).filter((p) => posix.basename(p) === "package.json").map((p) => posix.dirname(p)));

/** Mappene `link:`/`file:` kan peke på: arbeidsområdepakker (globene i pnpm-workspace.yaml) som har en package.json, og roten. */
export function workspaceMatcher(workspace: string | null, packageDirs: ReadonlySet<string>): (dir: string) => boolean {
  const patterns = workspacePatterns(workspace);
  return (dir) => packageDirs.has(dir) && (dir === "." || (patterns !== null && patterns.include.some((re) => re.test(dir)) && !patterns.exclude.some((re) => re.test(dir))));
}

function compareWorkspace(before: string | null, after: string | null, path: string): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  if (before === null && after !== null) findings.push({ code: "workspace_file_added", path, severity: "owner_review", detail: "pnpm-workspace.yaml er ny (pakkeglober, katalog, overrides og byggetillatelser styrer hva som installeres)" });
  if (before !== null && after === null) findings.push({ code: "workspace_file_removed", path, severity: "owner_review", detail: "pnpm-workspace.yaml er fjernet" });
  const b = before === null ? new Map<string, string>() : workspaceSections(before);
  const a = after === null ? new Map<string, string>() : workspaceSections(after);
  if (before === null || after === null) return findings;
  for (const key of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    if (b.get(key) === a.get(key)) continue;
    const how = !b.has(key) ? "lagt til" : !a.has(key) ? "fjernet" : "endret";
    findings.push({ code: `workspace_section_changed:${key}`, path, severity: "owner_review", detail: `seksjonen ${JSON.stringify(key)} er ${how} (pakkeglober, katalog, overrides, byggetillatelser og register-oppsett styrer hva som installeres)` });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// .npmrc

export interface NpmrcLine {
  /** 1-basert linjenummer. */
  line: number;
  key: string;
  /** Siste ledd i nøkkelen etter `:` (små bokstaver): `//vert/:_authToken` → `_authtoken`. */
  last: string;
  /** Normalisert `nøkkel=verdi` (kun for sammenligning; skrives aldri ut). */
  normalized: string;
  /** `key` = legitimasjonsnøkkel, `url` = URL med innebygd legitimasjon i nøkkel eller verdi, ellers null. */
  credential: "key" | "url" | null;
}

/** Slik pnpm sin ini-leser tolker en nøkkel eller verdi: sitater fjernes/JSON-dekodes; ukvotert kuttes ved `;`/`#` (med `\`-escape). */
function iniText(raw: string): string {
  let value = raw.trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    if (value.startsWith("'")) value = value.slice(1, -1);
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed : value;
    } catch {
      return value;
    }
  }
  let out = "";
  let escaped = false;
  for (const c of value) {
    if (escaped) { out += "\\;#".includes(c) ? c : `\\${c}`; escaped = false; }
    else if (c === ";" || c === "#") break;
    else if (c === "\\") escaped = true;
    else out += c;
  }
  return (escaped ? `${out}\\` : out).trim();
}

/** Nøkkelen pnpm ender opp med, uten rester av `[]`-former og sitater (vi flagger heller for mye enn for lite). */
function npmrcKeyName(raw: string): string {
  let key = iniText(raw);
  for (;;) {
    const next = key.replace(/\[\]$/, "").replace(/^(["'])(.*)\1$/, "$2").trim();
    if (next === key) return key;
    key = next;
  }
}

const URL_CREDENTIAL = /:\/\/[^/\s@]+@|:\/\/[^/\s@]+:[^/\s@]*@/;

/** Linjer i en `.npmrc` (ini-lignende). Kommentarer (`;`, `#`), seksjonsoverskrifter og tomme linjer hoppes over. */
export function npmrcLines(text: string): NpmrcLine[] {
  const out: NpmrcLine[] = [];
  for (const [index, raw] of lines(text).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith(";") || line.startsWith("#") || /^\[.*\]$/.test(line)) continue;
    const eq = line.indexOf("=");
    const key = (eq === -1 ? line : line.slice(0, eq)).trim();
    const value = eq === -1 ? "" : line.slice(eq + 1).trim();
    const name = npmrcKeyName(key);
    const last = (name.split(":").pop() ?? name).trim().toLowerCase();
    const urlCredential = URL_CREDENTIAL.test(value) || URL_CREDENTIAL.test(iniText(value)) || /^\/\/[^/\s]*@/.test(name);
    out.push({ line: index + 1, key, last, normalized: `${key}=${value}`, credential: NPMRC_CREDENTIAL_KEYS.includes(last) ? "key" : urlCredential ? "url" : null });
  }
  return out;
}

function compareNpmrc(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[path];
    const a = after[path];
    if (a !== undefined) {
      for (const l of npmrcLines(a)) {
        if (l.credential === "key") findings.push({ code: `npmrc_credential:${path}:${l.line}`, path, severity: "rejected", detail: `linje ${l.line} har legitimasjonsnøkkelen ${JSON.stringify(l.last.slice(0, 20))} (verdien vises aldri; legitimasjon hører ikke hjemme i en innsjekket .npmrc)` });
        else if (l.credential === "url") findings.push({ code: `npmrc_credential:${path}:${l.line}`, path, severity: "rejected", detail: `linje ${l.line} har en URL med innebygd legitimasjon (verdien vises aldri; legitimasjon hører ikke hjemme i en innsjekket .npmrc)` });
      }
    }
    if (b === undefined && a !== undefined) findings.push({ code: `npmrc_added:${path}`, path, severity: "owner_review", detail: "ny .npmrc (register, omdirigering av scope og byggetillatelser kan endre hvor pakker kommer fra)" });
    else if (b !== undefined && a !== undefined && npmrcLines(b).map((l) => l.normalized).join("\n") !== npmrcLines(a).map((l) => l.normalized).join("\n")) findings.push({ code: `npmrc_changed:${path}`, path, severity: "owner_review", detail: ".npmrc er endret (register, omdirigering av scope og byggetillatelser kan endre hvor pakker kommer fra)" });
    else if (b !== undefined && a === undefined) findings.push({ code: `npmrc_removed:${path}`, path, severity: "info", detail: ".npmrc er fjernet" });
  }
  return findings;
}

/** Filer som er kode (eller velger kode) ved installasjon: ny eller endret = eierens oppmerksomhet, fjernet = informasjon. Innholdet skrives aldri ut. `key` er formen innholdet sammenlignes i. */
function compareCodeFiles(kind: "pnpmfile" | "yarnrc" | "gypi" | "corepack_env" | "npm_lockfile" | "pnpm_file", label: string, why: string, before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>, key: (text: string) => string | null = normalized): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[path];
    const a = after[path];
    if (b === undefined && a !== undefined) findings.push({ code: `${kind}_added:${path}`, path, severity: "owner_review", detail: `ny ${label}: ${why}` });
    else if (b !== undefined && a !== undefined && key(b) !== key(a)) findings.push({ code: `${kind}_changed:${path}`, path, severity: "owner_review", detail: `${label} er endret: ${why}` });
    else if (b !== undefined && a === undefined) findings.push({ code: `${kind}_removed:${path}`, path, severity: "info", detail: `${label} er fjernet` });
  }
  return findings;
}

function compareManifests(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[path];
    const a = after[path];
    const detail = "pnpm leser denne manifestformen, men package.json-kontrollen ser den ikke: les avhengigheter og skript for hånd";
    if (a !== undefined && (b === undefined || normalized(b) !== normalized(a))) findings.push({ code: `alternative_manifest_${b === undefined ? "added" : "changed"}:${path}`, path, severity: "owner_review", detail });
    else if (a === undefined) findings.push({ code: `alternative_manifest_removed:${path}`, path, severity: "info", detail: "alternativ manifestfil er fjernet" });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// binding.gyp

/** Kjører pnpm `node-gyp rebuild` av seg selv for mappen? Det gjør den for en pakke (`package.json` i mappen) der `scripts` verken har `install` eller `preinstall` med verdi (pnpm 9.15.9 ser på sannhetsverdien). */
function implicitGypBuild(manifests: Readonly<Record<string, unknown>>, dir: string): boolean {
  return Object.entries(manifests).some(([path, manifest]) => {
    if (posix.dirname(path) !== dir) return false;
    const scripts = (manifest as { scripts?: Record<string, unknown> } | null)?.scripts;
    return !scripts?.["install"] && !scripts?.["preinstall"];
  });
}

/**
 * En `binding.gyp` gir et implisitt install-skript som `package.json`-kontrollen ikke ser. En ny, endret (alt annet enn linjeskiftform og BOM) eller nylig aktiv fil (uendret, men pakken har mistet `install`/
 * `preinstall`, eller mappen har fått sin første `package.json`) får samme dom som et nytt livssyklusskript. Fjernet er bare informasjon. `*.gypi` har egne funn (ny eller endret på samme måte). Andre
 * `.gyp`-filer og kildefiler gyp-filen peker på fanges ikke (PARTIAL).
 */
function compareBindingGyp(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>, packageJson: { before: Readonly<Record<string, unknown>>; after: Readonly<Record<string, unknown>> }): SupplyFinding[] {
  const why = "pnpm kjører selv node-gyp rebuild for en pakke uten install/preinstall, og filen kan kjøre kommandoer";
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[path];
    const a = after[path];
    if (a === undefined) {
      findings.push({ code: `binding_gyp_removed:${path}`, path, severity: "info", detail: "binding.gyp er fjernet" });
      continue;
    }
    const dir = posix.dirname(path);
    if (b === undefined) findings.push({ code: `binding_gyp_added:${path}`, path, severity: "owner_review", detail: `ny binding.gyp: ${why}` });
    else if (lockText(b) !== lockText(a)) findings.push({ code: `binding_gyp_changed:${path}`, path, severity: "owner_review", detail: `binding.gyp er endret: ${why}` });
    else if (!implicitGypBuild(packageJson.before, dir) && implicitGypBuild(packageJson.after, dir)) findings.push({ code: `binding_gyp_activated:${path}`, path, severity: "owner_review", detail: `binding.gyp er uendret, men bygges nå: ${why}` });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Symbolske lenker

/**
 * En symbolsk lenke kan gjøre en mappe til noe annet enn den er (f.eks. en arbeidsområdepakke) uten at noen fil porten leser endres. Ny eller omdirigert = eierens oppmerksomhet; fjernet er bare informasjon.
 * Lenker under `node_modules` dekkes av node_modules-avvisningen. Lenkemålet skrives aldri ut.
 */
function compareSymlinks(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (nodeModulesDir(path) !== null) continue;
    const b = Object.hasOwn(before, path) ? before[path] : undefined;
    const a = Object.hasOwn(after, path) ? after[path] : undefined;
    if (a === b) continue;
    if (a === undefined) findings.push({ code: `symlink_removed:${path}`, path, severity: "info", detail: "symbolsk lenke er fjernet" });
    else findings.push({ code: `symlink_${b === undefined ? "added" : "changed"}:${path}`, path, severity: "owner_review", detail: `symbolsk lenke er ${b === undefined ? "ny" : "omdirigert"}: den kan gjøre en mappe til noe annet enn den er (f.eks. en arbeidsområdepakke), se hvor den peker` });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Git-submoduler

/** Submoduler AVVISES uansett: innholdet ligger ikke i repoet (utsjekkingen i CI henter det ikke), så porten kan ikke kontrollere det, men pnpm bruker det som sjekkes ut der. */
function findSubmodules(gitlinks: readonly string[]): SupplyFinding[] {
  return [...gitlinks].sort().map((path) => ({ code: `tracked_submodule:${path}`, path, severity: "rejected", detail: "git-submodul (160000): innholdet ligger ikke i repoet og kan ikke kontrolleres, men pnpm bruker det som sjekkes ut der" }));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Innsjekket node_modules

/** `node_modules`-mappen en sporet sti ligger i (til og med det første slike leddet), ellers null. Store og små bokstaver skiller ikke (macOS/Windows), og Windows kutter punktum/mellomrom bak et navn. */
function nodeModulesDir(path: string): string | null {
  const parts = path.split("/");
  const at = parts.findIndex((part) => part.replace(/[. ]+$/, "").toLowerCase() === "node_modules");
  return at === -1 ? null : parts.slice(0, at + 1).join("/");
}

/** Innsjekket `node_modules` AVVISES uansett hva den inneholder: pnpm gjenbruker det som alt ligger der (lockfilens integritet sjekkes ikke mot en ferdig mappe) og kjører skriptene ved `pnpm -r rebuild`. */
function findTrackedNodeModules(tracked: readonly string[]): SupplyFinding[] {
  const dirs = [...new Set(tracked.map(nodeModulesDir).filter((dir): dir is string => dir !== null))].sort();
  return dirs.map((dir) => ({ code: `tracked_node_modules:${dir}`, path: dir, severity: "rejected", detail: "innsjekket node_modules: pnpm kan gjenbruke og kjøre det som allerede ligger der, forbi lockfilens integritet (skal aldri sjekkes inn)" }));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// `packageManager` i package.json

/** Eneste godtatte verdi: eksakt `pnpm@X.Y.Z`, eventuelt med `+sha<bits>.<hex>`. Alias, URL og andre former avvises (hva verktøyene som leser feltet gjør med dem er NOT VERIFIED). */
const PINNED_PNPM = /^pnpm@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+sha(?:1|224|256|384|512)\.[0-9a-f]+)?$/;

/** Feltet slik det står, eller null når package.json ikke er et objekt eller mangler feltet. */
function managerField(manifest: unknown): { value: unknown } | null {
  if (typeof manifest !== "object" || manifest === null || !Object.hasOwn(manifest, "packageManager")) return null;
  return { value: (manifest as Record<string, unknown>)["packageManager"] };
}

/** Alle `package.json` (sti → tolket innhold): en verdi på head som ikke er eksakt pnpm-versjon AVVISES (også uendret), og enhver endring mot basen krever eierens oppmerksomhet. Verdien skrives aldri ut. */
export function comparePackageManagers(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = managerField(before[path]);
    const a = managerField(after[path]);
    if (a !== null && !(typeof a.value === "string" && PINNED_PNPM.test(a.value))) findings.push({ code: `package_manager_invalid:${path}`, path, severity: "rejected", detail: "packageManager må være eksakt pnpm@X.Y.Z (eventuelt med +sha<bits>.<hex>)" });
    if (JSON.stringify(a) !== JSON.stringify(b)) findings.push({ code: `package_manager_changed:${path}`, path, severity: "owner_review", detail: `packageManager er ${b === null ? "lagt til" : a === null ? "fjernet" : "endret"}` });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tomme importører

/**
 * En ny eller fjernet arbeidsområdepakke uten avhengigheter gir en tom `{}`-importør i lockfilen uten at noen avhengighet endres. Lockfilen er da forklart av pakken selv: det er HELE forskjellen, hver ny
 * importør har fått en ny `package.json` i en arbeidsområdemappe, og hver fjernet har mistet sin.
 */
function explainedByEmptyImporters(before: SupplyFiles, after: SupplyFiles, packageJson: { before: Readonly<Record<string, unknown>>; after: Readonly<Record<string, unknown>> } | undefined): boolean {
  if (before.lockfile === null || after.lockfile === null || packageJson === undefined) return false;
  const changes = emptyImporterChanges(before.lockfile, after.lockfile);
  if (changes === null) return false;
  const [was, is] = [packageDirsOf(packageJson.before), packageDirsOf(packageJson.after)];
  const [wasMember, isMember] = [workspaceMatcher(before.workspace, was), workspaceMatcher(after.workspace, is)];
  return changes.added.every((dir) => isMember(dir) && !was.has(dir)) && changes.removed.every((dir) => wasMember(dir) && !is.has(dir));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Samlet

/**
 * Sammenligner filtypene. `dependencyChangeInPackageJson` = minst én package.json har en AVHENGIGHETSendring (det samme som `changed.length > 0` i dependency-check): en lockfil som endres uten det
 * (og uten en endring i workspace/.npmrc, eller en ny/fjernet pakke uten avhengigheter, som forklarer den) er `lockfile_only_change`. `packageDirs` = mappene med package.json ved head (roten er `.`); uten den
 * regnes ingen `link:`/`file:` som lovlig.
 * `packageJson` = tolkede package.json på begge sider (sti → innhold), til å avgjøre om en uendret `binding.gyp` blir aktiv; uten dem regnes ingen som aktiv.
 */
const INSTALL_ALLOWLIST_PATH = "config/ci/install-scripts.json";
const PACKAGE_ID = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;

/** Oppføringene i listen (`navn@versjon`, navn og kroker), eller null når den ikke kan leses (formen ellers kontrolleres av porten `install-scripts`). */
function allowlistEntries(text: string | null): { id: string; name: string; hooks: string[] }[] | null {
  if (text === null) return [];
  try {
    const doc = JSON.parse(text.replace(/^\uFEFF/, "")) as { entries?: unknown };
    if (!Array.isArray(doc.entries)) return null;
    const out = doc.entries.map((e) => {
      const { name, version, hooks } = (typeof e === "object" && e !== null ? e : {}) as { name?: unknown; version?: unknown; hooks?: unknown };
      return { id: `${String(name)}@${String(version)}`, name: String(name), hooks: Array.isArray(hooks) ? hooks.map(String) : [] };
    });
    return out.every((entry) => PACKAGE_ID.test(entry.id)) ? out : null;
  } catch {
    return null;
  }
}

/** Alt basen allerede installerer: `navn@versjon` fra pnpm-lockfilen og npm-lockfilene. */
function lockedIds(files: SupplyFiles): Set<string> {
  const ids = new Set<string>(files.lockfile === null ? [] : [...parseLockfile(files.lockfile).packages.keys()]);
  for (const raw of Object.values(files.npmLockfiles ?? {})) {
    let packages: unknown;
    try {
      packages = (JSON.parse(raw.replace(/^\uFEFF/, "")) as { packages?: unknown }).packages;
    } catch {
      continue;
    }
    for (const [key, value] of Object.entries(typeof packages === "object" && packages !== null ? packages : {})) {
      const entry = value as { name?: unknown; version?: unknown };
      const at = key.lastIndexOf("node_modules/");
      if (at >= 0) ids.add(`${typeof entry?.name === "string" ? entry.name : key.slice(at + "node_modules/".length)}@${String(entry?.version)}`);
    }
  }
  return ids;
}

/**
 * WP-EV7: listen over pakker som får kjøre kode ved installasjon. En versjonsbump av en godkjent pakke (samme navn, ingen nye kroker) er vanlig E2 (avhengighetsendringen vurderes for seg).
 * Et nytt navn som ikke allerede står i basens lockfiler, eller nye kroker på et godkjent navn, kan åpne for et skript i samme endring som koden kommer inn: det krever eieren
 * (porten kjører før `pnpm -r rebuild`, så jobben stopper).
 */
function compareInstallAllowlist(before: SupplyFiles, after: SupplyFiles): SupplyFinding[] {
  const [a, b] = [before.installAllowlist ?? null, after.installAllowlist ?? null];
  if (a === b) return [];
  const path = INSTALL_ALLOWLIST_PATH;
  const info = (detail: string): SupplyFinding[] => [{ code: `install_allowlist_changed:${path}`, path, severity: "info", detail }];
  if (b === null) return info("installasjonsskript-listen er fjernet (porten install-scripts feiler da)");
  const head = allowlistEntries(b);
  if (head === null) return [{ code: `install_allowlist_unreadable:${path}`, path, severity: "owner_review", detail: "installasjonsskript-listen på head kan ikke leses" }];
  const approved = allowlistEntries(a) ?? [];
  const known = lockedIds(before);
  const covered = (entry: { name: string; hooks: string[] }): boolean => approved.some((old) => old.name === entry.name && entry.hooks.every((hook) => old.hooks.includes(hook)));
  const opened = [...new Set(head.filter((entry) => !covered(entry) && (approved.some((old) => old.name === entry.name) || !known.has(entry.id))).map((entry) => entry.id))].sort();
  if (opened.length === 0) return info("installasjonsskript-listen er endret (versjonsbump av godkjente pakker, pakker basen allerede har, eller fjerninger)");
  return opened.map((id) => ({ code: `install_allowlist_new_package:${id}`, path, severity: "owner_review", detail: `${id} får kjøre kode ved installasjon: ny pakke, eller nye kroker, som listen i basen ikke dekker` }));
}

export function compareSupplyFiles(before: SupplyFiles, after: SupplyFiles, ctx: { dependencyChangeInPackageJson: boolean; packageDirs?: ReadonlySet<string>; packageJson?: { before: Readonly<Record<string, unknown>>; after: Readonly<Record<string, unknown>> } }): SupplyReport {
  const findings: SupplyFinding[] = [];
  const lockPath = "pnpm-lock.yaml";
  const lockfile_changed = lockText(before.lockfile) !== lockText(after.lockfile);
  let added: string[] = [];
  let removed: string[] = [];
  if (lockfile_changed) {
    const pb = before.lockfile === null ? null : parseLockfile(before.lockfile);
    const pa = after.lockfile === null ? null : parseLockfile(after.lockfile);
    const diff = compareLockfiles(pb, pa, lockPath, workspaceMatcher(after.workspace, ctx.packageDirs ?? new Set()));
    findings.push(...diff.findings);
    added = diff.added;
    removed = diff.removed;
    if (before.lockfile !== null && after.lockfile === null) findings.push({ code: "lockfile_removed", path: lockPath, severity: "owner_review", detail: "pnpm-lock.yaml er fjernet" });
    if (before.lockfile === null && after.lockfile !== null) findings.push({ code: "lockfile_added", path: lockPath, severity: "owner_review", detail: "pnpm-lock.yaml er ny" });
    if (pb && pa && pb.version !== pa.version) findings.push({ code: "lockfile_version_changed", path: lockPath, severity: "info", detail: `lockfileVersion ${pb.version} -> ${pa.version}` });
  }
  const workspaceFindings = compareWorkspace(before.workspace, after.workspace, "pnpm-workspace.yaml");
  const npmrcFindings = compareNpmrc(before.npmrc, after.npmrc);
  const pnpmfileFindings = compareCodeFiles("pnpmfile", "pnpmfile", "kode som kan skrive om avhengigheter ved installasjon", before.pnpmfiles, after.pnpmfiles);
  const yarnrcFindings = compareCodeFiles("yarnrc", ".yarnrc", "yarn kan kjøre et repo-skript derfra (yarnPath/plugins); repoet bruker pnpm", before.yarnrc ?? {}, after.yarnrc ?? {});
  const corepackFindings = compareCodeFiles("corepack_env", ".corepack.env", "corepack bruker COREPACK_*-verdiene derfra (bl.a. register og signaturnøkler) når den henter pnpm", before.corepackEnv ?? {}, after.corepackEnv ?? {}, rawText);
  const npmLockFindings = compareCodeFiles("npm_lockfile", "npm-lockfil", "npm ci installerer nøyaktig det den sier, også fra en annen vert", before.npmLockfiles ?? {}, after.npmLockfiles ?? {}, lockText);
  const pnpmElsewhereFindings = compareCodeFiles("pnpm_file", "pnpm-fil utenfor rotens to", "pnpm kan lese den (fra sin egen mappe, eller der filsystemet ikke skiller store og små bokstaver), og porten tolker den ikke", before.pnpmElsewhere ?? {}, after.pnpmElsewhere ?? {}, lockText);
  const manifestFindings = compareManifests(before.manifests ?? {}, after.manifests ?? {});
  const nodeModulesFindings = findTrackedNodeModules(after.tracked ?? []);
  const gypFindings = compareBindingGyp(before.bindingGyp ?? {}, after.bindingGyp ?? {}, ctx.packageJson ?? { before: {}, after: {} });
  const gypiFindings = compareCodeFiles("gypi", "*.gypi", "node-gyp tar config.gypi og common.gypi med av seg selv, binding.gyp kan inkludere andre, og de kan kjøre kommandoer", before.gypi ?? {}, after.gypi ?? {}, lockText);
  const symlinkFindings = compareSymlinks(before.symlinks ?? {}, after.symlinks ?? {});
  const submoduleFindings = findSubmodules(after.gitlinks ?? []);
  const buildFindings = compareBuildFiles(before.buildFiles ?? {}, after.buildFiles ?? {});
  const allowlistFindings = compareInstallAllowlist(before, after);
  /** Semantisk: kun endringer i seksjonene teller (en ren kommentar- eller blank-linje-endring er ingen endring). */
  const workspace_changed = workspaceFindings.length > 0;
  const npmrcChanged = npmrcFindings.some((f) => f.code.startsWith("npmrc_added") || f.code.startsWith("npmrc_changed") || f.code.startsWith("npmrc_removed"));
  const pnpmfile_changed = pnpmfileFindings.length > 0;
  if (lockfile_changed && !ctx.dependencyChangeInPackageJson && workspaceFindings.length === 0 && !npmrcChanged && !pnpmfile_changed && !explainedByEmptyImporters(before, after, ctx.packageJson)) {
    findings.push({ code: "lockfile_only_change", path: lockPath, severity: "owner_review", detail: "pnpm-lock.yaml er endret uten at noen package.json-avhengighet, workspace-seksjon, .npmrc eller pnpmfile er endret (en lockfil bør ikke endres alene)" });
  }
  findings.push(...workspaceFindings, ...npmrcFindings, ...pnpmfileFindings, ...yarnrcFindings, ...corepackFindings, ...npmLockFindings, ...pnpmElsewhereFindings, ...manifestFindings, ...nodeModulesFindings, ...gypFindings, ...gypiFindings, ...symlinkFindings, ...submoduleFindings, ...buildFindings, ...allowlistFindings);
  const otherChanged = [yarnrcFindings, corepackFindings, npmLockFindings, pnpmElsewhereFindings, manifestFindings, nodeModulesFindings, gypFindings, gypiFindings, symlinkFindings, submoduleFindings, buildFindings, allowlistFindings].some((found) => found.length > 0);
  return { findings, packages_added: added, packages_removed: removed, lockfile_changed, workspace_changed, npmrc_changed: npmrcChanged, pnpmfile_changed, any_change: lockfile_changed || workspace_changed || npmrcChanged || pnpmfile_changed || otherChanged };
}

/** Kort, avkortet liste til rapporten. */
export function shortList(items: readonly string[], max: number = MAX_LIST): string {
  return items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} ... og ${items.length - max} til`;
}
