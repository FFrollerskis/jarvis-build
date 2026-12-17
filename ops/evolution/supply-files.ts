// WP-OPS2b (B4): rene, deterministiske sammenligninger av `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc` og `.pnpmfile.cjs|mjs` mellom to git-referanser. Brukes av `ops/evolution/dependency-check.ts`.
//
// INGEN registeroppslag, ingen nettverk og ingen kjøring av pnpm: kun tekstsammenligning av filer som allerede ligger i repoet. SBOM, `pnpm audit`, malware-/registerdata og attestering hører til EV-7-oppfølgingen
// (DEFERRED), ikke hit. Lesere er bevisst strenge: en fil som ikke kan segmenteres sikkert gir en feil (exit 2 i skriptet), aldri «ingen funn».
//
// Hemmelighetsregel: verdien av en linje i `.npmrc` skrives ALDRI ut (heller ikke delvis, heller ikke URL-en); et funn nevner kun filsti, linjenummer og nøkkelens siste ledd.

export class SupplyFilesError extends Error {}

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
  /** Minst én av de fire filtypene er endret (også uten funn). */
  any_change: boolean;
}

export const EMPTY_SUPPLY_FILES: SupplyFiles = Object.freeze({ lockfile: null, workspace: null, npmrc: Object.freeze({}), pnpmfiles: Object.freeze({}) });

/** Nøkler (siste ledd, små bokstaver) som er legitimasjon i en `.npmrc`. En linje med en slik nøkkel AVVISES uansett verdi (også `${MILJØVARIABEL}`: legitimasjonsoppsett hører ikke hjemme i en innsjekket fil). */
export const NPMRC_CREDENTIAL_KEYS: readonly string[] = Object.freeze(["_auth", "_authtoken", "_password", "username", "password", "key", "keyfile", "token", "auth", "otp"]);

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** En tarball-URL mot standardregisteret er ikke «utenfor registeret» (det er det pnpm skriver når `lockfile-include-tarball-url` er på). */
const DEFAULT_REGISTRY_TARBALL = /^https:\/\/registry\.npmjs\.org\//;
const MAX_LIST = 30;

const lines = (text: string): string[] => text.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").split("\n");
const normalized = (text: string | null): string => (text === null ? "" : lines(text).map((l) => l.replace(/\s+$/, "")).join("\n").trimEnd());
const unquote = (s: string): string => {
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  return s;
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// pnpm-lock.yaml (lockfileVersion 9.x)

export interface LockEntry {
  key: string;
  name: string;
  version: string;
  /** null når `resolution:`-linjen mangler eller ikke kunne tolkes (regnes som ikke-register: aldri stille akseptert). */
  resolution: Readonly<Record<string, string>> | null;
}

export interface ParsedLockfile {
  version: string;
  packages: ReadonlyMap<string, LockEntry>;
}

const FLOW_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):\s+/;
const FLOW_NEXT = /,\s+(?=[A-Za-z_][A-Za-z0-9_-]*:\s)/;

/** `{integrity: sha512-..., tarball: https://...}` → tabell. null ved alt som ikke er et enkelt flow-kart (aldri en gjetning). */
export function parseFlowMap(src: string): Record<string, string> | null {
  const s = src.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  let rest = s.slice(1, -1).trim();
  const out: Record<string, string> = {};
  while (rest.length > 0) {
    const key = FLOW_KEY.exec(rest);
    if (!key) return null;
    rest = rest.slice(key[0].length);
    let value: string;
    const quote = rest[0];
    if (quote === "'" || quote === '"') {
      let end = -1;
      for (let i = 1; i < rest.length; i++) {
        if (quote === '"' && rest[i] === "\\") { i++; continue; }
        if (rest[i] === quote) {
          if (quote === "'" && rest[i + 1] === "'") { i++; continue; }
          end = i;
          break;
        }
      }
      if (end === -1) return null;
      value = unquote(rest.slice(0, end + 1));
      rest = rest.slice(end + 1).trimStart();
      if (rest.length > 0) {
        if (!rest.startsWith(",")) return null;
        rest = rest.slice(1).trimStart();
      }
    } else {
      const next = FLOW_NEXT.exec(rest);
      value = (next ? rest.slice(0, next.index) : rest).trim();
      rest = next ? rest.slice(next.index + next[0].length) : "";
    }
    const name = key[1] as string;
    if (name in out) return null;
    out[name] = value;
  }
  return out;
}

/** Leser `packages:`-seksjonen i en pnpm-lockfil v9. Kaster `SupplyFilesError` for alt den ikke trygt kan lese (annen versjon, ukjent innrykk). */
export function parseLockfile(text: string): ParsedLockfile {
  const all = lines(text);
  const versionLine = all.find((l) => l.startsWith("lockfileVersion:"));
  if (versionLine === undefined) throw new SupplyFilesError("pnpm-lock.yaml: lockfileVersion mangler");
  const version = unquote(versionLine.slice("lockfileVersion:".length).trim());
  if (!/^9\.\d{1,3}$/.test(version)) throw new SupplyFilesError(`pnpm-lock.yaml: støtter kun lockfileVersion 9.x (fant ${JSON.stringify(version.slice(0, 12))}); oppdater ops/evolution/supply-files.ts bevisst før en ny versjon tas i bruk`);
  const start = all.findIndex((l) => l === "packages:");
  const packages = new Map<string, LockEntry>();
  if (start === -1) return { version, packages };
  let current: { key: string; resolution: Record<string, string> | null } | null = null;
  const flush = (): void => {
    if (!current) return;
    const at = current.key.indexOf("@", 1);
    if (at === -1) throw new SupplyFilesError(`pnpm-lock.yaml: pakkenøkkel uten versjon (${JSON.stringify(current.key.slice(0, 60))})`);
    if (packages.has(current.key)) throw new SupplyFilesError(`pnpm-lock.yaml: pakkenøkkel står to ganger (${JSON.stringify(current.key.slice(0, 60))})`);
    packages.set(current.key, { key: current.key, name: current.key.slice(0, at), version: current.key.slice(at + 1), resolution: current.resolution });
    current = null;
  };
  for (let i = start + 1; i < all.length; i++) {
    const line = all[i] as string;
    if (line.trim() === "") continue;
    if (!line.startsWith(" ")) break;
    if (/^ {2}\S/.test(line)) {
      flush();
      if (!line.endsWith(":")) throw new SupplyFilesError(`pnpm-lock.yaml: uventet linje i packages (linje ${i + 1})`);
      current = { key: unquote(line.slice(2, -1)), resolution: null };
    } else if (/^ {4}\S/.test(line)) {
      if (!current) throw new SupplyFilesError(`pnpm-lock.yaml: innrykket linje uten pakke (linje ${i + 1})`);
      const m = /^ {4}resolution:\s*(.*)$/.exec(line);
      if (m) current.resolution = parseFlowMap(m[1] as string);
    } else if (!/^ {5,}/.test(line)) {
      throw new SupplyFilesError(`pnpm-lock.yaml: uventet innrykk i packages (linje ${i + 1})`);
    }
  }
  flush();
  return { version, packages };
}

/** Er oppføringen en vanlig registerpakke (semver-nøkkel, integritet, ingen tarball utenfor standardregisteret, ingen git/katalog)? `reason` er en kode, aldri en URL. */
export function classifyLockEntry(entry: LockEntry): { registry: boolean; reason: string } {
  const r = entry.resolution;
  if (r === null) return { registry: false, reason: "resolution_unparsed" };
  if (r.directory !== undefined || r.path !== undefined || r.type === "directory") return { registry: false, reason: "directory" };
  if (r.type !== undefined || r.repo !== undefined || r.commit !== undefined) return { registry: false, reason: "git" };
  if (r.tarball !== undefined && !DEFAULT_REGISTRY_TARBALL.test(r.tarball)) return { registry: false, reason: "tarball_outside_default_registry" };
  if (!SEMVER.test(entry.version)) return { registry: false, reason: "non_semver_version" };
  if (r.integrity === undefined || r.integrity === "") return { registry: false, reason: "no_integrity" };
  return { registry: true, reason: "registry" };
}

const sameResolution = (a: LockEntry, b: LockEntry): boolean => JSON.stringify(a.resolution === null ? null : Object.entries(a.resolution).sort()) === JSON.stringify(b.resolution === null ? null : Object.entries(b.resolution).sort());

function compareLockfiles(before: ParsedLockfile | null, after: ParsedLockfile | null, path: string): { findings: SupplyFinding[]; added: string[]; removed: string[] } {
  const b = before?.packages ?? new Map<string, LockEntry>();
  const a = after?.packages ?? new Map<string, LockEntry>();
  const findings: SupplyFinding[] = [];
  const added = [...a.keys()].filter((k) => !b.has(k)).sort();
  const removed = [...b.keys()].filter((k) => !a.has(k)).sort();
  for (const key of [...a.keys()].sort()) {
    const now = a.get(key) as LockEntry;
    const old = b.get(key);
    if (old === undefined) {
      const c = classifyLockEntry(now);
      if (!c.registry) findings.push({ code: `lockfile_non_registry_resolution:${key}`, path, severity: "owner_review", detail: `ny pakke ${key} kommer ikke fra standardregisteret med integritet (${c.reason})` });
      continue;
    }
    const oldIntegrity = old.resolution?.integrity;
    const newIntegrity = now.resolution?.integrity;
    if (oldIntegrity !== undefined && (newIntegrity === undefined || newIntegrity === "")) findings.push({ code: `lockfile_integrity_removed:${key}`, path, severity: "owner_review", detail: `integriteten er fjernet for ${key}` });
    else if (oldIntegrity !== undefined && newIntegrity !== oldIntegrity) findings.push({ code: `lockfile_integrity_changed:${key}`, path, severity: "owner_review", detail: `integriteten er endret for samme ${key} (republisert eller manipulert pakke)` });
    else if (!sameResolution(old, now)) {
      const c = classifyLockEntry(now);
      if (!c.registry) findings.push({ code: `lockfile_non_registry_resolution:${key}`, path, severity: "owner_review", detail: `oppløsningen for ${key} er endret og kommer ikke lenger fra standardregisteret med integritet (${c.reason})` });
    }
  }
  return { findings, added, removed };
}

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
  /** `key` = legitimasjonsnøkkel, `url` = URL med innebygd legitimasjon i verdien, ellers null. */
  credential: "key" | "url" | null;
}

/** Linjer i en `.npmrc` (ini-lignende). Kommentarer (`;`, `#`), seksjonsoverskrifter og tomme linjer hoppes over. */
export function npmrcLines(text: string): NpmrcLine[] {
  const out: NpmrcLine[] = [];
  for (const [index, raw] of lines(text).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith(";") || line.startsWith("#") || /^\[.*\]$/.test(line)) continue;
    const eq = line.indexOf("=");
    const key = (eq === -1 ? line : line.slice(0, eq)).trim();
    const value = eq === -1 ? "" : line.slice(eq + 1).trim();
    const last = (key.split(":").pop() ?? key).trim().toLowerCase();
    const urlCredential = /:\/\/[^/\s@]+:[^/\s@]*@/.test(value) || /:\/\/[^/\s@:]+@/.test(value);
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

function comparePnpmfiles(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): SupplyFinding[] {
  const findings: SupplyFinding[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[path];
    const a = after[path];
    if (b === undefined && a !== undefined) findings.push({ code: `pnpmfile_added:${path}`, path, severity: "owner_review", detail: "ny pnpmfile: kode som kan skrive om avhengigheter ved installasjon" });
    else if (b !== undefined && a !== undefined && normalized(b) !== normalized(a)) findings.push({ code: `pnpmfile_changed:${path}`, path, severity: "owner_review", detail: "pnpmfile er endret: kode som kan skrive om avhengigheter ved installasjon" });
    else if (b !== undefined && a === undefined) findings.push({ code: `pnpmfile_removed:${path}`, path, severity: "info", detail: "pnpmfile er fjernet" });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Samlet

/**
 * Sammenligner de fire filtypene. `dependencyChangeInPackageJson` = minst én package.json har en AVHENGIGHETSendring (det samme som `changed.length > 0` i dependency-check): en lockfil som endres uten det
 * (og uten en endring i workspace/.npmrc som forklarer den) er `lockfile_only_change`.
 */
export function compareSupplyFiles(before: SupplyFiles, after: SupplyFiles, ctx: { dependencyChangeInPackageJson: boolean }): SupplyReport {
  const findings: SupplyFinding[] = [];
  const lockPath = "pnpm-lock.yaml";
  const lockfile_changed = normalized(before.lockfile) !== normalized(after.lockfile);
  let added: string[] = [];
  let removed: string[] = [];
  if (lockfile_changed) {
    const pb = before.lockfile === null ? null : parseLockfile(before.lockfile);
    const pa = after.lockfile === null ? null : parseLockfile(after.lockfile);
    const diff = compareLockfiles(pb, pa, lockPath);
    findings.push(...diff.findings);
    added = diff.added;
    removed = diff.removed;
    if (before.lockfile !== null && after.lockfile === null) findings.push({ code: "lockfile_removed", path: lockPath, severity: "owner_review", detail: "pnpm-lock.yaml er fjernet" });
    if (before.lockfile === null && after.lockfile !== null) findings.push({ code: "lockfile_added", path: lockPath, severity: "owner_review", detail: "pnpm-lock.yaml er ny" });
    if (pb && pa && pb.version !== pa.version) findings.push({ code: "lockfile_version_changed", path: lockPath, severity: "info", detail: `lockfileVersion ${pb.version} -> ${pa.version}` });
  }
  const workspaceFindings = compareWorkspace(before.workspace, after.workspace, "pnpm-workspace.yaml");
  const npmrcFindings = compareNpmrc(before.npmrc, after.npmrc);
  const pnpmfileFindings = comparePnpmfiles(before.pnpmfiles, after.pnpmfiles);
  /** Semantisk: kun endringer i seksjonene teller (en ren kommentar- eller blank-linje-endring er ingen endring). */
  const workspace_changed = workspaceFindings.length > 0;
  const npmrcChanged = npmrcFindings.some((f) => f.code.startsWith("npmrc_added") || f.code.startsWith("npmrc_changed") || f.code.startsWith("npmrc_removed"));
  const pnpmfile_changed = pnpmfileFindings.length > 0;
  if (lockfile_changed && !ctx.dependencyChangeInPackageJson && workspaceFindings.length === 0 && !npmrcChanged && !pnpmfile_changed) {
    findings.push({ code: "lockfile_only_change", path: lockPath, severity: "owner_review", detail: "pnpm-lock.yaml er endret uten at noen package.json-avhengighet, workspace-seksjon, .npmrc eller pnpmfile er endret (en lockfil bør ikke endres alene)" });
  }
  findings.push(...workspaceFindings, ...npmrcFindings, ...pnpmfileFindings);
  return { findings, packages_added: added, packages_removed: removed, lockfile_changed, workspace_changed, npmrc_changed: npmrcChanged, pnpmfile_changed, any_change: lockfile_changed || workspace_changed || npmrcChanged || pnpmfile_changed };
}

/** Kort, avkortet liste til rapporten. */
export function shortList(items: readonly string[], max: number = MAX_LIST): string {
  return items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} ... og ${items.length - max} til`;
}
