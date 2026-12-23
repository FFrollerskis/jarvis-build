import { afterEach, describe, expect, it } from "vitest";
import { GIT_LOCAL_HARDENING_ARGS, ProcessSandboxRunner, createJobOutputGuard, type CodingAgentExec, type ExecResult, type Sandbox } from "@jarvis/tasks";
import { COMMIT_TEXT_FORMAT, MAX_COMMIT_OBJECTS, MAX_COMMIT_OBJECT_CHARS, PATCH_ARGS, resolveBaseSha, scanCommitObjects, scanJobChanges } from "../src/job-change-scan.ts";
import { JOB_ENV_SCAN_SCRIPT, scanJobEnvInSandbox } from "../src/job-env-scan.ts";
import { ScriptAgent, claimed, expectPushedExactly, expectStopped, git, isHandlerCommit, jobContext, makeKey, makeOrigin, setup, writeFileViaNode, type Call } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: commiten som pushes er den som er skannet. Ekte `git` mot lokale bare-repoer og ekte `ProcessSandboxRunner` (felles oppsett i `support/secfix3-job-harness.ts`); ingen nettverk og ingen Postgres.
 *
 * Kodejobben lager selv en commit etter at indeksen er skannet. Hver tilstand under er noe som kan gi den commiten innhold skanningen før commit ikke har lest. Forventningen er den samme hver gang: skanningen mot den endelige
 * commiten stopper jobben (`secret_in_job_output ...` når teksten kan leses, `secret_scan_incomplete` når den ikke kan det), ingenting pushes (kontrollert i bare-repoet), og en jobb uten hemmelighet i samme oppsett
 * fullføres og pusher nøyaktig den skannede commiten. Nøkkelen bygges ved kjøring og nevnes aldri i en feiltekst.
 */

const leak = (file: string): RegExp => new RegExp(`^secret_in_job_output file=${file.replace(/\./g, "\\.")} rule=jobenv:ANTHROPIC_API_KEY$`);
const run = async (exec: CodingAgentExec, script: string): Promise<ExecResult> => {
  const result = await exec("sh", ["-c", script]);
  expect(result.code, result.stderr).toBe(0);
  return result;
};

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 a: kodejobbens egen commit er usignert og i UTF-8, uansett hva repoets konfig sier", () => {
  const origin = makeOrigin(true);
  /** Et signeringsprogram som skriver jobb-env-verdien som signatur, og repokonfig som ber om signering med det. */
  const SIGN_PROGRAM = [
    "#!/bin/sh",
    "cat > /dev/null",
    'echo "[GNUPG:] SIG_CREATED D 1 8 00 1700000000 00 FP" >&2',
    'printf -- "-----BEGIN PGP SIGNATURE-----\\n\\n%s\\n-----END PGP SIGNATURE-----\\n" "$ANTHROPIC_API_KEY"',
    ""
  ].join("\n");
  const configureSigning = async (exec: CodingAgentExec): Promise<void> => {
    await writeFileViaNode(exec, ".git/sign.sh", JSON.stringify(SIGN_PROGRAM));
    await run(exec, 'chmod +x .git/sign.sh && git config gpg.program "$PWD/.git/sign.sh" && git config user.signingkey FP && git config commit.gpgsign true');
  };
  const header = (commit: string, name: string): boolean => new RegExp(`^${name}[ \\n]`, "m").test(git(origin, "cat-file", "commit", commit) + "\n");

  it("signeringskonfig i repoet endrer ikke commiten: den pushes usignert og uten nøkkel, og er den som ble skannet", async () => {
    const key = makeKey();
    const harness = setup({ agent: new ScriptAgent(configureSigning), origin, credential: { value: key } });
    let configured = "";
    harness.runner.beforeCommit = async (exec) => { configured = (await exec("git", ["config", "--get", "commit.gpgsign"])).stdout.trim(); };
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(configured).toBe("true"); // repoets konfig ba om signering da commiten ble laget
    const commit = expectPushedExactly(harness, origin, task, result);
    expect(header(commit, "gpgsig")).toBe(false);
    expect(git(origin, "cat-file", "commit", commit)).not.toContain(key);
  }, 60_000);

  it("kodingsnavn i repoets konfig (her en jobb-env-verdi) kommer ikke inn i commit-hodet", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["config", "i18n.commitEncoding", key]); });
    const harness = setup({ agent, origin, credential: { value: key } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    const commit = expectPushedExactly(harness, origin, task, result);
    expect(header(commit, "encoding")).toBe(false);
    expect(git(origin, "cat-file", "commit", commit)).not.toContain(key);
  }, 60_000);

  it("kodejobbens commit-kall: de faste verdiene (inkl. usignert) foran, UTF-8 som commit-koding, så commit", async () => {
    const harness = setup({ origin });
    const task = claimed();
    await harness.handler(task, jobContext);
    const commit = harness.runner.calls.find((call) => isHandlerCommit(call.args));
    expect(commit?.command).toBe("git");
    expect(commit?.args).toEqual([...GIT_LOCAL_HARDENING_ARGS, "-c", "i18n.commitEncoding=UTF-8", "commit", "-m", `jarvis: ${task.contract.goal}`]);
    expect(GIT_LOCAL_HARDENING_ARGS).toContain("commit.gpgsign=false");
  }, 60_000);

  it("en commit agenten selv signerer (med det samme programmet) stoppes: nøkkelen står i commit-objektet, ikke i meldingen", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await configureSigning(exec);
      const signed = await exec("git", ["commit", "--allow-empty", "-S", "-m", "signert"]);
      expect(signed.code, signed.stderr).toBe(0);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], leak("commit-object"));
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 b: det som pushes er skannet også etter at kodejobbens egen commit er laget", () => {
  const origin = makeOrigin(true);
  const states: Array<{ id: string; file: string; script: string }> = [
    { id: "en ny fil legges til", file: "LATE.txt", script: 'printf %s "$ANTHROPIC_API_KEY" > LATE.txt && git add -f LATE.txt' },
    { id: "innholdet i en fil som allerede er staget byttes", file: "CHANGES.md", script: 'printf %s "$ANTHROPIC_API_KEY" > CHANGES.md && git add CHANGES.md' }
  ];
  for (const { id, file, script } of states) {
    it(`${id}: den endelige commiten skannes, jobben stopper og ingenting pushes`, async () => {
      const key = makeKey();
      const harness = setup({ origin, credential: { value: key } });
      harness.runner.beforeCommit = async (exec) => { const r = await exec("sh", ["-c", script]); expect(r.code, r.stderr).toBe(0); };
      await expectStopped(harness, origin, claimed(), [key], leak(file));
    }, 60_000);
  }

  it("kontroll: en sen endring uten hemmelighet fullføres, og nøyaktig den commiten som ble skannet pushes (med den sene filen)", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    harness.runner.beforeCommit = async (exec) => { const r = await exec("sh", ["-c", "printf sen > LATE.txt && git add -f LATE.txt"]); expect(r.code, r.stderr).toBe(0); };
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "ls-tree", "-r", "--name-only", commit)).toContain("LATE.txt");
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 c: hver forelder og forfatteren i den endelige commiten er skannet", () => {
  const origin = makeOrigin(true);
  /** En commit uten branch (barn av HEAD) med `content` i en fil, og en pågående sammenslåing som peker på den; filen fjernes fra indeks og arbeidstre igjen. */
  const pendingMerge = (content: string): string => [
    `printf %s ${content} > EXTRA.txt`, "git add -f EXTRA.txt", 'extra=$(git commit-tree "$(git write-tree)" -p HEAD -m ekstra)',
    "git rm -q --cached EXTRA.txt", "rm -f EXTRA.txt", 'printf "%s\\n" "$extra" > .git/MERGE_HEAD'
  ].join(" && ");
  /** En commit uten branch med `author` som forfatter, og en pågående cherry-pick som peker på den. */
  const pendingPick = (author: string): string => [
    `extra=$(GIT_AUTHOR_NAME=${author} git commit-tree "$(git write-tree)" -p HEAD -m ekstra)`, 'printf "%s\\n" "$extra" > .git/CHERRY_PICK_HEAD'
  ].join(" && ");
  const KEY = '"$ANTHROPIC_API_KEY"';

  it("sammenslåing: forelderen (med nøkkelen i en fil) kommer med i historikken som pushes, så jobben stopper", async () => {
    const key = makeKey();
    const harness = setup({ agent: new ScriptAgent((exec) => run(exec, pendingMerge(KEY)).then(() => undefined)), origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], leak("EXTRA.txt"));
  }, 60_000);

  it("cherry-pick: forfatteren fra den pågående cherry-picken (nøkkelen) blir commitens forfatter, så jobben stopper", async () => {
    const key = makeKey();
    const harness = setup({ agent: new ScriptAgent((exec) => run(exec, pendingPick(KEY)).then(() => undefined)), origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], leak("commit-message"));
  }, 60_000);

  it("kontroll, sammenslåing: en ekstra forelder uten hemmelighet fullføres, og nøyaktig den skannede commiten pushes (med forelderen)", async () => {
    const harness = setup({ agent: new ScriptAgent((exec) => run(exec, pendingMerge("ufarlig")).then(() => undefined)), origin, credential: { value: makeKey() } });
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "rev-list", "--parents", "-n", "1", commit).split(" ")).toHaveLength(2); // commiten og den ene forelderen (den ekstra)
  }, 60_000);

  it("kontroll, cherry-pick: en forfatter uten hemmelighet fullføres, og nøyaktig den skannede commiten pushes", async () => {
    const harness = setup({ agent: new ScriptAgent((exec) => run(exec, pendingPick("ufarlig-forfatter")).then(() => undefined)), origin, credential: { value: makeKey() } });
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "log", "-1", "--format=%an", commit)).toBe("ufarlig-forfatter");
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 d: commit-objektene leses som ren tekst (hoder som ikke vises av vanlig utskrift)", () => {
  const origin = makeOrigin(true);
  /** Agentens egen commit, laget som et rått objekt med et ekstra hode (`value` er et JavaScript-uttrykk), og branchen flyttet til den. */
  const extraHeaderCommit = (value: string): string => [
    "const cp = require('child_process');",
    "const sh = (c, input) => cp.execSync(c, { input, encoding: 'utf8' }).trim();",
    "const head = sh('git rev-parse HEAD'); const tree = sh('git rev-parse HEAD^{tree}');",
    `const body = 'tree ' + tree + '\\nparent ' + head + '\\nauthor a <a@example.invalid> 1700000000 +0000\\ncommitter a <a@example.invalid> 1700000000 +0000\\nx-ekstra ' + ${value} + '\\n\\nmelding\\n';`,
    "sh('git update-ref HEAD ' + sh('git hash-object -t commit -w --stdin --literally', body));"
  ].join("\n");

  it("et ekstra hode i agentens egen commit: nøkkelen i hodet stoppes (felt: commit-object), ingenting pushes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { const r = await exec("node", ["-e", extraHeaderCommit("process.env.ANTHROPIC_API_KEY")]); expect(r.code, r.stderr).toBe(0); });
    await expectStopped(setup({ agent, origin, credential: { value: key } }), origin, claimed(), [key], leak("commit-object"));
  }, 60_000);

  it("kontroll: det samme hodet uten hemmelighet fullføres, og nøyaktig den skannede commiten pushes", async () => {
    const agent = new ScriptAgent(async (exec) => { const r = await exec("node", ["-e", extraHeaderCommit("'ufarlig'")]); expect(r.code, r.stderr).toBe(0); });
    const harness = setup({ agent, origin, credential: { value: makeKey() } });
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "cat-file", "commit", `${commit}^`)).toContain("x-ekstra ufarlig"); // agentens commit med hodet er med i historikken som pushes
  }, 60_000);

  it("rekkefølge og argumenter: skanning før commit mot HEAD, skanning etter commit mot SHA-en som pushes, ingen lesing av HEAD eller indeksen etter commit", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    const commit = expectPushedExactly(harness, origin, task, result);
    const base = git(origin, "rev-parse", "main");
    const hardening = [...GIT_LOCAL_HARDENING_ARGS];
    const local = (call: Call): string[] | null => (call.command === "git" && hardening.every((a, i) => call.args[i] === a) ? call.args.slice(hardening.length) : null);
    const calls = harness.runner.calls;
    const commitAt = calls.findIndex((call) => isHandlerCommit(call.args));
    const pushAt = calls.findIndex((call) => call.args.includes("push"));
    const after = calls.slice(commitAt + 1, pushAt).map(local).filter((args): args is string[] => args !== null);
    expect(after).toEqual([
      ["rev-parse", "HEAD"],
      ["log", COMMIT_TEXT_FORMAT, `${base}..${commit}`],
      ["log", "-p", "-m", "--format=", ...PATCH_ARGS, `${base}..${commit}`],
      ["rev-list", `--max-count=${MAX_COMMIT_OBJECTS + 1}`, `${base}..${commit}`],
      ["cat-file", "commit", commit],
      ["show", "--stat", commit]
    ]);
    const before = calls.slice(0, commitAt).map(local).filter((args): args is string[] => args !== null);
    expect(before).toContainEqual(["log", COMMIT_TEXT_FORMAT, `${base}..HEAD`]);
    expect(before).toContainEqual(["diff", "--cached", ...PATCH_ARGS, base]);
    expect(before.some((args) => args[0] === "cat-file")).toBe(false); // den rå lesingen hører til skanningen av den endelige commiten
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 e: det som skannes er SHA-en som pushes, og en skanning som ikke kan fullføres stopper lukket", () => {
  const origin = makeOrigin(true);

  it("SHA-en kodejobben pushes er ikke HEAD: skanningen leser SHA-en, så innholdet i den (nøkkelen) stoppes selv om HEAD er ren", async () => {
    const key = makeKey();
    let dangling = "";
    const agent = new ScriptAgent(async (exec) => {
      const made = await run(exec, 'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt && git add -f LEAK.txt && git commit-tree "$(git write-tree)" -p HEAD -m dinglende && git rm -q --cached LEAK.txt && rm -f LEAK.txt');
      dangling = made.stdout.trim();
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    harness.runner.answer = (call, earlier) => (call.args.includes("rev-parse") && call.args.includes("HEAD") && earlier.some((c) => isHandlerCommit(c.args)) ? { code: 0, stdout: `${dangling}\n`, stderr: "" } : undefined);
    await expectStopped(harness, origin, claimed(), [key], leak("LEAK.txt"));
    expect(dangling).toMatch(/^[0-9a-f]{40}$/);
  }, 60_000);

  it("SHA-en er utgangspunktet (ingen commit å skanne): jobben stopper lukket, ingenting pushes", async () => {
    const harness = setup({ origin });
    const base = git(origin, "rev-parse", "main");
    harness.runner.answer = (call, earlier) => (call.args.includes("rev-parse") && call.args.includes("HEAD") && earlier.some((c) => isHandlerCommit(c.args)) ? { code: 0, stdout: `${base}\n`, stderr: "" } : undefined);
    await expectStopped(harness, origin, claimed(), [], /^secret_scan_incomplete$/);
  }, 60_000);

  const failing: Array<{ id: string; fails: (args: string[]) => boolean }> = [
    { id: "lesing av meldinger og identitet", fails: (args) => args[0] === "log" && args[1] === COMMIT_TEXT_FORMAT },
    { id: "lesing av endringene", fails: (args) => args[0] === "log" && args.includes("-p") },
    { id: "liste over commits", fails: (args) => args[0] === "rev-list" },
    { id: "lesing av commit-objektet", fails: (args) => args[0] === "cat-file" }
  ];
  for (const { id, fails } of failing) {
    it(`git feiler i skanningen av den endelige commiten (${id}): jobben stopper lukket, ingenting pushes`, async () => {
      const harness = setup({ origin });
      const hardening = [...GIT_LOCAL_HARDENING_ARGS];
      harness.runner.answer = (call, earlier) => {
        const args = call.command === "git" && hardening.every((a, i) => call.args[i] === a) ? call.args.slice(hardening.length) : null;
        return args !== null && earlier.some((c) => isHandlerCommit(c.args)) && fails(args) ? { code: 128, stdout: "", stderr: "fatal: simulert feil" } : undefined;
      };
      await expectStopped(harness, origin, claimed(), [], /^secret_scan_incomplete$/);
    }, 60_000);
  }

  it("utskriften fra den endelige skanningen er avkortet: jobben stopper lukket", async () => {
    const harness = setup({ origin });
    const hardening = [...GIT_LOCAL_HARDENING_ARGS];
    harness.runner.answer = (call, earlier) => (call.command === "git" && call.args[hardening.length] === "cat-file" && earlier.some((c) => isHandlerCommit(c.args)) ? { code: 0, stdout: "tree x\n", stderr: "[output_truncated]" } : undefined);
    await expectStopped(harness, origin, claimed(), [], /^secret_scan_incomplete$/);
  }, 60_000);

  it("eksakt-testen i sandboxen kjøres også mot den endelige commiten: kallet bærer SHA-en", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    const scans = harness.runner.calls.filter((call) => call.command === "node" && call.args[1] === JOB_ENV_SCAN_SCRIPT);
    expect(scans).toHaveLength(2); // før commit og mot den endelige commiten
    const configs = scans.map((call) => JSON.parse(call.args[2] ?? "{}") as { tip?: string });
    expect(configs[0]?.tip).toBeUndefined();
    expect(configs[1]?.tip).toBe(commit);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("endringsoppsummeringen (artefaktet patch/change.txt) beskriver den skannede commiten og redigeres som øvrig jobbutdata", () => {
  const origin = makeOrigin(true);
  const changeArtifact = (harness: ReturnType<typeof setup>): string => harness.saved.find((a) => a.kind === "patch" && a.name === "change.txt")?.content ?? "";

  it("oppsummeringen bygges av den skannede SHA-en som pushes, ikke av HEAD", async () => {
    let side = "";
    const agent = new ScriptAgent(async (exec) => { side = (await run(exec, 'git commit-tree "$(git write-tree)" -p HEAD -m sidecommit-uten-branch')).stdout.trim(); });
    const harness = setup({ agent, origin });
    harness.runner.answer = (call, earlier) => (call.args.includes("rev-parse") && call.args.includes("HEAD") && earlier.some((c) => isHandlerCommit(c.args)) ? { code: 0, stdout: `${side}\n`, stderr: "" } : undefined);
    const task = claimed();
    expect(expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext))).toBe(side);
    expect(changeArtifact(harness)).toContain(`commit ${side}`);
    expect(changeArtifact(harness)).toContain("sidecommit-uten-branch");
    expect(changeArtifact(harness)).not.toContain("jarvis: secfix3 git-tilstand"); // meldingen til commiten på HEAD
  }, 60_000);

  it("oppsummeringen redigeres for jobbens env-verdier før den lagres", async () => {
    const key = makeKey();
    const harness = setup({ origin, credential: { value: key } });
    harness.runner.answer = (call) => (call.args.includes("show") && call.args.includes("--stat") ? { code: 0, stdout: `commit x\n\n    melding med ${key} midt i teksten\n`, stderr: "" } : undefined);
    const task = claimed();
    await harness.handler(task, jobContext);
    expect(changeArtifact(harness)).toBe("commit x\n\n    melding med [REDACTED] midt i teksten\n");
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 f: tak på antall commits (secret_scan_incomplete over taket, aldri en delvis skanning)", () => {
  const origin = makeOrigin(true);
  const manyCommits = (count: number) => new ScriptAgent(async (exec) => {
    await run(exec, `i=0; while [ $i -lt ${count} ]; do git commit -q --allow-empty -m "c$i" || exit 1; i=$((i+1)); done`);
  });

  it(`akkurat ${MAX_COMMIT_OBJECTS} commits i området (agentens og kodejobbens egen) fullføres og pushes`, async () => {
    const harness = setup({ agent: manyCommits(MAX_COMMIT_OBJECTS - 1), origin });
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "rev-list", "--count", `main..${commit}`)).toBe(String(MAX_COMMIT_OBJECTS));
  }, 120_000);

  it(`${MAX_COMMIT_OBJECTS + 1} commits i området: jobben stopper lukket, ingenting pushes`, async () => {
    await expectStopped(setup({ agent: manyCommits(MAX_COMMIT_OBJECTS), origin }), origin, claimed(), [], /^secret_scan_incomplete$/);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 g: skanningen av en endelig commit mot ekte git (differensial mot HEAD og indeksen)", () => {
  const NAME = "ANTHROPIC_API_KEY";
  const sandboxes: Sandbox[] = [];
  afterEach(async () => { await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.dispose())); });

  /** Et repo med en base-commit, jobb-branchen utsjekket og en commit uten branch (`dangling`) som har nøkkelen i en fil. HEAD er ren. */
  async function repo() {
    const key = makeKey();
    const jobEnv = { [NAME]: key };
    const sandbox = await new ProcessSandboxRunner().create(jobEnv);
    sandboxes.push(sandbox);
    const must = async (command: string, args: string[]): Promise<string> => {
      const r = await sandbox.exec(command, args);
      if (r.code !== 0) throw new Error(`${command} ${args.join(" ")} feilet: ${r.stderr}`);
      return r.stdout.trim();
    };
    await must("git", ["init", "--quiet", "--initial-branch=main", "."]);
    await must("sh", ["-c", "printf '# repo\\n' > README.md && git add -A && git commit -q -m seed"]);
    const localGit = (args: string[]) => Promise.resolve(sandbox.exec("git", [...GIT_LOCAL_HARDENING_ARGS, ...args]));
    const baseSha = await resolveBaseSha(localGit);
    await must("git", ["checkout", "-q", "-b", "jarvis/final"]);
    const dangling = await must("sh", ["-c", 'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt && git add -f LEAK.txt && git commit-tree "$(git write-tree)" -p HEAD -m dinglende && git rm -q --cached LEAK.txt && rm -f LEAK.txt']);
    const guard = createJobOutputGuard(jobEnv);
    const exec = (command: string, args: string[], timeoutMs?: number) => sandbox.exec(command, args, timeoutMs);
    const input = { git: localGit, guard, baseSha, branch: "jarvis/final" };
    return { key, jobEnv, sandbox, must, localGit, baseSha, dangling, guard, input, exec };
  }

  it("leser området base..SHA: en commit uten branch med nøkkelen stoppes, mens HEAD (ren) ikke gir treff", async () => {
    const r = await repo();
    expect(await scanJobChanges(r.input)).toBeNull();
    expect(await scanJobEnvInSandbox({ exec: r.exec, jobEnv: r.jobEnv, baseSha: r.baseSha })).toBeNull();
    expect(await scanJobChanges({ ...r.input, commitSha: r.dangling })).toEqual({ file: "LEAK.txt", rule: `jobenv:${NAME}` });
    expect(await scanJobEnvInSandbox({ exec: r.exec, jobEnv: r.jobEnv, baseSha: r.baseSha, commitSha: r.dangling })).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("leser verken indeksen eller HEAD-referansen: en staget nøkkel og en branch som ikke er HEAD påvirker ikke svaret om en ren commit", async () => {
    const r = await repo();
    const clean = await r.must("sh", ["-c", 'git commit-tree "HEAD^{tree}" -p HEAD -m ren']); // en ren commit uten branch: området base..clean har én commit
    await r.must("sh", ["-c", 'printf %s "$ANTHROPIC_API_KEY" > STAGED.txt && git add -f STAGED.txt']);
    expect(await scanJobChanges(r.input)).toEqual({ file: "STAGED.txt", rule: `jobenv:${NAME}` }); // skanning før commit leser indeksen
    expect(await scanJobChanges({ ...r.input, commitSha: clean })).toBeNull();
    expect(await scanJobEnvInSandbox({ exec: r.exec, jobEnv: r.jobEnv, baseSha: r.baseSha, commitSha: clean })).toBeNull();
    await r.must("git", ["checkout", "-q", "--detach"]); // HEAD er ikke lenger på jobb-branchen: den endelige skanningen leser SHA-en, ikke HEAD-referansen
    expect(await scanJobChanges({ ...r.input, commitSha: clean })).toBeNull();
    await expect(scanJobChanges(r.input)).rejects.toThrow(/^job_head_not_on_branch$/);
  }, 60_000);

  it("eksakt-testen og workerens skanning av den endelige commiten er uavhengige av HEAD: også når HEAD er ufødt leses SHA-en", async () => {
    const r = await repo();
    await r.must("git", ["symbolic-ref", "HEAD", "refs/heads/ufodt"]);
    expect(await scanJobEnvInSandbox({ exec: r.exec, jobEnv: r.jobEnv, baseSha: r.baseSha, commitSha: r.dangling })).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
    expect(await scanJobChanges({ ...r.input, commitSha: r.dangling })).toEqual({ file: "LEAK.txt", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("en ugyldig objekt-id som utgangspunkt stopper skanningen av den endelige commiten før første git-kall", async () => {
    const r = await repo();
    const calls: string[][] = [];
    const counted = async (args: string[]): Promise<ExecResult> => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; };
    for (const bad of ["", "HEAD", "--all", `${r.baseSha}0`, r.baseSha.toUpperCase()]) {
      await expect(scanJobChanges({ ...r.input, git: counted, baseSha: bad, commitSha: r.dangling }), JSON.stringify(bad)).rejects.toThrow(/^secret_scan_incomplete$/);
    }
    expect(calls).toEqual([]);
  }, 60_000);

  it("en ugyldig objekt-id (utgangspunkt eller SHA) stopper eksakt-testen før noe kall til sandboxen", async () => {
    const calls: string[] = [];
    const exec = async (command: string): Promise<ExecResult> => { calls.push(command); return { code: 0, stdout: "DONE\n", stderr: "" }; };
    const jobEnv = { [NAME]: makeKey() };
    const sha = "a".repeat(40);
    for (const bad of ["", "HEAD", "--all", `${sha}0`, sha.toUpperCase()]) {
      await expect(scanJobEnvInSandbox({ exec, jobEnv, baseSha: sha, commitSha: bad }), JSON.stringify(bad)).rejects.toThrow(/^secret_scan_incomplete$/);
      await expect(scanJobEnvInSandbox({ exec, jobEnv, baseSha: bad, commitSha: sha }), JSON.stringify(bad)).rejects.toThrow(/^secret_scan_incomplete$/);
      await expect(scanJobEnvInSandbox({ exec, jobEnv, baseSha: bad }), JSON.stringify(bad)).rejects.toThrow(/^secret_scan_incomplete$/);
    }
    expect(calls).toEqual([]);
    expect(await scanJobEnvInSandbox({ exec, jobEnv, baseSha: sha, commitSha: sha })).toBeNull(); // kontroll: gyldige id-er når sandboxen
    expect(calls).toEqual(["node"]);
  });

  it("en SHA som ikke er en objekt-id leses aldri som en revisjon: begge skanninger stopper lukket uten å kjøre noe", async () => {
    const r = await repo();
    const neverGit = async (): Promise<ExecResult> => { throw new Error("ingen git-kall skulle skje"); };
    const neverExec = async (): Promise<ExecResult> => { throw new Error("ingen kall skulle skje"); };
    for (const bad of ["", "HEAD", "--help", "abc", r.baseSha.toUpperCase(), `${r.baseSha}0`, ` ${r.baseSha}`, `${r.baseSha}\n`, `${r.baseSha}..HEAD`]) {
      await expect(scanJobChanges({ ...r.input, git: neverGit, commitSha: bad }), JSON.stringify(bad)).rejects.toThrow(/^secret_scan_incomplete$/);
      await expect(scanJobEnvInSandbox({ exec: neverExec, jobEnv: r.jobEnv, baseSha: r.baseSha, commitSha: bad }), JSON.stringify(bad)).rejects.toThrow(/^secret_scan_incomplete$/);
    }
  }, 60_000);

  it("et tomt område (SHA-en er utgangspunktet) er aldri rent i den endelige skanningen: begge skanninger stopper lukket", async () => {
    const r = await repo();
    await expect(scanJobChanges({ ...r.input, commitSha: r.baseSha })).rejects.toThrow(/^secret_scan_incomplete$/);
    let protocol = "";
    const recording = async (command: string, args: string[], timeoutMs?: number): Promise<ExecResult> => { const result = await r.sandbox.exec(command, args, timeoutMs); protocol = result.stdout; return result; };
    await expect(scanJobEnvInSandbox({ exec: recording, jobEnv: r.jobEnv, baseSha: r.baseSha, commitSha: r.baseSha })).rejects.toThrow(/^secret_scan_incomplete$/);
    expect(protocol).toBe("INCOMPLETE:empty\n");
  }, 60_000);

  it("en SHA som ikke finnes i repoet stopper lukket i begge skanninger", async () => {
    const r = await repo();
    const unknown = "f".repeat(40);
    await expect(scanJobChanges({ ...r.input, commitSha: unknown })).rejects.toThrow(/^secret_scan_incomplete$/);
    await expect(scanJobEnvInSandbox({ exec: r.exec, jobEnv: r.jobEnv, baseSha: r.baseSha, commitSha: unknown })).rejects.toThrow(/^secret_scan_incomplete$/);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 h: objektskanningen (enhetstester mot en fiktiv git)", () => {
  const BASE = "b".repeat(40);
  const TIP = "a".repeat(40);
  const ENV = { NOKKEL: "kkkkkkkkkkkkkkkkkkkk" };
  const guard = createJobOutputGuard(ENV);
  const id = (n: number): string => n.toString(16).padStart(40, "0");
  const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
  const OBJECT = (note = ""): string => `tree ${"1".repeat(40)}\nparent ${BASE}\nauthor a <a@example.invalid> 1700000000 +0000\ncommitter a <a@example.invalid> 1700000000 +0000\n\nmelding ${note}\n`;

  /** En fiktiv git: `rev-list` svarer med `ids`, og `cat-file commit <id>` med `objects(id)`. Husker hvert kall. */
  function fake(ids: string[], objects: (commit: string) => ExecResult | Error = () => ok(OBJECT()), listing: ExecResult = ok(ids.join("\n") + (ids.length > 0 ? "\n" : ""))) {
    const seen: string[][] = [];
    const git = async (args: string[]): Promise<ExecResult> => {
      seen.push(args);
      if (args[0] === "rev-list") return listing;
      const found = objects(args[2] as string);
      if (found instanceof Error) throw found;
      return found;
    };
    return { git, seen };
  }
  const scan = (git: (args: string[]) => Promise<ExecResult>) => scanCommitObjects({ git, guard, baseSha: BASE, tip: TIP });

  it("rent: området listes (med tak), og hvert commit-objekt leses som tekst, i rekkefølge", async () => {
    const f = fake([id(1), id(2)]);
    expect(await scan(f.git)).toBeNull();
    expect(f.seen).toEqual([["rev-list", `--max-count=${MAX_COMMIT_OBJECTS + 1}`, `${BASE}..${TIP}`], ["cat-file", "commit", id(1)], ["cat-file", "commit", id(2)]]);
  });

  it("ingen commits i området er ikke «ren»: commiten er nettopp laget, så en tom liste stopper lukket uten at noe objekt leses", async () => {
    const f = fake([]);
    await expect(scan(f.git)).rejects.toThrow(/^secret_scan_incomplete$/);
    expect(f.seen).toHaveLength(1);
  });

  it("treff: en jobb-env-verdi i et hode navngis med feltet commit-object og regelen, og lesingen stopper ved første treff", async () => {
    const f = fake([id(1), id(2), id(3)], (commit) => ok(commit === id(2) ? `${OBJECT()}x-ekstra ${ENV.NOKKEL}\n` : OBJECT()));
    expect(await scan(f.git)).toEqual({ file: "commit-object", rule: "jobenv:NOKKEL" });
    expect(f.seen.map((args) => args[2])).toEqual([`${BASE}..${TIP}`, id(1), id(2)]); // listen, så objektene til og med det første treffet
  });

  it("treff: mønsterskanneren gjelder også for rå commit-objekter (en nøkkel utenfor jobb-env)", async () => {
    const pattern = ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
    const leakAt = await scan(fake([id(1)], () => ok(`${OBJECT()}x-ekstra ${pattern}\n`)).git);
    expect(leakAt?.file).toBe("commit-object");
    expect(leakAt?.rule).not.toBe("jobenv:NOKKEL");
  });

  it(`tak på antall: ${MAX_COMMIT_OBJECTS} commits leses, ${MAX_COMMIT_OBJECTS + 1} stopper lukket uten at noe objekt er lest`, async () => {
    const within = fake(Array.from({ length: MAX_COMMIT_OBJECTS }, (_, i) => id(i + 1)));
    expect(await scan(within.git)).toBeNull();
    expect(within.seen).toHaveLength(MAX_COMMIT_OBJECTS + 1);
    const over = fake(Array.from({ length: MAX_COMMIT_OBJECTS + 1 }, (_, i) => id(i + 1)));
    await expect(scan(over.git)).rejects.toThrow(/^secret_scan_incomplete$/);
    expect(over.seen.every((args) => args[0] === "rev-list")).toBe(true);
  });

  it("takene er de runbooken oppgir: 100 commits og 8 MiB rå tekst", () => {
    expect(MAX_COMMIT_OBJECTS).toBe(100);
    expect(MAX_COMMIT_OBJECT_CHARS).toBe(8 * 1024 * 1024);
  });

  it("nøyaktig taket på tekst leses og er rent (grensen er inklusiv), alene eller fordelt på to commits", async () => {
    const lines = "x\n".repeat(MAX_COMMIT_OBJECT_CHARS / 2);
    expect(lines).toHaveLength(MAX_COMMIT_OBJECT_CHARS);
    expect(await scan(fake([id(1)], () => ok(lines)).git)).toBeNull();
    const half = "x\n".repeat(MAX_COMMIT_OBJECT_CHARS / 4);
    expect(await scan(fake([id(1), id(2)], () => ok(half)).git)).toBeNull();
  }, 60_000);

  it("tak på størrelse: mer tekst enn taket til sammen stopper lukket, også fordelt på flere commits", async () => {
    const half = "x".repeat(Math.floor(MAX_COMMIT_OBJECT_CHARS / 2) + 1);
    await expect(scan(fake([id(1)], () => ok("x".repeat(MAX_COMMIT_OBJECT_CHARS + 1))).git)).rejects.toThrow(/^secret_scan_incomplete$/);
    await expect(scan(fake([id(1), id(2)], () => ok(half)).git)).rejects.toThrow(/^secret_scan_incomplete$/);
  });

  const failures: Array<{ id: string; git: () => (args: string[]) => Promise<ExecResult> }> = [
    { id: "listen over commits feiler (avslutningskode 128)", git: () => fake([id(1)], undefined, { code: 128, stdout: "", stderr: "fatal" }).git },
    { id: "listen over commits er avkortet", git: () => fake([id(1)], undefined, { code: 0, stdout: `${id(1)}\n`, stderr: "[output_truncated]" }).git },
    { id: "lesing av ett objekt feiler (avslutningskode 128)", git: () => fake([id(1)], () => ({ code: 128, stdout: "", stderr: "fatal" })).git },
    { id: "lesing av ett objekt er avkortet", git: () => fake([id(1)], () => ({ code: 0, stdout: OBJECT(), stderr: "[output_truncated]" })).git },
    { id: "listen inneholder noe som ikke er en objekt-id", git: () => fake(["--help"]).git },
    { id: "listen inneholder en objekt-id med store bokstaver", git: () => fake([id(10).toUpperCase()]).git }
  ];
  for (const { id: label, git } of failures) it(`stopper lukket: ${label}`, async () => { await expect(scan(git())).rejects.toThrow(/^secret_scan_incomplete$/); });

  it("git som kaster (runneren er borte) gir aldri «ren»: feilen går videre og jobben stopper", async () => {
    await expect(scan(fake([id(1)], () => new Error("runner_borte")).git)).rejects.toThrow(/^runner_borte$/);
  });

  it("ugyldig utgangspunkt eller topp (ikke en objekt-id): stopper lukket uten at noe kjøres", async () => {
    const f = fake([]);
    await expect(scanCommitObjects({ git: f.git, guard, baseSha: "HEAD", tip: TIP })).rejects.toThrow(/^secret_scan_incomplete$/);
    await expect(scanCommitObjects({ git: f.git, guard, baseSha: BASE, tip: "--all" })).rejects.toThrow(/^secret_scan_incomplete$/);
    expect(f.seen).toHaveLength(0);
  });
});
