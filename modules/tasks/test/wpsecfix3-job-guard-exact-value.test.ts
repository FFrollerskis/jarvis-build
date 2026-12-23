import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GIT_LOCAL_HARDENING_ARGS, ProcessSandboxRunner, createJobOutputGuard, type ExecResult, type JobOutputLeak, type Sandbox, type SandboxRunner } from "@jarvis/tasks";
import { MIN_JOB_ENV_SECRET_LENGTH } from "../src/job-output-guard.ts";
import { COMMIT_TEXT_FORMAT, OBJECT_ID_PATTERN, PATCH_ARGS, resolveBaseSha, scanJobChanges } from "../src/job-change-scan.ts";
import { JOB_ENV_SCAN_SCRIPT, JOB_ENV_SCAN_TIMEOUT_MS, jobEnvScanNames, scanJobEnvInSandbox } from "../src/job-env-scan.ts";
import { cleanRepoEnv } from "../src/job-clean-repo.ts";
import { credentialFreeEnvs } from "./support/job-call-env.ts";
import { ScriptAgent, claimed, expectPushedExactly, expectStopped, git, jobContext, makeKey, makeOrigin, setup, type Call } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: jobbens eksakte env-verdi testes DER VERDIEN LIGGER (i sandboxen), og kun navnet kommer tilbake. Bakgrunn: i host-modus redigerer runneren hver env-verdi ut av all utdata før workeren ser den, så
 * vakten hos workeren leser `[REDACTED]` i stedet for teksten som pushes. Ekte `git` og ekte `ProcessSandboxRunner`; ingen nettverk og ingen Postgres. Nøkler bygges ved kjøring og nevnes aldri i en feiltekst.
 *
 * Oppbygning: (a) differensialtest mot vakten hos workeren (`scanJobChanges`) for hver tilstand i repoet, (b) verdiregelen (hele, trimmet, per linje, minst 9 tegn), (c) en runner som redigerer utdata slik host-runneren gjør,
 * (d) hele kodejobben gjennom en slik runner, (e) den lukkede protokollen mot sandboxen, (f) selve skriptet.
 */

const NAME = "ANTHROPIC_API_KEY";
const BRANCH = "jarvis/secfix3-exact";
const BASE = "0123456789abcdef0123456789abcdef01234567";
const WRITE_SCRIPT = "const fs = require('fs'); const path = require('path'); fs.mkdirSync(path.dirname(process.argv[1]), { recursive: true }); fs.writeFileSync(process.argv[1], process.argv[2]);";
const WRITE_BINARY_SCRIPT = "const fs = require('fs'); fs.writeFileSync(process.argv[1], Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(process.argv[2])]));";
/** `node -e <skript> <kodingsnavn> <melding>`: et rått commit-objekt som barn av HEAD med `encoding <kodingsnavn>` i hodet (git utelater selv hodet for UTF-8), og jobb-branchen flyttet til det. */
const LABELLED_COMMIT_SCRIPT = [
  "const cp = require('child_process');",
  "const sh = (c, input) => cp.execSync(c, { input, encoding: 'utf8' }).trim();",
  "const head = sh('git rev-parse HEAD'); const tree = sh('git rev-parse HEAD^{tree}');",
  "const body = 'tree ' + tree + '\\nparent ' + head + '\\nauthor a <a@example.invalid> 1700000000 +0000\\ncommitter a <a@example.invalid> 1700000000 +0000\\nencoding ' + process.argv[1] + '\\n\\n' + process.argv[2] + '\\n';",
  "sh('git update-ref HEAD ' + sh('git hash-object -t commit -w --stdin --literally', body));"
].join("\n");

/**
 * Emulerer vertsrunnerens filter (`SecretRegistry.redact`): hele env-verdier på minst 8 tegn erstattes med `[REDACTED]` i stdout og stderr FØR workeren ser dem, lengste først. Husker hver kommando og hvert ekstra env.
 * `passEnv: false` = sandboxen får ingen jobb-env (en runner som ikke gir env videre).
 */
class RedactingRunner implements SandboxRunner {
  readonly name = "secfix3-redacting";
  readonly argvs: string[][] = [];
  readonly extraEnvs: Array<Record<string, string> | undefined> = [];
  constructor(private readonly options: { passEnv?: boolean } = {}) {}
  async create(jobEnv: Record<string, string> = {}): Promise<Sandbox> {
    const inner = await new ProcessSandboxRunner().create(this.options.passEnv === false ? {} : jobEnv);
    const secrets = Object.values(jobEnv).filter((value) => value.length >= 8).sort((a, b) => b.length - a.length);
    const redact = (text: string): string => secrets.reduce((out, secret) => (out.includes(secret) ? out.split(secret).join("[REDACTED]") : out), text);
    return {
      workdir: inner.workdir,
      exec: async (command: string, args: string[], timeoutMs?: number, extraEnv?: Record<string, string>): Promise<ExecResult> => {
        this.argvs.push([command, ...args]);
        this.extraEnvs.push(extraEnv);
        const result = await inner.exec(command, args, timeoutMs, extraEnv);
        return { code: result.code, stdout: redact(result.stdout), stderr: redact(result.stderr ?? "") };
      },
      dispose: () => inner.dispose()
    };
  }
}

interface Verdicts { worker: JobOutputLeak | null; sandboxed: JobOutputLeak | null }
interface LabOptions { runner?: SandboxRunner; seed?: Record<string, string>; born?: boolean }

/** En sandbox med ekte git: samme `localGit` som kodejobben, og begge skanningene mot samme tilstand. */
class Lab {
  readonly guard;
  baseSha = "";
  private constructor(readonly sandbox: Sandbox, readonly jobEnv: Record<string, string>) { this.guard = createJobOutputGuard(jobEnv); }

  static async create(jobEnv: Record<string, string>, options: LabOptions = {}): Promise<Lab> {
    const lab = new Lab(await (options.runner ?? new ProcessSandboxRunner()).create(jobEnv), jobEnv);
    labs.push(lab);
    await lab.must("git", ["init", "--quiet", "--initial-branch=main", "."]);
    if (options.born !== false) {
      for (const [file, content] of Object.entries(options.seed ?? { "README.md": "# repo\n" })) await lab.write(file, content);
      await lab.commit("seed");
    }
    lab.baseSha = await resolveBaseSha(lab.localGit);
    await lab.must("git", [...GIT_LOCAL_HARDENING_ARGS, "checkout", "-b", BRANCH]);
    return lab;
  }

  readonly localGit = (args: string[]): Promise<ExecResult> => Promise.resolve(this.sandbox.exec("git", [...GIT_LOCAL_HARDENING_ARGS, ...args]));

  async must(command: string, args: string[], extraEnv?: Record<string, string>): Promise<ExecResult> {
    const result = await this.sandbox.exec(command, args, undefined, extraEnv);
    if (result.code !== 0) throw new Error(`${command} ${args.slice(0, 4).join(" ")} feilet: ${result.stderr}`);
    return result;
  }
  git(...args: string[]): Promise<ExecResult> { return this.must("git", [...GIT_LOCAL_HARDENING_ARGS, ...args]); }
  async write(file: string, content: string): Promise<void> { await this.must("node", ["-e", WRITE_SCRIPT, file, content]); }
  async writeBinary(file: string, content: string): Promise<void> { await this.must("node", ["-e", WRITE_BINARY_SCRIPT, file, content]); }
  async stage(): Promise<void> { await this.git("add", "-A"); }
  /** Én commit med alt som ligger i arbeidstreet; `identity` overstyrer forfatter/innsender (env har forrang over repoets konfig). */
  async commit(message: string, identity?: Record<string, string>): Promise<void> {
    await this.git("add", "-A");
    await this.must("git", [...GIT_LOCAL_HARDENING_ARGS, "commit", "--quiet", "--allow-empty", "-m", message], identity);
  }

  scanWorker(): Promise<JobOutputLeak | null> { return scanJobChanges({ git: this.localGit, guard: this.guard, baseSha: this.baseSha, branch: BRANCH }); }
  scanSandboxed(env: Readonly<Record<string, string>> = this.jobEnv): Promise<JobOutputLeak | null> {
    return scanJobEnvInSandbox({ exec: (command, args, timeoutMs) => this.sandbox.exec(command, args, timeoutMs), jobEnv: env, baseSha: this.baseSha });
  }
  async verdicts(): Promise<Verdicts> { return { worker: await this.scanWorker(), sandboxed: await this.scanSandboxed() }; }
}

const labs: Lab[] = [];
const shims: string[] = [];
afterEach(async () => {
  await Promise.all(labs.splice(0).map((lab) => lab.sandbox.dispose()));
  await Promise.all(shims.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

/** En mappe med en `git` som feiler (avslutningskode 128) når alle argumentene (sammenføyd med mellomrom) passer til skall-mønsteret, og ellers kjører den ekte; legges først i PATH for ett kall. */
function failingGit(pattern: string): string {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-secfix3f6-shim-"));
  shims.push(dir);
  writeFileSync(join(dir, "git"), `#!/bin/sh\ncase "$*" in\n  ${pattern}) echo "fatal: simulert feil" >&2; exit 128 ;;\nesac\nexec "${REAL_GIT}" "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  return dir;
}

type Expected = { name: string; scope: "message" | "patch" } | null;

/** Begge skanningene gir samme svar: ingen treff, eller samme regel (`jobenv:<NAVN>`) med samme omfang (commit-melding eller endringer). */
function expectParity(verdicts: Verdicts, expected: Expected): void {
  if (expected === null) {
    expect(verdicts.worker).toBeNull();
    expect(verdicts.sandboxed).toBeNull();
    return;
  }
  const message = expected.scope === "message";
  expect(verdicts.worker?.rule).toBe(`jobenv:${expected.name}`);
  expect(verdicts.sandboxed?.rule).toBe(`jobenv:${expected.name}`);
  expect(verdicts.worker?.file === "commit-message").toBe(message);
  expect(verdicts.sandboxed?.file).toBe(message ? "commit-message" : "changes");
}
const hit = (scope: "message" | "patch", name = NAME): Expected => ({ name, scope });

/** Konfigen skriptet får (samme felt som `scanJobEnvInSandbox` sender), for tester som kjører skriptet direkte. */
const scriptConfig = (base: string, names: string[]): string => JSON.stringify({ min: MIN_JOB_ENV_SECRET_LENGTH, git: [...GIT_LOCAL_HARDENING_ARGS], env: { GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: "/dev/null" }, fmt: COMMIT_TEXT_FORMAT, patch: [...PATCH_ARGS], base, names });

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 a: eksakt-testen i sandboxen gir samme svar som vakten for hver tilstand i repoet (ekte git)", () => {
  it("tilføyd linje i en ny fil (staget)", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("tilføyd linje i en fil som finnes i basen", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { seed: { "notater.md": "# notater\n" } });
    await lab.write("notater.md", `# notater\n${key}\n`);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("verdien står i indeksen (staget) men er overskrevet i arbeidstreet: det som committes er indeksen", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.stage();
    await lab.write("LEAK.txt", "harmløs\n");
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("filnavnet inneholder verdien", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write(`${key}.txt`, "x\n");
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("commit-meldingen inneholder verdien", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.commit(`fiks ${key}`);
    expectParity(await lab.verdicts(), hit("message"));
  }, 60_000);

  it("melding med diff-lignende linjer leses som ren tekst", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.commit(["fiks", "diff --git a/x b/x", "@@ -1 +1 @@", `-${key}`].join("\n"));
    expectParity(await lab.verdicts(), hit("message"));
  }, 60_000);

  it("forfatter og innsender (navn og e-post) leses som en del av commit-teksten", async () => {
    for (const field of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
      const key = makeKey();
      const lab = await Lab.create({ [NAME]: key });
      await lab.commit("fiks", { [field]: key });
      expectParity(await lab.verdicts(), hit("message"));
    }
  }, 120_000);

  it("linjen er tilføyd i én commit og fjernet i neste: nettoendringen er ren, men historikken pushes", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.commit("legg til");
    await lab.git("rm", "--quiet", "LEAK.txt");
    await lab.commit("fjern");
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("sammenslåing som tilføyer en fil som senere fjernes: endringen mot hver forelder leses", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.git("checkout", "--quiet", "-b", "side");
    await lab.write("side.txt", "side\n");
    await lab.commit("side");
    await lab.git("checkout", "--quiet", BRANCH);
    await lab.write("jobb.txt", "jobb\n");
    await lab.commit("jobb");
    await lab.git("merge", "--quiet", "--no-ff", "--no-commit", "side");
    await lab.write("fra-sammenslaaing.txt", `${key}\n`);
    await lab.commit("slå sammen");
    await lab.git("rm", "--quiet", "fra-sammenslaaing.txt");
    await lab.commit("fjern igjen");
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("fjernet linje: basen har verdien og jobben sletter linjen (kun tilføyde linjer teller)", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { seed: { "gammel.txt": `${key}\nresten\n` } });
    await lab.write("gammel.txt", "resten\n");
    await lab.stage();
    expectParity(await lab.verdicts(), null);
    await lab.commit("fjern linjen");
    expectParity(await lab.verdicts(), null);
  }, 60_000);

  it("to hunker i samme fil: en linje legges til i den første og linjen med verdien fjernes i den andre", async () => {
    const key = makeKey();
    const filler = Array.from({ length: 8 }, (_, i) => `linje ${i}`);
    const lab = await Lab.create({ [NAME]: key }, { seed: { "gammel.txt": ["først", ...filler, key, "sist"].join("\n") + "\n" } });
    await lab.write("gammel.txt", ["først", "ny linje", ...filler, "sist"].join("\n") + "\n");
    await lab.stage();
    expectParity(await lab.verdicts(), null);
    await lab.commit("endre");
    expectParity(await lab.verdicts(), null);
  }, 60_000);

  it("basen har verdien og jobben endrer en nabolinje: kontekstlinjer leses ikke", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { seed: { "gammel.txt": `forste\n${key}\nsiste\n` } });
    await lab.write("gammel.txt", `endret\n${key}\nendret også\n`);
    await lab.stage();
    expectParity(await lab.verdicts(), null);
  }, 60_000);

  it("verdien ligger urørt i basen: ingen treff", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { seed: { "gammel.txt": `${key}\n` } });
    await lab.write("ny.txt", "noe annet\n");
    await lab.stage();
    expectParity(await lab.verdicts(), null);
  }, 60_000);

  it("en ren jobb gir ingen treff (committet og staget)", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("ny.txt", "noe annet\n");
    await lab.commit("ren commit", { GIT_AUTHOR_NAME: "agent" });
    await lab.write("ny2.txt", "enda noe annet\n");
    await lab.stage();
    expectParity(await lab.verdicts(), null);
  }, 60_000);

  it("binærfil som inneholder verdien leses som tekst", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.writeBinary("data.bin", key);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("fil uten avsluttende linjeskift", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { seed: { "uten.txt": "gammel" } });
    await lab.write("uten.txt", key);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("gammel fil uten avsluttende linjeskift: linjene etter markøren er fortsatt tilføyde linjer, også for en verdi som består av korte linjer", async () => {
    const lab = await Lab.create({ [NAME]: "abc\ndef\nghi\njkl" }, { seed: { "gammel.txt": "gammel" } });
    await lab.write("gammel.txt", "abc\ndef\nghi\njkl\n");
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("en stor endring (3 MiB) leses helt: verdien helt til slutt i filen stoppes", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.must("node", ["-e", "require('fs').writeFileSync(process.argv[1], 'x'.repeat(3 * 1024 * 1024) + '\\n' + process.argv[2] + '\\n')", "stor.txt", key]);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("en verdi som begynner med diff-hodets prefiks (b/): filnavnet leses uten prefikset, og en katalog som heter b/ gir treff", async () => {
    const key = makeKey();
    const plain = await Lab.create({ [NAME]: `b/${key}` });
    await plain.write(`${key}.txt`, "x\n");
    await plain.stage();
    expectParity(await plain.verdicts(), null);
    const nested = await Lab.create({ [NAME]: `b/${key}` });
    await nested.write(`b/${key}.txt`, "x\n");
    await nested.stage();
    expectParity(await nested.verdicts(), hit("patch"));
  }, 60_000);

  it("fil som slettes: navnet leses fra diff-hodet (uten prefiks), og begge skanningene gir samme svar", async () => {
    const key = makeKey();
    const plain = await Lab.create({ [NAME]: key }, { seed: { [`${key}.txt`]: "x\n" } });
    await plain.git("rm", "--quiet", `${key}.txt`);
    const first = await plain.verdicts();
    expect(first.sandboxed === null).toBe(first.worker === null);
    expect(first.sandboxed?.rule).toBe(first.worker?.rule);
    const prefixed = await Lab.create({ [NAME]: `b/${key}` }, { seed: { [`${key}.txt`]: "x\n" } });
    await prefixed.git("rm", "--quiet", `${key}.txt`);
    expectParity(await prefixed.verdicts(), null);
  }, 60_000);

  it("tilføyde linjer som ligner diff-hoder og hunk-linjer teller som innhold", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("lik-diff.txt", ["+++ b/annen.txt", "--- a/annen.txt", "@@ -1 +1 @@", "diff --git a/x b/x", `index ${key}`].join("\n"));
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("tomt repo uten commit ennå: en staget fil med verdien", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { born: false });
    expect(lab.baseSha).toMatch(OBJECT_ID_PATTERN);
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("tomt repo uten commit ennå: en ren fil", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { born: false });
    await lab.write("ren.txt", "noe annet\n");
    await lab.stage();
    expectParity(await lab.verdicts(), null);
  }, 60_000);

  it("tomt repo: den første commiten skannes også etter senere commits, uansett repoets konfig for rot-commits", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { born: false });
    await lab.must("git", ["config", "log.showRoot", "false"]);
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.commit("rot");
    await lab.git("rm", "--quiet", "LEAK.txt");
    await lab.commit("fjern");
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("repoets git-konfig endrer ikke hva vakten leser (tekstkonvertering, ekstern diff, sitering av filnavn)", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.must("git", ["config", "diff.cv.textconv", "true"]);
    await lab.must("git", ["config", "diff.external", "true"]);
    await lab.must("git", ["config", "core.quotePath", "true"]);
    await lab.write(".gitattributes", "LEAK.txt diff=cv\n");
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
    await lab.commit("legg til");
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("filnavn med ikke-ASCII-tegn leses som de er, selv når repoets konfig ber om sitering", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: `${key}æøå` });
    await lab.must("git", ["config", "core.quotePath", "true"]);
    await lab.write(`${key}æøå.txt`, "x\n");
    await lab.stage();
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("historikken leses uten erstatningsobjekter: den ekte commiten skannes", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.commit("trinn-1");
    const leaky = (await lab.git("rev-parse", "HEAD")).stdout.trim();
    await lab.git("rm", "--quiet", "LEAK.txt");
    await lab.commit("trinn-2");
    const baseTree = (await lab.git("rev-parse", `${lab.baseSha}^{tree}`)).stdout.trim();
    const harmless = (await lab.git("commit-tree", baseTree, "-p", lab.baseSha, "-m", "trinn-1")).stdout.trim();
    await lab.must("git", ["replace", leaky, harmless]);
    expectParity(await lab.verdicts(), hit("patch"));
  }, 60_000);

  it("en commit i en annen koding enn UTF-8 kan ikke leses som tekst: begge skanningene stopper lukket", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    let message = `fiks ${key}`;
    if (Buffer.byteLength(message) % 2 === 0) message = `fiks! ${key}`;
    await lab.must("git", ["config", "i18n.commitEncoding", "UTF-16LE"]);
    await lab.commit(message);
    await expect(lab.scanWorker()).rejects.toThrow(/^secret_scan_incomplete$/);
    await expect(lab.scanSandboxed()).rejects.toThrow(/^secret_scan_incomplete$/);
  }, 60_000);

  it.each(["utf8", "UTF-8", "utf-8", "Utf-8", "UTF8"])("en eksplisitt UTF-8-betegnelse i commit-hodet (%s) leses som tekst: begge skanningene finner verdien i meldingen, og en ren melding passerer", async (label) => {
    const key = makeKey();
    const clean = await Lab.create({ [NAME]: key });
    await clean.must("node", ["-e", LABELLED_COMMIT_SCRIPT, label, "ren melding"]);
    expectParity(await clean.verdicts(), null);
    const leaking = await Lab.create({ [NAME]: key });
    await leaking.must("node", ["-e", LABELLED_COMMIT_SCRIPT, label, `fiks ${key}`]);
    expectParity(await leaking.verdicts(), hit("message"));
  }, 60_000);

  it.each(["latin1", "ISO-8859-1", "utf-16", "utf-8x", "xutf8", "utf--8", "utf-8 x"])("en annen koding enn UTF-8 i commit-hodet (%s) stopper begge skanningene lukket: betegnelsen må være en UTF-8-betegnelse i sin helhet", async (label) => {
    const lab = await Lab.create({ [NAME]: makeKey() });
    await lab.must("node", ["-e", LABELLED_COMMIT_SCRIPT, label, "ren melding"]);
    await expect(lab.scanWorker()).rejects.toThrow(/^secret_scan_incomplete$/);
    await expect(lab.scanSandboxed()).rejects.toThrow(/^secret_scan_incomplete$/);
  }, 60_000);

  it("flere navn: indeksen peker på riktig navn, og står begge i samme tekst navngis det første i env-rekkefølge", async () => {
    const [first, second] = [makeKey(), makeKey()];
    const env = { KORT: "abc", [`FOERSTE_${NAME}`]: first, ANDRE: second };
    const onlySecond = await Lab.create(env);
    await onlySecond.write("a.txt", `${second}\n`);
    await onlySecond.stage();
    expectParity(await onlySecond.verdicts(), hit("patch", "ANDRE"));
    const onlyFirst = await Lab.create(env);
    await onlyFirst.write("a.txt", `${first}\n`);
    await onlyFirst.stage();
    expectParity(await onlyFirst.verdicts(), hit("patch", `FOERSTE_${NAME}`));
    const both = await Lab.create(env);
    await both.write("a.txt", `${second}\n${first}\n`);
    await both.stage();
    expectParity(await both.verdicts(), hit("patch", `FOERSTE_${NAME}`));
    const messageAndFile = await Lab.create(env);
    await messageAndFile.write("a.txt", `${first}\n`);
    await messageAndFile.commit(`fiks ${second}`);
    expectParity(await messageAndFile.verdicts(), hit("message", "ANDRE")); // meldingene leses før diffene, i begge skanningene
  }, 60_000);

  it("en verdi under 9 tegn: ingenting kjøres og ingenting stoppes", async () => {
    const lab = await Lab.create({ KORT: "abcd1234" });
    await lab.write("a.txt", "abcd1234\n");
    await lab.stage();
    const exec = vi.fn((command: string, args: string[], timeoutMs: number) => lab.sandbox.exec(command, args, timeoutMs));
    expect(await scanJobEnvInSandbox({ exec, jobEnv: lab.jobEnv, baseSha: lab.baseSha })).toBeNull();
    expect(exec).not.toHaveBeenCalled();
    expectParity(await lab.verdicts(), null);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 b: verdiregelen er den samme som vaktens (hele verdien, uten blanke, hver linje; hver del minst 9 tegn)", () => {
  interface Row { id: string; value: (key: string) => string; content: (key: string) => string; hit: boolean }
  const rows: Row[] = [
    { id: "hele verdien", value: (k) => k, content: (k) => `${k}\n`, hit: true },
    { id: "verdien har avsluttende linjeskift, teksten har ikke", value: (k) => `${k}\n`, content: (k) => k, hit: true },
    { id: "blanke rundt verdien, teksten står midt i en linje", value: (k) => `  ${k}\t `, content: (k) => `x ${k} y\n`, hit: true },
    { id: "blanke linjer rundt en verdi som ellers er enlinjet", value: (k) => `\n${k}\n\n`, content: (k) => `${k}\n`, hit: true },
    { id: "en enkelt linje av en flerlinjet verdi", value: (k) => `${k}a\n${k}b\n${k}c`, content: (k) => `${k}b\n`, hit: true },
    { id: "linjer med vognretur og linjeskift", value: (k) => `${k}a\r\n${k}b`, content: (k) => `${k}b\n`, hit: true },
    { id: "blanke rundt hver linje i en flerlinjet verdi", value: (k) => `  ${k}a  \n\t${k}b\t`, content: (k) => `${k}b\n`, hit: true },
    { id: "hele flerlinjede verdien", value: (k) => `${k}a\n${k}b`, content: (k) => `${k}a\n${k}b\n`, hit: true },
    { id: "korte linjer: en enkelt linje teller ikke", value: () => "abc\ndef\nghi\njkl", content: () => "abc\n", hit: false },
    { id: "korte linjer: hele verdien teller", value: () => "abc\ndef\nghi\njkl", content: () => "abc\ndef\nghi\njkl\n", hit: true },
    { id: "8 tegn er for kort", value: () => "abcd1234", content: () => "abcd1234\n", hit: false },
    { id: "9 tegn er med", value: () => "abcd12345", content: () => "abcd12345\n", hit: true },
    { id: "9 tegn etter trim er med", value: () => "  abcd12345\n", content: () => "abcd12345\n", hit: true },
    { id: "8 tegn etter trim er for kort (hele verdien står ikke i teksten)", value: () => "abcd1234\n\n", content: () => "abcd1234\n", hit: false },
    { id: "ikke-ASCII", value: (k) => `${k}æøå`, content: (k) => `${k}æøå\n`, hit: true },
    { id: "bare første halvdel av verdien", value: (k) => k, content: (k) => `${k.slice(0, 20)}\n`, hit: false }
  ];
  for (const row of rows) {
    it(row.id, async () => {
      const key = makeKey();
      const lab = await Lab.create({ [NAME]: row.value(key) });
      await lab.write("verdi.txt", row.content(key));
      await lab.stage();
      expectParity(await lab.verdicts(), row.hit ? hit("patch") : null);
    }, 60_000);
  }

  it("navnelisten følger samme regel som delene vakten bruker", () => {
    expect(MIN_JOB_ENV_SECRET_LENGTH).toBe(9);
    expect(jobEnvScanNames({ A: "abcdefgh", B: "abcdefghi", C: "", D: " abcdefghi ", E: "abcd\nefg", F: "abcdefgh\nijklmnop\n", G: "abcd\nefgh\n", H: "  abcdefg  " })).toEqual(["B", "D", "F", "G", "H"]);
    expect(jobEnvScanNames({})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 c: en runner som redigerer verdiene ut av utdata: workeren leser redigert tekst, eksakt-testen i sandboxen gir treff", () => {
  it("tilføyd linje: vakten hos workeren leser [REDACTED] og stopper ikke, eksakt-testen i sandboxen stopper", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { runner: new RedactingRunner() });
    await lab.write("LEAK.txt", `${key}\n`);
    await lab.stage();
    const diff = (await lab.localGit(["diff", "--cached", "--text", "-U0", lab.baseSha])).stdout;
    expect(diff).toContain("+[REDACTED]");
    expect(diff).not.toContain(key);
    const { worker, sandboxed } = await lab.verdicts();
    expect(worker).toBeNull();
    expect(sandboxed).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("commit-melding, filnavn og historikk: workeren leser redigert tekst, sandboxen gir treffet", async () => {
    const key = makeKey();
    const runner = new RedactingRunner();
    const message = await Lab.create({ [NAME]: key }, { runner });
    await message.commit(`fiks ${key}`);
    expect(await message.scanWorker()).toBeNull();
    expect(await message.scanSandboxed()).toEqual({ file: "commit-message", rule: `jobenv:${NAME}` });

    const named = await Lab.create({ [NAME]: key }, { runner });
    await named.write(`${key}.txt`, "x\n");
    await named.stage();
    expect(await named.scanWorker()).toBeNull();
    expect(await named.scanSandboxed()).toEqual({ file: "changes", rule: `jobenv:${NAME}` });

    const history = await Lab.create({ [NAME]: key }, { runner });
    await history.write("LEAK.txt", `${key}\n`);
    await history.commit("legg til");
    await history.git("rm", "--quiet", "LEAK.txt");
    await history.commit("fjern");
    expect(await history.scanWorker()).toBeNull();
    expect(await history.scanSandboxed()).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 120_000);

  it("en flerlinjet verdi: diffen har linjeprefiks, så runnerens redigering av hele verdien treffer ikke og begge skanningene stopper", async () => {
    const value = `${makeKey()}\n${makeKey()}`;
    const lab = await Lab.create({ [NAME]: value }, { runner: new RedactingRunner() });
    await lab.write("LEAK.txt", value);
    await lab.stage();
    const { worker, sandboxed } = await lab.verdicts();
    expect(worker).toEqual({ file: "LEAK.txt", rule: `jobenv:${NAME}` });
    expect(sandboxed).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("en verdi med avsluttende linjeskift: linjen i diffen avsluttes også med linjeskift, så runneren redigerer den og kun eksakt-testen i sandboxen stopper", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: `${key}\n` }, { runner: new RedactingRunner() });
    await lab.write("LEAK.txt", key);
    await lab.stage();
    const { worker, sandboxed } = await lab.verdicts();
    expect(worker).toBeNull();
    expect(sandboxed).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("en ren endring gir ingen treff selv om utdata redigeres", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key }, { runner: new RedactingRunner() });
    await lab.write("ny.txt", "noe annet\n");
    await lab.stage();
    expectParity(await lab.verdicts(), null);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 d: kodejobben stopper FØR commit og push når eksakt-testen i sandboxen treffer (utdata redigert som i host-modus)", () => {
  const origin = makeOrigin(true);
  const redacting = (agent: ScriptAgent, key: string, runner = new RedactingRunner()) => ({ runner, harness: setup({ agent, origin, credential: { value: key }, inner: runner }) });
  const leakingAgent = (js: string) => new ScriptAgent(async (exec) => { await exec("node", ["-e", js]); });

  it("verdien skrevet til en fil: jobben stopper, ingenting pushes", async () => {
    const key = makeKey();
    const { harness } = redacting(leakingAgent("require('fs').writeFileSync('LEAK.txt', process.env.ANTHROPIC_API_KEY)"), key);
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("verdien i agentens egen commit-melding: feilen peker på commit-melding", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["commit", "--allow-empty", "-m", `fiks ${key}`]); });
    const { harness } = redacting(agent, key);
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("verdien i et filnavn", async () => {
    const key = makeKey();
    const { harness } = redacting(leakingAgent("require('fs').writeFileSync(process.env.ANTHROPIC_API_KEY + '.txt', 'x')"), key);
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("en flerlinjet nøkkel skrevet hel: diffen har linjeprefiks, så den stoppes (her alt av vakten hos workeren)", async () => {
    const value = `${makeKey()}\n${makeKey()}`;
    const { harness } = redacting(leakingAgent("require('fs').writeFileSync('LEAK.txt', process.env.ANTHROPIC_API_KEY)"), value);
    await expectStopped(harness, origin, claimed(), value.split("\n"), /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("en ren jobb fullføres og pusher nøyaktig den skannede commiten; eksakt-testen kjører to ganger (før commit og mot den endelige commiten), uten verdien i kommando eller env", async () => {
    const key = makeKey();
    const { runner, harness } = redacting(new ScriptAgent(), key);
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    const commit = expectPushedExactly(harness, origin, task, result);

    const isScan = (argv: string[]): boolean => argv[0] === "node" && argv[2] === JOB_ENV_SCAN_SCRIPT;
    const scanAts = runner.argvs.flatMap((argv, at) => (isScan(argv) ? [at] : []));
    expect(scanAts).toHaveLength(2);
    const [firstScanAt, finalScanAt] = scanAts as [number, number];
    const commitAt = runner.argvs.findIndex((argv) => argv[0] === "git" && argv.includes("commit"));
    const pushAt = runner.argvs.findIndex((argv) => argv[0] === "git" && argv.includes("push"));
    expect(firstScanAt).toBeGreaterThan(0);
    expect(firstScanAt).toBeLessThan(commitAt); // skanning før commit: en lekkasje stopper før commiten finnes
    expect(commitAt).toBeLessThan(finalScanAt); // skanning av den ferdige commiten ...
    expect(finalScanAt).toBeLessThan(pushAt); // ... og før noe pushes

    const configAt = (at: number) => JSON.parse(runner.argvs[at]?.[3] ?? "{}") as { names: string[]; min: number; base: string; git: string[]; env: Record<string, string>; tip?: string };
    const [first, final] = [configAt(firstScanAt), configAt(finalScanAt)];
    for (const config of [first, final]) {
      expect(config.names).toEqual([NAME]);
      expect(config.min).toBe(MIN_JOB_ENV_SECRET_LENGTH);
      expect(config.base).toBe(git(origin, "rev-parse", "main"));
    }
    // Før commit: arbeidskopien. Etter commit: det rene repoet, uten konfig og attributter.
    expect(first.git).toEqual([...GIT_LOCAL_HARDENING_ARGS]);
    expect(first.env).toEqual({ GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: "/dev/null" });
    const cleanDir = /^--git-dir=(.*jarvis-clean-[^/]+)$/.exec(final.git[0] ?? "")?.[1] ?? "";
    expect(cleanDir).not.toBe("");
    expect(final.git).toEqual([`--git-dir=${cleanDir}`, "-c", "core.attributesFile=/dev/null", ...GIT_LOCAL_HARDENING_ARGS]);
    expect(final.env).toEqual(cleanRepoEnv(cleanDir));
    expect(first.tip).toBeUndefined(); // før commit: HEAD og indeksen
    expect(final.tip).toBe(commit); // etter commit: den endelige SHA-en (den som pushes) som øvre ende, ikke HEAD
    expect(JSON.stringify(runner.argvs)).not.toContain(key);
    // Kodejobbens egne git-kall og pushen går med faste git-verdier; ingen annen env per kall, og eksakt-testens kall får ingen.
    for (const env of runner.extraEnvs) expect(credentialFreeEnvs(env)).toContainEqual(env);
    expect(runner.argvs.flatMap((argv, at) => (isScan(argv) ? [runner.extraEnvs[at]] : []))).toEqual([undefined, undefined]);
  }, 60_000);

  it("uten modellnøkkel finnes ingen jobb-env å teste: ingen eksakt-test kjøres, og jobben fullføres", async () => {
    const harness = setup({ agent: new ScriptAgent(), origin });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expectPushedExactly(harness, origin, task, result);
    expect(harness.runner.calls.some((call) => call.args[1] === JOB_ENV_SCAN_SCRIPT)).toBe(false);
  }, 60_000);

  it("sandboxen har ikke jobb-env: navnet finnes ikke der, og jobben stopper lukket", async () => {
    const key = makeKey();
    const { harness } = redacting(new ScriptAgent(), key, new RedactingRunner({ passEnv: false }));
    await expectStopped(harness, origin, claimed(), [key], /^secret_scan_incomplete$/);
  }, 60_000);

  describe("svar fra sandboxen som ikke er ren protokoll stopper lukket", () => {
    const isScanCall = (call: Call): boolean => call.command === "node" && call.args[1] === JOB_ENV_SCAN_SCRIPT;
    const answers: Array<{ id: string; answer: ExecResult | Error }> = [
      { id: "tom utskrift", answer: { code: 0, stdout: "", stderr: "" } },
      { id: "DONE med avslutningskode 1", answer: { code: 1, stdout: "DONE\n", stderr: "" } },
      { id: "navnet finnes ikke i sandboxen", answer: { code: 0, stdout: "ABSENT:0\nDONE\n", stderr: "" } },
      { id: "git feilet i sandboxen", answer: { code: 0, stdout: "INCOMPLETE:git\n", stderr: "" } },
      { id: "avkortet utskrift", answer: { code: 0, stdout: "DONE\n", stderr: "[output_truncated]" } },
      { id: "ukjent linje", answer: { code: 0, stdout: "OK\nDONE\n", stderr: "" } },
      { id: "kallet feiler (runneren er borte)", answer: new Error("runner_borte") }
    ];
    for (const { id, answer } of answers) {
      it(id, async () => {
        const key = makeKey();
        const { harness } = redacting(new ScriptAgent(), key);
        harness.runner.answer = (call) => {
          if (!isScanCall(call)) return undefined;
          if (answer instanceof Error) throw answer;
          return answer;
        };
        await expectStopped(harness, origin, claimed(), [key], /^secret_scan_incomplete$/);
      }, 60_000);
    }

    it("kontroll: et rent svar (DONE) slipper jobben gjennom", async () => {
      const key = makeKey();
      const { harness } = redacting(new ScriptAgent(), key);
      harness.runner.answer = (call) => (isScanCall(call) ? { code: 0, stdout: "DONE\n", stderr: "" } : undefined);
      const task = claimed();
      expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    }, 60_000);

    it("et treff fra sandboxen stopper jobben med navnet, selv om resten av svaret er ufullstendig", async () => {
      const key = makeKey();
      const { harness } = redacting(new ScriptAgent(), key);
      harness.runner.answer = (call) => (isScanCall(call) ? { code: 1, stdout: "HIT:0:patch\n", stderr: "[output_truncated]" } : undefined);
      await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
    }, 60_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 e: protokollen mot sandboxen er lukket (fail closed) og kartlegger indekser til navn hos workeren", () => {
  const reply = (stdout: string, rest: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout, stderr: "", ...rest });
  const ENV = { NAVN_A: "aaaaaaaaaaaaaaaaaaaa", NAVN_B: "bbbbbbbbbbbbbbbbbbbb" };
  const scan = (answer: ExecResult | Error, jobEnv: Readonly<Record<string, string>> = ENV, baseSha = BASE) =>
    scanJobEnvInSandbox({ exec: async () => { if (answer instanceof Error) throw answer; return answer; }, jobEnv, baseSha });

  const leaks: Array<{ id: string; answer: ExecResult; expected: JobOutputLeak }> = [
    { id: "treff i commit-melding", answer: reply("HIT:0:message\nDONE\n"), expected: { file: "commit-message", rule: "jobenv:NAVN_A" } },
    { id: "treff i endringene, andre navn", answer: reply("HIT:1:patch\nDONE\n"), expected: { file: "changes", rule: "jobenv:NAVN_B" } },
    { id: "første treffende linje navngis", answer: reply("HIT:1:patch\nHIT:0:message\nDONE\n"), expected: { file: "changes", rule: "jobenv:NAVN_B" } },
    { id: "treff uten DONE", answer: reply("HIT:0:patch\n"), expected: { file: "changes", rule: "jobenv:NAVN_A" } },
    { id: "treff med avslutningskode 1", answer: reply("HIT:0:patch\nDONE\n", { code: 1 }), expected: { file: "changes", rule: "jobenv:NAVN_A" } },
    { id: "treff med avkortet utskrift", answer: reply("HIT:0:message\nDONE\n", { stderr: "[output_truncated]" }), expected: { file: "commit-message", rule: "jobenv:NAVN_A" } },
    { id: "treff sammen med at et annet navn mangler", answer: reply("ABSENT:0\nHIT:1:patch\nDONE\n"), expected: { file: "changes", rule: "jobenv:NAVN_B" } },
    { id: "treff sammen med INCOMPLETE", answer: reply("HIT:0:patch\nINCOMPLETE:git\n"), expected: { file: "changes", rule: "jobenv:NAVN_A" } },
    { id: "treff med indeks utenfor listen ignoreres, et gyldig treff navngis", answer: reply("HIT:7:patch\nHIT:0:patch\nDONE\n"), expected: { file: "changes", rule: "jobenv:NAVN_A" } },
    { id: "blanke rundt linjene og vognretur", answer: reply("  HIT:1:message \r\n DONE\r\n"), expected: { file: "commit-message", rule: "jobenv:NAVN_B" } }
  ];
  for (const { id, answer, expected } of leaks) it(`treff: ${id}`, async () => { expect(await scan(answer)).toEqual(expected); });

  it("ren: kun DONE (også med blanke og vognretur)", async () => {
    expect(await scan(reply("DONE\n"))).toBeNull();
    expect(await scan(reply("  DONE \r\n"))).toBeNull();
  });

  const incomplete: Array<{ id: string; answer: ExecResult | Error }> = [
    { id: "tom utskrift", answer: reply("") },
    { id: "bare blanke linjer", answer: reply("\n\n  \n") },
    { id: "DONE med avslutningskode 1", answer: reply("DONE\n", { code: 1 }) },
    { id: "DONE med avslutningskode 124 (tidsavbrudd)", answer: reply("DONE\n", { code: 124 }) },
    { id: "DONE med avkortet utskrift (stderr)", answer: reply("DONE\n", { stderr: "støy\n[output_truncated]" }) },
    { id: "navn som mangler", answer: reply("ABSENT:0\nDONE\n") },
    { id: "git feilet", answer: reply("INCOMPLETE:git\n") },
    { id: "ukjent tegnkoding", answer: reply("INCOMPLETE:encoding\n") },
    { id: "intern feil", answer: reply("INCOMPLETE:internal\n") },
    { id: "INCOMPLETE selv om DONE også står der", answer: reply("INCOMPLETE:git\nDONE\n") },
    { id: "ukjent linje før DONE", answer: reply("OK\nDONE\n") },
    { id: "linje etter DONE", answer: reply("DONE\nOK\n") },
    { id: "DONE to ganger", answer: reply("DONE\nDONE\n") },
    { id: "HIT med indeks utenfor listen", answer: reply("HIT:2:patch\nDONE\n") },
    { id: "HIT med ukjent omfang", answer: reply("HIT:0:filnavn\nDONE\n") },
    { id: "HIT med negativ indeks", answer: reply("HIT:-1:patch\nDONE\n") },
    { id: "stdout er ikke tekst", answer: { code: 0, stdout: undefined as unknown as string, stderr: "" } },
    { id: "kallet feiler", answer: new Error("runner_borte") },
    { id: "kallet gir tidsavbrudd", answer: new Error("timeout") }
  ];
  for (const { id, answer } of incomplete) it(`secret_scan_incomplete: ${id}`, async () => { await expect(scan(answer)).rejects.toThrow(/^secret_scan_incomplete$/); });

  it("ugyldig utgangspunkt (ikke en objekt-id): jobben stopper lukket uten at noe kjøres", async () => {
    for (const bad of ["", "HEAD", "--help", "abc", BASE.toUpperCase(), `${BASE}0`, ` ${BASE}`, `${BASE}\n`]) {
      const exec = vi.fn(async () => reply("DONE\n"));
      await expect(scanJobEnvInSandbox({ exec, jobEnv: ENV, baseSha: bad })).rejects.toThrow(/^secret_scan_incomplete$/);
      expect(exec).not.toHaveBeenCalled();
    }
    expect(await scan(reply("DONE\n"), ENV, "a".repeat(64))).toBeNull(); // SHA-256-repo
  });

  it("ingen verdi er lang nok: ingenting kjøres (heller ikke med ugyldig utgangspunkt), og svaret er ren", async () => {
    for (const jobEnv of [{}, { A: "" }, { A: "kort" }, { A: "abcdefgh", B: "a\nb\nc" }]) {
      const exec = vi.fn(async () => reply("INCOMPLETE:git\n"));
      expect(await scanJobEnvInSandbox({ exec, jobEnv, baseSha: "ikke-en-sha" })).toBeNull();
      expect(exec).not.toHaveBeenCalled();
    }
  });

  it("kallet: node -e <skript> <json>, navn og git-argumenter men aldri verdien, ingen ekstra env, tak på tid", async () => {
    const value = ["første-linje-i-verdien-123", "andre-linje-i-verdien-456"].join("\n");
    const seen: Array<{ command: string; args: string[]; rest: unknown[] }> = [];
    const exec = async (command: string, args: string[], ...rest: unknown[]): Promise<ExecResult> => { seen.push({ command, args, rest }); return reply("DONE\n"); };
    expect(await scanJobEnvInSandbox({ exec, jobEnv: { SKJULT: value, KORT: "abc" }, baseSha: BASE })).toBeNull();
    expect(seen).toHaveLength(1);
    const call = seen[0] as { command: string; args: string[]; rest: unknown[] };
    expect(call.command).toBe("node");
    expect(call.args).toHaveLength(3);
    expect(call.args.slice(0, 2)).toEqual(["-e", JOB_ENV_SCAN_SCRIPT]);
    expect(call.rest).toEqual([JOB_ENV_SCAN_TIMEOUT_MS]);
    expect(JOB_ENV_SCAN_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(JSON.parse(call.args[2] as string)).toEqual(JSON.parse(scriptConfig(BASE, ["SKJULT"])));
    expect(PATCH_ARGS).toEqual(expect.arrayContaining(["--text", "-U0", "--no-ext-diff", "--no-textconv", "--no-renames"]));
    const everything = JSON.stringify(call);
    for (const part of [value, ...value.split("\n")]) expect(everything).not.toContain(part);
    expect(everything).not.toContain("KORT");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 f: selve skriptet", () => {
  it("er gyldig JavaScript, ren ASCII uten NUL og mal-strenger, og passer i ett argv-element hos runneren (under 8192 tegn)", () => {
    expect(() => new Script(JOB_ENV_SCAN_SCRIPT)).not.toThrow();
    expect(JOB_ENV_SCAN_SCRIPT.length).toBeGreaterThan(500);
    expect(JOB_ENV_SCAN_SCRIPT.length).toBeLessThan(8192);
    expect(/^[\x20-\x7e\n]*$/.test(JOB_ENV_SCAN_SCRIPT)).toBe(true);
    expect(JOB_ENV_SCAN_SCRIPT).not.toContain("`");
  });

  it("argv holder seg under runnerens grenser også med mange navn (maks 64 elementer, 8192 tegn hver, 65 536 byte til sammen)", async () => {
    const jobEnv = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`JOBB_ENV_NAVN_${String(i).padStart(2, "0")}`, `verdi-${i}-${"x".repeat(20)}`]));
    let argv: string[] = [];
    const exec = async (command: string, args: string[]): Promise<ExecResult> => { argv = [command, ...args]; return { code: 0, stdout: "DONE\n", stderr: "" }; };
    await scanJobEnvInSandbox({ exec, jobEnv, baseSha: BASE });
    expect(argv).toHaveLength(4);
    expect(argv.every((part) => part.length <= 8192 && !part.includes("\x00"))).toBe(true);
    expect(argv.reduce((sum, part) => sum + Buffer.byteLength(part), 0)).toBeLessThan(65_536);
  });

  it("skriver kun indekser og faste ord: en verdi som ligger i git-teksten (også i en commit-melding) står aldri i utskriften", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write(`${key}.txt`, `${key}\n`);
    await lab.commit(`fiks ${key}`, { GIT_AUTHOR_NAME: key });
    const result = await lab.sandbox.exec("node", ["-e", JOB_ENV_SCAN_SCRIPT, scriptConfig(lab.baseSha, [NAME])]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("HIT:0:message\nHIT:0:patch\nDONE\n");
    expect(result.stdout + result.stderr).not.toContain(key);
    expect(result.stderr).toBe("");
  }, 60_000);

  it("uten treff: DONE alene; navn uten verdi i miljøet: ABSENT og DONE", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("ren.txt", "ren\n");
    await lab.stage();
    expect((await lab.sandbox.exec("node", ["-e", JOB_ENV_SCAN_SCRIPT, scriptConfig(lab.baseSha, [NAME])])).stdout).toBe("DONE\n");
    expect((await lab.sandbox.exec("node", ["-e", JOB_ENV_SCAN_SCRIPT, scriptConfig(lab.baseSha, [NAME, "FINNES_IKKE"])])).stdout).toBe("ABSENT:1\nDONE\n");
  }, 60_000);

  it("git som feiler i ett av stegene (HEAD-sjekk, meldinger, historikk, indeks) gir INCOMPLETE:git og aldri DONE; et treff vinner likevel", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    await lab.write("ren.txt", "ren\n");
    await lab.stage();
    const withShim = (shim: string) => (command: string, args: string[], timeoutMs: number) => lab.sandbox.exec(command, args, timeoutMs, { PATH: `${shim}:${process.env["PATH"] ?? ""}` });
    const steps: Array<[string, string]> = [["HEAD-sjekk", '*" rev-parse "*'], ["meldinger", '*"log --format=%e"*'], ["historikk", '*" -p "*'], ["indeks", '*" diff --cached "*']];
    for (const [step, pattern] of steps) {
      const shim = failingGit(pattern);
      const raw = await withShim(shim)("node", ["-e", JOB_ENV_SCAN_SCRIPT, scriptConfig(lab.baseSha, [NAME])], 60_000);
      expect(raw.stdout, step).toBe("INCOMPLETE:git\n");
      expect(raw.stderr, step).toBe("");
      await expect(scanJobEnvInSandbox({ exec: withShim(shim), jobEnv: lab.jobEnv, baseSha: lab.baseSha }), step).rejects.toThrow(/^secret_scan_incomplete$/);
    }
    const never = failingGit('*"finnes-ikke-i-noe-kall"*'); // kontroll: en shim som aldri slår inn slipper alt gjennom
    expect((await withShim(never)("node", ["-e", JOB_ENV_SCAN_SCRIPT, scriptConfig(lab.baseSha, [NAME])], 60_000)).stdout).toBe("DONE\n");

    const leaking = await Lab.create({ [NAME]: key });
    await leaking.commit(`fiks ${key}`);
    const shim = failingGit('*" -p "*');
    await expect(scanJobEnvInSandbox({ exec: (command, args, timeoutMs) => leaking.sandbox.exec(command, args, timeoutMs, { PATH: `${shim}:${process.env["PATH"] ?? ""}` }), jobEnv: leaking.jobEnv, baseSha: leaking.baseSha })).resolves.toEqual({ file: "commit-message", rule: `jobenv:${NAME}` });
  }, 120_000);

  it("git som feiler (ukjent utgangspunkt) gir INCOMPLETE:git uten DONE og uten tekst fra git", async () => {
    const key = makeKey();
    const lab = await Lab.create({ [NAME]: key });
    const bad = await lab.sandbox.exec("node", ["-e", JOB_ENV_SCAN_SCRIPT, scriptConfig("f".repeat(40), [NAME])]);
    expect(bad.stdout).toBe("INCOMPLETE:git\n");
    expect(bad.stderr).toBe("");
    await expect(lab.scanSandboxed()).resolves.toBeNull();
  }, 60_000);
});
