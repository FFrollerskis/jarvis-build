import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createJobOutputGuard } from "@jarvis/tasks";
import { ScriptAgent, claimed, expectPushedExactly, expectStopped, jobContext, makeKey, makeOrigin, setup, writeFileViaNode } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: tester for det som kun var festet av enkeltmutanter eller av parserens egne enhetstester. Ekte `git` + `ProcessSandboxRunner` for kodejobbene; vaktens egne enhetstester for resten.
 * Alle verdier bygges ved kjøring.
 */

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F9: hva en kodejobb skanner (ekte git)", () => {
  it("en hemmelighetsformet verdi som allerede ligger i repoet, ved siden av endringen, hører ikke til jobbens endring: jobben fullføres og pusher", async () => {
    const existing = `ghp_${randomBytes(18).toString("hex")}`; // ligger i seed-repoet fra før; er ikke jobbens verdi
    const origin = makeOrigin(true, { "README.md": "# repo\n", "notes.txt": `alpha\ntoken ${existing}\nomega\n` });
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", "require('fs').appendFileSync('notes.txt','omega2\\n')"]); });
    const harness = setup({ agent, origin, credential: { value: makeKey() } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    expectPushedExactly(harness, origin, task, result);
  }, 60_000);

  it("en sammenslåing der noe kun finnes i selve sammenslåings-commiten (og er fjernet i en senere commit) skannes og stoppes", async () => {
    const key = makeKey();
    const origin = makeOrigin(true);
    const agent = new ScriptAgent(async (exec) => {
      const jobBranch = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
      const script = [
        "git checkout -q -b side",
        "printf side > side.txt && git add -A && git commit -q -m side",
        `git checkout -q ${jobBranch}`,
        "printf main > main.txt && git add -A && git commit -q -m main",
        "git merge --no-commit --no-ff side",
        'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt && git add LEAK.txt && git commit -q -m "merge side"',
        "git rm -q LEAK.txt && git commit -q -m opprydding"
      ].join(" && ");
      const r = await exec("sh", ["-c", script]);
      expect(r.code, r.stderr).toBe(0);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("identitetsfeltene (forfatter og committer) i en commit skannes som tekst", async () => {
    const key = makeKey();
    const origin = makeOrigin(true);
    const agent = new ScriptAgent(async (exec) => {
      await writeFileViaNode(exec, "CHANGES.md", "'forste'");
      await exec("git", ["add", "-A"]);
      const r = await exec("sh", ["-c", 'git commit -q -m endring --author "$ANTHROPIC_API_KEY <a@test.invalid>"']);
      expect(r.code, r.stderr).toBe(0);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F9: vaktens enkeltregler", () => {
  it("redact redigerer også en enkelt linje av en flerlinjet verdi", () => {
    const first = `linje-${randomBytes(8).toString("hex")}`;
    const second = `linje-${randomBytes(8).toString("hex")}`;
    const guard = createJobOutputGuard({ KEYFILE: `${first}\n${second}` });
    expect(guard.redact(`støy ${first} støy`)).toBe("støy [REDACTED] støy");
    expect(guard.redact(`støy ${second} støy`)).toBe("støy [REDACTED] støy");
    expect(guard.redact(`støy ${first}\n${second} støy`)).toBe("støy [REDACTED] støy");
  });

  it("filetiketten i en lekkasje er avkortet til 120 tegn og bærer ikke verdien", () => {
    const key = makeKey();
    const file = `${"d".repeat(150)}${key}`;
    const patch = `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+x\n`;
    const leak = createJobOutputGuard({ ANTHROPIC_API_KEY: key }).checkPatch(patch);
    expect(leak).not.toBeNull();
    expect(leak?.rule).toBe("jobenv:ANTHROPIC_API_KEY");
    expect(leak?.file).toHaveLength(120);
    expect(leak?.file).not.toContain(key);
  });

  it("kontrolltegn i en etikett (linjeskift, klokke, DEL) erstattes med «?»: en feiltekst får aldri rå linjeskift fra et filnavn", () => {
    const key = makeKey();
    const leak = createJobOutputGuard({ ANTHROPIC_API_KEY: key }).checkText("rad1\nrad2\x07\x7f", `tekst ${key}`);
    expect(leak?.rule).toBe("jobenv:ANTHROPIC_API_KEY");
    expect(leak?.file).toBe("rad1?rad2??");
  });

  it("linjeskift bevares mellom tillagte linjer: en leverandørformet verdi på linjen etter en linje som slutter på et ordtegn gir fortsatt treff", () => {
    const token = `ghp_${randomBytes(18).toString("hex")}`;
    const patch = `diff --git a/f.txt b/f.txt\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/f.txt\n@@ -0,0 +1,2 @@\n+prefix\n+${token}\n`;
    const leak = createJobOutputGuard({}).checkPatch(patch);
    expect(leak).not.toBeNull();
    expect(leak?.rule).toBe("github_token");
    expect(leak?.file).toBe("f.txt");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("størrelsestaket på tekst som skannes (32 MiB)", () => {
  const MIB = 1024 * 1024;
  const addedLine = (file: string, line: string): string => `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`;

  it("tekst over 32 MiB kan ikke skannes og stoppes lukket (too_large_to_scan), også uten treff på verdi eller mønster", () => {
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: makeKey() });
    expect(guard.checkText("stor.txt", "a".repeat(33 * MIB))).toEqual({ file: "stor.txt", rule: "too_large_to_scan" });
  });

  it("grensen er inklusiv: nøyaktig 32 MiB skannes og er rent, ett tegn mer stoppes (too_large_to_scan)", () => {
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: makeKey() });
    expect(guard.checkText("stor.txt", "a\n".repeat(16 * MIB))).toBeNull();
    expect(guard.checkText("stor.txt", `${"a\n".repeat(16 * MIB)}a`)).toEqual({ file: "stor.txt", rule: "too_large_to_scan" });
  }, 60_000);

  it("det samme gjelder tilføyde linjer i en diff: filetiketten er filen, regelen too_large_to_scan", () => {
    const guard = createJobOutputGuard({});
    expect(guard.checkPatch(addedLine("stor.txt", "a".repeat(33 * MIB)))).toEqual({ file: "stor.txt", rule: "too_large_to_scan" });
  });

  it("er verdien fra jobb-env med i en tekst over taket, navngis verdien (jobenv:<NAVN>) foran størrelsesregelen", () => {
    const key = makeKey();
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: key });
    expect(guard.checkText("stor.txt", `${"a".repeat(33 * MIB)}${key}`)).toEqual({ file: "stor.txt", rule: "jobenv:ANTHROPIC_API_KEY" });
  });
});
