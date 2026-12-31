// Kjøres direkte: `node --experimental-transform-types ops/supply/install-scripts.ts [--cwd <mappe>] [--json]`
//
// WP-EV7: porten `install-scripts`. Hvilke avhengigheter kjører kode ved installasjon (preinstall/install/postinstall, implisitt `node-gyp rebuild` for `binding.gyp`, `.hooks/`)? Sammenlignes med den
// versjonspinnede listen `config/ci/install-scripts.json`. Kjøres mellom `pnpm install --ignore-scripts` og `pnpm -r rebuild`: et skript som ikke står i listen stopper jobben FØR noe av det kjøres.
// Regelen er den pnpm 9 bruker (`pkgRequiresBuild`/`runLifecycleHook`). pnpm hopper bare over en pakke for en annen plattform når den er VALGFRI (`optional: true` i snapshotet); slike rapporteres som ikke
// inspisert her (ikke som funn). En pakkemappe teller bare når manifestet stemmer med mappen pnpm valgte: navn og versjon i tarballen styrer aldri hvilken pakke mappen regnes som.
// Ingen nettverk, ingen avhengigheter. Exit: 0 = i orden, 1 = funn, 2 = kan ikke kjøre (aldri grønt ved tvil).
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun, listPresentFiles, readAt } from "../evolution/dependency-check.ts";
import { parseLockfile, removeDepSuffix } from "../evolution/lockfile.ts";
import { parseLockYaml, type LockNode } from "../evolution/lockfile-yaml.ts";
import { censorUrls } from "../evolution/redact.ts";
import { importerEdges, reach, snapshotEdges, target } from "./lock-graph.ts";
import { isNpmLockfile, npmPackages } from "./sbom.ts";

export const DEFAULT_ALLOWLIST = "config/ci/install-scripts.json";
const HOOKS = ["preinstall", "install", "postinstall", "hooks-dir"] as const;
export type Hook = (typeof HOOKS)[number];

export interface AllowEntry { name: string; version: string; hooks: Hook[]; reason: string }
export interface Platform { os: string; cpu: string; libc: "glibc" | "musl" | null }
export interface InstallFinding { code: string; detail: string }

/** Plattformen pnpm filtrerer på. libc finnes kun på Linux (glibc-versjonen i prosessrapporten, ellers musl). */
export function currentPlatform(): Platform {
  const report = process.platform === "linux" ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined) : undefined;
  return { os: process.platform, cpu: process.arch, libc: process.platform === "linux" ? (report?.header?.glibcVersionRuntime !== undefined ? "glibc" : "musl") : null };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Den versjonspinnede listen, strengt: ukjente felt, tomme begrunnelser, duplikater og ukjente kroker avvises. */
export function parseAllowlist(text: string): AllowEntry[] {
  const fail = (message: string): never => {
    throw new Error(`${DEFAULT_ALLOWLIST}: ${message}`);
  };
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return fail("ugyldig JSON");
  }
  if (!isRecord(doc) || Object.keys(doc).sort().join() !== "entries,schema" || doc["schema"] !== "ci-install-scripts/v1" || !Array.isArray(doc["entries"])) return fail("må være { schema: \"ci-install-scripts/v1\", entries: [...] }");
  const seen = new Set<string>();
  return doc["entries"].map((raw: unknown) => {
    if (!isRecord(raw) || Object.keys(raw).sort().join() !== "hooks,name,reason,version") return fail("hver oppføring må ha nøyaktig name, version, hooks og reason");
    const { name, version, hooks, reason } = raw;
    if (typeof name !== "string" || !NAME.test(name) || typeof version !== "string" || !VERSION.test(version)) return fail("ugyldig name eller version");
    if (typeof reason !== "string" || reason.trim() === "" || reason.length > 300) return fail(`${name}@${version}: reason mangler eller er for lang`);
    if (!Array.isArray(hooks) || hooks.length === 0 || new Set(hooks).size !== hooks.length || !hooks.every((h): h is Hook => (HOOKS as readonly unknown[]).includes(h))) return fail(`${name}@${version}: hooks må være en ikke-tom liste av ${HOOKS.join(", ")} uten duplikater`);
    if (seen.has(`${name}@${version}`)) return fail(`${name}@${version} står to ganger`);
    seen.add(`${name}@${version}`);
    return { name, version, hooks: [...hooks], reason };
  });
}

const present = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Krokene pnpm ville kjørt for en utpakket pakke (tom liste = kjører ingenting). */
export function hooksOf(dir: string, manifest: Record<string, unknown>): Hook[] {
  const scripts = isRecord(manifest["scripts"]) ? manifest["scripts"] : {};
  const has = (name: string): boolean => Boolean(scripts[name]);
  const out: Hook[] = [];
  if (has("preinstall")) out.push("preinstall");
  if (has("install") || (!has("preinstall") && present(join(dir, "binding.gyp")))) out.push("install");
  if (has("postinstall")) out.push("postinstall");
  const hooksDir = join(dir, ".hooks");
  if (present(hooksDir) && (!lstatSync(hooksDir).isDirectory() || readdirSync(hooksDir).length > 0)) out.push("hooks-dir");
  return out;
}

/** Ekte pakkemapper under pnpms isolerte oppsett (`node_modules/.pnpm/<id>/node_modules/<navn>`); symlenker (avhengighetene) følges aldri. */
function packageDirs(cwd: string): string[] {
  const store = join(cwd, "node_modules/.pnpm");
  if (!existsSync(store)) throw new Error("fant ikke node_modules/.pnpm: kjør `pnpm install --frozen-lockfile --ignore-scripts` først (isolert oppsett)");
  const realDirs = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
  return realDirs(store).filter((id) => id !== "node_modules").flatMap((id) => {
    const modules = join(store, id, "node_modules");
    return realDirs(modules).flatMap((name) => (name.startsWith("@") ? realDirs(join(modules, name)).map((child) => join(modules, name, child)) : [join(modules, name)]));
  });
}

export interface InstalledPackages {
  /** `navn@versjon` → krokene (union over alle forekomster). Bare pakker som står i lockfilen. */
  hooks: Map<string, Set<Hook>>;
  findings: InstallFinding[];
}

const STORE_DIR = /(?:^|\/)node_modules\/\.pnpm\/([^/]+)\/node_modules\/(.+)$/;

/** pnpm velger mappene ut fra lockfilen: `<id>` er `navn@versjon` (`/` som `+`, evt. med peer-/patch-suffiks etter `_`) og undermappen er pakkenavnet. Manifestet i tarballen velger ingen av delene. */
function fitsStoreDir(at: string, name: string, version: string): boolean {
  const [, id = "", folder = ""] = STORE_DIR.exec(at) ?? [];
  const prefix = `${name.replace("/", "+")}@${version}`;
  return name === folder && (id === prefix || id.startsWith(`${prefix}_`));
}

/** Leser de installerte pakkene som står i lockfilen; andre mapper (etterlatenskaper) hoppes over. Et manifest som ikke hører til mappen tilskrives aldri en pakke: har mappen kroker, er det et funn. */
export function inspectInstalled(cwd: string, keys: ReadonlySet<string>): InstalledPackages {
  const hooks = new Map<string, Set<Hook>>();
  const findings: InstallFinding[] = [];
  for (const dir of packageDirs(cwd)) {
    const manifestPath = join(dir, "package.json");
    if (!present(manifestPath)) continue;
    const at = relative(cwd, dir).split("\\").join(posix.sep);
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      findings.push({ code: `unreadable_manifest:${at}`, detail: `${at}/package.json kan ikke leses` });
      continue;
    }
    if (!isRecord(manifest)) continue;
    const name = String(manifest["name"]);
    const version = String(manifest["version"]);
    if (!fitsStoreDir(at, name, version)) {
      if (hooksOf(dir, manifest).length > 0) findings.push({ code: `manifest_mismatch:${at}`, detail: `${at}/package.json oppgir en annen pakke enn mappen; mappen kjører kode ved installasjon` });
      continue;
    }
    const key = `${name}@${version}`;
    if (!keys.has(key)) continue;
    const set = hooks.get(key) ?? new Set<Hook>();
    for (const h of hooksOf(dir, manifest)) set.add(h);
    hooks.set(key, set);
  }
  return { hooks, findings };
}

/** Om pnpm installerer pakken på plattformen (`os`/`cpu`/`libc` i lockfilen; `!x` utelukker). */
export function matchesPlatform(node: LockNode | undefined, platform: Platform): boolean {
  if (!(node instanceof Map)) return true;
  return ([["os", platform.os], ["cpu", platform.cpu], ["libc", platform.libc]] as const).every(([field, current]) => {
    const list = node.get(field);
    if (!Array.isArray(list) || list.length === 0 || current === null) return true;
    const values = list.map(String);
    if (values.includes(`!${current}`)) return false;
    const positive = values.filter((v) => !v.startsWith("!"));
    return positive.length === 0 || positive.includes(current) || positive.includes("any");
  });
}

export interface InstallReport {
  findings: InstallFinding[];
  /** `navn@versjon (kroker)` for hver pakke som kjører noe, her eller i en npm-lockfil. */
  withScripts: string[];
  /** Lockfilpakker som ikke installeres på denne plattformen, og derfor ikke er inspisert her. */
  skipped: string[];
}

export function evaluateInstallScripts(input: { cwd: string; lockfile: string; npmLockfiles: Readonly<Record<string, string>>; allowlist: readonly AllowEntry[]; platform: Platform }): InstallReport {
  const parsed = parseLockfile(input.lockfile);
  const doc = parseLockYaml(input.lockfile);
  const packageNodes = doc.get("packages");
  const snapshotNodes = doc.get("snapshots");
  const compatible = (key: string): boolean => matchesPlatform(packageNodes instanceof Map ? packageNodes.get(key) : undefined, input.platform);
  const optional = (key: string): boolean => {
    const node = snapshotNodes instanceof Map ? snapshotNodes.get(key) : undefined;
    return node instanceof Map && node.get("optional") === true;
  };
  const roots = [...importerEdges(doc).values()].flatMap((i) => [...i.prod, ...i.dev]);
  const expected = new Set([...reach(roots, snapshotEdges(doc), (edge) => {
    const t = target(edge, ".");
    return t === null || !("snapshot" in t) || !optional(t.snapshot) || compatible(removeDepSuffix(t.snapshot));
  })].map(removeDepSuffix));

  const locked = new Set(parsed.packages.keys());
  const installed = inspectInstalled(input.cwd, locked);
  const findings = [...installed.findings];
  const allowed = new Map(input.allowlist.map((e) => [`${e.name}@${e.version}`, e]));
  const withScripts: string[] = [];
  const known = new Set(locked);
  const runs = new Set<string>();
  const fail = (code: string, detail: string): void => { findings.push({ code, detail }); };

  for (const key of [...expected].sort()) if (!installed.hooks.has(key)) fail(`not_inspected:${key}`, `${key} står i lockfilen og skal installeres her, men ble ikke funnet i node_modules (kan ikke avgjøres)`);
  for (const [key, set] of [...installed.hooks].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (set.size === 0) continue;
    runs.add(key);
    const hooks = HOOKS.filter((h) => set.has(h));
    withScripts.push(`${key} (${hooks.join(", ")})`);
    const entry = allowed.get(key);
    if (entry === undefined) fail(`script_not_allowed:${key}`, `${key} kjører kode ved installasjon (${hooks.join(", ")}) og står ikke i ${DEFAULT_ALLOWLIST}`);
    else if (hooks.join() !== HOOKS.filter((h) => entry.hooks.includes(h)).join()) fail(`script_hooks_changed:${key}`, `${key} har krokene ${hooks.join(", ")}, listen sier ${entry.hooks.join(", ")}`);
  }

  for (const [file, raw] of Object.entries(input.npmLockfiles).sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const p of npmPackages(file, raw)) {
      const key = `${p.name}@${p.version}`;
      known.add(key);
      if (!p.installScript) continue;
      runs.add(key);
      withScripts.push(`${key} (${file})`);
      if (!allowed.has(key)) fail(`script_not_allowed:${key}`, `${key} i ${file} har installasjonsskript (npm kjører det ved npm ci) og står ikke i ${DEFAULT_ALLOWLIST}`);
    }
  }

  for (const key of allowed.keys()) {
    if (!known.has(key)) fail(`allowlist_stale:${key}`, `${key} står i ${DEFAULT_ALLOWLIST}, men finnes ikke i noen lockfil: fjern oppføringen`);
    // bare kjent når den er inspisert her (pnpm) eller bare finnes i en npm-lockfil (som npm leser skriptflagget fra); en pakke for en annen plattform kan ikke avgjøres
    else if (!runs.has(key) && (installed.hooks.has(key) || !locked.has(key))) fail(`allowlist_stale:${key}`, `${key} står i ${DEFAULT_ALLOWLIST}, men kjører ingen kode ved installasjon: fjern oppføringen (en forhåndsoppføring kunne dekke en senere versjon)`);
  }
  findings.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return { findings, withScripts, skipped: [...locked].filter((key) => !expected.has(key)).sort() };
}

const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** Ingen kontrolltegn eller eldre CI-kommandoform i utskriften (navn kommer fra installerte pakker). */
const printable = (text: string): string => censorUrls(text).replace(UNPRINTABLE, "?").split("##[").join("##(");

export function run(argv: readonly string[]): number {
  try {
    let cwd = process.cwd();
    let json = false;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--json") json = true;
      else if (argv[i] === "--cwd" && argv[i + 1]) cwd = argv[++i] as string;
      else throw new Error(`ukjent argument: ${String(argv[i])}`);
    }
    const files = listPresentFiles(cwd);
    const read = (path: string): string => {
      const text = files.includes(path) ? readAt("WORKTREE", path, cwd) : null;
      if (text === null) throw new Error(`${path}: finnes ikke`);
      return text;
    };
    const report = evaluateInstallScripts({
      cwd,
      lockfile: read("pnpm-lock.yaml"),
      npmLockfiles: Object.fromEntries(files.filter((f) => isNpmLockfile(f) && !/(?:^|\/)(?:test|tests|fixtures)\//.test(f)).map((f) => [f, read(f)])),
      allowlist: parseAllowlist(read(DEFAULT_ALLOWLIST)),
      platform: currentPlatform()
    });
    for (const line of report.withScripts) console.log(printable(`skript: ${line}`));
    for (const f of report.findings) console.log(printable(`FUNN ${f.code}: ${f.detail}`));
    console.log(printable(`${report.findings.length === 0 ? "I orden" : `${report.findings.length} funn`}: ${report.withScripts.length} pakke(r) kjører installasjonsskript; ${report.skipped.length} lockfilpakke(r) installeres ikke på denne plattformen og er ikke inspisert her.`));
    const exit = report.findings.length > 0 ? 1 : 0;
    // også JSON-utskriften sensureres: nøkler fra lockfilen kan være URL-er med legitimasjon
    if (json) console.log(JSON.stringify({ exit_code: exit, ...report }, (_key, value: unknown) => (typeof value === "string" ? printable(value) : value)));
    return exit;
  } catch (err) {
    console.error(printable(`install-scripts: kunne ikke kjøre: ${(err as Error).message.split("\n")[0] ?? ""}`));
    return 2;
  }
}

if (isDirectRun(process.argv[1], fileURLToPath(import.meta.url))) process.exitCode = run(process.argv.slice(2));
