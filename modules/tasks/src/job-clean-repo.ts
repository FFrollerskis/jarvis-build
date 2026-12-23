import { GIT_LOCAL_HARDENING_ARGS } from "./git-policy.ts";
import { OBJECT_ID_PATTERN, type LocalGit } from "./job-change-scan.ts";
import type { ExecResult } from "./sandbox.ts";

/**
 * WP-SECFIX3: det autoritative leses og pushes fra et RENT, ferskt bare-repo i sandboxen.
 *
 * Hvorfor: arbeidskopien har konfig, attributter, referanser og grafinfo agenten selv skriver. Det git leser der kan være noe annet enn det pushen sender, og konfigen kan få kjørt et program mens vakten leser. Etter kodejobbens commit
 * lages derfor et nytt bare-repo i en egen katalog utenfor arbeidskopien; NØYAKTIG commiten (og basen den måles mot) hentes dit med `git fetch` (innholdet kontrolleres mot objekt-id-ene, `transfer.fsckObjects=true`), og den endelige
 * lesingen og pushen skjer derfra - uten system- og global konfig, uten arbeidstre og uten attributter.
 *
 * Uthentingen kjører `git upload-pack` i arbeidskopien: uten system- og global konfig, grafinfo, erstatningsreferanser, commit-graph og kroker, med avgrensningsfilen klonen hadde FØR agenten kjørte, og uten noen protokoll for å hente
 * manglende objekter. Alt som feiler (katalog, init, uthenting) er `secret_scan_incomplete`: ingenting leses og ingenting pushes.
 */

/** `sandbox.exec` (env per kall brukes kun utenfor vert-modus, se `CleanRepoInput.argvEnv`). */
export type CleanRepoExec = (command: string, args: string[], timeoutMs?: number, env?: Record<string, string>) => ExecResult | Promise<ExecResult>;

/** Tak på antall linjer i klonens avgrensningsfil (den sendes videre som argumenter). Over taket stopper jobben lukket. */
export const MAX_SHALLOW_LINES = 1000;
/** Ett argument hos runneren kan være høyst 8192 tegn. */
const SHALLOW_CHUNK_CHARS = 8000;
/** Uthentingen kopierer hele historikken (eller klonens avgrensede del), så den får mer tid enn et vanlig git-kall. */
export const CLEAN_FETCH_TIMEOUT_MS = 120_000;
/** Det tomme treet (basen i et repo uten commit) hentes ikke: git kjenner det uten at objektet finnes. */
const EMPTY_TREES: readonly string[] = ["4b825dc642cb6eb9a060e54bf8d69288fbee4904", "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"];
/** Katalogsvaret fra sandboxen må være absolutte stier uten kontrolltegn, og katalogen må være vår (den fjernes etterpå). */
// eslint-disable-next-line no-control-regex
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/])[^\u0000-\u001f]*$/;
const DIR_PREFIX = "jarvis-clean-";

/** Skriver klonens avgrensningsfil til utdata (tomt for en full klone). Kjøres i arbeidskopien FØR agenten. */
export const READ_SHALLOW_SCRIPT = 'const fs = require("node:fs"); try { process.stdout.write(fs.readFileSync(".git/shallow", "utf8")); } catch (error) { if (error.code !== "ENOENT") process.exit(2); }';
/** Lager katalogen for det rene repoet (navnet velges av systemet), skriver avgrensningen fra argumentene til `source-shallow` og svarer `{dir, cwd}` (cwd = arbeidskopien). */
export const CREATE_CLEAN_DIR_SCRIPT = 'const fs = require("node:fs"), os = require("node:os"), path = require("node:path"); const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-clean-")); fs.writeFileSync(path.join(dir, "source-shallow"), process.argv.slice(1).join("")); process.stdout.write(JSON.stringify({ dir, cwd: process.cwd() }));';
/** Fjerner katalogen for det rene repoet. */
export const REMOVE_CLEAN_DIR_SCRIPT = 'require("node:fs").rmSync(process.argv[1], { recursive: true, force: true });';

/** Faste verdier for uthentingen; kun dette ene kallet får hente over `file`. */
export const CLEAN_FETCH_CONFIG_ARGS: readonly string[] = Object.freeze([
  "--no-replace-objects",
  "-c", "core.hooksPath=/dev/null",
  "-c", "protocol.allow=never",
  "-c", "protocol.file.allow=always",
  "-c", "core.fsmonitor=false",
  "-c", "transfer.fsckObjects=true",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "fetch.writeCommitGraph=false",
  "-c", "core.commitGraph=false",
  "-c", "advice.graftFileDeprecated=false"
]);

/**
 * Kommandoen som leser arbeidskopien: git kjører den i et skall og legger til stien. Variablene settes her fordi git ikke sender dem videre fra klienten; `JARVIS_SOURCE_SHALLOW` (satt av klienten) peker på avgrensningen klonen hadde
 * FØR agenten. `GIT_ALLOW_PROTOCOL=none` og `GIT_NO_LAZY_FETCH=1`: et manglende objekt hentes aldri fra et sted arbeidskopiens konfig peker på.
 */
export const CLEAN_UPLOAD_PACK = [
  "env", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_GRAFT_FILE=/dev/null", 'GIT_SHALLOW_FILE="$JARVIS_SOURCE_SHALLOW"', "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=none",
  "git", "--no-replace-objects", "-c", "core.useReplaceRefs=false", "-c", "core.hooksPath=/dev/null", "-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", "upload-pack"
].join(" ");

/** Miljøet for all git i det rene repoet: ingen system- og global konfig, ingen attributter utenfra, ingen grafinfo; avgrensningsfilen er repoets egen. */
export function cleanRepoEnv(dir: string): Record<string, string> {
  return { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: `${dir}/shallow` };
}

const incomplete = (): Error => new Error("secret_scan_incomplete");

/** Kjører ett kall; exit ≠ 0, avkortet utskrift eller en runner som kaster er `secret_scan_incomplete` (aldri med tekst fra sandboxen). */
async function step(run: () => ExecResult | Promise<ExecResult>): Promise<string> {
  let result: ExecResult;
  try {
    result = await run();
  } catch {
    throw incomplete();
  }
  if (result.code !== 0 || (result.stderr ?? "").includes("[output_truncated]")) throw incomplete();
  return result.stdout;
}

/**
 * Klonens avgrensningsfil slik den står FØR agenten kjører (tom streng for en full klone): det rene repoet leser arbeidskopien med akkurat denne avgrensningen, så en avgrensning agenten skriver senere ikke virker.
 */
export async function readShallowBoundary(exec: CleanRepoExec): Promise<string> {
  const lines = (await step(() => exec("node", ["-e", READ_SHALLOW_SCRIPT]))).split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length > MAX_SHALLOW_LINES || lines.some((line) => !OBJECT_ID_PATTERN.test(line))) throw incomplete();
  return lines.map((line) => `${line}\n`).join("");
}

export interface CleanRepo {
  /** Katalogen i sandboxen. */
  readonly dir: string;
  /** `git <args>` i det rene repoet, med de faste verdiene og uten konfig. Kaster `secret_scan_incomplete` når runneren kaster. */
  readonly git: LocalGit;
  /** Argumentene og miljøet `git` bruker (eksakt-testens skript får dem, og pushen får miljøet). */
  readonly gitArgs: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Fjerner katalogen. Feil svelges: sandboxen fjernes uansett etter jobben. */
  remove(): Promise<void>;
}

export interface CleanRepoInput {
  exec: CleanRepoExec;
  /** Vert-modus: runneren tar ikke imot env per kall, så variablene settes i argv (`env NAVN=verdi git ...`). */
  argvEnv: boolean;
  /** Kodejobbens commit (objekt-id). */
  commitSha: string;
  /** Basen fra `resolveBaseSha` (commit eller det tomme treet). */
  baseSha: string;
  /** Klonens avgrensningsfil fra `readShallowBoundary`. */
  shallow: string;
}

/**
 * Lager det rene repoet og henter commiten (og basen) dit fra arbeidskopien. Katalogen fjernes selv hvis noe feiler; ellers kaller kalleren `remove()` når lesingen og pushen er ferdig.
 */
export async function createCleanRepo(input: CleanRepoInput): Promise<CleanRepo> {
  const { exec, commitSha, baseSha } = input;
  if (!OBJECT_ID_PATTERN.test(commitSha) || !OBJECT_ID_PATTERN.test(baseSha)) throw incomplete(); // aldri et navn eller en revisjon: kun objekt-id-er

  const chunks: string[] = [];
  for (let at = 0; at < input.shallow.length; at += SHALLOW_CHUNK_CHARS) chunks.push(input.shallow.slice(at, at + SHALLOW_CHUNK_CHARS));
  const { dir, cwd } = parseDirs(await step(() => exec("node", ["-e", CREATE_CLEAN_DIR_SCRIPT, ...chunks])));
  const remove = async (): Promise<void> => {
    try {
      await exec("node", ["-e", REMOVE_CLEAN_DIR_SCRIPT, dir]);
    } catch {
      // sandboxen er borte: katalogen fjernes med den
    }
  };

  const env = cleanRepoEnv(dir);
  const run = (args: string[], extra: Record<string, string> = {}, timeoutMs?: number): ExecResult | Promise<ExecResult> => {
    const variables = { ...env, ...extra };
    return input.argvEnv ? exec("env", [...Object.entries(variables).map(([name, value]) => `${name}=${value}`), "git", ...args], timeoutMs) : exec("git", args, timeoutMs, variables);
  };
  const gitArgs: readonly string[] = [`--git-dir=${dir}`, "-c", "core.attributesFile=/dev/null", ...GIT_LOCAL_HARDENING_ARGS];
  try {
    await step(() => run(["init", "--bare", "--quiet", "--template=", `--object-format=${commitSha.length === 64 ? "sha256" : "sha1"}`, dir]));
    const refspecs = [`${commitSha}:refs/jarvis/tip`, ...(EMPTY_TREES.includes(baseSha) ? [] : [`${baseSha}:refs/jarvis/base`])];
    await step(() => run(
      [`--git-dir=${dir}`, ...CLEAN_FETCH_CONFIG_ARGS, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--update-shallow", `--upload-pack=${CLEAN_UPLOAD_PACK}`, cwd, ...refspecs],
      { JARVIS_SOURCE_SHALLOW: `${dir}/source-shallow` }, CLEAN_FETCH_TIMEOUT_MS
    ));
  } catch (error) {
    await remove();
    throw error;
  }

  const git: LocalGit = async (args) => {
    try {
      return await run([...gitArgs, ...args]);
    } catch {
      throw incomplete();
    }
  };
  return { dir, git, gitArgs, env, remove };
}

/** Svaret fra `CREATE_CLEAN_DIR_SCRIPT`: nøyaktig to absolutte stier, og katalogen må være en av våre (den fjernes etterpå). */
function parseDirs(stdout: string): { dir: string; cwd: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw incomplete();
  }
  const { dir, cwd } = (parsed ?? {}) as { dir?: unknown; cwd?: unknown };
  if (typeof dir !== "string" || typeof cwd !== "string" || !ABSOLUTE_PATH.test(dir) || !ABSOLUTE_PATH.test(cwd) || !dir.includes(DIR_PREFIX)) throw incomplete();
  return { dir, cwd };
}
