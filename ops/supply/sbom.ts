// Kjøres direkte: `node --experimental-transform-types ops/supply/sbom.ts <generate|check|verify> [--cwd <mappe>] [--out <fil>|-] [--sbom <fil>]`
//
// WP-EV7: SBOM (CycloneDX 1.5 JSON) for det repoet bygger: pnpm-lockfilen, npm-lockfiler (jobb-imaget), containerbilder og nedlastinger som ikke verifiseres. Egen generator
// uten avhengigheter og uten nettverk. Deterministisk: samme innhold gir samme bytes (ingen tidsstempel; serienummeret er avledet av innholdet), så `verify` kan sammenligne
// en lagret SBOM mot treet bit for bit og finne tukling og foreldelse. OS-pakker i basebildene (apt/apk) er IKKE opplistet.
//
// Exit: 0 = i orden, 1 = funn (revisjonen) eller avvik (verify), 2 = bruksfeil / kan ikke kjøre.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { composeImageRefs, dockerImageRefs, buildFileKind, isTestPath, parseImageRef, unparsedLines, type ImageRef } from "../evolution/build-files.ts";
import { isDirectRun, listPresentFiles, readAt } from "../evolution/dependency-check.ts";
import { classifyLockEntry, isPackageName, parseLockfile, removeDepSuffix } from "../evolution/lockfile.ts";
import { censorUrls } from "../evolution/redact.ts";
import { parseLockYaml } from "../evolution/lockfile-yaml.ts";
import { importerEdges, reach, snapshotEdges, target, type Edge } from "./lock-graph.ts";

const NPM_REGISTRY = "https://registry.npmjs.org/";
/** `dist/` er byggeutdata (ignorert av git og utenfor containment-flaten): SBOM-en navngir test-pakker og hører ikke hjemme blant kildene. */
export const DEFAULT_SBOM_PATH = "dist/supply/sbom.cdx.json";

export interface SbomInputs {
  rootManifest: unknown;
  lockfile: string;
  /** `importørsti/package.json` → tolket innhold (arbeidsområdepakkene). */
  manifests: Readonly<Record<string, unknown>>;
  /** Sti → rå tekst for `package-lock.json`/`npm-shrinkwrap.json`. */
  npmLockfiles: Readonly<Record<string, string>>;
  dockerfiles: Readonly<Record<string, string>>;
  composeFiles: Readonly<Record<string, string>>;
  /** `config/ci/unverified-downloads.json` (ratchetlisten), eller null. */
  unverifiedDownloads: unknown;
}

export interface SbomFinding {
  code: string;
  detail: string;
}

export interface Property {
  name: string;
  value: string;
}

export interface Component {
  type: "application" | "library" | "container" | "file";
  "bom-ref": string;
  group?: string;
  name: string;
  version?: string;
  scope?: "required" | "optional" | "excluded";
  hashes?: { alg: "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512"; content: string }[];
  purl?: string;
  externalReferences?: { type: string; url: string }[];
  properties?: Property[];
}

export interface Sbom {
  bomFormat: "CycloneDX";
  specVersion: "1.5";
  serialNumber: string;
  version: 1;
  metadata: { tools: { components: { type: "application"; name: string; version: string }[] }; component: Component; properties: Property[] };
  components: Component[];
  dependencies: { ref: string; dependsOn: string[] }[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** pnpm/npm `integrity` (`sha512-<base64>`, evt. flere skilt med mellomrom) → CycloneDX-hasher i hex. Ukjent form gir ingen hash (og fanges av revisjonen). */
export function integrityHashes(integrity: string): NonNullable<Component["hashes"]> {
  const algorithms = { sha1: "SHA-1", sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" } as const;
  return integrity.split(/\s+/).flatMap((part) => {
    const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(part);
    return m === null ? [] : [{ alg: algorithms[m[1] as keyof typeof algorithms], content: Buffer.from(m[2] as string, "base64").toString("hex") }];
  });
}

const splitName = (name: string): { group?: string; bare: string } => {
  const m = /^(@[^/]+)\/(.+)$/.exec(name);
  return m ? { group: m[1] as string, bare: m[2] as string } : { bare: name };
};
export const npmPurl = (name: string, version: string): string => `pkg:npm/${name.startsWith("@") ? `%40${name.slice(1)}` : name}@${version}`;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// npm-lockfiler (lockfileVersion 2/3)

export interface NpmPackage { file: string; name: string; version: string; integrity: string; resolved: string; scope: "required" | "optional" | "excluded"; installScript: boolean; checkRegistry: boolean; unpinnedHoisted: boolean }

/** `resolved` må være registerets egen tarball for akkurat dette navnet og denne versjonen (`<registry>/<navn>/-/<basename>-<versjon>.tgz`): `npm ci` henter det `resolved` peker på, så en annen pakkes adresse ville installert annet innhold under et godkjent navn. */
export function isCanonicalNpmSource(p: Pick<NpmPackage, "name" | "version" | "resolved">): boolean {
  return isPackageName(p.name) && SEMVER.test(p.version) && !p.version.includes("+") && p.resolved === `${NPM_REGISTRY}${p.name}/-/${p.name.slice(p.name.indexOf("/") + 1)}-${p.version}.tgz`;
}

/** Navnene en oppføring bundler, slik `npm ci` 10 leser dem fra lockfilen: en liste, et objekt, eller `true` = navnene i `dependencies` (aldri valgfrie eller peer). Bare gyldige pakkenavn teller (en sti i listen dekker ingenting). */
function bundledNames(entry: Record<string, unknown>): string[] {
  const value = entry["bundleDependencies"] ?? entry["bundledDependencies"];
  const listed = value === true ? entry["dependencies"] : value;
  const names: unknown[] = Array.isArray(listed) ? listed : isRecord(listed) ? Object.keys(listed) : [];
  return names.filter((name): name is string => typeof name === "string" && isPackageName(name));
}

/** Avhengighetene til de listede pakkene, slått opp slik Node gjør det (egen mappe, så forfedre opp til og med bundlerens `root`). */
function bundleClosure(packages: Record<string, unknown>, root: string, names: readonly string[]): Set<string> {
  const found = new Set<string>();
  const queue = names.map((name) => `${root}/node_modules/${name}`);
  for (let from = queue.shift(); from !== undefined; from = queue.shift()) {
    if (found.has(from)) continue;
    found.add(from);
    const entry = packages[from];
    if (!isRecord(entry)) continue;
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = entry[field];
      if (!isRecord(deps)) continue;
      for (const name of Object.keys(deps)) {
        for (let dir = from; dir.length >= root.length; dir = dir.slice(0, Math.max(dir.lastIndexOf("/node_modules/"), 0))) {
          const candidate = `${dir}/node_modules/${name}`;
          if (!Object.hasOwn(packages, candidate)) continue;
          queue.push(candidate);
          break;
        }
      }
    }
  }
  return found;
}

/**
 * Hvordan en oppføring uten egen kilde (`resolved`) og hash (`integrity`), merket `inBundle`, ligger i en annen pakkes tarball. Flagget alene avgjør ingenting.
 * - `bundled`: et navn bundleren selv lister, eller noe under det. `npm ci` henter det aldri (målt med npm 10, også når tarballen mangler det).
 * - `hoisted`: en avhengighet av disse, løftet opp i bundlerens mappe. `npm ci` tar den fra tarballen når den ligger der, men henter den fra registeret UTEN integritet når den bundlede pakkens egen
 *   `package.json` ikke har kanten. Lockfilen alene avgjør ikke dette, så risikoporten viser en ny versjon til eieren.
 * - `null`: en vanlig oppføring (registerkontrollen gjelder). Bundleren er nærmeste forfar som ikke selv er bundlet, og må ha en egen kilde (ellers finnes ingen tarball).
 */
function bundling(packages: Record<string, unknown>, key: string, entry: Record<string, unknown>): "bundled" | "hoisted" | null {
  if (entry["inBundle"] !== true || entry["resolved"] !== undefined || entry["integrity"] !== undefined) return null;
  for (let at = key.lastIndexOf("/node_modules/"); at > 0; at = key.lastIndexOf("/node_modules/", at - 1)) {
    const root = key.slice(0, at);
    const bundler = packages[root];
    if (!isRecord(bundler)) return null;
    if (bundler["inBundle"] === true) continue;
    if (typeof bundler["resolved"] !== "string") return null;
    const names = bundledNames(bundler);
    if (names.some((name) => key === `${root}/node_modules/${name}` || key.startsWith(`${root}/node_modules/${name}/node_modules/`))) return "bundled";
    return bundleClosure(packages, root, names).has(key) ? "hoisted" : null;
  }
  return null;
}

export function npmPackages(file: string, raw: string): NpmPackage[] {
  let doc: unknown;
  try {
    doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`${file}: ugyldig JSON (npm-lockfil)`);
  }
  if (!isRecord(doc) || (doc["lockfileVersion"] !== 2 && doc["lockfileVersion"] !== 3) || !isRecord(doc["packages"])) throw new Error(`${file}: støtter kun npm lockfileVersion 2 og 3 med «packages»`);
  const packages = doc["packages"];
  return Object.entries(packages).flatMap(([key, value]) => {
    if (key === "") return [];
    if (!isRecord(value)) throw new Error(`${file}: ugyldig oppføring ${JSON.stringify(key.slice(0, 80))}`);
    if (value["link"] === true) return [];
    const at = key.lastIndexOf("node_modules/");
    const name = typeof value["name"] === "string" ? value["name"] : at >= 0 ? key.slice(at + "node_modules/".length) : key;
    const field = (k: string): string => (typeof value[k] === "string" ? (value[k] as string) : "");
    const scope = value["dev"] === true ? "excluded" : value["optional"] === true ? "optional" : "required";
    const inTarball = bundling(packages, key, value);
    return [{ file, name, version: field("version"), integrity: field("integrity"), resolved: field("resolved"), scope, installScript: value["hasInstallScript"] === true, checkRegistry: inTarball === null, unpinnedHoisted: inTarball === "hoisted" }];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Sammensetting

const SCOPE_RANK = { required: 2, optional: 1, excluded: 0 } as const;

/** Komponent med egenskaper som et sett (navn+verdi), så samme kilde ikke dobbeltføres. */
class Components {
  private readonly items = new Map<string, Component>();
  private readonly properties = new Map<string, Set<string>>();

  add(component: Component, properties: readonly Property[]): void {
    const ref = component["bom-ref"];
    const existing = this.items.get(ref);
    if (existing === undefined) this.items.set(ref, component);
    else if (component.scope !== undefined && (existing.scope === undefined || SCOPE_RANK[component.scope] > SCOPE_RANK[existing.scope])) existing.scope = component.scope;
    const set = this.properties.get(ref) ?? new Set<string>();
    for (const p of properties) set.add(JSON.stringify([p.name, p.value]));
    this.properties.set(ref, set);
  }

  get(ref: string): Component | undefined {
    return this.items.get(ref);
  }

  list(): Component[] {
    return [...this.items.keys()].sort(byString).map((ref) => {
      const props = [...(this.properties.get(ref) as Set<string>)].sort(byString).map((s) => { const [name, value] = JSON.parse(s) as [string, string]; return { name, value }; });
      const component = this.items.get(ref) as Component;
      return props.length === 0 ? component : { ...component, properties: props };
    });
  }
}

const prop = (name: string, value: string): Property => ({ name, value });

/** Bygger SBOM-en og revisjonsfunnene. Rene inndata; kaster hvis en lockfil ikke kan tolkes sikkert. */
export function buildSbom(input: SbomInputs): { bom: Sbom; findings: SbomFinding[] } {
  const findings: SbomFinding[] = [];
  const finding = (code: string, detail: string): void => { findings.push({ code, detail }); };
  const parsed = parseLockfile(input.lockfile);
  const doc = parseLockYaml(input.lockfile);
  const importers = importerEdges(doc);
  const snapshots = snapshotEdges(doc);
  const components = new Components();
  const rootName = isRecord(input.rootManifest) && typeof input.rootManifest["name"] === "string" ? input.rootManifest["name"] : "rot";
  const rootVersion = isRecord(input.rootManifest) && typeof input.rootManifest["version"] === "string" ? input.rootManifest["version"] : "0.0.0";
  const root: Component = { type: "application", "bom-ref": rootName, name: rootName, version: rootVersion };

  // Arbeidsområdepakkene
  const workspaceRefs = new Map<string, string>([[".", root["bom-ref"]]]);
  for (const dir of [...importers.keys()].sort(byString)) {
    if (dir === ".") continue;
    const manifest = input.manifests[`${dir}/package.json`];
    if (!isRecord(manifest) || typeof manifest["name"] !== "string") {
      finding(`importer_without_manifest:${dir}`, `importøren ${dir} i lockfilen har ingen package.json med navn`);
      workspaceRefs.set(dir, `urn:jarvis:workspace:${dir}`);
      components.add({ type: "library", "bom-ref": `urn:jarvis:workspace:${dir}`, name: dir, scope: "required" }, [prop("jarvis:workspace", dir)]);
      continue;
    }
    const name = manifest["name"];
    const version = typeof manifest["version"] === "string" ? manifest["version"] : "0.0.0";
    const { group, bare } = splitName(name);
    const ref = npmPurl(name, version);
    workspaceRefs.set(dir, ref);
    components.add({ type: "library", "bom-ref": ref, ...(group === undefined ? {} : { group }), name: bare, version, scope: "required", purl: ref }, [prop("jarvis:workspace", dir)]);
  }

  // Rekkevidde: alle importørers produksjonskanter er røtter (imagene installerer hele arbeidsområdet med --prod).
  const prodRoots = [...importers.values()].flatMap((i) => i.prod);
  const required = reach(prodRoots, snapshots, (e) => !e.optional);
  const produced = reach(prodRoots, snapshots, () => true);
  const scopeOfPackage = new Map<string, "required" | "optional">();
  for (const key of produced) {
    const pkgKey = removeDepSuffix(key);
    if (required.has(key)) scopeOfPackage.set(pkgKey, "required");
    else if (!scopeOfPackage.has(pkgKey)) scopeOfPackage.set(pkgKey, "optional");
  }

  // Registerpakkene i pnpm-lockfilen
  // Alle hasher for samme pakke og algoritme må være like, på tvers av lockfiler og innenfor én oppføring (npm godtar en tarball som matcher en hvilken som helst av dem).
  const hashesByPurl = new Map<string, Map<string, string>>();
  const conflicted = new Set<string>();
  const remember = (ref: string, id: string, integrity: string): void => {
    const seen = hashesByPurl.get(ref) ?? new Map<string, string>();
    for (const h of integrityHashes(integrity)) {
      if (!seen.has(h.alg)) seen.set(h.alg, h.content);
      else if (seen.get(h.alg) !== h.content && !conflicted.has(ref)) {
        conflicted.add(ref);
        finding(`integrity_conflict:${id}`, `${id} har ulik integritet for samme navn og versjon: samme versjon skal være samme innhold`);
      }
    }
    hashesByPurl.set(ref, seen);
  };
  for (const entry of parsed.packages.values()) {
    const classified = classifyLockEntry(entry);
    if (!classified.registry) finding(`lock_entry_not_registry:${entry.key}`, `${entry.key} i pnpm-lock.yaml er ikke en vanlig registerpakke med integritet (${classified.reason})`);
    const integrity = entry.resolution?.["integrity"] ?? "";
    const { group, bare } = splitName(entry.name);
    const ref = npmPurl(entry.name, entry.version);
    remember(ref, `${entry.name}@${entry.version}`, integrity);
    const hashes = integrityHashes(integrity);
    components.add(
      { type: "library", "bom-ref": ref, ...(group === undefined ? {} : { group }), name: bare, version: entry.version, scope: scopeOfPackage.get(entry.key) ?? "excluded", ...(hashes.length > 0 ? { hashes } : {}), purl: ref },
      [prop("jarvis:source", "pnpm-lock.yaml")]
    );
  }

  // npm-lockfiler (jobb-imaget)
  for (const file of Object.keys(input.npmLockfiles).sort(byString)) {
    for (const p of npmPackages(file, input.npmLockfiles[file] as string)) {
      const id = `${p.name}@${p.version}`;
      if (p.checkRegistry && (!isCanonicalNpmSource(p) || !p.integrity.startsWith("sha512-"))) finding(`npm_entry_not_registry:${file}:${id}`, `${id} i ${file} hentes ikke fra det offentlige npm-registerets egen adresse for dette navnet og denne versjonen, med sha512-integritet`);
      const ref = npmPurl(p.name, p.version);
      const hashes = integrityHashes(p.integrity);
      remember(ref, id, p.integrity);
      const { group, bare } = splitName(p.name);
      components.add(
        { type: "library", "bom-ref": ref, ...(group === undefined ? {} : { group }), name: bare, version: p.version, scope: p.scope, ...(hashes.length > 0 ? { hashes } : {}), purl: ref },
        [prop("jarvis:source", file), ...(p.installScript ? [prop("jarvis:install-script", "true")] : [])]
      );
    }
  }

  // Containerbilder
  const addImage = (file: string, image: ImageRef): void => {
    if (!image.resolvable) {
      finding(`image_unresolvable:${file}:${image.line}`, `${file} linje ${image.line}: bildereferansen inneholder en variabel og kan ikke avgjøres`);
      return;
    }
    const { repository, name, tag, digest } = parseImageRef(image.ref);
    if (digest === null) {
      finding(`image_unpinned:${file}:${image.line}`, `${file} linje ${image.line}: bildet ${name} er ikke pinnet til en @sha256-digest`);
      return;
    }
    const purl = `pkg:oci/${name}@${digest.replace(":", "%3A")}?repository_url=${repository}${tag === null ? "" : `&tag=${tag}`}`;
    components.add({ type: "container", "bom-ref": purl, name, version: digest, purl }, [prop("jarvis:source", file)]);
  };
  for (const file of Object.keys(input.dockerfiles).sort(byString)) for (const image of dockerImageRefs(input.dockerfiles[file] as string)) addImage(file, image);
  for (const file of Object.keys(input.composeFiles).sort(byString)) for (const image of composeImageRefs(input.composeFiles[file] as string)) addImage(file, image);
  // En form søket ikke kan tolke, kan skjule et bilde: da er SBOM-en ikke til å stole på.
  for (const [kind, files] of [["dockerfile", input.dockerfiles], ["compose", input.composeFiles]] as const) {
    for (const file of Object.keys(files).sort(byString)) for (const line of unparsedLines(kind, files[file] as string)) finding(`build_file_unparsed:${file}:${line}`, `${file} linje ${line}: skrivemåten kan ikke tolkes sikkert, så SBOM-en kan mangle et bilde`);
  }

  // Nedlastinger i byggfiler som ikke verifiseres (fra ratchetlisten)
  const ratchet = isRecord(input.unverifiedDownloads) && Array.isArray(input.unverifiedDownloads["entries"]) ? input.unverifiedDownloads["entries"] : [];
  for (const raw of ratchet) {
    if (!isRecord(raw) || typeof raw["url"] !== "string") throw new Error("config/ci/unverified-downloads.json: ugyldig oppføring");
    const url = censorUrls(raw["url"]);
    const name = url.split(/[?#]/)[0]?.replace(/\/+$/, "").split("/").pop() || "nedlasting";
    components.add(
      { type: "file", "bom-ref": `urn:jarvis:download:${sha256(url).slice(0, 32)}`, name, externalReferences: [{ type: raw["kind"] === "git_clone" ? "vcs" : "distribution", url }] },
      [prop("jarvis:source", String(raw["file"] ?? "")), prop("jarvis:verification", "unverified"), prop("jarvis:pinned-by", String(raw["pinned_by"] ?? "none"))]
    );
  }

  // Kanter: rot → arbeidsområdepakker og egne avhengigheter; hver arbeidsområdepakke og hver registerpakke.
  const edges = new Map<string, Set<string>>();
  const link = (from: string, to: string | undefined): void => {
    if (to === undefined || (components.get(to) === undefined && to !== root["bom-ref"])) return;
    const set = edges.get(from) ?? new Set<string>();
    set.add(to);
    edges.set(from, set);
  };
  const resolveEdge = (edge: Edge, base: string): string | undefined => {
    const t = target(edge, base);
    if (t === null) return undefined;
    if ("workspace" in t) return workspaceRefs.get(t.workspace);
    const key = removeDepSuffix(t.snapshot);
    const at = key.indexOf("@", 1);
    return at > 0 ? npmPurl(key.slice(0, at), key.slice(at + 1)) : undefined;
  };
  for (const [dir, ref] of workspaceRefs) {
    edges.set(ref, edges.get(ref) ?? new Set());
    if (dir !== ".") link(root["bom-ref"], ref);
    const own = importers.get(dir);
    for (const edge of [...(own?.prod ?? []), ...(own?.dev ?? [])]) link(ref, resolveEdge(edge, dir));
  }
  for (const entry of parsed.packages.values()) {
    const ref = npmPurl(entry.name, entry.version);
    edges.set(ref, edges.get(ref) ?? new Set());
  }
  for (const [key, list] of snapshots) {
    const at = removeDepSuffix(key).indexOf("@", 1);
    const from = npmPurl(removeDepSuffix(key).slice(0, at), removeDepSuffix(key).slice(at + 1));
    for (const edge of list) link(from, resolveEdge(edge, "."));
  }

  // Legitimasjon i en URL (lockfil-nøkkel, git- eller tarball-avhengighet) lagres aldri i SBOM-en; serienummeret regnes av det sensurerte innholdet.
  const censored = <T,>(value: T): T => JSON.parse(censorUrls(JSON.stringify(value))) as T;
  const body = censored({
    bomFormat: "CycloneDX" as const,
    specVersion: "1.5" as const,
    version: 1 as const,
    metadata: {
      tools: { components: [{ type: "application" as const, name: "jarvis ops/supply/sbom", version: "1" }] },
      component: root,
      properties: [prop("jarvis:limitation", "OS-pakker i basebilder (apt/apk) er ikke opplistet"), prop("jarvis:limitation", "innholdet i nedlastede filer og modeller er ikke inspisert")]
    },
    components: components.list(),
    dependencies: [...edges.keys()].sort(byString).map((ref) => ({ ref, dependsOn: [...(edges.get(ref) as Set<string>)].sort(byString) }))
  });
  const h = sha256(JSON.stringify(body));
  const variant = ((Number.parseInt(h[16] as string, 16) & 0x3) | 0x8).toString(16);
  const serialNumber = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const bom: Sbom = { bomFormat: body.bomFormat, specVersion: body.specVersion, serialNumber, version: body.version, metadata: body.metadata, components: body.components, dependencies: body.dependencies };
  findings.sort((a, b) => byString(a.code, b.code));
  return { bom, findings: censored(findings) };
}

export const renderSbom = (bom: Sbom): string => `${JSON.stringify(bom, null, 2)}\n`;

/** Forskjellen mellom to SBOM-er, per komponent (bom-ref). */
export function diffSbom(before: { components?: unknown }, after: { components?: unknown }): { added: string[]; removed: string[]; changed: string[] } {
  const index = (bom: { components?: unknown }): Map<string, string> => new Map((Array.isArray(bom.components) ? bom.components : []).filter(isRecord).map((c) => [String(c["bom-ref"]), JSON.stringify(c)]));
  const [a, b] = [index(before), index(after)];
  return {
    added: [...b.keys()].filter((k) => !a.has(k)).sort(byString),
    removed: [...a.keys()].filter((k) => !b.has(k)).sort(byString),
    changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)).sort(byString)
  };
}

/** Npm-lockfilene blant stiene (alle nivåer). */
export const isNpmLockfile = (path: string): boolean => /^(?:package-lock|npm-shrinkwrap)\.json$/i.test(posix.basename(path));

/** Leser inndataene fra et utsjekket tre (sporede og ikke-ignorerte filer, som avhengighetsporten). Testmapper og fixturer er ikke med. */
export function loadSbomInputs(cwd: string): SbomInputs {
  const files = listPresentFiles(cwd);
  const present = new Set(files);
  const read = (path: string): string => {
    const value = present.has(path) ? readAt("WORKTREE", path, cwd) : null;
    if (value === null) throw new Error(`${path}: finnes ikke`);
    return value;
  };
  const json = (path: string): unknown => {
    try {
      return JSON.parse(read(path).replace(/^\uFEFF/, "")) as unknown;
    } catch (err) {
      throw new Error(`${path}: ${err instanceof SyntaxError ? "ugyldig JSON" : (err as Error).message}`);
    }
  };
  const lockfile = read("pnpm-lock.yaml");
  const importers = [...parseLockfile(lockfile).importers.keys()].filter((dir) => dir !== ".");
  const shipped = files.filter((p) => !isTestPath(p));
  const collect = (match: (path: string) => boolean): Record<string, string> => Object.fromEntries(shipped.filter(match).sort(byString).map((p) => [p, read(p)]));
  return {
    rootManifest: json("package.json"),
    lockfile,
    manifests: Object.fromEntries(importers.filter((dir) => present.has(`${dir}/package.json`)).map((dir) => [`${dir}/package.json`, json(`${dir}/package.json`)])),
    npmLockfiles: collect(isNpmLockfile),
    dockerfiles: collect((p) => buildFileKind(p) === "dockerfile"),
    composeFiles: collect((p) => buildFileKind(p) === "compose"),
    unverifiedDownloads: present.has("config/ci/unverified-downloads.json") ? json("config/ci/unverified-downloads.json") : null
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Kommandolinje

const USAGE = "Bruk: node --experimental-transform-types ops/supply/sbom.ts <generate|check|verify> [--cwd <mappe>] [--out <fil>|-] [--sbom <fil>]";
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** Ingen kontrolltegn eller eldre CI-kommandoform i utskriften (navn og stier kommer fra filer i repoet). */
const printable = (text: string): string => censorUrls(text).replace(UNPRINTABLE, "?").split("##[").join("##(");

class UsageError extends Error {}

interface Options { command: "generate" | "check" | "verify"; cwd: string; out: string | null; sbom: string | null }

function parseArgs(argv: readonly string[]): Options {
  const [command, ...rest] = argv;
  if (command !== "generate" && command !== "check" && command !== "verify") throw new UsageError("mangler kommando");
  const opts: Options = { command, cwd: process.cwd(), out: null, sbom: null };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] as string;
    const value = rest[++i];
    if (value === undefined || value === "") throw new UsageError(`${flag} mangler verdi`);
    if (flag === "--cwd") opts.cwd = value;
    else if (flag === "--out" && command === "generate") opts.out = value;
    else if (flag === "--sbom" && command === "verify") opts.sbom = value;
    else throw new UsageError(`ukjent argument: ${flag}`);
  }
  if (command === "verify" && opts.sbom === null) throw new UsageError("verify krever --sbom <fil>");
  return opts;
}

const report = (findings: readonly SbomFinding[], write: (line: string) => void = console.log): void => {
  for (const f of findings) write(printable(`FUNN ${f.code}: ${f.detail}`));
};

export function run(argv: readonly string[]): number {
  try {
    const opts = parseArgs(argv);
    const { bom, findings } = buildSbom(loadSbomInputs(opts.cwd));
    const rendered = renderSbom(bom);
    const count = (type: Component["type"]): number => bom.components.filter((c) => c.type === type).length;
    const summary = `SBOM ${bom.serialNumber}: ${count("library")} bibliotek, ${count("container")} containerbilder, ${count("file")} uverifiserte nedlastinger`;
    if (opts.command === "generate") {
      if (opts.out === "-") process.stdout.write(rendered);
      else {
        const out = resolve(opts.cwd, opts.out ?? DEFAULT_SBOM_PATH);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, rendered);
        console.log(printable(`${summary} skrevet til ${out}`));
      }
      // Med `--out -` er stdout selve dokumentet: funn går til stderr.
      report(findings, opts.out === "-" ? console.error : console.log);
      return findings.length > 0 ? 1 : 0;
    }
    if (opts.command === "check") {
      // To uavhengige lesninger av treet må gi samme bytes.
      const again = renderSbom(buildSbom(loadSbomInputs(opts.cwd)).bom);
      if (again !== rendered) console.log("FUNN sbom_not_deterministic: to genereringer av samme tre ga ulik SBOM");
      report(findings);
      console.log(printable(findings.length === 0 && again === rendered ? `${summary}. Revisjonen har ingen funn.` : `${summary}. Revisjonen har ${findings.length} funn.`));
      return findings.length > 0 || again !== rendered ? 1 : 0;
    }
    let stored: string;
    let storedBom: { components?: unknown };
    try {
      stored = readFileSync(resolve(opts.cwd, opts.sbom as string), "utf8");
      storedBom = JSON.parse(stored) as { components?: unknown };
    } catch {
      console.error("sbom: kan ikke lese SBOM-filen (finnes ikke eller er ugyldig JSON)");
      return 2;
    }
    report(findings);
    if (stored === rendered) {
      console.log(printable(`${summary}. Lagret SBOM stemmer med treet.`));
      return findings.length > 0 ? 1 : 0;
    }
    const diff = diffSbom(storedBom, bom);
    console.log("AVVIK: lagret SBOM stemmer IKKE med treet (tuklet eller foreldet).");
    for (const [label, items] of [["mangler i lagret SBOM", diff.added], ["finnes ikke i treet", diff.removed], ["endret", diff.changed]] as const) if (items.length > 0) console.log(printable(`  ${label}: ${items.slice(0, 20).join(", ")}${items.length > 20 ? ` (og ${items.length - 20} til)` : ""}`));
    return 1;
  } catch (err) {
    const usage = err instanceof UsageError;
    console.error(printable(`sbom: ${usage ? "bruksfeil" : "kunne ikke kjøre"}: ${(err as Error).message.split("\n")[0] ?? ""}`));
    if (usage) console.error(USAGE);
    return 2;
  }
}

// `exitCode`, ikke `process.exit()`: stdout til et rør skrives asynkront, og en umiddelbar avslutning avkorter store dokumenter.
if (isDirectRun(process.argv[1], fileURLToPath(import.meta.url))) process.exitCode = run(process.argv.slice(2));
