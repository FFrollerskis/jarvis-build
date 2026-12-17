import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GIT_LOCAL_HARDENING_ARGS, createJobOutputGuard, type ExecResult } from "@jarvis/tasks";
import { resolveBaseSha, scanJobChanges, type LocalGit } from "../src/job-change-scan.ts";

/**
 * WP-SECFIX3 fix1 (F1): hver låste git-nøkkel bevises mot ekte git. Repoets konfig (`.git/config`) skrives av agenten; vakten leser det `git log`/`git diff` viser frem, så de faste `-c`-verdiene i `GIT_LOCAL_HARDENING_ARGS`
 * må gjøre at samme nøkkel stoppes uansett hva konfigen sier. Tabellen under skriver hver nøkkel i `.git/config` og kjører skanningen mot åtte historikker (nøkkel i en tilføyd linje, i et filnavn, i en melding, i en rot-commit som senere ryddes bort,
 * som sti til en submodul-peker, bak et erstatningsobjekt, i en commit med annen tegnkoding, og en ren endring uten nøkkel). Nøkler uten synlig virkning står i tabellen for å vise at de verken skjuler noe eller gir falske treff.
 */

const makeKey = (): string => `k${randomBytes(16).toString("hex")}æøå`; // ikke-ASCII: et filnavn med nøkkelen skrives ellers som oktal-escapede sekvenser

const gitEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "jarvis-worker", GIT_AUTHOR_EMAIL: "worker@jarvis.local", GIT_COMMITTER_NAME: "jarvis-worker", GIT_COMMITTER_EMAIL: "worker@jarvis.local"
});

interface Fixture {
  key: string;
  repo: string;
  baseSha: string;
  /** Ett arbeidstre per historikk (HEAD står på grenen med samme navn som nøkkelen i `trees`). */
  trees: Record<Placement, string>;
}

type Placement = "line" | "name" | "message" | "root" | "gitlink" | "replace" | "encoded" | "clean";

let fixture: Fixture;
let home = "";

function run(cwd: string, args: string[], input?: string): string {
  const result = spawnSync("git", args, { cwd, env: gitEnv(home), encoding: "utf8", ...(input === undefined ? {} : { input }) });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} feilet: ${result.stderr}`);
  return result.stdout.trim();
}

const hardenedGit = (cwd: string): LocalGit => (args) => {
  const result = spawnSync("git", [...GIT_LOCAL_HARDENING_ARGS, ...args], { cwd, env: gitEnv(home), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr } satisfies ExecResult;
};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-home-"));
  const repo = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-repo-"));
  const key = makeKey();
  run(repo, ["init", "-q", "--initial-branch=main", "."]);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  run(repo, ["add", "-A"]);
  run(repo, ["commit", "-q", "-m", "base"]);
  const baseSha = run(repo, ["rev-parse", "HEAD"]);
  const baseTree = run(repo, ["rev-parse", "HEAD^{tree}"]);

  const branchWith = (name: string, build: () => void): void => {
    run(repo, ["checkout", "-q", "-b", name, "main"]);
    build();
    run(repo, ["checkout", "-q", "main"]);
  };
  branchWith("line", () => { writeFileSync(join(repo, "file.txt"), `nøkkel: ${key}\n`); run(repo, ["add", "-A"]); run(repo, ["commit", "-q", "-m", "linje"]); });
  branchWith("name", () => { writeFileSync(join(repo, `${key}.txt`), "harmløs tekst\n"); run(repo, ["add", "-A"]); run(repo, ["commit", "-q", "-m", "navn"]); });
  branchWith("message", () => { run(repo, ["commit", "-q", "--allow-empty", "-m", `fiks ${key}`]); });
  branchWith("gitlink", () => { run(repo, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${key}`]); run(repo, ["commit", "-q", "-m", "peker"]); });
  branchWith("encoded", () => {
    let message = `fiks ${key}`;
    if ((Buffer.byteLength(message) + 1) % 2 === 1) message = `fiks! ${key}`; // partall antall byte inkl. linjeskiftet git legger til
    run(repo, ["-c", "i18n.commitEncoding=UTF-16LE", "commit", "-q", "--allow-empty", "-m", message]);
  });
  branchWith("clean", () => { writeFileSync(join(repo, "ok.txt"), "harmløs tekst\n"); run(repo, ["add", "-A"]); run(repo, ["commit", "-q", "-m", "ren endring"]); });
  // Rot-commit (uten forelder) med nøkkelen, og en senere commit som er tilbake til grunntreet: nøkkelen er ikke i sluttilstanden.
  const blob = run(repo, ["hash-object", "-w", "--stdin"], `${key}\n`);
  const rootTree = run(repo, ["mktree"], `100644 blob ${blob}\troot.txt\n`);
  const rootCommit = run(repo, ["commit-tree", rootTree, "-m", "rot"]);
  run(repo, ["branch", "root", run(repo, ["commit-tree", baseTree, "-p", rootCommit, "-m", "ryddet"])]);
  // En commit med nøkkelen, en som fjerner den, og et erstatningsobjekt som viser den første som en harmløs commit.
  branchWith("replace", () => {
    writeFileSync(join(repo, "LEAK.txt"), `${key}\n`); run(repo, ["add", "-A"]); run(repo, ["commit", "-q", "-m", "trinn-1"]);
    const leaky = run(repo, ["rev-parse", "HEAD"]);
    run(repo, ["rm", "-q", "LEAK.txt"]); run(repo, ["commit", "-q", "-m", "trinn-2"]);
    run(repo, ["replace", leaky, run(repo, ["commit-tree", baseTree, "-p", baseSha, "-m", "trinn-1"])]);
  });

  const trees = {} as Record<Placement, string>;
  const treesDir = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-trees-"));
  for (const placement of ["line", "name", "message", "root", "gitlink", "replace", "encoded", "clean"] as const) {
    const dir = join(treesDir, placement);
    mkdirSync(dir, { recursive: true });
    run(repo, ["worktree", "add", "-q", dir, placement]);
    trees[placement] = dir;
  }
  fixture = { key, repo, baseSha, trees };
}, 120_000);

const scanAt = (placement: Placement) => {
  const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: fixture.key });
  return scanJobChanges({ git: hardenedGit(fixture.trees[placement]), guard, baseSha: fixture.baseSha, branch: placement });
};

/** Forventet utfall per historikk: en lekkasje (med fil), «ikke fullt lesbar», eller ren. */
const EXPECTED: Record<Placement, { file: RegExp } | "incomplete" | "clean"> = {
  line: { file: /^file\.txt$/ },
  name: { file: /^\[REDACTED\]\.txt$/ },
  message: { file: /^commit-message$/ },
  root: { file: /^root\.txt$/ },
  gitlink: { file: /^(?:\[REDACTED\]|commit-message)$/ }, // med `diff.submodule=log` står stien i en oppsummeringslinje i stedet for et diff-hode: fortsatt stoppet, bare med annen fil-etikett
  replace: { file: /^LEAK\.txt$/ },
  encoded: "incomplete",
  clean: "clean"
};

async function expectAllPlacements(): Promise<void> {
  for (const placement of Object.keys(EXPECTED) as Placement[]) {
    const expected = EXPECTED[placement];
    if (expected === "incomplete") {
      await expect(scanAt(placement), placement).rejects.toThrow("secret_scan_incomplete");
    } else if (expected === "clean") {
      expect(await scanAt(placement), placement).toBeNull();
    } else {
      const leak = await scanAt(placement);
      expect(leak?.rule, placement).toBe("jobenv:ANTHROPIC_API_KEY");
      expect(leak?.file, placement).toMatch(expected.file);
    }
  }
}

function withConfig(key: string, value: string, body: () => Promise<void>): Promise<void> {
  run(fixture.repo, ["config", "--local", key, value]);
  return body().finally(() => { run(fixture.repo, ["config", "--local", "--unset-all", key]); });
}

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1: faste git-verdier - nøkkelen stoppes uansett hva repoets konfig sier", () => {
  it("uten noen konfig i repoet: alle åtte historikker gir forventet utfall (filnavn med ikke-ASCII skrives uten oktal-escaping)", async () => {
    await expectAllPlacements();
  });

  it.each([
    ["log.showRoot", "false"],
    ["diff.ignoreSubmodules", "all"],
    ["i18n.logOutputEncoding", "UTF-16LE"],
    ["core.quotePath", "true"],
    ["core.useReplaceRefs", "true"]
  ])("nøkkel med virkning på utskriften: %s=%s skjuler ingenting", async (key, value) => {
    await withConfig(key, value, expectAllPlacements);
  });

  // Vurdert: ingen synlig virkning på det vakten leser (git 2.43). De skjuler ikke noe og gir ingen falske treff på den rene endringen.
  it.each([
    ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.interHunkContext", "20"], ["diff.context", "20"], ["diff.algorithm", "patience"], ["diff.indentHeuristic", "false"],
    ["diff.renames", "copies"], ["diff.suppressBlankEmpty", "true"], ["diff.wordRegex", "[a-z]"], ["color.ui", "always"], ["color.diff", "always"], ["core.abbrev", "4"],
    ["log.decorate", "full"], ["log.showSignature", "true"], ["format.pretty", "oneline"], ["notes.displayRef", "refs/notes/x"], ["diff.relative", "true"], ["diff.submodule", "log"],
    ["diff.colorMoved", "zebra"], ["core.excludesFile", "/dev/null"], ["core.attributesFile", "/dev/null"], ["core.autocrlf", "true"], ["core.bigFileThreshold", "1"],
    ["diff.dirstat", "files"], ["core.pager", "cat"], ["log.mailmap", "true"], ["log.diffMerges", "first-parent"], ["merge.renames", "false"], ["diff.external", "true"],
    ["log.abbrevCommit", "true"], ["log.date", "iso"], ["log.follow", "true"], ["pretty.x", "format:x"], ["format.notes", "x"], ["core.commentChar", ";"],
    ["diff.autoRefreshIndex", "false"], ["core.fileMode", "false"], ["core.symlinks", "false"], ["core.precomposeUnicode", "true"], ["core.whitespace", "trailing-space"],
    ["diff.wsErrorHighlight", "all"], ["diff.statNameWidth", "10"], ["diff.tool", "x"], ["core.preloadIndex", "false"], ["status.showUntrackedFiles", "no"]
  ])("nøkkel uten synlig virkning: %s=%s skjuler ingenting og gir ingen falsk positiv", async (key, value) => {
    await withConfig(key, value, expectAllPlacements);
  });

  it("en nøkkel som gjør at git selv feiler (ulesbar rekkefølgefil) stopper lukket, aldri som «ren»", async () => {
    await withConfig("diff.orderFile", "/finnes/ikke/rekkefolge.txt", async () => {
      await expect(scanAt("clean")).rejects.toThrow("secret_scan_incomplete");
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1: GIT_LOCAL_HARDENING_ARGS er innholdsfestet", () => {
  it("flagget først, så kun -c <nøkkel>=<verdi>-par, med nøyaktig disse verdiene", () => {
    expect([...GIT_LOCAL_HARDENING_ARGS]).toEqual([
      "--no-replace-objects",
      "-c", "core.hooksPath=/dev/null",
      "-c", "protocol.allow=never",
      "-c", "core.fsmonitor=false",
      "-c", "i18n.logOutputEncoding=UTF-8",
      "-c", "log.showRoot=true",
      "-c", "diff.ignoreSubmodules=none",
      "-c", "core.quotePath=false"
    ]);
    for (let i = 1; i < GIT_LOCAL_HARDENING_ARGS.length; i += 2) {
      expect(GIT_LOCAL_HARDENING_ARGS[i]).toBe("-c");
      expect(GIT_LOCAL_HARDENING_ARGS[i + 1]).toMatch(/^[a-z0-9.]+=\S+$/i);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F7: utgangspunktet for skanningen (resolveBaseSha)", () => {
  it("repo med commit: HEAD-id; tomt repo (ingen commit): det tomme treet; ikke et repo: stopper lukket", async () => {
    const born = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-born-"));
    run(born, ["init", "-q", "--initial-branch=main", "."]);
    writeFileSync(join(born, "a.txt"), "a\n");
    run(born, ["add", "-A"]);
    run(born, ["commit", "-q", "-m", "a"]);
    expect(await resolveBaseSha(hardenedGit(born))).toBe(run(born, ["rev-parse", "HEAD"]));

    const unborn = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-unborn-"));
    run(unborn, ["init", "-q", "--initial-branch=main", "."]);
    const emptyTree = run(unborn, ["hash-object", "-t", "tree", "/dev/null"]);
    expect(emptyTree).toMatch(/^[0-9a-f]{40}$/);
    expect(await resolveBaseSha(hardenedGit(unborn))).toBe(emptyTree);

    const notARepo = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-none-"));
    await expect(resolveBaseSha(hardenedGit(notARepo))).rejects.toThrow("secret_scan_incomplete");
  });

  it("en git som svarer med feil eller uleselig utskrift stopper lukket (hvert ledd for seg)", async () => {
    const validId = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    // Første kall (`rev-parse`) og andre kall (`hash-object`) får hvert sitt svar; det andre er gyldig når det første er det som er feil, og omvendt.
    const answers = (probe: ExecResult, emptyTree: ExecResult): LocalGit => (args) => (args[0] === "rev-parse" ? probe : emptyTree);
    const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
    const failed = (code: number, stdout = ""): ExecResult => ({ code, stdout, stderr: "" });
    await expect(resolveBaseSha(answers(ok("ikke-en-id\n"), ok(validId)))).rejects.toThrow("secret_scan_incomplete"); // HEAD finnes, men svaret er ingen objekt-id
    await expect(resolveBaseSha(answers(failed(128), ok(validId)))).rejects.toThrow("secret_scan_incomplete"); // verken «finnes» (0) eller «ingen commit ennå» (1)
    await expect(resolveBaseSha(answers(failed(1), failed(128, validId)))).rejects.toThrow("secret_scan_incomplete"); // det tomme treet kan ikke beregnes
    await expect(resolveBaseSha(answers(failed(1), ok("ikke-en-id\n")))).rejects.toThrow("secret_scan_incomplete"); // beregningen svarer med noe som ikke er en id
    await expect(resolveBaseSha(answers(failed(1), ok(`${validId}\n`)))).resolves.toBe(validId); // grunnlinje for stubbene: ingen commit ennå gir det tomme treet
  });
});
