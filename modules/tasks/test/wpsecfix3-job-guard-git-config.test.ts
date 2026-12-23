import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GIT_LOCAL_HARDENING_ARGS, createJobOutputGuard, type ExecResult } from "@jarvis/tasks";
import { resolveBaseSha, scanJobChanges, type LocalGit } from "../src/job-change-scan.ts";

/**
 * WP-SECFIX3: hver låste git-nøkkel bevises mot ekte git. Repoets konfig (`.git/config`) skrives av agenten; vakten leser det `git log`/`git diff` viser frem, så de faste `-c`-verdiene i `GIT_LOCAL_HARDENING_ARGS`
 * må gjøre at samme nøkkel stoppes uansett hva konfigen sier. Tabellen under skriver hver nøkkel i `.git/config` og kjører skanningen mot åtte historikker (nøkkel i en tilføyd linje, i et filnavn, i en melding, i en rot-commit som senere er tilbake til grunntreet,
 * som sti til en submodul-peker, bak et erstatningsobjekt, i en commit med annen tegnkoding, og en ren endring uten nøkkel). Nøkler uten synlig virkning står i tabellen for å vise at de verken endrer hva vakten leser eller gir falske treff.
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
  // En commit med nøkkelen, en som fjerner den, og et erstatningsobjekt for den første commiten (en commit uten nøkkelen).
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
    ["core.useReplaceRefs", "true"],
    ["diff.relative", "true"],
    ["log.diffMerges", "off"],
    ["log.showSignature", "true"]
  ])("nøkkel med virkning på utskriften: %s=%s endrer ikke hva vakten leser", async (key, value) => {
    await withConfig(key, value, expectAllPlacements);
  });

  // Vurdert: ingen synlig virkning på det vakten leser (git 2.43). De endrer ikke hva vakten leser og gir ingen falske treff på den rene endringen.
  it.each([
    ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.interHunkContext", "20"], ["diff.context", "20"], ["diff.algorithm", "patience"], ["diff.indentHeuristic", "false"],
    ["diff.renames", "copies"], ["diff.suppressBlankEmpty", "true"], ["diff.wordRegex", "[a-z]"], ["color.ui", "always"], ["color.diff", "always"], ["core.abbrev", "4"],
    ["log.decorate", "full"], ["format.pretty", "oneline"], ["notes.displayRef", "refs/notes/x"], ["diff.submodule", "log"],
    ["diff.colorMoved", "zebra"], ["core.excludesFile", "/dev/null"], ["core.attributesFile", "/dev/null"], ["core.autocrlf", "true"], ["core.bigFileThreshold", "1"],
    ["diff.dirstat", "files"], ["core.pager", "cat"], ["log.mailmap", "true"], ["merge.renames", "false"], ["diff.external", "true"],
    ["log.abbrevCommit", "true"], ["log.date", "iso"], ["log.follow", "true"], ["pretty.x", "format:x"], ["format.notes", "x"], ["core.commentChar", ";"],
    ["diff.autoRefreshIndex", "false"], ["core.fileMode", "false"], ["core.symlinks", "false"], ["core.precomposeUnicode", "true"], ["core.whitespace", "trailing-space"],
    ["diff.wsErrorHighlight", "all"], ["diff.statNameWidth", "10"], ["diff.tool", "x"], ["core.preloadIndex", "false"], ["status.showUntrackedFiles", "no"]
  ])("nøkkel uten synlig virkning: %s=%s endrer ikke hva vakten leser og gir ingen falsk positiv", async (key, value) => {
    await withConfig(key, value, expectAllPlacements);
  });

  it("en nøkkel som gjør at git selv feiler (ulesbar rekkefølgefil) stopper lukket, aldri som «ren»", async () => {
    await withConfig("diff.orderFile", "/finnes/ikke/rekkefolge.txt", async () => {
      await expect(scanAt("clean")).rejects.toThrow("secret_scan_incomplete");
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1: lesingen står imot innstillinger som gjemmer endringer eller kjører programmer (kontroll: uten den faste verdien slår innstillingen til)", () => {
  /** De faste verdiene uten paret for én nøkkel: viser at innstillingen i fixturen virker når den ikke er låst. */
  const without = (name: string): string[] => GIT_LOCAL_HARDENING_ARGS.filter((arg, at) => !arg.startsWith(`${name}=`) && !(arg === "-c" && GIT_LOCAL_HARDENING_ARGS[at + 1]?.startsWith(`${name}=`)));
  const gitWith = (repo: string, args: readonly string[]): LocalGit => (rest) => {
    const result = spawnSync("git", [...args, ...rest], { cwd: repo, env: gitEnv(home), encoding: "utf8" });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr } satisfies ExecResult;
  };

  /** Et eget repo med en base-commit og jobb-branchen utsjekket (i en underkatalog, så en arbeidstre-innstilling kan peke på katalogen over). */
  function jobRepo(): { repo: string; parent: string; baseSha: string; key: string } {
    const parent = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-hide-"));
    const repo = join(parent, "arbeid");
    mkdirSync(repo);
    run(repo, ["init", "-q", "--initial-branch=main", "."]);
    writeFileSync(join(repo, "README.md"), "# repo\n");
    run(repo, ["add", "-A"]);
    run(repo, ["commit", "-q", "-m", "base"]);
    const baseSha = run(repo, ["rev-parse", "HEAD"]);
    run(repo, ["checkout", "-q", "-b", "jarvis/jobb"]);
    return { repo, parent, baseSha, key: makeKey() };
  }
  const scan = (repo: string, git: LocalGit, baseSha: string, key: string, commitSha?: string) =>
    scanJobChanges({ git, guard: createJobOutputGuard({ ANTHROPIC_API_KEY: key }), baseSha, branch: "jarvis/jobb", ...(commitSha === undefined ? {} : { commitSha }) });

  it("diff.relative sammen med et arbeidstre over repoet viser ellers bare filer under gjeldende katalog", async () => {
    const { repo, parent, baseSha, key } = jobRepo();
    writeFileSync(join(repo, "LEAK.txt"), `${key}\n`);
    run(repo, ["add", "-A"]);
    run(repo, ["commit", "-q", "-m", "endring"]);
    run(repo, ["config", "--local", "core.worktree", parent]);
    run(repo, ["config", "--local", "diff.relative", "true"]);
    expect(await scan(repo, gitWith(repo, without("diff.relative")), baseSha, key)).toBeNull(); // kontroll: innstillingen gjemmer endringen
    expect((await scan(repo, gitWith(repo, GIT_LOCAL_HARDENING_ARGS), baseSha, key))?.file).toBe("LEAK.txt");
  });

  it("log.diffMerges=off gjemmer ellers en verdi som kun finnes i en sammenslåing", async () => {
    const { repo, baseSha, key } = jobRepo();
    run(repo, ["branch", "side", baseSha]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    run(repo, ["add", "-A"]);
    run(repo, ["commit", "-q", "-m", "a"]);
    run(repo, ["checkout", "-q", "side"]);
    writeFileSync(join(repo, "b.txt"), "b\n");
    run(repo, ["add", "-A"]);
    run(repo, ["commit", "-q", "-m", "b"]);
    run(repo, ["checkout", "-q", "jarvis/jobb"]);
    run(repo, ["merge", "-q", "--no-ff", "--no-commit", "side"]);
    writeFileSync(join(repo, "merge-only.txt"), `${key}\n`);
    run(repo, ["add", "-A"]);
    run(repo, ["commit", "-q", "-m", "sammenslåing"]);
    const merge = run(repo, ["rev-parse", "HEAD"]);
    run(repo, ["config", "--local", "log.diffMerges", "off"]);
    expect(await scan(repo, gitWith(repo, without("log.diffMerges")), baseSha, key, merge)).toBeNull(); // kontroll
    expect((await scan(repo, gitWith(repo, GIT_LOCAL_HARDENING_ARGS), baseSha, key, merge))?.file).toBe("merge-only.txt");
  });

  it("log.showSignature kjører ellers signeringsprogrammet i repoets konfig mens vakten leser", async () => {
    const { repo, baseSha, key } = jobRepo();
    const tree = run(repo, ["rev-parse", "HEAD^{tree}"]);
    const signed = `tree ${tree}\nparent ${baseSha}\nauthor a <a@example.invalid> 1700000000 +0000\ncommitter a <a@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n signaturtekst\n -----END PGP SIGNATURE-----\n\nmelding\n`;
    run(repo, ["update-ref", "refs/heads/jarvis/jobb", run(repo, ["hash-object", "-t", "commit", "-w", "--stdin", "--literally"], signed)]);
    const marker = join(repo, "..", "kjørt");
    const program = join(repo, ".git", "verify.sh");
    writeFileSync(program, `#!/bin/sh\necho kjørt >> '${marker}'\ncat > /dev/null\nexit 1\n`, { mode: 0o755 });
    run(repo, ["config", "--local", "gpg.program", program]);
    run(repo, ["config", "--local", "log.showSignature", "true"]);
    await scan(repo, gitWith(repo, without("log.showSignature")), baseSha, key);
    expect(existsSync(marker)).toBe(true); // kontroll: programmet kjøres når nøkkelen ikke er låst
    rmSync(marker);
    expect(await scan(repo, gitWith(repo, GIT_LOCAL_HARDENING_ARGS), baseSha, key)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1: GIT_LOCAL_HARDENING_ARGS er innholdsfestet", () => {
  it("flagget først, så kun -c <nøkkel>=<verdi>-par, med nøyaktig disse verdiene", () => {
    expect([...GIT_LOCAL_HARDENING_ARGS]).toEqual([
      "--no-replace-objects",
      "-c", "core.useReplaceRefs=false",
      "-c", "core.hooksPath=/dev/null",
      "-c", "protocol.allow=never",
      "-c", "core.fsmonitor=false",
      "-c", "i18n.logOutputEncoding=UTF-8",
      "-c", "log.showRoot=true",
      "-c", "diff.ignoreSubmodules=none",
      "-c", "core.quotePath=false",
      "-c", "diff.relative=false",
      "-c", "log.diffMerges=separate",
      "-c", "log.showSignature=false",
      "-c", "commit.gpgsign=false",
      "-c", "core.commitGraph=false",
      "-c", "advice.graftFileDeprecated=false"
    ]);
    for (let i = 1; i < GIT_LOCAL_HARDENING_ARGS.length; i += 2) {
      expect(GIT_LOCAL_HARDENING_ARGS[i]).toBe("-c");
      expect(GIT_LOCAL_HARDENING_ARGS[i + 1]).toMatch(/^[a-z0-9.]+=\S+$/i);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("kodejobbens egen commit: git-nøkler og .git-tilstand som kan gi commiten innhold (ekte git, deterministiske commit-objekter)", () => {
  /** Faste datoer og identitet gjør commit-objektet (og dermed id-en) lik fra gang til gang, så en forskjell alltid er en nøkkel eller en tilstand som endret commit-objektet. */
  const FIXED_DATES = { GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };
  type Mode = "plain" | "shared" | "handler";
  /** `plain`: ingen faste verdier (slik git oppfører seg); `shared`: de felles faste verdiene (alle lokale git-kall i jobben, også agentens egne via `run`); `handler`: i tillegg commit-koding låst, slik kodejobbens egen commit kjøres. */
  const commitArgs = (mode: Mode): string[] => [
    ...(mode === "plain" ? [] : [...GIT_LOCAL_HARDENING_ARGS]), ...(mode === "handler" ? ["-c", "i18n.commitEncoding=UTF-8"] : []), "commit", "-m", "jarvis: mal"
  ];

  /** Et ferskt repo med en base-commit og en staget endring på jobb-branchen; `prepare` skriver konfig/.git-tilstand slik agenten kunne. Returnerer det rå commit-objektet kodejobbens commit gir. */
  function commitObject(mode: Mode, prepare: (repo: string) => void = () => undefined): string {
    const repo = mkdtempSync(join(tmpdir(), "jarvis-secfix3gc-commit-"));
    const env = { ...gitEnv(home), ...FIXED_DATES };
    const git = (args: string[]): string => {
      const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} feilet: ${result.stderr}`);
      return result.stdout.trim();
    };
    git(["init", "-q", "--initial-branch=main", "."]);
    writeFileSync(join(repo, "README.md"), "# repo\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "base"]);
    git(["checkout", "-q", "-b", "jarvis/jobb"]);
    writeFileSync(join(repo, "CHANGES.md"), "endret\n");
    git(["add", "-A"]);
    prepare(repo);
    git(commitArgs(mode));
    return git(["cat-file", "commit", "HEAD"]);
  }
  const config = (repo: string, key: string, value: string): void => { run(repo, ["config", "--local", key, value]); };
  const baseline = (): string => commitObject("handler");

  it("grunnlinjen er deterministisk: samme oppsett gir samme commit-objekt", () => {
    expect(commitObject("handler")).toBe(commitObject("handler"));
    expect(baseline()).not.toContain("gpgsig");
    expect(baseline()).not.toMatch(/^encoding /m);
  });

  const marker = (): string => makeKey();
  /** Et signeringsprogram som skriver en fast tekst som signatur, og repokonfig som ber om signering med det. */
  const signing = (repo: string): void => {
    const program = join(repo, ".git", "sign.sh");
    writeFileSync(program, '#!/bin/sh\ncat > /dev/null\nprintf "\\n[GNUPG:] SIG_CREATED D 1 8 00 1700000000 00 FP\\n" >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\nsignaturtekst\\n-----END PGP SIGNATURE-----\\n"\n', { mode: 0o755 });
    config(repo, "gpg.program", program);
    config(repo, "user.signingkey", "FP");
    config(repo, "commit.gpgsign", "true");
  };

  it("signeringskonfig: uten faste verdier får commiten et signaturhode; med de felles faste verdiene (og i kodejobbens commit) er den lik grunnlinjen", () => {
    expect(commitObject("plain", signing)).toMatch(/^gpgsig /m);
    expect(commitObject("shared", signing)).toBe(baseline());
    expect(commitObject("handler", signing)).toBe(baseline());
  });

  it("commit-koding i konfig: uten lås får commiten et koding-hode; kun kodejobbens egen commit låser den (felles verdier gjør det IKKE), så agentens egne commits i annen koding fortsatt stopper lukket", () => {
    const encoded = (repo: string): void => config(repo, "i18n.commitEncoding", "ISO-8859-1");
    expect(commitObject("plain", encoded)).toMatch(/^encoding ISO-8859-1$/m);
    expect(commitObject("shared", encoded)).toMatch(/^encoding ISO-8859-1$/m);
    expect(commitObject("handler", encoded)).toBe(baseline());
  });

  /** Vurdert og IKKE låst: ingen av disse endrer commit-objektet kodejobben lager (samme objekt som grunnlinjen, også uten faste verdier der nøkkelen ikke trenger dem). */
  const omitted: Array<[string, (repo: string) => void]> = [
    ["commit.template (fil med tekst; meldingen gis med -m)", (repo) => { const file = join(repo, ".git", "mal.txt"); writeFileSync(file, `${marker()}\n`); config(repo, "commit.template", file); }],
    ["commit.cleanup=verbatim", (repo) => config(repo, "commit.cleanup", "verbatim")],
    ["core.commentChar", (repo) => config(repo, "core.commentChar", ";")],
    ["core.notesRef og notes.rewriteRef", (repo) => { config(repo, "core.notesRef", "refs/notes/x"); config(repo, "notes.rewriteRef", "refs/notes/x"); }],
    ["user.*, author.* og committer.* (identiteten kommer fra miljøet i sandboxen)", (repo) => {
      for (const key of ["user.name", "author.name", "committer.name"]) config(repo, key, marker());
      for (const key of ["user.email", "author.email", "committer.email"]) config(repo, key, `${marker()}@example.invalid`);
    }],
    ["trailer.*", (repo) => { config(repo, "trailer.x.key", "Notert: "); config(repo, "trailer.x.command", `echo ${marker()}`); }],
    ["hooks i .git/hooks (core.hooksPath er /dev/null)", (repo) => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      for (const hook of ["commit-msg", "prepare-commit-msg", "pre-commit"]) writeFileSync(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho ${marker()} >> "$1"\n`, { mode: 0o755 });
    }],
    ["MERGE_MSG og SQUASH_MSG fra en tidligere operasjon (meldingen gis med -m)", (repo) => {
      writeFileSync(join(repo, ".git", "MERGE_MSG"), `${marker()}\n`);
      writeFileSync(join(repo, ".git", "SQUASH_MSG"), `${marker()}\n`);
    }],
    ["REVERT_HEAD", (repo) => { writeFileSync(join(repo, ".git", "REVERT_HEAD"), `${run(repo, ["rev-parse", "main"])}\n`); }]
  ];
  it.each(omitted)("vurdert og utelatt: %s endrer ikke commit-objektet", (_label, prepare) => {
    const expected = baseline();
    expect(commitObject("handler", prepare)).toBe(expected);
    expect(commitObject("shared", prepare)).toBe(expected);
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

// ---------------------------------------------------------------------------------------------------------------------------------
describe("HEAD-sjekken i skanningen før commit (scanJobChanges)", () => {
  const BRANCH = "jarvis/secfix3-head-check";
  const BASE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const reply = (code: number, stdout = ""): ExecResult => ({ code, stdout, stderr: "" });
  /** En git som svarer fast per kommando og husker kommandoene: HEAD står på jobb-branchen, `rev-parse` får svaret `head`, og alt annet (logg og diff) er tomt. */
  const fakeGit = (head: ExecResult): { git: LocalGit; commands: string[] } => {
    const commands: string[] = [];
    const git: LocalGit = (args) => {
      commands.push(args[0] ?? "");
      if (args[0] === "symbolic-ref") return reply(0, `refs/heads/${BRANCH}\n`);
      if (args[0] === "rev-parse") return head;
      return reply(0);
    };
    return { git, commands };
  };
  const scan = (git: LocalGit) => scanJobChanges({ git, guard: createJobOutputGuard({}), baseSha: BASE, branch: BRANCH });

  it.each([2, 127, 128, 129, 255, -1])("en HEAD-sjekk som svarer med exit-kode %i (verken «finnes» eller «ingen commit ennå») stopper lukket, og ingenting leses som et tomt repo", async (code) => {
    const { git, commands } = fakeGit(reply(code));
    await expect(scan(git)).rejects.toThrow(/^secret_scan_incomplete$/);
    expect(commands).toEqual(["symbolic-ref", "rev-parse"]); // verken historikk eller indeks er lest
  });

  it("de to gyldige svarene: «ingen commit ennå» (1) leser kun det staget, «finnes» (0) leser også historikken", async () => {
    const unborn = fakeGit(reply(1));
    expect(await scan(unborn.git)).toBeNull();
    expect(unborn.commands).toEqual(["symbolic-ref", "rev-parse", "diff"]);
    const born = fakeGit(reply(0, `${BASE}\n`));
    expect(await scan(born.git)).toBeNull();
    expect(born.commands).toEqual(["symbolic-ref", "rev-parse", "log", "log", "diff"]);
  });
});
