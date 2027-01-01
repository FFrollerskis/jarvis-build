// Kjøres direkte med Nodes type-stripping: `node --experimental-transform-types ops/evolution/dependency-check.ts --base origin/main`
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateDependencyChange, type DependencyVerdict } from "../../modules/self-modification/src/evolution/supply-chain.ts";
import { buildFileKind } from "./build-files.ts";
import { censorUrls } from "./redact.ts";
import { comparePackageManagers, compareSupplyFiles, packageDirsOf, shortList, type SupplyFiles, type SupplyFinding } from "./supply-files.ts";

/**
 * WP-B (D-452), EV-7: avhengighetsporten som skript. ENHVER avhengighetsendring er klasse E2 (eier-godkjenning); mistenkelige endringer flagges. Skriptet sammenligner alle `package.json`-filer mellom to
 * git-referanser (standard: `origin/main` mot arbeidstreet) og skriver én rapport. Felt som leses: `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `bundledDependencies`,
 * `overrides`, `resolutions` og `pnpm.{overrides,patchedDependencies,packageExtensions,onlyBuiltDependencies,neverBuiltDependencies,ignoredBuiltDependencies,configDependencies}` samt install-skript.
 *
 * WP-OPS2b (B4) leser i tillegg, med rene, deterministiske sammenligninger (se `supply-files.ts` og `lockfile.ts`): `pnpm-lock.yaml` (lest med en streng grammatikk; lockfil endret uten package.json-endring =
 * `lockfile_only_change`; mengden `navn@versjon` som er lagt til/fjernet; oppløsning som ikke er en vanlig registerpakke (tarball/git/katalog m.m.); fjernet eller endret integritet; importører som får en
 * `link:`/`file:` utenfor arbeidsområdet eller en URL), `pnpm-workspace.yaml` (pakkeglober, `catalog`, `overrides`, `onlyBuiltDependencies` og alle andre toppnivåseksjoner), `.npmrc` på ALLE nivåer (ny eller
 * endret = eierens oppmerksomhet; en linje med legitimasjonsnøkkel = AVVIST, og verdien skrives ALDRI ut), `.pnpmfile.cjs|mjs`, alternative manifester (`package.json5`/`package.yaml`) og `binding.gyp` på alle
 * nivåer (pnpm kjører selv `node-gyp rebuild` for en pakke uten `install`/`preinstall`: ny, endret eller nylig aktiv = eierens oppmerksomhet), `*.gypi` (ny eller endret = eierens oppmerksomhet) og sporede
 * symbolske lenker (ny eller omdirigert = eierens oppmerksomhet). `.corepack.env` (corepack bruker `COREPACK_*` derfra, bl.a. register og signaturnøkler; sammenlignes som råtekst) og `package-lock.json`/
 * `npm-shrinkwrap.json` (`npm ci` installerer det de sier) på alle nivåer: ny eller endret = eierens oppmerksomhet; det samme for `pnpm-lock.yaml`/`pnpm-workspace.yaml` andre steder enn de to i roten. En
 * SPORET sti under `node_modules` og en git-submodul (på head) er AVVIST uansett innhold. INGEN registeroppslag og ingen nettverk.
 * `packageManager` i hver `package.json` må være eksakt `pnpm@X.Y.Z` (eventuelt `+sha<bits>.<hex>`), ellers AVVIST på head; enhver endring av feltet mot basen krever eierens oppmerksomhet.
 * WP-EV7 (`build-files.ts`): byggfilene (Dockerfile, compose, skall-skript, arbeidsflyter, env-filer, package.json, Makefile, systemd-enheter): en NY registry-/speil-innstilling, avslått TLS-/signaturkontroll,
 * upinnet installasjon, GitHub-handling uten commit-SHA eller upinnet bilde krever eierens oppmerksomhet (bokstavelig legitimasjon i en registerinnstilling = AVVIST); et nytt pinnet basebilde er E2.
 * `config/ci/install-scripts.json` (hvem som får kjøre kode ved installasjon): et nytt navn basen ikke har, eller nye kroker på et godkjent navn, krever eieren; en versjonsbump uten nye kroker og andre endringer er E2.
 *
 * KOBLING (nøyaktig det som er koblet): port i `config/ci/gates.json` (lokalt `pnpm ci:gates --only dependency-check`); kjører i GitHub Actions først når eieren slår Actions på. Til da kjøres den av en person.
 * `.github/workflows` er en beskyttet sti: den ekte `ci.yml` er uendret, og forslaget til CI-steg ligger i `ops/ci/ci.yml.proposed`. Aldri av Jarvis selv.
 *
 * INGEN avhengigheter (porten og alt den importerer: kun Node og filer i repoet). I forslaget startes den med `node ops/ci/run-gates.mjs --only dependency-check` før noen pakke er installert og før enhver
 * pnpm-kommando: pnpm laster PR-ens `.pnpmfile.cjs`/`.npmrc` ved hver kommando, og en avhengighet kan legge programmer i `node_modules/.bin`.
 *
 * EXIT-KONTRAKT:
 *   0 = ingen funn: ingen avhengighetsendring, eller kun ordinære registerendringer (klasse E2 - rapporten sier det, eieren godkjenner i PR-en).
 *   1 = funn som krever eierens eksplisitte oppmerksomhet: typosquat/lookalike (AVVIST), ikke-registerkilde (git/URL/file/link/`bruker/repo`), endret install-skript, endret override/resolution/patch
 *       eller alias til en annen pakke; lockfil endret alene, ikke-register-oppløsning, endret/fjernet integritet eller en importør som peker utenfor registeret/arbeidsområdet, endret workspace-seksjon,
 *       ny/endret `.npmrc`, `.pnpmfile`, `.yarnrc*`, `.corepack.env`, npm-lockfil, pnpm-fil utenfor roten, `package.json5`/`package.yaml`, `binding.gyp` (også en uendret `binding.gyp` som blir aktiv), `*.gypi`
 *       eller ny/omdirigert sporet symlenke; ny registry-/speil-innstilling, avslått TLS-kontroll, upinnet installasjon eller upinnet bilde i en byggfil;
 *       legitimasjonsnøkkel i en `.npmrc` eller legitimasjon i en ny registerinnstilling i en byggfil (AVVIST); innsjekket `node_modules` og git-submodul (AVVIST); `packageManager` utenfor formen `pnpm@X.Y.Z`
 *       (AVVIST) eller endret.
 *   2 = bruksfeil eller skriptet kan ikke kjøre (ukjent flagg, ugyldig referanse, ikke et git-repo, et stinavn som ikke er gyldig UTF-8, en fil som ikke kan leses (eller en lest fil som er symlenke på en
 *       head-ref), ugyldig package.json, en lockfil/workspace-fil som ikke kan tolkes sikkert).
 *       ALDRI 0 ved slik svikt.
 *
 * Ærlig om hva som IKKE dekkes her (se `ops/supply/` for SBOM, installasjonsskript, registerdata og proveniens, og `docs/runbooks/WPEV7_SUPPLY_CHAIN.md`): en npm-lockfil flagges
 * når den er ny eller endret, men pakkene i den vurderes ikke av denne porten (heller ikke i pnpm-filer utenfor roten), og `yarn.lock` leses ikke. `.yarnrc*` flagges (yarn kan kjøre et repo-skript derfra). Symlenker følges ikke
 * (en ny eller omdirigert lenke flagges, det bak den vurderes ikke), og andre `.gyp`-filer og kildefiler som en gyp-fil peker på, leses ikke.
 */
export interface FileChange {
  path: string;
  verdict: DependencyVerdict;
}

export interface DependencyCheckResult {
  changed: FileChange[];
  /** true når ingen endring er avvist (typosquat/lookalike, legitimasjon i .npmrc, innsjekket node_modules, git-submodul). */
  ok: boolean;
  /** Høyeste klasse: E2 så snart noen avhengighet er endret, ellers E0. */
  change_class: "E0" | "E2";
  rejected: string[];
  /** Filer med funn eieren må se på (ikke-registerkilde, install-skript, override/resolution/patch, alias) - inkluderer ikke de avviste. */
  owner_review: string[];
  /** Kommandolinjens exit-kode for dette resultatet: 1 ved avvisning eller funn, ellers 0. */
  exit_code: 0 | 1;
  /** WP-OPS2b (B4): funn i pnpm-lock.yaml, pnpm-workspace.yaml, .npmrc og .pnpmfile (tom når de ikke ble analysert eller ingenting ble funnet). Verdier fra .npmrc er aldri med. */
  findings: SupplyFinding[];
  /** `navn@versjon` lagt til i / fjernet fra lockfilen (informasjon; endrer ikke exit-koden alene). */
  packages_added: string[];
  packages_removed: string[];
  /** true når lås-/arbeidsområde-/register-filene ble sammenlignet i dette kallet (ellers er de IKKE analysert). */
  supply_analyzed: boolean;
  /** true når lockfil, workspace-fil, .npmrc, .pnpmfile, .yarnrc, .corepack.env, npm-lockfil, pnpm-fil utenfor roten, alternativt manifest, binding.gyp, *.gypi eller en symlenke er endret, eller en innsjekket node_modules/submodul finnes. */
  supply_changed: boolean;
}

const EMPTY = { name: "(ny)", dependencies: {}, devDependencies: {} };

/**
 * Ren sammenligning av to kart `sti → package.json-innhold` (manglende fil = tom pakke). Kaster med filens sti hvis en package.json har ugyldig form. Med `supply` sammenlignes også lockfil, workspace-fil,
 * `.npmrc` og `.pnpmfile` (kaster `SupplyFilesError` hvis en av dem ikke kan tolkes sikkert); uten `supply` er de IKKE analysert (`supply_analyzed: false`) og resultatet er som før WP-OPS2b.
 */
export function checkDependencyChanges(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>, supply?: { before: SupplyFiles; after: SupplyFiles }): DependencyCheckResult {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changed: FileChange[] = [];
  const rejected: string[] = [];
  const owner_review: string[] = [];
  for (const path of paths) {
    let verdict: DependencyVerdict;
    try {
      verdict = evaluateDependencyChange(before[path] ?? EMPTY, after[path] ?? EMPTY);
    } catch (err) {
      throw new Error(`${JSON.stringify(path)}: ugyldig package.json (${(err as Error).name})`);
    }
    if (!verdict.changed) continue;
    changed.push({ path, verdict });
    if (!verdict.proceed_to_owner) rejected.push(path);
    else if (verdict.needs_owner_review) owner_review.push(path);
  }
  let findings: SupplyFinding[] = [];
  let packages_added: string[] = [];
  let packages_removed: string[] = [];
  let supply_changed = false;
  if (supply) {
    const report = compareSupplyFiles(supply.before, supply.after, { dependencyChangeInPackageJson: changed.length > 0, packageDirs: packageDirsOf(after), packageJson: { before, after } });
    findings = report.findings;
    packages_added = report.packages_added;
    packages_removed = report.packages_removed;
    supply_changed = report.any_change;
  }
  // `packageManager` står i package.json og vurderes derfor alltid, også uten supply-filene.
  const managers = comparePackageManagers(before, after);
  findings = [...findings, ...managers];
  for (const f of findings) if (f.severity === "rejected" && !rejected.includes(f.path)) rejected.push(f.path);
  for (const f of findings) if (f.severity === "owner_review" && !owner_review.includes(f.path)) owner_review.push(f.path);
  const review = owner_review.filter((p) => !rejected.includes(p));
  return {
    changed,
    ok: rejected.length === 0,
    change_class: changed.length > 0 || supply_changed || managers.length > 0 ? "E2" : "E0",
    rejected,
    owner_review: review,
    exit_code: rejected.length > 0 || review.length > 0 ? 1 : 0,
    findings,
    packages_added,
    packages_removed,
    supply_analyzed: supply !== undefined,
    supply_changed
  };
}

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT, stdio: ["ignore", "pipe", "pipe"] });
}

const MAX_FILE_CHARS = 16 * 1024 * 1024;

/**
 * Alle filer ved en git-referanse (eller sporede og ikke-ignorerte i arbeidstreet). NUL-separert (`-z`) og uten git sin C-sitering av stinavn (`core.quotePath=false`): uten dette ble en sti med ikke-ASCII-tegn
 * (`modules/ü/package.json`) levert som `"modules/\303\274/package.json"` - sitert, aldri funnet av filteret - og en typosquat der ga «Ingen avhengighetsendringer» (M3 a). Mellomrom, anførselstegn og
 * linjeskift i stinavn er også trygge, siden ingenting splittes på linjeskift. `node_modules` utelates kun når et helt stiledd heter det.
 */
export function listFiles(ref: string | "WORKTREE", cwd: string): string[] {
  const list = ref === "WORKTREE" ? nulList(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd) : trackedFiles(ref, cwd);
  return list.filter((p) => !p.split("/").includes("node_modules"));
}

/** `listFiles("WORKTREE")` uten sporede stier som er slettet uten å være staget. Bare ENOENT/ENOTDIR regnes som slettet: en symlenke uten mål er en oppføring, og andre feil lar stien stå så `readAt` kaster. */
export function listPresentFiles(cwd: string): string[] {
  return listFiles("WORKTREE", cwd).filter((p) => {
    try {
      lstatSync(`${cwd}/${p}`);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
}

/** Sporede stier: indeksen (arbeidstreet) eller treet (en ref). Dette er det som faktisk er SJEKKET INN; uversjonerte filer er ikke med, og ingenting utelates. */
function trackedFiles(ref: string | "WORKTREE", cwd: string): string[] {
  return nulList(ref === "WORKTREE" ? ["ls-files", "-z", "--cached"] : ["ls-tree", "-r", "-z", "--name-only", ref], cwd);
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** NUL-separert git-utdata. Et stinavn som ikke er gyldig UTF-8 kan ikke slås opp igjen (det ville sett slettet ut): da kaster vi (exit 2). `latin1` beholder bytene til hver oppføring dekodes. */
function nulList(args: string[], cwd: string): string[] {
  const output = execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd, maxBuffer: MAX_GIT_OUTPUT, stdio: ["ignore", "pipe", "pipe"] });
  return output.toString("latin1").split("\0").filter((p) => p !== "").map((raw) => {
    const bytes = Buffer.from(raw, "latin1");
    try {
      return UTF8.decode(bytes);
    } catch {
      throw new Error(`${JSON.stringify(bytes.toString("utf8"))}: stinavnet er ikke gyldig UTF-8 og kan ikke analyseres`);
    }
  });
}

/** Filnavnet i små bokstaver: pnpm finner manifest og oppsett også der filsystemet ikke skiller store og små. */
const baseName = (path: string): string => posix.basename(path).toLowerCase();

/** Filnavnene porten leser (små bokstaver), se `isReadName`. */
const READ_NAMES = /^(?:package\.json|package\.json5|package\.yaml|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.(?:cjs|mjs)|\.yarnrc.*|binding\.gyp[. ]*)$/;
/** `binding.gyp` (små bokstaver fra `baseName`), også med punktum/mellomrom bak (Windows fjerner dem): pnpm kjører selv `node-gyp rebuild` for en pakke som har filen. */
const BINDING_GYP = /^binding\.gyp[. ]*$/;
/** `*.gypi` (små bokstaver fra `baseName`), også med punktum/mellomrom bak: node-gyp tar `config.gypi` og `common.gypi` i pakkemappen med av seg selv, og en `binding.gyp` kan inkludere andre. */
const GYPI = /\.gypi[. ]*$/;
/** Miljøfilen corepack leser (`COREPACK_*`), og npm sine lockfiler (`npm ci`): samme form som over (punktum/mellomrom bak). */
const COREPACK_ENV = /^\.corepack\.env[. ]*$/;
const NPM_LOCKFILE = /^(?:package-lock\.json|npm-shrinkwrap\.json)[. ]*$/;
/** pnpm sin lockfil og arbeidsområdefil: de to i roten leses og tolkes, alle ANDRE (undermappe, annen bokstavstørrelse, punktum/mellomrom bak) får eierfunn som npm-lockfilene. */
const PNPM_FILE = /^pnpm-(?:lock|workspace)\.yaml[. ]*$/;
const ROOT_PNPM_FILES: readonly string[] = ["pnpm-lock.yaml", "pnpm-workspace.yaml"];
/** WP-EV7: listen over pakker som får kjøre kode ved installasjon (leses av porten `install-scripts`; endringer sammenlignes her). */
const INSTALL_ALLOWLIST = "config/ci/install-scripts.json";
const isReadName = (name: string): boolean => [READ_NAMES, GYPI, COREPACK_ENV, NPM_LOCKFILE, PNPM_FILE].some((pattern) => pattern.test(name));

interface Entry {
  mode: string;
  sha: string;
  path: string;
}

/** Oppføringene i indeksen (arbeidstreet) eller treet (en ref): modus, blob-SHA og sti. `120000` = symlenke, `160000` = submodul (gitlink). */
function entriesAt(ref: string | "WORKTREE", cwd: string): Entry[] {
  return nulList(ref === "WORKTREE" ? ["ls-files", "-z", "--stage"] : ["ls-tree", "-r", "-z", ref], cwd).map((entry) => {
    const tab = entry.indexOf("\t");
    const meta = entry.slice(0, tab).split(" ");
    // `ls-files --stage`: «modus sha nivå»; `ls-tree`: «modus type sha».
    return { mode: meta[0] as string, sha: (ref === "WORKTREE" ? meta[1] : meta[2]) as string, path: entry.slice(tab + 1) };
  });
}

/** Stiene med oppgitt git-modus. */
const pathsWithMode = (entries: readonly Entry[], mode: "120000" | "160000"): string[] => [...new Set(entries.filter((entry) => entry.mode === mode).map((entry) => entry.path))];

/** Er selve oppføringen på disken en symlenke? */
function isLinkOnDisk(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Sporede symbolske lenker: sti → lenkemålet (bytene, base64, så ingen to mål blir like ved dekoding). Indeksen eller treet (modus 120000); i arbeidstreet gjelder målet på disken for en sporet sti som nå er en
 * lenke (ustaget endring eller filtype byttet).
 */
function symlinksAt(ref: string | "WORKTREE", entries: readonly Entry[], cwd: string): Record<string, string> {
  const links: [string, string][] = [];
  for (const { mode, sha, path } of entries) {
    if (ref === "WORKTREE" && isLinkOnDisk(`${cwd}/${path}`)) links.push([path, readlinkSync(`${cwd}/${path}`, { encoding: "buffer" }).toString("base64")]);
    else if (mode === "120000") links.push([path, execFileSync("git", ["cat-file", "blob", sha], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("base64")]);
  }
  return Object.fromEntries(links);
}

/** `git show ref:sti` gir LENKEMÅLET for en symlenke, ikke innholdet som leses i et utsjekket tre: er en lest fil en symlenke på head-refen, kan den ikke vurderes (exit 2). Arbeidstreet følger lenken. */
function assertNoLinkedInputs(ref: string, cwd: string): void {
  const linked = pathsWithMode(entriesAt(ref, cwd), "120000").find((path) => isReadName(baseName(path)) || buildFileKind(path) !== null || path === INSTALL_ALLOWLIST);
  if (linked !== undefined) throw new Error(`${JSON.stringify(linked)}: symlenke på head kan ikke analyseres fra en ref (kjør mot arbeidstreet)`);
}

/** Finnes selve oppføringen (også en symlenke uten mål)? */
function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Innholdet, eller null KUN når filen ikke finnes i arbeidstreet (slettet; en symlenke uten mål er ikke slettet). Alt annet som går galt kaster: aldri «fraværende» ved feil. */
export function readAt(ref: string | "WORKTREE", path: string, cwd: string): string | null {
  let text: string;
  try {
    text = ref === "WORKTREE" ? readFileSync(`${cwd}/${path}`, "utf8") : git(["-c", "core.quotePath=false", "show", `${ref}:${path}`], cwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (ref === "WORKTREE" && code === "ENOENT" && !entryExists(`${cwd}/${path}`)) return null;
    throw new Error(`${JSON.stringify(path)}: filen kan ikke leses (${typeof code === "string" ? code : "git-feil"})`);
  }
  if (text.length > MAX_FILE_CHARS) throw new Error(`${JSON.stringify(path)}: filen er over 16 MB og kan ikke analyseres`);
  return text;
}

/** Alle `package.json` ved en git-referanse (eller i arbeidstreet): sti → tolket innhold. Et ledende BOM fjernes; en fil som ikke kan tolkes kaster (den regnes aldri som fraværende). */
export function packageFilesAt(ref: string | "WORKTREE", cwd: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const path of listFiles(ref, cwd).filter((p) => baseName(p) === "package.json")) {
    const text = readAt(ref, path, cwd);
    if (text === null) continue;
    try {
      out[path] = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(`${JSON.stringify(path)}: ugyldig JSON (kan ikke analyseres)`);
    }
  }
  return out;
}

const SEVERITY_LABEL: Record<SupplyFinding["severity"], string> = { rejected: "AVVIST", owner_review: "OPPMERKSOMHET", info: "INFO" };
const ANALYZED_LINE = "Analysert: package.json (alle nivåer), pnpm-lock.yaml, pnpm-workspace.yaml, .npmrc (alle nivåer), .pnpmfile.cjs/.mjs og package.json5/.yaml. Nye eller endrede .yarnrc*, .corepack.env, package-lock.json/npm-shrinkwrap.json (alle nivåer), binding.gyp og *.gypi og nye eller omdirigerte sporede symlenker flagges; sporede node_modules-stier og git-submoduler avvises. Det samme gjelder pnpm-lock.yaml og pnpm-workspace.yaml andre steder enn de to i roten (undermappe eller annen bokstavstørrelse). packageManager må være eksakt pnpm@X.Y.Z (+sha valgfritt) og endring flagges. Byggfiler (Dockerfile, compose, skall-skript, arbeidsflyter, env-filer, package.json, Makefile og systemd-enheter): nye registry-/speil-innstillinger, avslått TLS-kontroll, upinnet installasjon og upinnede bilder flagges, og et nytt basebilde teller som E2. Ingen registeroppslag her: SBOM, installasjonsskript og registerdata for nye pakker sjekkes av portene sbom, install-scripts og supply-risk (ops/supply).";

/** Kontrolltegn og linje-/avsnittsskilletegn: i et navn kan de lage nye linjer (og dermed `::`-kommandoer i CI) eller styre terminalen. */
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** `##[` er den eldre kommandoformen i GitHub Actions, som runneren finner hvor som helst i en linje. I en JSON-tekst skrives `[` der som `\u005b` (samme verdi ved tolking). */
const noLegacyCommand = (json: string): string => json.split("##[").join("##\\u005b");
/** JSON uten tegn en logg eller terminal kan tolke: DEL, C1 og U+2028/U+2029 (som `JSON.stringify` lar stå) skrives som escape, og `##[` likeså; verdien ved tolking er den samme. */
const safeJson = (value: unknown): string => noLegacyCommand(JSON.stringify(value).replace(UNPRINTABLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
/** Navnet som det er, eller som JSON-streng når det har slike tegn eller `##[`. Legitimasjon i en URL (lockfil-nøkler) sensureres. */
const printable = (text: string): string => {
  const clean = censorUrls(text);
  return clean.search(UNPRINTABLE) === -1 && !clean.includes("##[") ? clean : safeJson(clean);
};
const list = (items: readonly string[]): string => items.map(printable).join(", ");
const short = (items: readonly string[]): string => shortList(items.map(printable));

/**
 * Supply-chain-filene ved en referanse (eller i arbeidstreet): rotens `pnpm-lock.yaml` og `pnpm-workspace.yaml`, alle `.npmrc`, `.pnpmfile.cjs|mjs`, `.yarnrc*`, `.corepack.env`, npm-lockfiler,
 * `package.json5`/`package.yaml`, `binding.gyp` og `*.gypi`, pluss sporede stier, symlenker og submoduler. Samme listing- og leseregler som `packageFilesAt`.
 */
export function supplyFilesAt(ref: string | "WORKTREE", cwd: string): SupplyFiles {
  const files = listFiles(ref, cwd);
  const entries = entriesAt(ref, cwd);
  const collect = (matches: (name: string, path: string) => boolean): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const path of files.filter((p) => matches(baseName(p), p))) {
      const text = readAt(ref, path, cwd);
      if (text !== null) out[path] = text;
    }
    return out;
  };
  return {
    lockfile: files.includes("pnpm-lock.yaml") ? readAt(ref, "pnpm-lock.yaml", cwd) : null,
    workspace: files.includes("pnpm-workspace.yaml") ? readAt(ref, "pnpm-workspace.yaml", cwd) : null,
    npmrc: collect((name) => name === ".npmrc"),
    pnpmfiles: collect((name) => name === ".pnpmfile.cjs" || name === ".pnpmfile.mjs"),
    yarnrc: collect((name) => name.startsWith(".yarnrc")),
    corepackEnv: collect((name) => COREPACK_ENV.test(name)),
    npmLockfiles: collect((name) => NPM_LOCKFILE.test(name)),
    pnpmElsewhere: collect((name, path) => PNPM_FILE.test(name) && !ROOT_PNPM_FILES.includes(path)),
    manifests: collect((name) => name === "package.json5" || name === "package.yaml"),
    bindingGyp: collect((name) => BINDING_GYP.test(name)),
    gypi: collect((name) => GYPI.test(name)),
    symlinks: symlinksAt(ref, entries, cwd),
    tracked: trackedFiles(ref, cwd),
    gitlinks: pathsWithMode(entries, "160000"),
    buildFiles: collect((_name, path) => buildFileKind(path) !== null),
    installAllowlist: files.includes(INSTALL_ALLOWLIST) ? readAt(ref, INSTALL_ALLOWLIST, cwd) : null
  };
}

export function renderDependencyCheckNo(r: DependencyCheckResult): string {
  if (r.changed.length === 0 && !r.supply_changed && r.findings.length === 0) return r.supply_analyzed ? `Ingen avhengighetsendringer.\n${ANALYZED_LINE}` : "Ingen avhengighetsendringer.";
  const lines: string[] = [];
  if (r.changed.length > 0) lines.push(`Avhengighetsendringer i ${r.changed.length} fil(er) - klasse ${r.change_class} (eier-godkjenning kreves for hver):`);
  else lines.push(`Ingen avhengighetsendringer i package.json, men lås-/arbeidsområde-/register-filer eller packageManager er endret eller har funn - klasse ${r.change_class} (eier-godkjenning kreves):`);
  for (const c of r.changed) {
    const v = c.verdict;
    lines.push(`- ${printable(c.path)}: +${v.added.length} -${v.removed.length} endret ${v.version_changed.length}${v.flags.length > 0 ? ` | flagg: ${list(v.flags)}` : ""}${v.proceed_to_owner ? "" : " | AVVIST"}`);
  }
  if (r.packages_added.length > 0 || r.packages_removed.length > 0) {
    lines.push(`pnpm-lock.yaml: +${r.packages_added.length} pakke(r), -${r.packages_removed.length} pakke(r) (navn@versjon; informasjon)`);
    if (r.packages_added.length > 0) lines.push(`  lagt til: ${short(r.packages_added)}`);
    if (r.packages_removed.length > 0) lines.push(`  fjernet: ${short(r.packages_removed)}`);
  }
  for (const f of r.findings) lines.push(`- ${SEVERITY_LABEL[f.severity]} ${printable(f.code)} (${printable(f.path)}): ${printable(f.detail)}`);
  const pkgPaths = new Set(r.changed.map((c) => c.path));
  // Pakkelinjene kommer fra avhengighetsvurderingen selv (ikke fra fillistene), så et annet funn på samme package.json ikke feilmerker den.
  const pkgRejected = r.changed.filter((c) => !c.verdict.proceed_to_owner).map((c) => c.path);
  const rejectedFor = (code: string): string[] => [...new Set(r.findings.filter((f) => f.severity === "rejected" && f.code.startsWith(code)).map((f) => f.path))];
  const npmrcRejected = rejectedFor("npmrc_credential:");
  const nodeModules = rejectedFor("tracked_node_modules:");
  const managerInvalid = rejectedFor("package_manager_invalid:");
  const submodules = rejectedFor("tracked_submodule:");
  const managerChanged = r.findings.filter((f) => f.code.startsWith("package_manager_changed:")).map((f) => f.path);
  const pkgReview = r.changed.filter((c) => c.verdict.proceed_to_owner && c.verdict.needs_owner_review).map((c) => c.path);
  const reviewedFor = (code: string): string[] => r.findings.filter((f) => f.severity === "owner_review" && f.code.startsWith(code)).map((f) => f.path);
  const gypReview = reviewedFor("binding_gyp_");
  const gypiReview = reviewedFor("gypi_");
  const linkReview = reviewedFor("symlink_");
  const corepackReview = reviewedFor("corepack_env_");
  const npmLockReview = reviewedFor("npm_lockfile_");
  const buildReview = [...new Set(reviewedFor("build_"))];
  const buildCredential = rejectedFor("build_registry_credential:");
  const installReview = [...new Set(reviewedFor("install_allowlist_"))];
  const supplyReview = r.owner_review.filter((p) => !pkgPaths.has(p) && r.findings.some((f) => f.path === p && f.severity === "owner_review" && !/^(?:package_manager|binding_gyp|gypi|symlink|corepack_env|npm_lockfile|build|install_allowlist)_/.test(f.code)));
  if (pkgRejected.length > 0) lines.push(`AVVIST (typosquat-mistanke): ${list(pkgRejected)}`);
  if (npmrcRejected.length > 0) lines.push(`AVVIST (legitimasjon i .npmrc): ${list(npmrcRejected)}`);
  if (nodeModules.length > 0) lines.push(`AVVIST (innsjekket node_modules): ${short(nodeModules)}`);
  if (submodules.length > 0) lines.push(`AVVIST (git-submodul): ${short(submodules)}`);
  if (managerInvalid.length > 0) lines.push(`AVVIST (ugyldig packageManager): ${short(managerInvalid)}`);
  if (buildCredential.length > 0) lines.push(`AVVIST (legitimasjon i registeroppsett i en byggfil): ${short(buildCredential)}`);
  if (buildReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (byggfiler: registry/speil, TLS-kontroll, upinnet installasjon, handling eller bilde): ${short(buildReview)}`);
  if (installReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (installasjonsskript-listen dekker en ny pakke eller nye kroker, eller kan ikke leses): ${short(installReview)}`);
  if (pkgReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (ikke-registerkilde, install-skript, override/resolution/patch eller alias): ${list(pkgReview)}`);
  if (gypReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (binding.gyp, implisitt install-skript): ${short(gypReview)}`);
  if (gypiReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (*.gypi, byggeoppsett for node-gyp): ${short(gypiReview)}`);
  if (linkReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (symbolsk lenke): ${short(linkReview)}`);
  if (corepackReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (.corepack.env, corepack bruker COREPACK_*-verdiene): ${short(corepackReview)}`);
  if (npmLockReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (package-lock.json/npm-shrinkwrap.json, npm ci installerer det de sier): ${short(npmLockReview)}`);
  if (supplyReview.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (lockfil, workspace, .npmrc, pnpmfile eller .yarnrc): ${list(supplyReview)}`);
  if (managerChanged.length > 0) lines.push(`KREVER EIERENS OPPMERKSOMHET (packageManager endret): ${short(managerChanged)}`);
  lines.push(r.supply_analyzed ? ANALYZED_LINE : "Ikke analysert i dette kallet: pnpm-lock.yaml, pnpm-workspace.yaml, .npmrc, .pnpmfile, .yarnrc, .corepack.env, npm-lockfiler, binding.gyp, *.gypi, symlenker og submoduler - se dem i diffen.");
  return lines.join("\n");
}

const USAGE = [
  "Bruk: node --experimental-transform-types ops/evolution/dependency-check.ts [--base <ref>] [--head <ref>|WORKTREE] [--cwd <mappe>] [--json]",
  "Exit: 0 = ingen funn, 1 = funn (typosquat/lookalike, ikke-registerkilde, endret install-skript, override/resolution eller alias, lockfil/workspace/.npmrc/pnpmfile), 2 = bruksfeil/kan ikke kjøre.",
  "Leser package.json (alle nivåer), pnpm-lock.yaml, pnpm-workspace.yaml, .npmrc (alle nivåer), .pnpmfile.cjs/.mjs og package.json5/.yaml. Ingen registeroppslag. Verdier fra .npmrc skrives aldri ut.",
  "Nye eller endrede .yarnrc*, .corepack.env, package-lock.json, npm-shrinkwrap.json, binding.gyp (også en uendret binding.gyp som blir aktiv) og *.gypi flagges, og nye eller omdirigerte sporede symlenker; innsjekkede node_modules-stier og git-submoduler på head er AVVIST (alle exit 1).",
  "Det samme gjelder pnpm-lock.yaml og pnpm-workspace.yaml andre steder enn de to i roten (undermappe eller annen bokstavstørrelse).",
  "packageManager i en package.json som ikke er eksakt pnpm@X.Y.Z (eventuelt +sha<bits>.<hex>) er AVVIST; enhver endring av feltet flagges (begge exit 1).",
  "Port i config/ci/gates.json (lokalt: pnpm ci:gates --only dependency-check; i CI: node ops/ci/run-gates.mjs --only dependency-check); kjører i GitHub Actions først når eieren slår Actions på."
].join("\n");

class UsageError extends Error {}

/** En git-referanse kan ikke starte med `-` (flagginjeksjon) eller inneholde mellomrom/kontrolltegn. */
const SAFE_REF = /^[A-Za-z0-9_@~^{}./+-]+$/;

function parseArgs(argv: string[]): { cwd: string; base: string; head: string; json: boolean; help: boolean } {
  const opts = { cwd: process.cwd(), base: "origin/main", head: "WORKTREE", json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string;
    if (flag === "--json") opts.json = true;
    else if (flag === "--help" || flag === "-h") opts.help = true;
    else if (flag === "--cwd" || flag === "--base" || flag === "--head") {
      const value = argv[++i];
      if (value === undefined || value === "") throw new UsageError(`${flag} mangler verdi`);
      if (flag === "--cwd") opts.cwd = value;
      else if (flag === "--base") opts.base = value;
      else opts.head = value;
    } else throw new UsageError(`ukjent argument: ${JSON.stringify(flag)}`);
  }
  for (const [name, ref] of [["--base", opts.base], ["--head", opts.head]] as const) {
    if (name === "--head" && ref === "WORKTREE") continue;
    if (!SAFE_REF.test(ref) || ref.startsWith("-") || ref === "WORKTREE") throw new UsageError(`ugyldig git-referanse for ${name}: ${JSON.stringify(ref)}`);
  }
  return opts;
}

/** `origin/x` betyr fjerngrenen: git slår ellers opp `refs/tags/origin/x` FØR den, så en tag kunne skygge basen. Full sti brukes alltid (mangler fjerngrenen kan porten ikke kjøre; taggen brukes aldri). */
const remoteRef = (ref: string): string => (ref.startsWith("origin/") ? `refs/remotes/${ref}` : ref);

/** Kjører skriptet og returnerer exit-koden. Aldri 0 ved svikt: alt som ikke er et resultat (feil argument, ikke et git-repo, ugyldig package.json) er 2. */
export function run(argv: string[]): number {
  try {
    const opts = parseArgs(argv);
    if (opts.help) { console.log(USAGE); return 0; }
    const base = remoteRef(opts.base);
    const headRef = opts.head === "WORKTREE" ? "WORKTREE" : remoteRef(opts.head);
    if (headRef !== "WORKTREE") assertNoLinkedInputs(headRef, opts.cwd);
    const result = checkDependencyChanges(packageFilesAt(base, opts.cwd), packageFilesAt(headRef, opts.cwd), { before: supplyFilesAt(base, opts.cwd), after: supplyFilesAt(headRef, opts.cwd) });
    console.log(renderDependencyCheckNo(result));
    if (opts.json) console.log(censorUrls(safeJson(result)));
    return result.exit_code;
  } catch (err) {
    const usage = err instanceof UsageError;
    const detail = err instanceof Error ? (err as Error & { stderr?: string }).stderr?.toString().split("\n")[0] || (err.message.split("\n")[0] ?? "") : String(err);
    console.error(`dependency-check: ${usage ? "bruksfeil" : "kunne ikke kjøre"}: ${printable(detail)}`);
    if (usage) console.error(USAGE);
    return 2;
  }
}

/**
 * Kjøres filen direkte? Sammenligner den RESOLVERTE stien til `process.argv[1]` med modulens egen sti. Den gamle vakten (`import.meta.url === pathToFileURL(argv[1]).href`) feilet stille ved kjøring via
 * symlink (argv[1] er symlinken, import.meta.url er målet): skriptet gjorde ingenting og ga exit 0 (M3 e).
 */
export function isDirectRun(entry: string | undefined = process.argv[1], self: string = fileURLToPath(import.meta.url)): boolean {
  if (!entry) return false;
  const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  return real(entry) === real(self);
}

// `exitCode`, ikke `process.exit()`: stdout til et rør skrives asynkront, og en umiddelbar avslutning avkorter store rapporter (funn går tapt for leseren).
if (isDirectRun()) process.exitCode = run(process.argv.slice(2));
