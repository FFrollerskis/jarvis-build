import { describe, expect, it } from "vitest";
import { GIT_LOCAL_HARDENING_ARGS } from "@jarvis/tasks";
import { ScriptAgent, claimed, expectPushedExactly, expectStopped, git, jobContext, makeKey, makeOrigin, setup, writeFileViaNode } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: vakten skanner det som faktisk pushes. Ekte `git` mot lokale bare-repoer og ekte `ProcessSandboxRunner`; ingen nettverk og ingen Postgres (felles oppsett i `support/secfix3-job-harness.ts`).
 *
 * Hver tilstand under har samme forventning: jobben stopper (`secret_in_job_output ...` når teksten kan leses, `secret_scan_incomplete` når den ikke kan det), ingenting pushes (kontrollert i bare-repoet),
 * og en ren jobb i samme oppsett fullføres og pusher nøyaktig den commiten som ble skannet. Nøkkelen bygges ved kjøring og nevnes aldri i en feiltekst.
 */

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1: vakten leser samme tekst som pushes (melding og identitet som ren tekst, diff uten omskriving)", () => {
  const origin = makeOrigin(true);

  it("melding med diff-lignende linjer: meldingen skannes som ren tekst, så nøkkelen i den stoppes", async () => {
    const key = makeKey();
    const message = ["fiks", "diff --git a/x b/x", "@@ -1 +1 @@", `-${key}`].join("\n");
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["commit", "--allow-empty", "-m", message]); });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("repoets git-konfig endrer ikke hva vakten leser: en fil med tekstkonvertering i konfigen leses som den er, så nøkkelen i den stoppes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "diff.cv.textconv", "true"]);
      await writeFileViaNode(exec, ".gitattributes", "'LEAK.txt diff=cv\\n'");
      await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY");
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("utskriftskodingen er fast UTF-8: konfig som ber om en annen koding endrer ikke hva vakten leser", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "i18n.logOutputEncoding", "UTF-16LE"]);
      await exec("git", ["commit", "--allow-empty", "-m", `fiks ${key}`]);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("en commit skrevet i en annen koding enn UTF-8 kan ikke leses som tekst: jobben stopper lukket (secret_scan_incomplete), ingenting pushes", async () => {
    const key = makeKey();
    // Total meldingslengde (inkl. linjeskiftet git legger til) er partall, så en omkoding fra den oppgitte kodingen gir uleselig tekst.
    let message = `fiks ${key}`;
    if (Buffer.byteLength(message) % 2 === 0) message = `fiks! ${key}`;
    expect((Buffer.byteLength(message) + 1) % 2).toBe(0);
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "i18n.commitEncoding", "UTF-16LE"]);
      await exec("git", ["commit", "--allow-empty", "-m", message]);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_scan_incomplete$/);
  }, 60_000);

  it("historikken leses uten erstatningsobjekter: den ekte historikken (ikke en erstatning) skannes", async () => {
    const key = makeKey();
    const script = [
      'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt',
      "git add -A && git commit -q -m trinn-1",
      "leaky=$(git rev-parse HEAD)",
      "git rm -q LEAK.txt && git commit -q -m trinn-2",
      'harmless=$(git commit-tree "$(git rev-parse "$leaky^^{tree}")" -p "$(git rev-parse "$leaky^")" -m trinn-1)',
      'git replace "$leaky" "$harmless"'
    ].join(" && ");
    const agent = new ScriptAgent(async (exec) => { const r = await exec("sh", ["-c", script]); expect(r.code, r.stderr).toBe(0); });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("pushen bruker SHA-en til commiten som er skannet: en branch-referanse flyttet etter commit endrer ikke hva som pushes", async () => {
    const key = makeKey();
    const harness = setup({ origin, credential: { value: key } });
    const task = claimed();
    const branch = `jarvis/${task.task_id}`;
    let moved = "";
    harness.runner.beforePush = async (run) => {
      // Etter commit og skanning av den: legg en ny commit (med nøkkelen i) oppå og flytt branch-referansen dit.
      const script = [
        'printf %s "$ANTHROPIC_API_KEY" > moved.txt',
        "git add -f moved.txt",
        'tree=$(git write-tree)',
        'commit=$(git commit-tree "$tree" -p HEAD -m flyttet)',
        `git update-ref refs/heads/${branch} "$commit"`,
        'printf %s "$commit"'
      ].join(" && ");
      const r = await run("sh", ["-c", script]);
      expect(r.code, r.stderr).toBe(0);
      moved = r.stdout.trim();
    };
    const result = await harness.handler(task, jobContext);
    expect(moved).toMatch(/^[0-9a-f]{40}$/);
    const commit = expectPushedExactly(harness, origin, task, result);
    expect(commit).not.toBe(moved);
    expect(git(origin, "ls-tree", "-r", "--name-only", `jarvis/${task.task_id}`)).not.toContain("moved.txt");
  }, 60_000);

  it("tagger følger ikke med pushen selv om repoets konfig ber om det", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "push.followTags", "true"]);
      const tagged = await exec("git", ["tag", "-a", "notat", "-m", `merknad ${key}`]);
      expect(tagged.code, tagged.stderr).toBe(0);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expectPushedExactly(harness, origin, task, result);
    expect(git(origin, "tag", "--list")).toBe("");
  }, 60_000);

  it("grunnlinje: en ren jobb i samme oppsett fullføres og pusher nøyaktig den skannede commiten", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    expectPushedExactly(harness, origin, task, result);
  }, 60_000);

  it("skanningens git-kall har nøyaktig disse argumentene (faste verdier foran, tom format for diff, ingen tekstkonvertering)", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expectPushedExactly(harness, origin, task, result);
    const base = git(origin, "rev-parse", "main");
    const hardening = [...GIT_LOCAL_HARDENING_ARGS];
    const local = harness.runner.calls.filter((c) => c.command === "git" && hardening.every((a, i) => c.args[i] === a)).map((c) => c.args.slice(hardening.length));
    const patchArgs = ["--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0"];
    expect(local).toContainEqual(["symbolic-ref", "-q", "HEAD"]);
    expect(local).toContainEqual(["log", "--format=%e%x01%an%n%ae%n%cn%n%ce%n%B%x00", `${base}..HEAD`]);
    expect(local).toContainEqual(["log", "-p", "-m", "--format=", ...patchArgs, `${base}..HEAD`]);
    expect(local).toContainEqual(["diff", "--cached", ...patchArgs, base]);
    // Ingen skanning-lesing går forbi de faste verdiene: hver `git log`/`git diff` i sandboxen har dem foran.
    const reads = harness.runner.calls.filter((c) => c.command === "git" && (c.args.includes("log") || c.args.includes("diff")));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const call of reads) expect(call.args.slice(0, hardening.length)).toEqual(hardening);
  }, 60_000);

  it("commit-id som ikke kan leses etter commit (git svarer ikke med en ekte objekt-id): stopper lukket (commit_sha_unreadable), ingenting pushes", async () => {
    const harness = setup({ origin });
    harness.runner.answer = (call, earlier) => (call.args.includes("rev-parse") && call.args.includes("HEAD") && earlier.some((c) => c.args.includes("commit")) ? { code: 0, stdout: "HEAD\n", stderr: "" } : undefined);
    await expectStopped(harness, origin, claimed(), [], /^commit_sha_unreadable$/);
  }, 60_000);

  it("en git-feil under skanningen (ulesbar diff-konfig) stopper lukket med secret_scan_incomplete, ingenting pushes", async () => {
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["config", "diff.orderFile", "/finnes/ikke/rekkefolge.txt"]); });
    const harness = setup({ agent, origin });
    await expectStopped(harness, origin, claimed(), [], /^secret_scan_incomplete$/);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F7: HEAD må stå på jobb-branchen, og et tomt repo kan skannes", () => {
  const origin = makeOrigin(true);

  it("agenten bytter til en annen branch: jobben stopper (job_head_not_on_branch), ingenting pushes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["checkout", "-q", "-b", "annen-branch"]); });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^job_head_not_on_branch$/);
  }, 60_000);

  it("agenten løsner HEAD (detached): jobben stopper (job_head_not_on_branch), ingenting pushes", async () => {
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["checkout", "-q", "--detach"]); });
    const harness = setup({ agent, origin });
    await expectStopped(harness, origin, claimed(), [], /^job_head_not_on_branch$/);
  }, 60_000);

  it("agenten gir branchen nytt navn: jobben stopper (job_head_not_on_branch), og det nye navnet pushes ikke", async () => {
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["branch", "-m", "omdopt"]); });
    const harness = setup({ agent, origin });
    const task = claimed();
    await expectStopped(harness, origin, task, [], /^job_head_not_on_branch$/);
    expect(git(origin, "branch", "--list", "omdopt")).toBe("");
  }, 60_000);

  it("tomt repo (ingen commit): en ren jobb fullføres og pusher sin første commit", async () => {
    const empty = makeOrigin(false);
    const harness = setup({ origin: empty });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    const commit = expectPushedExactly(harness, empty, task, result);
    expect(git(empty, "rev-list", "--count", commit)).toBe("1");
  }, 60_000);

  it("tomt repo: en nøkkel i en ny fil stoppes som i et repo med historikk", async () => {
    const empty = makeOrigin(false);
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY"); });
    const harness = setup({ agent, origin: empty, credential: { value: key } });
    await expectStopped(harness, empty, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("tomt repo: agentens egen første commit med nøkkelen i (fjernet i neste commit) skannes og stoppes", async () => {
    const empty = makeOrigin(false);
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      const r = await exec("sh", ["-c", 'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt && git add -A && git commit -q -m forste && git rm -q LEAK.txt && git commit -q -m ryddet']);
      expect(r.code, r.stderr).toBe(0);
    });
    const harness = setup({ agent, origin: empty, credential: { value: key } });
    await expectStopped(harness, empty, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);
});
