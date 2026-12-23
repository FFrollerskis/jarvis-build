import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessSandboxRunner, type ExecResult, type Sandbox } from "@jarvis/tasks";
import {
  CLEAN_FETCH_CONFIG_ARGS, CLEAN_FETCH_TIMEOUT_MS, CLEAN_UPLOAD_PACK, CREATE_CLEAN_DIR_SCRIPT, MAX_SHALLOW_LINES, READ_SHALLOW_SCRIPT, REMOVE_CLEAN_DIR_SCRIPT,
  cleanRepoEnv, createCleanRepo, readShallowBoundary, type CleanRepoExec, type CleanRepoInput
} from "../src/job-clean-repo.ts";
import { claimed, fixedGitCall, git, jobContext, makeOrigin, setup } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: det rene repoet - hva modulen kjører, hva den avviser, at alt som feiler stopper lukket uten tekst fra sandboxen, og at katalogen aldri blir liggende. Ekte `git` i en prosess-sandbox der det trengs;
 * ellers en sandbox som bare svarer. At uthentingen leser riktig under fiendtlig tilstand i arbeidskopien står i `wpsecfix3-job-guard-clean-repo.test.ts`.
 */

const INCOMPLETE = "secret_scan_incomplete";
const DIR = "/tmp/jarvis-clean-abc123";
const COMMIT = "a".repeat(40);
const BASE = "b".repeat(40);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const OK: ExecResult = { code: 0, stdout: "", stderr: "" };

interface Recorded { command: string; args: string[]; timeoutMs?: number; env?: Record<string, string> }
type Step = "create" | "init" | "fetch" | "remove" | "git";

/** En sandbox som bare svarer: `override` kan gi et annet svar (eller kaste) for ett steg; ellers lykkes alt. */
function fake(override: (step: Step, call: Recorded) => ExecResult | undefined = () => undefined) {
  const calls: Recorded[] = [];
  const stepOf = (command: string, args: string[]): Step => {
    if (command === "node") return args[1] === CREATE_CLEAN_DIR_SCRIPT ? "create" : "remove";
    const git = command === "env" ? args.slice(args.indexOf("git") + 1) : args;
    return git[0] === "init" ? "init" : git.includes("fetch") ? "fetch" : "git";
  };
  const exec: CleanRepoExec = async (command, args, timeoutMs, env) => {
    const call: Recorded = { command, args, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(env === undefined ? {} : { env }) };
    calls.push(call);
    const step = stepOf(command, args);
    return override(step, call) ?? (step === "create" ? { code: 0, stdout: JSON.stringify({ dir: DIR, cwd: "/work" }), stderr: "" } : OK);
  };
  return { calls, exec, steps: () => calls.map((c) => stepOf(c.command, c.args)) };
}

const input = (exec: CleanRepoExec, extra: Partial<CleanRepoInput> = {}): CleanRepoInput => ({ exec, argvEnv: false, commitSha: COMMIT, baseSha: BASE, shallow: "", ...extra });
const failed: Record<string, () => ExecResult> = {
  "avslutningskode 1": () => ({ code: 1, stdout: "", stderr: "fatal: hemmelig-tekst-fra-sandboxen" }),
  "avkortet utskrift": () => ({ code: 0, stdout: "x", stderr: "[output_truncated]" }),
  "runneren kaster": () => { throw new Error("hemmelig-tekst-fra-sandboxen"); }
};

describe("faste verdier for det rene repoet er innholdsfestet", () => {
  it("miljøet: ingen system- og global konfig, ingen attributter utenfra, ingen grafinfo, egen avgrensningsfil", () => {
    expect(cleanRepoEnv(DIR)).toEqual({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: `${DIR}/shallow` });
  });

  it("uthentingen: fsck på det som hentes, kun `file`, ingen kroker, ingen commit-graph og ingen opprydding i bakgrunnen", () => {
    expect([...CLEAN_FETCH_CONFIG_ARGS]).toEqual([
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
    expect(Object.isFrozen(CLEAN_FETCH_CONFIG_ARGS)).toBe(true);
  });

  it("kommandoen som leser arbeidskopien: variablene settes i selve kommandoen (git sender dem ikke videre), og ingen protokoll kan hente manglende objekter", () => {
    expect(CLEAN_UPLOAD_PACK).toBe('env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_GRAFT_FILE=/dev/null GIT_SHALLOW_FILE="$JARVIS_SOURCE_SHALLOW" GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none git --no-replace-objects -c core.useReplaceRefs=false -c core.hooksPath=/dev/null -c core.commitGraph=false -c core.fsmonitor=false upload-pack');
  });
});

describe("klonens avgrensningsfil leses før agenten", () => {
  const reading = (stdout: string, extra: Partial<ExecResult> = {}): CleanRepoExec => async (command, args) => {
    expect([command, args]).toEqual(["node", ["-e", READ_SHALLOW_SCRIPT]]);
    return { code: 0, stdout, stderr: "", ...extra };
  };

  it("full klone (ingen fil): tom streng", async () => {
    expect(await readShallowBoundary(reading(""))).toBe("");
  });

  it("gyldige linjer (også SHA-256, med blanke linjer og CRLF) normaliseres til én id per linje", async () => {
    expect(await readShallowBoundary(reading(`${COMMIT}\r\n\n${"c".repeat(64)}\n`))).toBe(`${COMMIT}\n${"c".repeat(64)}\n`);
  });

  it.each([["HEAD"], ["a".repeat(39)], ["a".repeat(41)], [`${COMMIT} ${BASE}`], ["A".repeat(40)]])("en linje som ikke er en objekt-id (%s) stopper lukket", async (line) => {
    await expect(readShallowBoundary(reading(`${COMMIT}\n${line}\n`))).rejects.toThrow(INCOMPLETE);
  });

  it(`akkurat ${MAX_SHALLOW_LINES} linjer godtas, én til stopper lukket`, async () => {
    const lines = (count: number): string => `${Array.from({ length: count }, () => COMMIT).join("\n")}\n`;
    expect(await readShallowBoundary(reading(lines(MAX_SHALLOW_LINES)))).toBe(lines(MAX_SHALLOW_LINES));
    await expect(readShallowBoundary(reading(lines(MAX_SHALLOW_LINES + 1)))).rejects.toThrow(INCOMPLETE);
  });

  it.each(Object.keys(failed))("%s: stopper lukket, uten tekst fra sandboxen", async (how) => {
    const exec: CleanRepoExec = async () => (failed[how] as () => ExecResult)();
    await expect(readShallowBoundary(exec)).rejects.toSatisfy((error: unknown) => (error as Error).message === INCOMPLETE);
  });

  it("mot ekte git: en grunn klone gir klonens avgrensning, en full klone tom streng", async () => {
    const origin = makeOrigin(true);
    const sandboxes: Sandbox[] = [await new ProcessSandboxRunner().create({}), await new ProcessSandboxRunner().create({})];
    const [full, shallow] = sandboxes as [Sandbox, Sandbox];
    try {
      expect((await full.exec("git", ["clone", "--quiet", origin, "."])).code).toBe(0);
      expect((await shallow.exec("git", ["clone", "--quiet", "--depth", "1", `file://${origin}`, "."])).code).toBe(0);
      expect(await readShallowBoundary((c, a) => full.exec(c, a))).toBe("");
      expect(await readShallowBoundary((c, a) => shallow.exec(c, a))).toBe(`${git(origin, "rev-parse", "main")}\n`);
    } finally {
      await Promise.all(sandboxes.map((sandbox) => sandbox.dispose()));
    }
  });
});

describe("oppsettet av det rene repoet (rekkefølge, miljø og avvisning)", () => {
  it.each([false, true])("argvEnv=%s: katalog, init og uthenting; isolasjonen står i miljøet eller i argv, aldri begge deler", async (argvEnv) => {
    const { calls, exec } = fake();
    const clean = await createCleanRepo(input(exec, { argvEnv }));
    await clean.git(["cat-file", "-t", COMMIT]);
    expect(calls.map((c) => c.command)).toEqual(["node", argvEnv ? "env" : "git", argvEnv ? "env" : "git", argvEnv ? "env" : "git"]);
    const [, init, fetch, read] = calls as [Recorded, Recorded, Recorded, Recorded];
    const environment = (call: Recorded): Record<string, string> => (argvEnv
      ? Object.fromEntries(call.args.slice(0, call.args.indexOf("git")).map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]))
      : call.env ?? {});
    const gitArgs = (call: Recorded): string[] => (argvEnv ? call.args.slice(call.args.indexOf("git") + 1) : call.args);
    for (const call of [init, fetch, read]) expect(call.env === undefined).toBe(argvEnv);
    expect(environment(init)).toEqual(cleanRepoEnv(DIR));
    expect(environment(fetch)).toEqual({ ...cleanRepoEnv(DIR), JARVIS_SOURCE_SHALLOW: `${DIR}/source-shallow` });
    expect(environment(read)).toEqual(cleanRepoEnv(DIR));
    expect(gitArgs(init)).toEqual(["init", "--bare", "--quiet", "--template=", "--object-format=sha1", DIR]);
    expect(gitArgs(fetch)).toEqual([`--git-dir=${DIR}`, ...CLEAN_FETCH_CONFIG_ARGS, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--update-shallow", `--upload-pack=${CLEAN_UPLOAD_PACK}`, "/work", `${COMMIT}:refs/jarvis/tip`, `${BASE}:refs/jarvis/base`]);
    expect(fetch.timeoutMs).toBe(CLEAN_FETCH_TIMEOUT_MS);
    expect(fixedGitCall({ command: "git", args: gitArgs(read) })).toEqual({ clean: true, args: ["cat-file", "-t", COMMIT] });
    expect(clean.gitArgs).toEqual(gitArgs(read).slice(0, -3));
    expect(clean.env).toEqual(cleanRepoEnv(DIR));
  });

  it("basen er det tomme treet (repo uten commit): bare commiten hentes; 64 tegn gir SHA-256-repo", async () => {
    const { calls, exec } = fake();
    await createCleanRepo(input(exec, { commitSha: "c".repeat(64), baseSha: EMPTY_TREE }));
    expect(calls[1]?.args).toContain("--object-format=sha256");
    expect(calls[2]?.args.slice(-2)).toEqual(["/work", `${"c".repeat(64)}:refs/jarvis/tip`]);
  });

  it("avgrensningen sendes som biter på høyst 8000 tegn og settes sammen igjen", async () => {
    const shallow = `${COMMIT}\n`.repeat(500); // 20 500 tegn
    const { calls, exec } = fake();
    await createCleanRepo(input(exec, { shallow }));
    const chunks = calls[0]?.args.slice(2) ?? [];
    expect(chunks.length).toBe(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(8000);
    expect(chunks.join("")).toBe(shallow);
  });

  it.each([["HEAD", BASE], ["main", BASE], [COMMIT, "HEAD"], [COMMIT, "--output=/tmp/x"], ["", BASE], [`${COMMIT}\n`, BASE]])("commit=%j base=%j er ikke objekt-id-er: ingen kall i det hele tatt", async (commitSha, baseSha) => {
    const { calls, exec } = fake();
    await expect(createCleanRepo(input(exec, { commitSha, baseSha }))).rejects.toThrow(INCOMPLETE);
    expect(calls).toEqual([]);
  });

  it.each([
    ["tom", ""], ["ikke JSON", "nei"], ["null", "null"], ["relativ katalog", JSON.stringify({ dir: "jarvis-clean-x", cwd: "/work" })],
    ["ikke en av våre kataloger (skal aldri fjernes)", JSON.stringify({ dir: "/home/bruker", cwd: "/work" })],
    ["linjeskift i katalogen", JSON.stringify({ dir: "/tmp/jarvis-clean-x\n--output=y", cwd: "/work" })],
    ["relativ arbeidskopi", JSON.stringify({ dir: DIR, cwd: "work" })], ["uten arbeidskopi", JSON.stringify({ dir: DIR })]
  ])("katalogsvaret er ugyldig (%s): ingen git-kall og ingen fjerning", async (_name, stdout) => {
    const { steps, exec } = fake((step) => (step === "create" ? { code: 0, stdout, stderr: "" } : undefined));
    await expect(createCleanRepo(input(exec))).rejects.toThrow(INCOMPLETE);
    expect(steps()).toEqual(["create"]);
  });

  describe.each(["create", "init", "fetch"] as const)("feil i steget %s", (at) => {
    it.each(Object.keys(failed))("%s: stopper lukket uten tekst fra sandboxen, og katalogen fjernes når den finnes", async (how) => {
      const { calls, steps, exec } = fake((step) => (step === at ? (failed[how] as () => ExecResult)() : undefined));
      await expect(createCleanRepo(input(exec))).rejects.toSatisfy((error: unknown) => (error as Error).message === INCOMPLETE);
      expect(steps()).toEqual(at === "create" ? ["create"] : at === "init" ? ["create", "init", "remove"] : ["create", "init", "fetch", "remove"]);
      if (at !== "create") expect(calls.at(-1)?.args).toEqual(["-e", REMOVE_CLEAN_DIR_SCRIPT, DIR]);
    });
  });

  it("feil ved fjerningen svelges (sandboxen fjernes uansett), og git-kall der runneren kaster blir secret_scan_incomplete", async () => {
    const { exec } = fake((step) => {
      if (step === "remove" || step === "git") throw new Error("hemmelig-tekst-fra-sandboxen");
      return undefined;
    });
    const clean = await createCleanRepo(input(exec));
    await expect(clean.git(["rev-list", COMMIT])).rejects.toSatisfy((error: unknown) => (error as Error).message === INCOMPLETE);
    await expect(clean.remove()).resolves.toBeUndefined();
  });
});

describe("mot ekte git i en prosess-sandbox", () => {
  const sandboxes: Sandbox[] = [];
  afterEach(async () => { await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.dispose())); });

  /** En sandbox med et repo med to commits, klar til å hentes. */
  async function worked(): Promise<{ sandbox: Sandbox; exec: CleanRepoExec; base: string; commit: string; dirs: string[] }> {
    const sandbox = await new ProcessSandboxRunner().create({});
    sandboxes.push(sandbox);
    const sh = async (script: string): Promise<string> => {
      const r = await sandbox.exec("sh", ["-c", script]);
      expect(r.code, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    await sh("git init -q --initial-branch=main . && echo a > a && git add a && git commit -q -m base");
    const base = await sh("git rev-parse HEAD");
    await sh("echo b > b && git add b && git commit -q -m endring");
    const commit = await sh("git rev-parse HEAD");
    const dirs: string[] = [];
    const exec: CleanRepoExec = async (command, args, timeoutMs, env) => {
      const result = await sandbox.exec(command, args, timeoutMs, env);
      if (args[1] === CREATE_CLEAN_DIR_SCRIPT) dirs.push((JSON.parse(result.stdout) as { dir: string }).dir);
      return result;
    };
    return { sandbox, exec, base, commit, dirs };
  }

  it("katalogen ligger utenfor arbeidskopien, er bare, har nøyaktig commiten og basen, ingen fjernadresser, og fjernes av remove()", async () => {
    const { sandbox, exec, base, commit, dirs } = await worked();
    const clean = await createCleanRepo(input(exec, { commitSha: commit, baseSha: base }));
    expect(clean.dir).toBe(dirs[0]);
    expect(clean.dir.startsWith(sandbox.workdir)).toBe(false);
    expect((await clean.git(["rev-parse", "refs/jarvis/tip", "refs/jarvis/base"])).stdout).toBe(`${commit}\n${base}\n`);
    expect((await clean.git(["rev-parse", "--is-bare-repository"])).stdout.trim()).toBe("true");
    expect((await clean.git(["remote"])).stdout).toBe("");
    expect(existsSync(join(clean.dir, "hooks"))).toBe(false); // ingen mal: ingen kroker
    expect(readFileSync(join(clean.dir, "source-shallow"), "utf8")).toBe("");
    await clean.remove();
    expect(existsSync(clean.dir)).toBe(false);
  });

  it("en grunn arbeidskopi: det rene repoet får samme avgrensning, og commiten står som referanse", async () => {
    const origin = makeOrigin(true);
    const sandbox = await new ProcessSandboxRunner().create({});
    sandboxes.push(sandbox);
    const sh = async (script: string): Promise<string> => {
      const r = await sandbox.exec("sh", ["-c", script]);
      expect(r.code, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    await sh(`git clone --quiet --depth 1 'file://${origin}' . && git checkout -q -b jobb`);
    const base = git(origin, "rev-parse", "main");
    const shallow = await readShallowBoundary((c, a) => sandbox.exec(c, a));
    await sh("echo b > b && git add b && git commit -q -m endring");
    const commit = await sh("git rev-parse HEAD");
    const clean = await createCleanRepo(input((c, a, t, e) => sandbox.exec(c, a, t, e), { commitSha: commit, baseSha: base, shallow }));
    try {
      expect((await clean.git(["rev-parse", "refs/jarvis/tip"])).stdout.trim()).toBe(commit);
      const boundary = readFileSync(join(clean.dir, "shallow"), "utf8").split("\n").filter((line) => line !== "");
      expect([...new Set(boundary)]).toEqual([base]); // git kan skrive samme id to ganger: avgrensningen er en mengde
    } finally {
      await clean.remove();
    }
  });

  it("et commit-objekt git selv regner som ødelagt (ugyldig tidssone) hentes ikke: fsck stopper lukket", async () => {
    const { sandbox, exec, base, dirs } = await worked();
    const made = await sandbox.exec("sh", ["-c", "printf 'tree %s\\nparent %s\\nauthor a <a@example.invalid> 1700000000 +00x0\\ncommitter a <a@example.invalid> 1700000000 +0000\\n\\nm\\n' \"$(git rev-parse HEAD^{tree})\" \"$(git rev-parse HEAD)\" | git hash-object -t commit -w --stdin --literally"]);
    expect(made.code, made.stderr).toBe(0);
    await expect(createCleanRepo(input(exec, { commitSha: made.stdout.trim(), baseSha: base }))).rejects.toThrow(INCOMPLETE);
    expect(existsSync(dirs[0] as string)).toBe(false);
  });

  it("uthentingen av en commit som ikke finnes stopper lukket og etterlater ingen katalog", async () => {
    const { exec, base, dirs } = await worked();
    await expect(createCleanRepo(input(exec, { commitSha: "d".repeat(40), baseSha: base }))).rejects.toThrow(INCOMPLETE);
    expect(dirs).toHaveLength(1);
    expect(existsSync(dirs[0] as string)).toBe(false);
  });
});

describe("kodejobben rydder det rene repoet uansett utfall", () => {
  /** Kjører jobben og svarer katalogene den brukte (fra `--git-dir=`-argumentene), og utfallet. */
  async function run(answer?: (args: string[]) => ExecResult | undefined, agentFile?: string) {
    const origin = makeOrigin(true);
    const harness = setup({
      origin,
      ...(agentFile === undefined ? {} : { agent: { name: "leak", modify: async (exec) => { await exec("sh", ["-c", agentFile]); return "x"; } } })
    });
    if (answer) harness.runner.answer = (call) => answer(call.args);
    const outcome = await harness.handler(claimed(), jobContext).then(() => "ok", (error: unknown) => (error as Error).message);
    const dirs = [...new Set(harness.runner.calls.flatMap((c) => c.args.filter((a) => a.startsWith("--git-dir=")).map((a) => a.slice("--git-dir=".length))))];
    return { outcome, dirs, harness };
  }
  const gone = (dirs: string[]): void => {
    expect(dirs).toHaveLength(1);
    expect(existsSync(dirs[0] as string)).toBe(false);
  };

  it("fullført jobb: katalogen er borte", async () => {
    const { outcome, dirs } = await run();
    expect(outcome).toBe("ok");
    gone(dirs);
  });

  it("pushen feiler: jobben feiler, og katalogen er borte", async () => {
    const { outcome, dirs } = await run((args) => (args.includes("push") ? { code: 1, stdout: "", stderr: "remote: avvist" } : undefined));
    expect(outcome).toMatch(/^push_failed/);
    gone(dirs);
  });

  it("den endelige skanningen stopper jobben (leser ikke lesbart): ingen push, og katalogen er borte", async () => {
    const { outcome, dirs, harness } = await run((args) => (args.some((a) => a.startsWith("--git-dir=")) && args.includes("rev-list") ? { code: 128, stdout: "", stderr: "fatal" } : undefined));
    expect(outcome).toBe(INCOMPLETE);
    expect(harness.runner.push()).toBeUndefined();
    gone(dirs);
  });
});
