import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCodeAgent, createJobOutputGuard, type CodingAgentAdapter } from "@jarvis/tasks";
import { ScriptAgent, claimed, jobContext, makeKey, makeOrigin, setup, writeFileViaNode } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3 fix1 (F4): jobbens eksakte env-verdier redigeres ut av (a) tekst som sammenlignes (også uten omkringliggende blanke) og (b) feilmeldinger som bærer tekst fra sandboxen,
 * FØR meldingen kuttes til lengde og havner i `tasks.last_error`. Nøkler bygges ved kjøring.
 */

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F4 a: jobbens verdi sammenlignes også uten omkringliggende blanke", () => {
  it("verdi lest fra en fil med avsluttende linjeskift: teksten uten linjeskiftet stoppes og redigeres", () => {
    const key = makeKey();
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: `${key}\n` });
    expect(guard.checkText("beskrivelse", `nøkkel ${key} her`)?.rule).toBe("jobenv:ANTHROPIC_API_KEY");
    expect(guard.redact(`a ${key} b`)).toBe("a [REDACTED] b");
  });

  it("blanke foran og bak (mellomrom, tab, linjeskift): den trimmede teksten stoppes og redigeres", () => {
    const key = makeKey();
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: ` \t${key}\r\n ` });
    expect(guard.checkText("beskrivelse", key)?.rule).toBe("jobenv:ANTHROPIC_API_KEY");
    expect(guard.redact(`<${key}>`)).toBe("<[REDACTED]>");
  });

  it("blanke uten linjeskift (mellomrom, tab, vognretur): den trimmede teksten stoppes og redigeres selv om verdien ikke er flerlinjet", () => {
    const key = makeKey();
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: `  ${key}\t\r` });
    expect(guard.checkText("beskrivelse", `se ${key} her`)?.rule).toBe("jobenv:ANTHROPIC_API_KEY");
    expect(guard.redact(`<${key}>`)).toBe("<[REDACTED]>");
  });

  it("hele verdien (med blanke) stoppes og redigeres som før", () => {
    const key = makeKey();
    const value = `  ${key}\n`;
    const guard = createJobOutputGuard({ ANTHROPIC_API_KEY: value });
    expect(guard.checkText("beskrivelse", `[${value}]`)?.rule).toBe("jobenv:ANTHROPIC_API_KEY");
    expect(guard.redact(`[${value}]`)).toBe("[[REDACTED]]");
  });

  it("grensen på 9 tegn gjelder den trimmede delen: 9 etter trim er med, 8 er ikke (hele verdien teller fortsatt for seg)", () => {
    const nine = "abcd12345";
    const eight = "abcd1234";
    expect(createJobOutputGuard({ K: `${nine}\n` }).checkText("x", `verdi ${nine}`)?.rule).toBe("jobenv:K");
    expect(createJobOutputGuard({ K: `${eight}\n\n` }).checkText("x", `verdi ${eight}`)).toBeNull(); // 8 tegn etter trim: for kort til å skilles fra vanlig tekst
    expect(createJobOutputGuard({ K: `${eight}\n\n` }).redact(`verdi ${eight}`)).toBe(`verdi ${eight}`);
    expect(createJobOutputGuard({ K: `${eight}\n\n` }).checkText("x", `verdi ${eight}\n\n`)?.rule).toBe("jobenv:K"); // hele verdien er 10 tegn
  });

  it("en flerlinjet verdi der hver linje er kort: hele verdien (og bare den) stoppes; en enkelt kort linje stoppes ikke", () => {
    const value = "abc\ndef\nghi\njkl";
    const guard = createJobOutputGuard({ K: value });
    expect(guard.checkText("x", `se ${value} slutt`)?.rule).toBe("jobenv:K");
    expect(guard.checkText("x", "se abc og def")).toBeNull();
    expect(guard.redact(`se ${value} slutt`)).toBe("se [REDACTED] slutt");
  });

  it("en verdi under 9 tegn (også etter trim) gir ingen sammenligning", () => {
    expect(createJobOutputGuard({ K: "abcdefgh" }).checkText("x", "abcdefgh")).toBeNull();
    expect(createJobOutputGuard({ K: " abcdefgh " }).checkText("x", "abcdefgh")).toBeNull();
    expect(createJobOutputGuard({ K: "" }).redact("tom")).toBe("tom");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F4 b: feil som bærer tekst fra sandboxen redigeres for jobbens verdier FØR de kuttes til 300 tegn", () => {
  const origin = makeOrigin(true);

  /** Agenten skriver en test (`check.js`) som skriver `padding` tegn og så nøkkelen til stderr og feiler. */
  const failingTestAgent = (padding: number) => new ScriptAgent(async (exec) => {
    await writeFileViaNode(exec, "check.js", `'process.stderr.write("x".repeat(${padding}) + process.env.ANTHROPIC_API_KEY); process.exit(1)'`);
  });
  const lastError = async (harness: ReturnType<typeof setup>, task = claimed({ testCommand: ["node", "check.js"] })): Promise<Error> => {
    const error = await harness.handler(task, jobContext).then(() => null, (err: Error) => err);
    expect(error, "jobben skulle feile").not.toBeNull();
    return error as Error;
  };

  it("en test som feiler og skriver nøkkelen til stderr: feilen (som lagres i last_error) bærer [REDACTED], aldri verdien", async () => {
    const key = makeKey();
    const harness = setup({ agent: failingTestAgent(10), origin, credential: { value: key } });
    const error = await lastError(harness);
    expect(error.message).toBe(`tests_failed: ${"x".repeat(10)}[REDACTED]`);
    expect(error.message).not.toContain(key);
    expect(harness.runner.push()).toBeUndefined();
  }, 60_000);

  it("nøkkelen ligger over kuttet på 300 tegn: redigeringen skjer FØR kuttet, så ingen del av nøkkelen blir stående", async () => {
    const key = makeKey();
    const prefix = "tests_failed: ";
    const harness = setup({ agent: failingTestAgent(290 - prefix.length), origin, credential: { value: key } }); // nøkkelen starter på tegn 290 i meldingen
    const error = await lastError(harness);
    expect(error.message).toBe(`${prefix}${"x".repeat(290 - prefix.length)}[REDACTED]`);
    expect(error.message).toHaveLength(300);
    expect(error.message).not.toContain(key.slice(0, 6));
  }, 60_000);

  /** En kjørbar stand-in for CLI-en (JARVIS_CLAUDE_BIN): et skall-skript som skriver det `body` sier. */
  const fakeCli = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-secfix3-cli-"));
    const bin = join(dir, "fake-claude");
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };

  it("ekte ClaudeCodeAgent: CLI som feiler og ekkoer nøkkelen over kuttet: claude_code_cli_failed bærer ingen del av nøkkelen", async () => {
    const key = makeKey();
    const padding = 290; // agenten kutter selve utskriften (stderr) til 300 tegn: nøkkelen starter på tegn 290 og ville blitt delt i to
    const bin = fakeCli(`printf '%s' "${"x".repeat(padding)}" >&2\nprintf '%s' "$ANTHROPIC_API_KEY" >&2\nexit 1`);
    const harness = setup({ agent: new ClaudeCodeAgent(bin, 20_000), origin, credential: { value: key } });
    const error = await lastError(harness, claimed());
    expect(error.message).toBe(`claude_code_cli_failed:${"x".repeat(padding)}[REDACTED]`);
    expect(error.message).not.toContain(key.slice(0, 6));
    expect(harness.runner.push()).toBeUndefined();
  }, 60_000);

  it("ekte ClaudeCodeAgent: CLI som lykkes uten resultat og ekkoer nøkkelen over kuttet: claude_code_cli_invalid_output bærer ingen del av nøkkelen", async () => {
    const key = makeKey();
    const head = '{"result":"","pad":"'; // 20 tegn; nøkkelen starter på tegn 290 i utskriften (stdout)
    const padding = 290 - head.length;
    const bin = fakeCli(`printf '%s' '${head}${"x".repeat(padding)}'\nprintf '%s' "$ANTHROPIC_API_KEY"\nprintf '%s' '"}'`);
    const harness = setup({ agent: new ClaudeCodeAgent(bin, 20_000), origin, credential: { value: key } });
    const error = await lastError(harness, claimed());
    expect(error.message).toBe(`claude_code_cli_invalid_output:${head}${"x".repeat(padding)}[REDACTED]`);
    expect(error.message).not.toContain(key.slice(0, 6));
  }, 60_000);

  it("en agent som kaster en feil med nøkkelen i teksten: handleren kaster en ny feil med redigert tekst og uten `cause`", async () => {
    const key = makeKey();
    const agent: CodingAgentAdapter = { name: "kaster", modify: async () => { throw new Error(`modellen svarte ${key} og feilet`); } };
    const error = await lastError(setup({ agent, origin, credential: { value: key } }), claimed());
    expect(error.message).toBe("modellen svarte [REDACTED] og feilet");
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  }, 60_000);

  it("en agent som kaster en tekst (ikke en Error) med nøkkelen i: den gjøres om til en Error med redigert tekst", async () => {
    const key = makeKey();
    const agent: CodingAgentAdapter = { name: "kaster-tekst", modify: async () => { throw `feil ${key}`; } };
    const error = await lastError(setup({ agent, origin, credential: { value: key } }), claimed());
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("feil [REDACTED]");
  }, 60_000);

  it("en agentfeil uten noe å redigere kastes urørt (samme objekt, klasse og felt beholdes)", async () => {
    class AgentFailure extends Error { readonly code = "agent_feilet"; }
    const failure = new AgentFailure("agenten ga opp");
    const agent: CodingAgentAdapter = { name: "kaster-urort", modify: async () => { throw failure; } };
    const error = await lastError(setup({ agent, origin, credential: { value: makeKey() } }), claimed());
    expect(error).toBe(failure);
    expect((error as AgentFailure).code).toBe("agent_feilet");
  }, 60_000);

  it("uten jobb-env-verdier (ingen modellnøkkel): feilen bæres uendret, ingenting å redigere", async () => {
    const harness = setup({ agent: failingTestAgent(5), origin });
    const error = await lastError(harness);
    expect(error.message).toMatch(/^tests_failed: x{5}undefined$/);
  }, 60_000);
});
