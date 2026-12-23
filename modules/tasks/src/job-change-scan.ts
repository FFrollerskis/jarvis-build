import type { JobOutputGuard, JobOutputLeak } from "./job-output-guard.ts";
import type { ExecResult } from "./sandbox.ts";

/**
 * WP-SECFIX3: vakten leser det jobben faktisk publiserer.
 *
 * Skanningen leser porcelain-tekst fra `git` inne i sandboxen (commit-melding og identitet, så diffene), og alt `git` skriver ut styres av konfig som agenten selv kan skrive (`.git/config`, `.gitattributes`, refs). Derfor:
 *  - alle lokale git-kall får faste `-c`-verdier og `--no-replace-objects` fra `GIT_LOCAL_HARDENING_ARGS` (git-policy.ts), som har høyere presedens enn repoets konfig;
 *  - commit-melding og identitet leses som ren tekst (egen `git log`-lesing med `%x00` mellom commits) og skannes med `checkText`, aldri gjennom diff-tolkeren; diffene leses med TOMT format (`--format=`), så ingenting annet enn diff-tekst står igjen der;
 *  - diffene leses uten tekstkonvertering (`--no-textconv`), uten eksterne programmer og uten rename-deteksjon;
 *  - en commit som er skrevet i en annen tegnkoding enn UTF-8 kan ikke leses som tekst: jobben stopper lukket (`secret_scan_incomplete`) i stedet for å anta at teksten er ren;
 *  - HEAD må stå på jobb-branchen: det er den som skannes og den som committes og pushes.
 *
 * Skanningen kjøres to ganger. Før kodejobbens egen commit leser den arbeidskopien (indeksen og det agenten har committet), så en lekkasje stopper før commiten finnes. Den lesingen er forsvar i dybden og IKKE den autoritative:
 * arbeidskopien er agentens. Etter commiten leser den i et RENT bare-repo utenfor arbeidskopien (`job-clean-repo.ts`), der nøyaktig den commiten er hentet inn: området `baseSha..<commitSha>` leses på SHA, aldri HEAD eller indeksen,
 * uten system- og global konfig og uten attributter, og pushen skjer derfra (kodejobben pusher `<sha>:refs/heads/<branch>`; hva skanningen forutsetter om sandboxen står i runbooken WPSECFIX3, §4). Den ser også det kodejobbens egen
 * commit fikk med seg som skanningen før commit ikke leste (indeksen endret mellom skanning og commit, en ekstra forelder eller en annen forfatter fra en pågående sammenslåing eller cherry-pick).
 * I tillegg leses hvert commit-objekt i området som rå tekst (`scanCommitObjects`): hoder som vanlig utskrift ikke viser (signatur, ekstra hoder, koding) blir tekst vakten sammenligner med.
 *
 * Kjent begrensning (DEFERRED): vakten leser porcelain-tekst fra git av den siste commiten pluss rå commit-objekter som tekst. Strukturell løsning: objektskanning (`rev-list --objects` + `cat-file --batch`) med differanse mot basen.
 */

/** Utfører `git <args>` i sandboxen (med `GIT_LOCAL_HARDENING_ARGS` foran): `localGit` i arbeidskopien, eller `git` i det rene repoet (`job-clean-repo.ts`). */
export type LocalGit = (args: string[]) => ExecResult | Promise<ExecResult>;

/** Et objekt-id (SHA-1 eller SHA-256) slik `git rev-parse` skriver det ut. */
export const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Diff slik vakten leser den: rå tekst også for binærfiler, uten farger, eksterne diff-programmer, tekstkonvertering og rename-deteksjon, og uten kontekstlinjer (kun tilføyde linjer er nye). */
export const PATCH_ARGS = ["--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0"] as const;

/** Per commit: kodingen i commit-hodet (`%e`, tom for UTF-8), et skilletegn, så identitet og melding. `%x00` avslutter hver commit. Meldingen står aldri i samme utskrift som en diff. */
export const COMMIT_TEXT_FORMAT = "--format=%e%x01%an%n%ae%n%cn%n%ce%n%B%x00";
const FIELD_SEPARATOR = "\x01";
const RECORD_SEPARATOR = "\x00";

/** Tak på antall commits i området som leses som rå objekter (én `git`-kjøring hver). Over taket stopper skanningen lukket (`secret_scan_incomplete`) i stedet for å lese bare en del. */
export const MAX_COMMIT_OBJECTS = 100;
/** Tak på samlet tekst (tegn) fra rå commit-objekter. Over taket stopper skanningen lukket. */
export const MAX_COMMIT_OBJECT_CHARS = 8 * 1024 * 1024;

/**
 * Utgangspunktet jobb-branchen måles mot: HEAD før agenten kjører. Et tomt repo (ingen commit ennå) har ingen HEAD - da er utgangspunktet det tomme treet, så alt agenten legger til skannes som nytt.
 * En git-feil (verken «finnes» eller «ingen commit ennå») stopper lukket.
 */
export async function resolveBaseSha(git: LocalGit): Promise<string> {
  const head = await git(["rev-parse", "-q", "--verify", "HEAD"]);
  if (head.code === 0) {
    const sha = head.stdout.trim();
    if (!OBJECT_ID_PATTERN.test(sha)) throw new Error("secret_scan_incomplete");
    return sha;
  }
  if (head.code !== 1) throw new Error("secret_scan_incomplete");
  const emptyTree = await git(["hash-object", "-t", "tree", "/dev/null"]);
  const sha = emptyTree.stdout.trim();
  if (emptyTree.code !== 0 || !OBJECT_ID_PATTERN.test(sha)) throw new Error("secret_scan_incomplete");
  return sha;
}

export interface JobChangeScanInput {
  git: LocalGit;
  guard: JobOutputGuard;
  /** Utgangspunktet fra `resolveBaseSha` (før agenten kjørte). */
  baseSha: string;
  /** Jobb-branchen (`jarvis/<task_id>`): HEAD må stå på den. */
  branch: string;
  /**
   * Satt = skanning av den ENDELIGE commiten (etter kodejobbens egen commit): området `baseSha..<commitSha>` leses på SHA, og HEAD, branch-referansen og indeksen leses ikke. Må være en objekt-id.
   * Utelatt = skanning før commit (indeksen og commits agenten har laget, `baseSha..HEAD`).
   */
  commitSha?: string;
}

/** Utfører `git <args>` og returnerer stdout. Alt annet enn exit 0 uten avkortet utskrift er `secret_scan_incomplete`: aldri stille ren. */
async function readGit(git: LocalGit, args: string[]): Promise<string> {
  const out = await git(args);
  if (out.code !== 0 || (out.stderr ?? "").includes("[output_truncated]")) throw new Error("secret_scan_incomplete");
  return out.stdout;
}

/**
 * Skanner alt som er i ferd med å bli publisert: commits agenten selv har laget (melding, identitet, hver diff - også mot hver forelder for en sammenslåing) og det som ligger staget (blir jobbens egen commit).
 * Med `commitSha`: den ferdige commiten og alt den peker på (`baseSha..<commitSha>`, også de rå commit-objektene), uten HEAD og indeks.
 * Returnerer første lekkasje, `null` når alt er rent. Kaster `job_head_not_on_branch` når HEAD ikke står på jobb-branchen og `secret_scan_incomplete` når noe ikke kan leses helt (git-feil, avkortet utskrift, ukjent tegnkoding).
 */
export async function scanJobChanges(input: JobChangeScanInput): Promise<JobOutputLeak | null> {
  const { git, guard, baseSha, branch, commitSha } = input;

  if (commitSha !== undefined) {
    if (!OBJECT_ID_PATTERN.test(commitSha) || !OBJECT_ID_PATTERN.test(baseSha)) throw new Error("secret_scan_incomplete"); // aldri en revisjon som `HEAD` eller et navn: kun en objekt-id
    return (await scanRange(git, guard, `${baseSha}..${commitSha}`)) ?? (await scanCommitObjects({ git, guard, baseSha, tip: commitSha }));
  }

  const head = await git(["symbolic-ref", "-q", "HEAD"]);
  if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`) throw new Error("job_head_not_on_branch");

  // Ingen commit ennå (tomt repo, agenten har ikke committet): bare det staget finnes, og `git log` har ingenting å lese.
  const born = await git(["rev-parse", "-q", "--verify", "HEAD"]);
  if (born.code !== 0 && born.code !== 1) throw new Error("secret_scan_incomplete");
  if (born.code === 0) {
    const historyLeak = await scanRange(git, guard, `${baseSha}..HEAD`);
    if (historyLeak) return historyLeak;
  }
  return guard.checkPatch(await readGit(git, ["diff", "--cached", ...PATCH_ARGS, baseSha]));
}

/** Commit-melding og identitet per commit i `range` (ren tekst), så diffene (tomt format; hver forelder for en sammenslåing). */
async function scanRange(git: LocalGit, guard: JobOutputGuard, range: string): Promise<JobOutputLeak | null> {
  for (const record of (await readGit(git, ["log", COMMIT_TEXT_FORMAT, range])).split(RECORD_SEPARATOR)) {
    const text = record.startsWith("\n") ? record.slice(1) : record; // `git log --format` avslutter hver commit med et linjeskift
    if (text === "") continue;
    const separator = text.indexOf(FIELD_SEPARATOR); // formatet har alltid skilletegnet; uten det er «kodingen» hele teksten, som ikke er en UTF-8-betegnelse og stopper lukket under
    if (!isUtf8Label(text.slice(0, separator))) throw new Error("secret_scan_incomplete");
    const leak = guard.checkText("commit-message", text.slice(separator + 1));
    if (leak) return leak;
  }
  return guard.checkPatch(await readGit(git, ["log", "-p", "-m", "--format=", ...PATCH_ARGS, range]));
}

export interface CommitObjectScanInput {
  git: LocalGit;
  guard: JobOutputGuard;
  /** Utgangspunktet (objekt-id) fra `resolveBaseSha`. */
  baseSha: string;
  /** Øverste commit (objekt-id) i området `baseSha..tip`. */
  tip: string;
}

/**
 * Leser hvert commit-objekt i `baseSha..tip` som rå tekst (`git cat-file commit <id>`: tree-, forelder-, forfatter- og committer-linjer, alle andre hoder med fortsettelseslinjer, f.eks. signatur, og meldingen) og sammenligner den med vakten
 * (`checkText`, felt `commit-object`). Vanlig utskrift (`git log`) viser ikke slike hoder, så dette dekker innhold i en commit som ingen av de andre lesingene når.
 * Tak på antall commits (`MAX_COMMIT_OBJECTS`) og samlet tekst (`MAX_COMMIT_OBJECT_CHARS`): over taket, et tomt område, git-feil, avkortet utskrift eller noe som ikke er en objekt-id gir `secret_scan_incomplete`. Returnerer første lekkasje, ellers `null`.
 */
export async function scanCommitObjects(input: CommitObjectScanInput): Promise<JobOutputLeak | null> {
  const { git, guard, baseSha, tip } = input;
  if (!OBJECT_ID_PATTERN.test(baseSha) || !OBJECT_ID_PATTERN.test(tip)) throw new Error("secret_scan_incomplete");
  const listed = await readGit(git, ["rev-list", `--max-count=${MAX_COMMIT_OBJECTS + 1}`, `${baseSha}..${tip}`]);
  const ids = listed.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  // Et tomt område er ikke «ren»: skanningen kjøres rett etter at kodejobbens commit er laget, så uten noen commit er det ikke den commiten som ble lest.
  if (ids.length === 0 || ids.length > MAX_COMMIT_OBJECTS || ids.some((id) => !OBJECT_ID_PATTERN.test(id))) throw new Error("secret_scan_incomplete");
  let total = 0;
  for (const id of ids) {
    const text = await readGit(git, ["cat-file", "commit", id]);
    total += text.length;
    if (total > MAX_COMMIT_OBJECT_CHARS) throw new Error("secret_scan_incomplete");
    const leak = guard.checkText("commit-object", text);
    if (leak) return leak;
  }
  return null;
}

/** Tom (git utelater kodingen for UTF-8) eller en UTF-8-betegnelse; alt annet kan git ha omkodet til noe vakten ikke gjenkjenner. */
function isUtf8Label(label: string): boolean {
  return label === "" || /^utf-?8$/i.test(label);
}
