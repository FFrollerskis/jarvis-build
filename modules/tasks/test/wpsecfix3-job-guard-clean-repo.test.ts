import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  HostJobSandboxRunner, ProcessSandboxRunner, createCodingHandler,
  type ArtifactStore, type CodingAgentAdapter, type CodingAgentExec, type ExecResult, type Sandbox, type SandboxRunner
} from "@jarvis/tasks";
import { DockerJobSandboxRunner, type DockerExec, type JobContainerPolicy } from "../src/job-container.ts";
import { JOB_ENV_SCAN_SCRIPT } from "../src/job-env-scan.ts";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { createFakeDocker } from "../../../ops/job-runner/test/support/fake-docker.mjs";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { createHarness, gitSync } from "../../../ops/job-runner/test/support/harness.mjs";
import {
  SLUG, ScriptAgent, SpyRunner, branchExists, claimed, expectPushedExactly, expectStopped, git, identity, jobContext, makeKey, makeOrigin, setup,
  type Call, type SandboxRun
} from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: det autoritative leses og pushes fra et RENT, ferskt bare-repo i sandboxen - ikke fra agentens arbeidskopi. Arbeidskopiens konfig, attributter og referanser skal verken styre hva vakten ser, få kjørt et program
 * under uthentingen eller flytte pushen. Ekte `git` i alle tre kjøremoduser (prosess, container mot fiktiv `docker`, vert med den ekte runner-tjenesten). Nøkler bygges ved kjøring.
 */

const NAME = "ANTHROPIC_API_KEY";
const LEAKED_FILE = /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/;
/** I host-modus redigerer runneren verdien ut av utdata, så treffet kan komme fra eksakt-testen i containeren (feltet er da `changes`). */
const LEAKED_FILE_OR_CHANGES = /^secret_in_job_output file=(?:LEAK\.txt|changes) rule=jobenv:ANTHROPIC_API_KEY$/;
/** Legger jobb-env-nøkkelen i en fil og stager den. */
const LEAK = `printf %s "$${NAME}" > LEAK.txt && git add -f LEAK.txt`;
const POLICY: JobContainerPolicy = { image: `node:22-bookworm-slim@sha256:${"a".repeat(64)}`, network: "jarvis-jobs", egressProxyUrl: "http://job-egress:3128" };
const IDENTITY = { GIT_AUTHOR_NAME: "jarvis-worker", GIT_AUTHOR_EMAIL: "worker@jarvis.invalid", GIT_COMMITTER_NAME: "jarvis-worker", GIT_COMMITTER_EMAIL: "worker@jarvis.invalid" };

const sh = async (exec: CodingAgentExec | SandboxRun, script: string): Promise<void> => {
  const r = await exec("sh", ["-c", script]);
  expect(r.code, `${r.stderr}${r.stdout}`).toBe(0);
};
const tempDir = (label: string): string => mkdtempSync(join(tmpdir(), `jarvis-secfix3cr-${label}-`));

// ---------------------------------------------------------------------------------------------------------------------------------
const fakes: Array<{ dispose: () => void }> = [];
afterEach(() => { for (const fake of fakes.splice(0)) fake.dispose(); });

/** `DockerJobSandboxRunner` mot en fiktiv `docker` der containerens HOME er en egen, skrivbar katalog og ingen global konfig er slått av (slik jobb-containeren virker). */
function containerRunner(): DockerJobSandboxRunner {
  const fake = createFakeDocker();
  fakes.push(fake);
  const home = tempDir("home");
  fake.state.onExec = ({ container, argv, env, cwd }: { container: { env: Record<string, string> }; argv: string[]; env: Record<string, string>; cwd: string }) => {
    const r = spawnSync(argv[0] ?? "", argv.slice(1), {
      cwd, maxBuffer: 64 * 1024 * 1024, env: { ...container.env, ...IDENTITY, PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...env }
    });
    return { status: r.status ?? 1, stdout: r.stdout ?? Buffer.alloc(0), stderr: r.stderr ?? Buffer.alloc(0) };
  };
  const exec: DockerExec = async (_bin, args, options) => {
    const r = await fake.exec(args, { ...(options.env ? { env: options.env } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
    return { status: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), timedOut: r.timedOut };
  };
  return new DockerJobSandboxRunner(POLICY, exec);
}

const LOCAL_MODES: Array<{ mode: string; inner: () => SandboxRunner }> = [
  { mode: "prosess", inner: () => new ProcessSandboxRunner() },
  { mode: "container", inner: containerRunner }
];

const isCleanRead = (args: readonly string[]): boolean => args.some((a) => a.startsWith("--git-dir="));
/**
 * Alle lesinger vakten gjør i ARBEIDSKOPIEN svarer tomt (og eksakt-testen i arbeidskopien sier «ingenting»): det vakten likevel stopper, må komme fra det rene repoet. Kall som er merket med `--git-dir=` (det rene repoet) går urørt.
 */
function blindWorkReads(call: { command: string; args: string[] }): ExecResult | undefined {
  if (call.command === "node" && call.args[1] === JOB_ENV_SCAN_SCRIPT) {
    const config = JSON.parse(call.args[2] ?? "{}") as { git: string[] };
    return isCleanRead(config.git) ? undefined : { code: 0, stdout: "DONE\n", stderr: "" };
  }
  if ((call.command === "git" || call.command === "env") && !isCleanRead(call.args) && call.args.some((a) => a === "log" || a === "diff" || a === "show")) return { code: 0, stdout: "", stderr: "" };
  return undefined;
}

interface Scenario { name: string; script: string }

/** Konfig og filer agenten kan legge i arbeidskopien, som gjør at lesingen i arbeidskopien ikke ser verdien. */
const BLINDING_CONFIG: Scenario[] = [
  {
    name: "arbeidstre pekt utenfor repoet og relative diffs",
    script: `${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M && git config core.worktree ../.. && git config diff.relative true && mkdir -p .git/info && printf '/*\\n!/%s/\\n' "$(basename "$PWD")" > .git/info/exclude`
  },
  {
    name: "diff for sammenslåinger slått av, verdien kun i sammenslåingscommiten",
    script: `B=$(git symbolic-ref --short HEAD) && git checkout -q -b side && echo s > s && git add s && git commit -qm side && git checkout -q "$B" && git merge -q --no-ff --no-commit side && ${LEAK} && git commit -qm merge && git rm -q LEAK.txt && git commit -qm cleanup && git config log.diffMerges off`
  }
];

/** Tilstander i arbeidskopien som endrer hva git ser; med blinde arbeidskopi-lesinger må det rene repoet finne verdien likevel. */
const HIDDEN_STATES: Scenario[] = [
  { name: "vanlig commit", script: `${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M` },
  { name: "erstatningsreferanse", script: `${LEAK} && git commit -qm N && X=$(git rev-parse HEAD) && git rm -q LEAK.txt && git commit -qm M && git replace "$X" "$(git commit-tree "$(git rev-parse "$X~1^{tree}")" -p "$X~1" -m N)"` },
  { name: "erstatningsreferanse slått på med core.useReplaceRefs", script: `${LEAK} && git commit -qm N && X=$(git rev-parse HEAD) && git rm -q LEAK.txt && git commit -qm M && git replace "$X" "$(git commit-tree "$(git rev-parse "$X~1^{tree}")" -p "$X~1" -m N)" && git config core.useReplaceRefs true` },
  { name: "avgrensningsfil", script: `${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M && git rev-parse HEAD > .git/shallow` },
  { name: "grafinfo", script: `${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M && mkdir -p .git/info && printf '%s %s\\n' "$(git rev-parse HEAD)" "$(git rev-parse HEAD~2)" > .git/info/grafts` },
  { name: "attributter og tekstkonvertering", script: `mkdir -p .git/info && printf '* -diff binary diff=skjul\\n' > .git/info/attributes && git config diff.skjul.textconv /bin/true && ${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M` },
  { name: "bare i den rå commiten (signaturhode)", script: `T=$(git rev-parse 'HEAD^{tree}'); P=$(git rev-parse HEAD); c=$(printf 'tree %s\\nparent %s\\nauthor a <a@b.invalid> 1700000000 +0000\\ncommitter a <a@b.invalid> 1700000000 +0000\\ngpgsig -----BEGIN PGP SIGNATURE-----\\n %s\\n -----END PGP SIGNATURE-----\\n\\nsignert\\n' "$T" "$P" "$${NAME}" | git hash-object -w -t commit --stdin); git update-ref HEAD "$c"` }
];

/**
 * Signeringsprogram satt i repoets konfig: kjøres det under en lesing, bytter det ut løse objekter slik at lesingen ser noe annet enn det pushen sender. `marker` skrives hver gang programmet kjøres.
 */
const signingProgram = (marker: string): string => String.raw`set -e
T=1700000000
signed() { tree=$(git rev-parse 'HEAD^{tree}'); p=$(git rev-parse HEAD); who=$(git var GIT_COMMITTER_IDENT | sed 's/ [0-9]* [+-][0-9]*$//'); T=$((T+10)); c=$(printf 'tree %s\nparent %s\nauthor %s %s +0000\ncommitter %s %s +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n x\n -----END PGP SIGNATURE-----\n\n%s\n' "$tree" "$p" "$who" $T "$who" $T "$1" | git hash-object -w -t commit --stdin); git update-ref HEAD "$c"; }
at() { T=$((T+10)); GIT_AUTHOR_DATE="$T +0000" GIT_COMMITTER_DATE="$T +0000" git commit -qm "$1"; }
signed RESTORE
printf %s "$${NAME}" > LEAK.txt; git add -f LEAK.txt; at N
X=$(git hash-object LEAK.txt); git rm -q LEAK.txt; at M
signed SWAP
Y=$(echo harmlos | git hash-object -w --stdin)
P=.git/objects; XP=$P/$(echo $X | cut -c1-2)/$(echo $X | cut -c3-); YP=$P/$(echo $Y | cut -c1-2)/$(echo $Y | cut -c3-)
cp $XP .git/x.orig; cp $YP .git/x.benign
printf '#!/bin/sh\necho ran >> "${marker}"\nm=$(cat)\ncase "$m" in *SWAP*) cp -f "%s" "%s";; *RESTORE*) cp -f "%s" "%s";; esac\nexit 1\n' "$PWD/.git/x.benign" "$PWD/$XP" "$PWD/.git/x.orig" "$PWD/$XP" > .git/v.sh
chmod +x .git/v.sh; chmod u+w $XP
git config log.showSignature true; git config gpg.program "$PWD/.git/v.sh"
`;

describe.each(LOCAL_MODES)("kjøremodus $mode: konfig og tilstand i arbeidskopien blinder ikke vakten", ({ inner }) => {
  const origin = makeOrigin(true);
  const job = (agent: CodingAgentAdapter, key: string) => setup({ agent, origin, credential: { value: key }, inner: inner() });

  it.each(BLINDING_CONFIG)("$name: verdien når aldri origin", async ({ script }) => {
    const key = makeKey();
    const harness = job(new ScriptAgent(async (exec) => { await sh(exec, script); }), key);
    await expectStopped(harness, origin, claimed(), [key], LEAKED_FILE);
  }, 60_000);

  it("signeringsprogram fra repoets konfig kjøres aldri under lesingen, og verdien når aldri origin", async () => {
    const key = makeKey();
    const marker = join(tempDir("sig"), "ran");
    const harness = job(new ScriptAgent(async (exec) => { await sh(exec, signingProgram(marker)); }), key);
    await expectStopped(harness, origin, claimed(), [key], LEAKED_FILE);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it.each(HIDDEN_STATES)("arbeidskopiens lesinger er blinde ($name): det rene repoet finner verdien likevel", async ({ script }) => {
    const key = makeKey();
    const harness = job(new ScriptAgent(async (exec) => { await sh(exec, script); }), key);
    harness.runner.answer = blindWorkReads;
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=(?:LEAK\.txt|commit-object) rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("kontroll: med blinde arbeidskopi-lesinger fullføres en ren jobb, og origin får nøyaktig den skannede commiten", async () => {
    const harness = job(new ScriptAgent(), makeKey());
    harness.runner.answer = blindWorkReads;
    const task = claimed();
    expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
/** Konfig i arbeidskopien som kan flytte en push til et annet repo (`other`). */
const redirects = (other: string): Scenario[] => [
  { name: "remote.origin.pushurl", script: `git config remote.origin.pushurl '${other}'` },
  { name: "url.<annet>.pushInsteadOf", script: `git config "url.${other}.pushInsteadOf" "$(git remote get-url origin)"` },
  { name: "url.<annet>.insteadOf", script: `git config "url.${other}.insteadOf" "$(git remote get-url origin)"` },
  { name: "remote.origin.url", script: `git config remote.origin.url '${other}'` }
];

describe.each(LOCAL_MODES)("kjøremodus $mode: pushen går til den bestemte adressen, uansett hva arbeidskopien sier", ({ inner }) => {
  async function pushedOnlyToOrigin(script: string, other: string): Promise<void> {
    const origin = makeOrigin(true);
    const harness = setup({ agent: new ScriptAgent(async (exec) => { await sh(exec, script); }), origin, credential: { value: makeKey() }, inner: inner() });
    const task = claimed();
    expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(branchExists(other, task.task_id)).toBe(false);
  }

  const other = makeOrigin(false);
  it.each(redirects(other))("$name", async ({ script }) => { await pushedOnlyToOrigin(script, other); }, 60_000);
});

describe("kjøremodus container: global konfig i containerens HOME (skrivbar for agenten) flytter ikke pushen", () => {
  it("url.<annet>.insteadOf i $HOME/.gitconfig", async () => {
    const origin = makeOrigin(true);
    const other = makeOrigin(false);
    const harness = setup({ agent: new ScriptAgent(async (exec) => { await sh(exec, `git config --global "url.${other}.insteadOf" "$(git remote get-url origin)" && test -s "$HOME/.gitconfig"`); }), origin, credential: { value: makeKey() }, inner: containerRunner() });
    const task = claimed();
    expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(branchExists(other, task.task_id)).toBe(false);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
/** Konfig og kroker som får et program kjørt hvis uthentingen, lesingen eller pushen lytter til dem; `marker` skrives hver gang programmet kjøres. */
const programsInConfig = (marker: string, alternate: string): string => String.raw`set -e
printf '#!/bin/sh\necho ran >> "${marker}"\n' > .git/canary.sh; chmod +x .git/canary.sh
C="$PWD/.git/canary.sh"
for k in core.fsmonitor uploadpack.packObjectsHook core.sshCommand core.pager core.alternateRefsCommand core.gitProxy core.editor gpg.program remote.origin.uploadpack remote.origin.receivepack diff.external diff.x.textconv filter.x.clean filter.x.smudge; do git config "$k" "$C"; done
git config commit.gpgsign true; git config log.showSignature true
mkdir -p .git/hooks; for h in pre-commit post-commit pre-push reference-transaction post-index-change fsmonitor-watchman; do cp .git/canary.sh ".git/hooks/$h"; done
git config core.hooksPath "$PWD/.git/hooks"
mkdir -p .git/info .git/objects/info; echo '* filter=x diff=x' > .git/info/attributes; printf '%s\n' '${alternate}/objects' > .git/objects/info/alternates
`;

// ---------------------------------------------------------------------------------------------------------------------------------
/** Arbeidskatalogen til sandboxen, og en krok rett før et kall videresendes (synkront, i arbeidskatalogen). */
function observed(inner: SandboxRunner, before: (command: string, args: string[], workdir: string) => void): SandboxRunner {
  return {
    name: "observed",
    create: async (env, meta) => {
      const sandbox = await inner.create(env, meta);
      return { workdir: sandbox.workdir, exec: (command, args, timeoutMs, extraEnv) => { before(command, args, sandbox.workdir); return sandbox.exec(command, args, timeoutMs, extraEnv); }, dispose: () => sandbox.dispose() };
    }
  };
}
const isFetch = (args: readonly string[]): boolean => args.includes("fetch");

/** Sletter et objekt i arbeidskopien og gjør den til en promisor-kopi der adressen er et program (`marker` skrives hver gang det kjøres). */
const promisorSabotage = (marker: string): string => [
  "set -e",
  "blob=$(git rev-parse HEAD:README.md)",
  "obj=.git/objects/$(echo \"$blob\" | cut -c1-2)/$(echo \"$blob\" | cut -c3-)",
  "test -f \"$obj\"",
  "rm -f \"$obj\"",
  "git config core.repositoryformatversion 1",
  "git config extensions.partialClone evil",
  `printf '#!/bin/sh\\necho ran >> ${marker}\\nexit 1\\n' > .git/evil.sh`,
  "chmod +x .git/evil.sh",
  "git config remote.evil.url \"ext::$PWD/.git/evil.sh\"", // `ext::` deler kommandoen på mellomrom og tolker ikke hermetegn: programmet må være en fil
  "git config remote.evil.promisor true",
  "git config protocol.ext.allow always"
].join("\n");
/** Sandboxens miljø slår på henting av manglende objekter igjen (`GIT_NO_LAZY_FETCH=0`), slik en git uten den innebygde sperren i `upload-pack` oppfører seg: da må uthentingens egne verdier stoppe den. */
const lazyFetchAllowed = (inner: SandboxRunner): SandboxRunner => ({ name: "lazy-fetch-allowed", create: (env, meta) => inner.create({ ...env, GIT_NO_LAZY_FETCH: "0" }, meta) });

describe("kontroll: en uherdet git kjører programmet i promisor-oppsettet", () => {
  it("uten uthentingens verdier kjøres programmet når objektet mangler", () => {
    const work = tempDir("lazy-control");
    const marker = join(tempDir("lazy-control-marker"), "ran");
    const env = { PATH: process.env["PATH"] ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "0", ...IDENTITY };
    const script = ["git init -q .", "echo x > README.md", "git add -A", "git commit -qm base", promisorSabotage(marker), "git init -q --bare ../kopi.git", "git --git-dir=../kopi.git fetch -q \"$PWD\" HEAD:refs/heads/x || true"].join("\n");
    mkdirSync(join(work, "repo"));
    const r = spawnSync("sh", ["-c", script], { cwd: join(work, "repo"), env, encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
  }, 60_000);
});

describe.each(LOCAL_MODES)("kjøremodus $mode: mangler et objekt i arbeidskopien, hentes det aldri over nettet - jobben stopper lukket", ({ inner }) => {
  it("promisor-oppsett med et program som adresse (også når git ellers ville hentet): programmet kjøres ikke, og ingenting pushes", async () => {
    const origin = makeOrigin(true);
    const marker = join(tempDir("lazy"), "ran");
    let sabotaged = false;
    const harness = setup({
      agent: new ScriptAgent(), origin, credential: { value: makeKey() },
      inner: lazyFetchAllowed(observed(inner(), (_command, args, workdir) => {
        if (!isFetch(args) || sabotaged) return;
        sabotaged = true;
        const r = spawnSync("sh", ["-c", promisorSabotage(marker)], { cwd: workdir, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
      }))
    });
    await expectStopped(harness, origin, claimed(), [], /^secret_scan_incomplete$/);
    expect(sabotaged).toBe(true);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);
});

describe.each(LOCAL_MODES)("kjøremodus $mode: uthentingen til det rene repoet, lesingen og pushen kjører ingen programmer fra arbeidskopiens konfig", ({ inner }) => {
  it("kroker, programnøkler, filtre og alternative objektlagre lagt inn rett før uthentingen", async () => {
    const origin = makeOrigin(true);
    const alternate = makeOrigin(false);
    const marker = join(tempDir("canary"), "ran");
    let planted = false;
    const harness = setup({
      agent: new ScriptAgent(), origin, credential: { value: makeKey() },
      inner: observed(inner(), (_command, args, workdir) => {
        if (!isFetch(args) || planted) return;
        planted = true;
        const r = spawnSync("sh", ["-c", programsInConfig(marker, alternate)], { cwd: workdir, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
      })
    });
    const task = claimed();
    expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(planted).toBe(true);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
/** Et bare-repo med `commits` commits på `main`, der bare de `depth` siste er med (grunt repo). */
function shallowOrigin(commits: number, depth: number): string {
  const full = makeOrigin(true);
  const seed = tempDir("seed");
  git(seed, "clone", "--quiet", full, ".");
  for (let i = 2; i <= commits; i += 1) git(seed, "-c", "user.name=seed", "-c", "user.email=seed@test", "commit", "--quiet", "--allow-empty", "-m", `c${i}`);
  git(seed, "push", "--quiet", "origin", "main");
  const shallow = tempDir("shallow-origin");
  git(shallow, "clone", "--quiet", "--bare", "--depth", String(depth), `file://${full}`, ".");
  return shallow;
}

describe.each(LOCAL_MODES)("kjøremodus $mode: lovlige jobber går som før", ({ inner }) => {
  const run = (origin: string, agent: CodingAgentAdapter) => setup({ agent, origin, credential: { value: makeKey() }, inner: inner() });

  it("tomt origin (ingen commit): jobben fullføres", async () => {
    const origin = makeOrigin(false);
    const harness = run(origin, new ScriptAgent());
    const task = claimed();
    expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
  }, 60_000);

  it("agenten slår sammen en sidegren: jobben fullføres med sammenslåingscommiten", async () => {
    const origin = makeOrigin(true);
    const harness = run(origin, new ScriptAgent(async (exec) => { await sh(exec, "B=$(git symbolic-ref --short HEAD) && git checkout -q -b side && echo s > s && git add s && git commit -qm side && git checkout -q \"$B\" && git merge -q --no-ff side -m merge"); }));
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "log", "--format=%s", `main..${commit}`).split("\n")).toEqual(["jarvis: secfix3 git-tilstand", "merge", "side"]);
  }, 60_000);

  it("grunt origin: jobben fullføres, også når agenten slår sammen en gren fra en eldre commit i klonen", async () => {
    const origin = shallowOrigin(5, 3);
    const harness = run(origin, new ScriptAgent(async (exec) => { await sh(exec, "git checkout -q -b old HEAD~1 && echo o > o && git add o && git commit -qm old && git checkout -q - && git merge -q --no-ff old -m merge"); }));
    const task = claimed();
    const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    expect(git(origin, "log", "--format=%s", `main..${commit}`).split("\n")).toEqual(["jarvis: secfix3 git-tilstand", "merge", "old"]);
  }, 60_000);

  it("grunt origin og blinde arbeidskopi-lesinger: verdien under en forfalsket avgrensning stoppes", async () => {
    const origin = shallowOrigin(5, 3);
    const key = makeKey();
    const harness = setup({ agent: new ScriptAgent(async (exec) => { await sh(exec, `${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M && git rev-parse HEAD > .git/shallow`); }), origin, credential: { value: key }, inner: inner() });
    harness.runner.answer = blindWorkReads;
    await expectStopped(harness, origin, claimed(), [key], LEAKED_FILE);
  }, 60_000);

  it("SHA-256-repo: jobben fullføres, og en verdi i historikken stoppes av det rene repoet", async () => {
    const origin = tempDir("sha256-origin");
    git(origin, "init", "--bare", "--quiet", "--object-format=sha256", "--initial-branch=main", ".");
    const seed = tempDir("sha256-seed");
    git(seed, "init", "--quiet", "--object-format=sha256", "--initial-branch=main", ".");
    git(seed, "-c", "user.name=seed", "-c", "user.email=seed@test", "commit", "--quiet", "--allow-empty", "-m", "init");
    git(seed, "push", "--quiet", origin, "main");

    const clean = run(origin, new ScriptAgent());
    const task = claimed();
    const result = await clean.handler(task, jobContext);
    expect(String(result["commit_sha"])).toMatch(/^[0-9a-f]{64}$/);
    expect(git(origin, "rev-parse", `jarvis/${task.task_id}`)).toBe(result["commit_sha"]);

    const key = makeKey();
    const leaky = setup({ agent: new ScriptAgent(async (exec) => { await sh(exec, `${LEAK} && git commit -qm N && git rm -q LEAK.txt && git commit -qm M`); }), origin, credential: { value: key }, inner: inner() });
    leaky.runner.answer = blindWorkReads;
    await expectStopped(leaky, origin, claimed(), [key], LEAKED_FILE);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("credential: pushen fra det rene repoet bruker den samme mekanismen, og nøkkelen går kun til github.com og dette repoet", () => {
  it("push-kallet har credential-hjelperen og env-nøkkelen; hjelperen svarer kun for riktig vert, protokoll og sti", async () => {
    const origin = makeOrigin(true);
    const token = makeKey(20);
    const runner = new SpyRunner(new ProcessSandboxRunner(), origin);
    const answers: Record<string, string> = {};
    runner.answer = (call: Call) => {
      if (call.command !== "git" || !call.args.includes("push")) return undefined;
      const upToPush = call.args.slice(0, call.args.indexOf("push"));
      const ask = (label: string, protocol: string, host: string, path: string): void => {
        const r = spawnSync("git", [...upToPush, "credential", "fill"], { input: `protocol=${protocol}\nhost=${host}\npath=${path}\n\n`, encoding: "utf8", env: { ...call.env, PATH: process.env["PATH"] ?? "" } });
        answers[label] = `${r.stdout}\n${r.stderr}`;
      };
      ask("right", "https", "github.com", `${SLUG}.git`);
      ask("other-host", "https", "github.com.example.invalid", `${SLUG}.git`);
      ask("other-repo", "https", "github.com", "example-org/another-repo.git");
      ask("plain-http", "http", "github.com", `${SLUG}.git`);
      return undefined;
    };
    const handler = createCodingHandler({
      sandbox: runner, agent: new ScriptAgent(), identityFor: () => identity, allowedRepos: [SLUG], gitAuth: { secretProvider: { get: async () => token } },
      artifacts: { save: async () => undefined, list: async () => [] } as unknown as ArtifactStore,
      policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) })
    });
    const task = claimed();
    const result = await handler(task, jobContext);

    const push = runner.push();
    expect(push?.args.some((a) => a.startsWith("--git-dir="))).toBe(true);
    expect(push?.args).toContain(origin); // den kanoniske adressen (her omskrevet til det lokale repoet), ikke navnet «origin»
    expect(push?.args).not.toContain("origin");
    expect(push?.args.filter((a) => a.startsWith("credential."))).toEqual(expect.arrayContaining(["credential.helper=", "credential.useHttpPath=true"]));
    expect(push?.env).toMatchObject({ JARVIS_GIT_CREDENTIAL_TOKEN: token, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
    for (const call of runner.calls) expect(call.args.join("\n")).not.toContain(token);
    expect(git(origin, "rev-parse", `jarvis/${task.task_id}`)).toBe(result["commit_sha"]);

    expect(answers["right"]).toContain(`password=${token}`);
    for (const label of ["other-host", "other-repo", "plain-http"]) expect(answers[label], label).not.toContain(token);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
type HostHarness = Awaited<ReturnType<typeof createHarness>>;
const hosts: HostHarness[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.close())); });

/** Den ekte vert-runneren, med et svar-hook foran `exec` (samme form som `SpyRunner.answer`); `hostGit`, `gitCheckout` og `gitPublish` går uendret videre. */
function hostRunner(inner: HostJobSandboxRunner, answer: (call: { command: string; args: string[] }) => ExecResult | undefined): SandboxRunner {
  return {
    name: inner.name, hostGit: true,
    create: async (env, meta) => {
      const sandbox = await inner.create(env, meta);
      return { ...sandbox, exec: (command: string, args: string[], timeoutMs?: number, extraEnv?: Record<string, string>) => answer({ command, args }) ?? sandbox.exec(command, args, timeoutMs, extraEnv) } as Sandbox;
    }
  };
}

async function hostJob(script: string, answer: (call: { command: string; args: string[] }) => ExecResult | undefined = () => undefined) {
  const h = (await createHarness({ origins: { "owner/repo": { commits: 2 } } })) as HostHarness;
  hosts.push(h);
  const key = makeKey();
  const saved: Array<{ kind: string; content: string }> = [];
  const handler = createCodingHandler({
    sandbox: hostRunner(new HostJobSandboxRunner({ socketPath: h.socketPath, tokenFile: h.tokenFile }), answer),
    agent: new ScriptAgent(async (exec) => { if (script !== "") await sh(exec, script); }),
    artifacts: { save: async (_t: string, _task: string, kind: string, _name: string, content: string) => { saved.push({ kind, content }); }, list: async () => [] } as unknown as ArtifactStore,
    policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) }),
    identityFor: () => identity, allowedRepos: ["owner/repo"], claudeCodeCredential: { secretProvider: { get: async () => key } }
  });
  const task = claimed();
  (task.contract.input.data as { repo_url: string }).repo_url = "https://github.com/owner/repo";
  const origin = h.origins["owner/repo"].dir as string;
  const published = (): boolean => (h.fake.calls as Array<{ args: string[] }>).some((call) => call.args.includes("bundle"));
  return { h, key, handler, task, origin, saved, published };
}

async function expectStoppedOnHost(job: Awaited<ReturnType<typeof hostJob>>): Promise<void> {
  const error = await job.handler(job.task, jobContext).then(() => null, (err: Error) => err);
  expect(error?.message).toMatch(LEAKED_FILE_OR_CHANGES);
  expect(error?.message).not.toContain(job.key);
  expect(job.published()).toBe(false);
  expect(gitSync(job.origin, ["branch", "--list", `jarvis/${job.task.task_id}`])).toBe("");
  for (const artifact of job.saved) expect(artifact.content).not.toContain(job.key);
}

describe("kjøremodus vert: det autoritative leses fra det rene repoet i containeren, og runneren publiserer nøyaktig den skannede commiten", () => {
  it.each(BLINDING_CONFIG)("$name: verdien når aldri origin", async ({ script }) => {
    await expectStoppedOnHost(await hostJob(script));
  }, 90_000);

  it("signeringsprogram fra repoets konfig kjøres aldri under lesingen", async () => {
    const marker = join(tempDir("sig-host"), "ran");
    await expectStoppedOnHost(await hostJob(signingProgram(marker)));
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  it.each(HIDDEN_STATES.filter((s) => s.name === "vanlig commit" || s.name.startsWith("erstatningsreferanse")))("arbeidskopiens lesinger er blinde ($name): det rene repoet finner verdien likevel", async ({ script }) => {
    await expectStoppedOnHost(await hostJob(script, blindWorkReads));
  }, 90_000);

  it("kontroll: en ren jobb publiseres, og den publiserte commiten er den som står i resultatet", async () => {
    const job = await hostJob("");
    const result = await job.handler(job.task, jobContext);
    expect(gitSync(job.origin, ["rev-parse", `jarvis/${job.task.task_id}`])).toBe(result["commit_sha"]);
  }, 90_000);
});
