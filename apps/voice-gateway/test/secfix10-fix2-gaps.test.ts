import { afterEach, describe, expect, it, vi } from "vitest";
import { SpokenEchoGuard } from "../src/echo-guard.ts";
import { foldForEcho, normalizeForEcho, normalizeTokens } from "../src/echo-normalize.ts";
import type { CoreReply, VoiceIdentity } from "../src/session.ts";
import { MarkerStt } from "../src/stt.ts";
import type { TtsAdapter, TtsPlayback } from "../src/tts.ts";
import { LOCAL, ScriptedCore, TestClient, silenceFrame, sleep, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-SECFIX10 fiksrunde 2, G4 (LOW-1): tester som låser tre ting fiksrunde 1 lot stå ulåst.
 *   N08: NFKC (bredformede bokstaver og ligaturer gir de vanlige bokstavene);
 *   N29: et token som blir tomt etter folding (en enslig kombinasjonsaksent) blir aldri et tomt token;
 *   S04: `voice_turn_partial_echo` logger bare tall, aldri teksten som ble igjen.
 * Alle spesialtegn bygges med String.fromCodePoint (ingen skjulte eller uvanlige tegn i selve kildefilen).
 */

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

const clock = (start = 1_000_000) => {
  const state = { t: start, now: () => state.t };
  return state;
};

/** En ferdig opplesning (begin..end) og en vakt som vurderer tekst som starter «nå». */
function guardFor(spoken: string, windowMs = 10_000) {
  const c = clock();
  const guard = new SpokenEchoGuard(windowMs, c.now);
  const handle = guard.begin(spoken);
  c.t += 1_500;
  guard.end(handle);
  c.t += 500;
  return { guard, c };
}

describe("N08: NFKC slår bredformede bokstaver og ligaturer sammen med de vanlige", () => {
  it("bredformede bokstaver og en ligatur gir samme token som vanlige bokstaver", () => {
    const fullwidth = cp(0xff33, 0xff45, 0xff4e, 0xff44); // «Send» med bredformede bokstaver
    const ligature = cp(0xfb01) + "le"; // «fi»-ligaturen + «le» = «file»
    expect(normalizeTokens(fullwidth)).toEqual(["send"]);
    expect(normalizeTokens(ligature)).toEqual(["file"]);
    expect(normalizeTokens(`${fullwidth} ${ligature}`)).toEqual(["send", "file"]);
    expect(foldForEcho(fullwidth)).toBe("send");
  });

  it("et ekko med bredformede bokstaver og ligaturer i det som ble lest opp forkastes likevel", () => {
    const fullwidth = cp(0xff33, 0xff45, 0xff4e, 0xff44);
    const ligature = cp(0xfb01) + "le";
    const { guard, c } = guardFor(`${fullwidth} alle ${ligature}ne til meg i dag`);
    expect(guard.isEcho("send alle filene til meg i dag", c.t)).toBe(true);
  });
});

describe("N29: et token som blir tomt etter folding blir aldri et token", () => {
  it("en enslig kombinasjonsaksent (eller flere, eller sammen med et usynlig tegn) gir ingen tokens og skiller ikke ordene", () => {
    const acute = cp(0x301);
    expect(normalizeTokens(acute)).toEqual([]);
    expect(normalizeTokens(`a ${acute} b`)).toEqual(["a", "b"]);
    expect(normalizeTokens(`a ${acute}${cp(0x302)} b`)).toEqual(["a", "b"]);
    expect(normalizeTokens(`a ${cp(0x200b)}${acute} b`)).toEqual(["a", "b"]);
    expect(normalizeTokens(`${acute} ${acute} ${acute} ${acute}`)).toEqual([]);
  });

  it("ingen token fra normalizeForEcho er tomt, og tegnområdene peker fortsatt i teksten", () => {
    const acute = cp(0x301);
    const text = `a ${acute} b ${acute} c`;
    const tokens = normalizeForEcho(text);
    expect(tokens.map((t) => t.token)).toEqual(["a", "b", "c"]);
    expect(tokens.every((t) => t.token.length > 0)).toBe(true);
    for (const t of tokens) {
      expect(text.slice(t.start, t.end)).toBe(t.token);
    }
  });
});

// --- S04: loggen har bare tall --------------------------------------------------------------------------------------------------

class FixedReplyCore extends ScriptedCore {
  constructor(private readonly replies: readonly string[]) {
    super();
  }
  override async chat(identity: VoiceIdentity, message: string): Promise<CoreReply> {
    const reply = this.replies[Math.min(this.chatCalls.length, this.replies.length - 1)] as string;
    this.chatCalls.push({ identity, message });
    return { reply, routed: "fast", session_id: "sess-echo-fix2-gaps" };
  }
}

class LoopbackTts implements TtsAdapter {
  readonly name = "loopback-tts-fix2-gaps";
  readonly processor = LOCAL;
  readonly sampleRate = 16_000;
  available(): boolean {
    return true;
  }
  synthesize(text: string): TtsPlayback {
    let cancelled = false;
    async function* generate(): AsyncIterable<Buffer> {
      for (let i = 0; i < Math.min(60, 4 + text.length); i += 1) {
        if (cancelled) return;
        await sleep(20);
        if (cancelled) return;
        yield Buffer.from(speechFrame(i === 0 ? text : undefined), "base64");
      }
    }
    return {
      frames: generate(),
      cancel(): void {
        cancelled = true;
      }
    };
  }
}

let gateway: RunningGateway | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await gateway?.close();
  gateway = undefined;
});

async function ownerUtters(client: TestClient, text: string): Promise<void> {
  client.send({ type: "audio", data: speechFrame(text) });
  client.send({ type: "audio", data: speechFrame() });
  await sleep(800);
  client.send({ type: "audio", data: silenceFrame() });
}

describe("S04: delvis ekko logges med tall, aldri med tekst", () => {
  it("voice_turn_partial_echo har bare tall (lengder og tellere), og ingen loggline har teksten som ble lest opp eller resten", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "));
    });
    const core = new FixedReplyCore(["Skal jeg sende e-posten til Per?", "ok"]);
    gateway = await startGateway({ core, stt: new MarkerStt(5), tts: new LoopbackTts() });
    const client = await new TestClient(gateway.url).connect();
    await client.startProven();
    await ownerUtters(client, "les opp beskjeden");
    await client.waitFor((m) => m.type === "tts_frame", 6_000);
    client.send({ type: "audio", data: speechFrame("Ja, send e-posten til Per") });
    await client.waitFor((m) => m.type === "tts_cancelled", 4_000);
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    const deadline = Date.now() + 6_000;
    while (core.chatCalls.length < 2 && Date.now() < deadline) await sleep(20);
    // Delvis ekko ble sendt videre som tur: resten er «Ja, send».
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden", "Ja, send"]);
    client.close();

    const partial = logged.filter((line) => line.includes('"voice_turn_partial_echo"'));
    expect(partial).toHaveLength(1);
    const entry = JSON.parse(partial[0] as string) as Record<string, unknown>;
    const { msg, ...fields } = entry;
    expect(msg).toBe("voice_turn_partial_echo");
    expect(Object.keys(fields).length).toBeGreaterThan(0);
    // Alle felt er tall: ingen tekst, hverken fra transkripsjonen eller fra resten.
    for (const [key, value] of Object.entries(fields)) {
      expect(typeof value, key).toBe("number");
    }
    expect(fields["rest_length"]).toBe("Ja, send".length);
    expect(fields["text_length"]).toBe("Ja, send e-posten til Per".length);
    // Ingen loggline (heller ikke andre) inneholder teksten som ble sagt, lest opp eller sendt videre.
    for (const line of logged) {
      expect(line).not.toContain("posten");
      expect(line).not.toContain("Ja, send");
      expect(line).not.toContain("Skal jeg");
    }
  }, 25_000);
});

// --- G5: en negativ echoWindowMs er fail-closed i sesjonen -------------------------------------------------------------------

describe("G5: negativ echoWindowMs (dokumentert i runbooken)", () => {
  it("SpokenEchoGuard alene tolker et vindu på 0 eller mindre som AV", () => {
    const spoken = "Skal jeg sende e-posten til Per i dag";
    const off = guardFor(spoken, -1);
    expect(off.guard.isEcho(spoken, off.c.t)).toBe(false);
    const on = guardFor(spoken, 10_000);
    expect(on.guard.isEcho(spoken, on.c.t)).toBe(true);
  });

  it("sesjonskonfigurasjonen tolker en negativ verdi som ugyldig og bruker standardvinduet: vernet er PÅ og ekkoet gir ingen tur", async () => {
    const core = new FixedReplyCore(["Skal jeg sende e-posten til Per?", "ok"]);
    gateway = await startGateway({ core, stt: new MarkerStt(5), tts: new LoopbackTts(), session: { echoWindowMs: -1 } });
    const client = await new TestClient(gateway.url).connect();
    await client.startProven();
    await ownerUtters(client, "les opp beskjeden");
    await client.waitFor((m) => m.type === "tts_frame", 6_000);
    client.send({ type: "audio", data: speechFrame("send e-posten til Per") });
    await client.waitFor((m) => m.type === "tts_cancelled", 4_000);
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    await sleep(2_000);
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden"]);
    client.close();
  }, 25_000);
});
