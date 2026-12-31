// WP-OPS2b (B4): betydningen av en pnpm-lockfil v9 (lest av den strenge leseren i `lockfile-yaml.ts`): pakker, importører og snapshots, hva som regnes som en vanlig registerpakke, og sammenligning mellom to versjoner.
//
// Viktig: pnpm slår sammen `snapshots:`-oppføringen med `packages:`-oppføringen (`Object.assign(snapshot, packages[base])`). Felt en snapshot har utover det pnpm selv skriver (f.eks. `resolution` eller `version`), eller en
// snapshot uten `packages:`-oppføring, ville derfor styre hva som lastes ned. Slike filer avvises (kaster), ikke bare flagges.
import { posix } from "node:path";
import { isCjsAlias, lookalikes } from "../../modules/self-modification/src/evolution/supply-chain.ts";
import { SupplyFilesError, parseLockYaml, type LockNode } from "./lockfile-yaml.ts";
import type { SupplyFinding } from "./supply-files.ts";

export { SupplyFilesError };

const ROOT_KEYS = new Set(["lockfileVersion", "settings", "catalogs", "overrides", "packageExtensionsChecksum", "pnpmfileChecksum", "patchedDependencies", "importers", "packages", "snapshots", "time", "ignoredOptionalDependencies"]);
const PACKAGE_FIELDS = new Set(["bundledDependencies", "cpu", "deprecated", "engines", "hasBin", "libc", "name", "os", "peerDependencies", "peerDependenciesMeta", "resolution", "version"]);
const SNAPSHOT_FIELDS = new Set(["dependencies", "optionalDependencies", "transitivePeerDependencies", "optional", "id"]);
const IMPORTER_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const IMPORTER_FIELDS = new Set([...IMPORTER_SECTIONS, "dependenciesMeta", "publishDirectory"]);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PACKAGE_NAME = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~!*'()-]+$/;

export interface LockEntry {
  key: string;
  name: string;
  version: string;
  /** null når `resolution` ikke er en flat tabell med tekstverdier (regnes som ikke-register: aldri stille akseptert). */
  resolution: Readonly<Record<string, string>> | null;
  /** `name`/`version` i selve oppføringen (pnpm 10 bygger nedlastings-URL-en av `version` når den finnes). */
  nameField: string | null;
  versionField: string | null;
  /** Kanonisk tekst av det som avgjør hva som lastes ned (kun til sammenligning). */
  identity: string;
  /** Navnene pakken selv oppgir som peers (`peerDependencies`/`peerDependenciesMeta`): bare disse kan få en verdi i en snapshot uten å være en ny avhengighet. */
  peers: readonly string[];
}

export interface ImporterDep {
  name: string;
  specifier: string;
  version: string;
}

export interface ParsedLockfile {
  version: string;
  packages: ReadonlyMap<string, LockEntry>;
  /** Importørsti → avhengigheter (alle tre seksjoner). */
  importers: ReadonlyMap<string, readonly ImporterDep[]>;
  /** Snapshot-nøkkel → avhengighetsnavn → verdi. */
  snapshots: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

function bad(message: string): never {
  throw new SupplyFilesError(`pnpm-lock.yaml: ${message}`);
}
const show = (text: string): string => JSON.stringify(text.slice(0, 60));
const mappingOf = (node: LockNode | undefined, what: string): Map<string, LockNode> => (node instanceof Map ? node : bad(`${what} er ikke en mapping`));

function canonical(node: LockNode): string {
  if (node instanceof Map) return `{${[...node.keys()].sort().map((k) => `${JSON.stringify(k)}:${canonical(node.get(k) as LockNode)}`).join(",")}}`;
  if (Array.isArray(node)) return `[${node.map(canonical).join(",")}]`;
  return JSON.stringify(node);
}

function flatStrings(node: LockNode): Record<string, string> | null {
  if (!(node instanceof Map)) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of node) {
    if (typeof value !== "string") return null;
    out[key] = value;
  }
  return out;
}

const fieldText = (node: LockNode | undefined): string | null => (node === undefined ? null : typeof node === "string" ? node : canonical(node));

/** Som pnpm sin `removeSuffix` for depPath-er: dropper patch_hash- og peer-suffikset `(...)` bakerst. */
export function removeDepSuffix(depPath: string): string {
  if (!depPath.endsWith(")")) return depPath;
  let open = 1;
  for (let i = depPath.length - 2; i >= 0; i--) {
    if (depPath[i] === "(") open--;
    else if (depPath[i] === ")") open++;
    else if (open === 0) return depPath.slice(0, i + 1);
  }
  return depPath;
}

/** Leser hele lockfilen. Kaster `SupplyFilesError` for alt den ikke trygt kan lese eller tolke (annen versjon, ukjente nøkler og felt, avvikende form). */
export function parseLockfile(text: string): ParsedLockfile {
  const doc = parseLockYaml(text);
  for (const key of doc.keys()) if (!ROOT_KEYS.has(key)) bad(`ukjent toppnøkkel ${show(key)}`);
  const version = doc.get("lockfileVersion");
  if (version === undefined) bad("lockfileVersion mangler");
  if (typeof version !== "string" || !/^9\.\d{1,3}$/.test(version)) bad(`støtter kun lockfileVersion 9.x (fant ${show(String(version).slice(0, 12))}); oppdater ops/evolution/lockfile.ts bevisst før en ny versjon tas i bruk`);
  const section = (name: string): Map<string, LockNode> => (doc.has(name) ? mappingOf(doc.get(name), name) : new Map());

  const packages = new Map<string, LockEntry>();
  for (const [key, node] of section("packages")) {
    const at = key.indexOf("@", 1);
    if (at === -1) bad(`pakkenøkkel uten versjon (${show(key)})`);
    const entry = mappingOf(node, `pakken ${show(key)}`);
    for (const field of entry.keys()) if (!PACKAGE_FIELDS.has(field)) bad(`ukjent felt ${show(field)} i pakken ${show(key)}`);
    const resolution = entry.get("resolution");
    if (resolution === undefined) bad(`pakken ${show(key)} er uten resolution`);
    packages.set(key, {
      key,
      name: key.slice(0, at),
      version: key.slice(at + 1),
      resolution: flatStrings(resolution),
      nameField: fieldText(entry.get("name")),
      versionField: fieldText(entry.get("version")),
      identity: canonical([resolution, entry.get("name") ?? null, entry.get("version") ?? null]),
      peers: ["peerDependencies", "peerDependenciesMeta"].flatMap((field) => {
        const block = entry.get(field);
        return block === undefined ? [] : [...mappingOf(block, `${field} i pakken ${show(key)}`).keys()];
      })
    });
  }

  const snapshots = new Map<string, ReadonlyMap<string, string>>();
  if (packages.size > 0 && !doc.has("snapshots")) bad("packages uten snapshots");
  for (const [key, node] of section("snapshots")) {
    const entry = mappingOf(node, `snapshot ${show(key)}`);
    for (const field of entry.keys()) if (!SNAPSHOT_FIELDS.has(field)) bad(`ukjent felt ${show(field)} i snapshot ${show(key)}`);
    const pkg = packages.get(removeDepSuffix(key)) ?? bad(`snapshot ${show(key)} har ingen oppføring i packages`);
    if (entry.has("id") && SEMVER.test(pkg.version)) bad(`snapshot ${show(key)} har «id» for en registerpakke`);
    const deps = new Map<string, string>();
    for (const field of ["dependencies", "optionalDependencies"]) {
      const block = entry.get(field);
      if (block === undefined) continue;
      for (const [name, value] of mappingOf(block, `${field} i snapshot ${show(key)}`)) deps.set(name, typeof value === "string" ? value : bad(`avhengighetsverdien ${show(name)} i snapshot ${show(key)} er ikke tekst`));
    }
    snapshots.set(key, deps);
  }

  const importers = new Map<string, ImporterDep[]>();
  for (const [importer, node] of section("importers")) {
    const deps: ImporterDep[] = [];
    for (const [field, block] of mappingOf(node, `importøren ${show(importer)}`)) {
      if (!IMPORTER_FIELDS.has(field)) bad(`ukjent felt ${show(field)} i importøren ${show(importer)}`);
      if (!IMPORTER_SECTIONS.includes(field)) continue;
      for (const [name, value] of mappingOf(block, `${field} i importøren ${show(importer)}`)) {
        const dep = mappingOf(value, `avhengigheten ${show(name)} i importøren ${show(importer)}`);
        const specifier = dep.get("specifier");
        const resolved = dep.get("version");
        if (dep.size !== 2 || typeof specifier !== "string" || typeof resolved !== "string") bad(`avhengigheten ${show(name)} i importøren ${show(importer)} har ikke nøyaktig specifier og version som tekst`);
        deps.push({ name, specifier, version: resolved });
      }
    }
    importers.set(importer, deps);
  }
  return { version, packages, importers, snapshots };
}

/** Er den eneste forskjellen mellom to lockfiler at tomme importører (`{}`: en pakke uten avhengigheter) er lagt til eller fjernet? Da returneres de (minst én), ellers null. */
export function emptyImporterChanges(before: string, after: string): { added: string[]; removed: string[] } | null {
  const [b, a] = [parseLockYaml(before), parseLockYaml(after)];
  const rest = (doc: Map<string, LockNode>): string => canonical(new Map([...doc].filter(([key]) => key !== "importers")));
  if (rest(b) !== rest(a)) return null;
  const importers = (doc: Map<string, LockNode>): Map<string, LockNode> => (doc.has("importers") ? mappingOf(doc.get("importers"), "importers") : new Map());
  const [old, now] = [importers(b), importers(a)];
  if ([...now].some(([name, node]) => old.has(name) && canonical(old.get(name) as LockNode) !== canonical(node))) return null;
  const added = [...now.keys()].filter((name) => !old.has(name));
  const removed = [...old.keys()].filter((name) => !now.has(name));
  const empty = (node: LockNode | undefined): boolean => node instanceof Map && node.size === 0;
  if (!added.every((name) => empty(now.get(name))) || !removed.every((name) => empty(old.get(name)))) return null;
  return added.length + removed.length === 0 ? null : { added, removed };
}

export const isPackageName = (name: string): boolean => PACKAGE_NAME.test(name) && !name.split("/").some((part) => part === "." || part === "..");

/** Vanlig registerpakke: semver-nøkkel og en resolution med nøyaktig en ikke-tom `integrity`. `reason` er en kode, aldri en URL. */
export function classifyLockEntry(entry: Pick<LockEntry, "name" | "version" | "resolution"> & Partial<Pick<LockEntry, "nameField" | "versionField">>): { registry: boolean; reason: string } {
  const no = (reason: string): { registry: boolean; reason: string } => ({ registry: false, reason });
  const r = entry.resolution;
  if (r === null) return no("resolution_unparsed");
  if (r.directory !== undefined || r.path !== undefined || r.type === "directory") return no("directory");
  if (r.type === "git" || r.repo !== undefined || r.commit !== undefined) return no("git");
  if (r.type !== undefined) return no("non_registry_type");
  if (r.tarball !== undefined) return no("tarball");
  if (Object.keys(r).some((k) => k !== "integrity")) return no("unknown_resolution_field");
  if (!SEMVER.test(entry.version)) return no("non_semver_version");
  // pnpm fjerner build-metadata i nedlastings-URL-en: `navn@1.0.0+x` henter det samme innholdet som `1.0.0`, men er en NY nøkkel (egen snapshot) som ellers ville sett ut som en ny pakkeversjon.
  if (entry.version.includes("+")) return no("build_metadata_version");
  if (r.integrity === undefined || r.integrity === "") return no("no_integrity");
  if ((entry.nameField != null && entry.nameField !== entry.name) || (entry.versionField != null && entry.versionField !== entry.version)) return no("identity_override");
  if (!isPackageName(entry.name)) return no("unusual_name");
  return { registry: true, reason: "registry" };
}

/** Verdien peker på en mappe eller URL (`link:`, `file:`, `https:` ...), ikke på et registernavn. */
const PROTOCOL = /^([a-z][a-z0-9+.-]*):/i;
/** Peer-suffikset påvirker ikke hvor en pakke hentes fra. `link:` har aldri et suffiks: pnpm bruker HELE resten som sti (også med parenteser), så den kuttes aldri. */
const withoutPeers = (version: string): string => (version.startsWith("link:") || !version.includes("(") ? version : version.slice(0, version.indexOf("(")));
const trimSlash = (dir: string): string => dir.replace(/\/+$/, "");

/** null = lovlig referanse; ellers en kode (aldri selve verdien, den kan være en URL). */
export function importerVersionProblem(importer: string, dep: ImporterDep, isWorkspaceDir: (dir: string) => boolean): string | null {
  const core = withoutPeers(dep.version);
  if (core.startsWith("link:")) {
    const target = core.slice("link:".length);
    return !target.startsWith("/") && isWorkspaceDir(trimSlash(posix.join(importer, target))) ? null : "link_outside_workspace";
  }
  if (core.startsWith("file:")) {
    const target = core.slice("file:".length);
    return !target.startsWith("/") && isWorkspaceDir(trimSlash(posix.normalize(target))) ? null : "file_outside_workspace";
  }
  if (SEMVER.test(core)) return null;
  const at = core.lastIndexOf("@");
  if (at > 0 && SEMVER.test(core.slice(at + 1))) {
    const real = core.slice(0, at);
    return isPackageName(real) && (dep.specifier === `npm:${real}` || dep.specifier.startsWith(`npm:${real}@`)) ? null : "undeclared_alias";
  }
  return "not_a_registry_version";
}

/** Navnet en snapshot-verdi peker på: et alias (`annet@1.0.0`) gir det andre navnet, `link:`/`file:`/URL er seg selv. */
function targetName(name: string, value: string): string {
  const core = withoutPeers(value);
  if (SEMVER.test(core)) return name;
  if (PROTOCOL.test(core)) return core;
  const at = core.lastIndexOf("@");
  return at > 0 ? core.slice(0, at) : core;
}

/** En snapshot-verdi med protokoll (`link:`, `file:`, URL) er en mappe eller URL: bare arbeidsområdepakker er vanlige (stien leses fra lockfilens mappe). */
function outsideWorkspace(value: string, isWorkspaceDir: (dir: string) => boolean): boolean {
  const core = withoutPeers(value);
  const protocol = PROTOCOL.exec(core);
  if (protocol === null) return false;
  if (protocol[1] !== "link" && protocol[1] !== "file") return true;
  const target = core.slice(protocol[0].length);
  return target.startsWith("/") || !isWorkspaceDir(trimSlash(posix.normalize(target)));
}

/** Hva hver pakkeversjon i basen avhang av (navn → målene: navnet selv for en versjon, ellers aliaset eller lenken) på tvers av snapshot-nøklene for `navn@versjon`, og alle aliaser som fantes. */
function baseDependencies(before: ParsedLockfile | null): { byVersion: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>; aliases: ReadonlySet<string> } {
  const byVersion = new Map<string, Map<string, Set<string>>>([...(before?.packages.keys() ?? [])].map((key) => [key, new Map()]));
  const aliases = new Set<string>();
  for (const [key, deps] of before?.snapshots ?? []) {
    const names = byVersion.get(removeDepSuffix(key)) as Map<string, Set<string>>;
    for (const [name, value] of deps) {
      const target = targetName(name, value);
      names.set(name, (names.get(name) ?? new Set<string>()).add(target));
      if (target !== name && !PROTOCOL.test(target)) aliases.add(`${name}>${target}`);
    }
  }
  return { byVersion, aliases };
}

export function compareLockfiles(before: ParsedLockfile | null, after: ParsedLockfile | null, path: string, isWorkspaceDir: (dir: string) => boolean): { findings: SupplyFinding[]; added: string[]; removed: string[] } {
  const b = before?.packages ?? new Map<string, LockEntry>();
  const a = after?.packages ?? new Map<string, LockEntry>();
  const findings: SupplyFinding[] = [];
  const review = (code: string, detail: string): void => { findings.push({ code, path, severity: "owner_review", detail }); };
  const added = [...a.keys()].filter((k) => !b.has(k)).sort();
  const removed = [...b.keys()].filter((k) => !a.has(k)).sort();
  for (const key of [...a.keys()].sort()) {
    const now = a.get(key) as LockEntry;
    const old = b.get(key);
    if (old === undefined) {
      const c = classifyLockEntry(now);
      if (!c.registry) review(`lockfile_non_registry_resolution:${key}`, `ny pakke ${key} er ikke en vanlig registerpakke med integritet (${c.reason})`);
      continue;
    }
    // Peers er det eneste en snapshot av en uendret versjon kan få uten funn (se under): et navn pakken ikke oppga før, er derfor selv et funn (ellers: først et oppdiktet peer, så avhengigheten i neste PR).
    const newPeers = [...new Set(now.peers)].filter((name) => !old.peers.includes(name)).sort();
    if (newPeers.length > 0) review(`lockfile_peers_added:${key}`, `${key} oppgir nye peers selv om pakkeversjonen er uendret: ${newPeers.slice(0, 5).map(show).join(", ")}${newPeers.length > 5 ? ` (og ${newPeers.length - 5} til)` : ""}`);
    const oldIntegrity = old.resolution?.integrity;
    const newIntegrity = now.resolution?.integrity;
    if (oldIntegrity !== undefined && (newIntegrity === undefined || newIntegrity === "")) review(`lockfile_integrity_removed:${key}`, `integriteten er fjernet for ${key}`);
    else if (oldIntegrity !== undefined && newIntegrity !== oldIntegrity) review(`lockfile_integrity_changed:${key}`, `integriteten er endret for samme ${key} (republisert eller manipulert pakke)`);
    else if (old.identity !== now.identity) {
      const c = classifyLockEntry(now);
      if (!c.registry) review(`lockfile_non_registry_resolution:${key}`, `oppløsningen for ${key} er endret og er ikke lenger en vanlig registerpakke med integritet (${c.reason})`);
    }
  }

  const known = new Set<string>();
  for (const [importer, deps] of before?.importers ?? []) for (const dep of deps) known.add(JSON.stringify([importer, dep.name, dep.version]));
  for (const [importer, deps] of after?.importers ?? []) {
    for (const dep of deps) {
      if (known.has(JSON.stringify([importer, dep.name, dep.version]))) continue;
      const problem = importerVersionProblem(importer, dep, isWorkspaceDir);
      if (problem !== null) review(`lockfile_importer_non_registry:${importer}:${dep.name}`, `importøren ${importer}: ${dep.name} peker verken på registeret eller en arbeidsområdepakke (${problem})`);
    }
  }

  const base = baseDependencies(before);
  /** Pakkenavnene i basen (brukes både til `-cjs`-unntaket og til navnelikheten under). */
  const knownNames = new Set([...b.values()].map((entry) => entry.name));
  for (const [key, deps] of after?.snapshots ?? []) {
    const old = before?.snapshots.get(key);
    const version = removeDepSuffix(key);
    const known = base.byVersion.get(version);
    const peers = before?.packages.get(version)?.peers ?? [];
    const redirect = (name: string, detail: string): void => review(`lockfile_snapshot_redirect:${key}:${name}`, detail);
    for (const [name, value] of deps) {
      const previous = old?.get(name);
      if (previous === value) continue;
      const target = targetName(name, value);
      // `x-cjs -> x` er en vanlig, ufarlig alias-form (se `isCjsAlias`): et NYTT slikt navn er ingen omdirigering, men fortsatt en ny avhengighet i en uendret versjon (grenen under). Unntaket gjelder kun et
      // navn som verken er en pakke i basen eller alt var en avhengighet av denne versjonen: ellers byttes en ekte `x-cjs` (eller et annet mål) stille ut.
      const cjs = isCjsAlias(name, target) && !knownNames.has(name) && !(known?.has(name) ?? false);
      if (old !== undefined && !(cjs && previous === undefined) && target !== (previous === undefined ? name : targetName(name, previous))) redirect(name, `${key} peker nå på en annen pakke for ${name}`);
      else if (outsideWorkspace(value, isWorkspaceDir)) redirect(name, `${key} peker for ${name} på en mappe eller URL utenfor registeret og arbeidsområdet`);
      else if (known !== undefined && !known.has(name) && !peers.includes(name)) review(`lockfile_snapshot_dependency_added:${key}:${name}`, `${key} får avhengigheten ${name} selv om pakkeversjonen ${version} er uendret (bare peers kan legges til)`);
      else if (target !== name && !cjs && !(known?.get(name)?.has(target) ?? false) && (PROTOCOL.test(target) ? (known?.has(name) ?? false) : !base.aliases.has(`${name}>${target}`))) redirect(name, `${key} får et alias eller en lenke for ${name} som ikke fantes før`);
    }
  }

  // Navnelikhet (samme sjekk som for package.json) på pakkenavn som er nye i lockfilen: også transitive pakker kan hete noe som ligner på en populær pakke.
  for (const name of new Set(added.map((key) => (a.get(key) as LockEntry).name))) {
    if (knownNames.has(name)) continue;
    const hits = lookalikes(name);
    if (hits.length > 0) review(`lockfile_lookalike_name:${name}`, `den nye pakken ${name} ligner på ${hits.join(", ")} (navnelikhet)`);
  }
  return { findings, added, removed };
}
