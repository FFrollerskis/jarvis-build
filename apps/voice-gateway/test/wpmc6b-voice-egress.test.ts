import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import type { AiVoiceEgressBlock, SpeechProcessorDeclaration, VoiceAuthorizationResult } from "@jarvis/contracts";
import { withLocalSttReserve, withLocalTtsReserve } from "../src/failover.ts";
import { VoiceHealth } from "../src/health.ts";
import { HttpCoreClient } from "../src/server.ts";
import type { SpeechCallContext } from "../src/speech-context.ts";
import { VoiceEgressDeniedError, VoiceEgressHolder, checkVoiceEgress, guardSttEgress, guardTtsEgress } from "../src/speech-egress.ts";
import { MarkerStt, type SttAdapter, type SttStream } from "../src/stt.ts";
import type { TtsAdapter, TtsPlayback } from "../src/tts.ts";
import type { VadAdapter, VadEvent } from "../src/vad.ts";
import { LOCAL, ScriptedCore, TestClient, grantFor, silenceFrame, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-MC6b: AI-grensen for tale. Gatewayen får Core sin avgjørelse (`egress`) med autorisasjonen og revalideringen, og en ekstern adapter får aldri tekst/lyd uten at den står i `allowed` (enforce). Ekte gateway og WebSocket,
 * skriptet Core, opptaksadaptere (ingen nettverk utover loopback). De eksterne adapterne pakkes slik `main.ts` gjør (porten først, så failover).
 */
const EXT_STT: SpeechProcessorDeclaration = { processor_id: "openai-audio-transcriptions", locality: "external", processor_row_declared: true, processor_terms_status: "VERIFIED" };
const EXT_TTS: SpeechProcessorDeclaration = { processor_id: "openai-audio-speech", locality: "external", processor_row_declared: true, processor_terms_status: "VERIFIED" };

class SpyStt implements SttAdapter {
  readonly processor: SpeechProcessorDeclaration;
  streams = 0;
  frames = 0;
  ends = 0;
  constructor(readonly name: string, processor: SpeechProcessorDeclaration) {
    this.processor = processor;
  }
  available(): boolean {
    return true;
  }
  startStream(): SttStream {
    this.streams += 1;
    const inner = new MarkerStt().startStream();
    return {
      pushAudio: (frame) => {
        this.frames += 1;
        inner.pushAudio(frame);
      },
      end: async () => {
        this.ends += 1;
        return inner.end();
      },
      onPartial: (cb) => inner.onPartial(cb)
    };
  }
}

class SpyTts implements TtsAdapter {
  readonly texts: string[] = [];
  readonly sampleRate = 24_000;
  constructor(readonly name: string, readonly processor: SpeechProcessorDeclaration) {}
  available(): boolean {
    return true;
  }
  synthesize(text: string): TtsPlayback {
    this.texts.push(text);
    return {
      frames: (async function* () {
        yield Buffer.alloc(480);
      })(),
      cancel: () => undefined
    };
  }
}

/** Core-fake som svarer med en egress-blokk ved autorisasjon og ved hver revalidering. */
class EgressCore extends ScriptedCore {
  authorizeBlock: AiVoiceEgressBlock | undefined;
  validateBlock: AiVoiceEgressBlock | null = null;
  validations = 0;

  constructor(block?: AiVoiceEgressBlock) {
    super();
    this.authorizeBlock = block;
    this.validateBlock = block ?? null;
  }

  override async authorizeVoiceSession(evidence: unknown): Promise<VoiceAuthorizationResult> {
    this.authorizeCalls.push(evidence);
    return { ok: true, grant: grantFor(evidence as Record<string, unknown>), ...(this.authorizeBlock !== undefined ? { egress: this.authorizeBlock } : {}) };
  }

  override async validateSession(_token?: string, onEgress?: (block: AiVoiceEgressBlock | null) => void): Promise<"ok" | "denied" | "unavailable"> {
    this.validations += 1;
    onEgress?.(this.validateBlock);
    return "ok";
  }
}

const enforce = (...allowed: string[]): AiVoiceEgressBlock => ({ mode: "enforce", allowed });
const observe = (...allowed: string[]): AiVoiceEgressBlock => ({ mode: "observe", allowed });

function scriptedVad(): VadAdapter {
  let speaking = false;
  return {
    push(frame: Buffer): VadEvent {
      if (frame.readInt16LE(0) !== 0) {
        if (!speaking) {
          speaking = true;
          return "speech_start";
        }
        return "speech";
      }
      if (!speaking) return "silence";
      speaking = false;
      return "end_of_turn";
    },
    reset(): void {
      speaking = false;
    }
  };
}

let gateway: RunningGateway | null = null;
const clients: TestClient[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  if (gateway) await gateway.close();
  gateway = null;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

interface Rig {
  core: EgressCore;
  stt: SpyStt;
  tts: SpyTts;
  client: TestClient;
  health: VoiceHealth;
}

async function rig(options: { block?: AiVoiceEgressBlock; own?: "off" | "observe" | "enforce"; reserve?: boolean } = {}): Promise<Rig> {
  const core = new EgressCore(options.block);
  const stt = new SpyStt("ext-stt", EXT_STT);
  const tts = new SpyTts("ext-tts", EXT_TTS);
  const health = new VoiceHealth();
  const own = options.own ?? "off";
  const log = (): void => undefined;
  let sttAdapter = guardSttEgress(stt, own, log);
  let ttsAdapter = guardTtsEgress(tts, own, log);
  if (options.reserve === true) {
    sttAdapter = withLocalSttReserve(sttAdapter, new SpyStt("local-stt", LOCAL), { health, log });
    ttsAdapter = withLocalTtsReserve(ttsAdapter, new SpyTts("local-tts", LOCAL), { health, log });
  }
  gateway = await startGateway({ core, stt: sttAdapter, tts: ttsAdapter, health, vad: scriptedVad });
  const client = await new TestClient(gateway.url).connect();
  clients.push(client);
  await client.startProven();
  return { core, stt, tts, client, health };
}

async function utter(client: TestClient, text: string): Promise<void> {
  client.send({ type: "audio", data: speechFrame(text) });
  client.send({ type: "audio", data: silenceFrame() });
}

const settle = (ms = 150): Promise<void> => new Promise((r) => setTimeout(r, ms));
const healthFailures = (health: VoiceHealth, component: string): number => health.snapshot({ [component]: true })[component]!.failures;

describe("porten (ren logikk)", () => {
  const call = (own: "off" | "observe" | "enforce", block: AiVoiceEgressBlock | null, processor: SpeechProcessorDeclaration = EXT_STT): { thrown: boolean; lines: Array<Record<string, unknown>> } => {
    const lines: Array<Record<string, unknown>> = [];
    let thrown = false;
    try {
      checkVoiceEgress(processor, own, block === null ? undefined : new VoiceEgressHolder(block), (l) => lines.push(l));
    } catch (err) {
      expect(err).toBeInstanceOf(VoiceEgressDeniedError);
      thrown = true;
    }
    return { thrown, lines };
  };

  it("strengeste av eget flagg og Core vinner; uten svar fra Core nekter enforce alle eksterne; lokale berøres aldri", () => {
    expect(call("off", null).thrown).toBe(false);
    expect(call("off", null).lines).toEqual([]);
    expect(call("enforce", null)).toEqual({ thrown: true, lines: [{ msg: "voice_egress_denied", processor: "openai:stt", reason: "no_core_decision" }] });
    expect(call("observe", null)).toEqual({ thrown: false, lines: [{ msg: "voice_egress_would_deny", processor: "openai:stt", reason: "no_core_decision" }] });
    expect(call("off", enforce()).thrown).toBe(true);
    expect(call("observe", enforce()).thrown).toBe(true);
    expect(call("enforce", observe()).thrown).toBe(true);
    expect(call("off", observe())).toEqual({ thrown: false, lines: [{ msg: "voice_egress_would_deny", processor: "openai:stt", reason: "not_allowed" }] });
    expect(call("enforce", enforce("openai:stt")).thrown).toBe(false);
    expect(call("off", enforce("openai:tts")).thrown).toBe(true);
    expect(call("enforce", null, LOCAL)).toEqual({ thrown: false, lines: [] });
  });

  it("en ekstern adapter uten kjent prosessor-id regnes som ikke tillatt (også prototypnøkler)", () => {
    for (const processor_id of ["nytt-produkt", "toString", "__proto__", "constructor"]) {
      const result = call("off", enforce("openai:stt"), { ...EXT_STT, processor_id });
      expect(result.thrown, processor_id).toBe(true);
      expect(result.lines[0], processor_id).toMatchObject({ processor: "unknown", reason: "processor_unknown" });
    }
  });

  it("logger én gang per sesjon, ikke én linje per setning", () => {
    const lines: unknown[] = [];
    const view = new VoiceEgressHolder(observe());
    for (let i = 0; i < 5; i += 1) checkVoiceEgress(EXT_TTS, "off", view, (l) => lines.push(l));
    expect(lines).toHaveLength(1);
  });
});

describe("pakkede adaptere", () => {
  const ctx = (view: VoiceEgressHolder): SpeechCallContext => ({ memorySpace: "personal", authority: "SERVER_VERIFIED", egress: view });

  it("nekt: den ekte adapteren kalles aldri; lokale adaptere pakkes ikke", () => {
    const stt = new SpyStt("s", EXT_STT);
    const tts = new SpyTts("t", EXT_TTS);
    const guardedStt = guardSttEgress(stt, "off", () => undefined);
    const guardedTts = guardTtsEgress(tts, "off", () => undefined);
    const denied = new VoiceEgressHolder(enforce());
    expect(() => guardedStt.startStream(ctx(denied))).toThrow(VoiceEgressDeniedError);
    expect(() => guardedTts.synthesize("hemmelig svar", undefined, ctx(denied))).toThrow(VoiceEgressDeniedError);
    expect([stt.streams, tts.texts]).toEqual([0, []]);
    const local = new SpyStt("l", LOCAL);
    expect(guardSttEgress(local, "enforce")).toBe(local);
    expect(guardTtsEgress(new SpyTts("l", LOCAL), "enforce").name).toBe("l");
    expect(guardedTts.sampleRate).toBe(24_000);
    expect(guardedStt.processor).toBe(EXT_STT);
    expect(guardedStt.available()).toBe(true);
  });

  it("end() sjekker på nytt: tilbakekalt mellom start og slutt laster ikke opp lyden", async () => {
    const stt = new SpyStt("s", EXT_STT);
    const view = new VoiceEgressHolder(enforce("openai:stt"));
    const stream = guardSttEgress(stt, "off", () => undefined).startStream(ctx(view));
    stream.pushAudio(Buffer.alloc(640));
    view.update(enforce());
    await expect(stream.end()).rejects.toBeInstanceOf(VoiceEgressDeniedError);
    expect(stt.ends).toBe(0);
  });
});

describe("gatewayen med Core sin avgjørelse", () => {
  it("nekt (tom liste): STT-adapteren får ikke én ramme; klienten får ÉN beskjed; helsen røres ikke", async () => {
    const { client, stt, health } = await rig({ block: enforce() });
    await utter(client, "hei");
    await utter(client, "igjen");
    await client.waitFor((m) => m["error"] === "speech_egress_denied_stt");
    await settle();
    expect([stt.streams, stt.frames, stt.ends]).toEqual([0, 0, 0]);
    expect(client.errors()).toEqual(["speech_egress_denied_stt"]);
    expect(client.messages.some((m) => m.type === "final")).toBe(false);
    expect(healthFailures(health, "stt")).toBe(0);
  });

  it("tillatt: transkripsjon og tale går ut som før", async () => {
    const { client, stt, tts } = await rig({ block: enforce("openai:stt", "openai:tts") });
    await utter(client, "hei");
    await client.waitFor((m) => m.type === "tts_frame");
    expect(stt.ends).toBe(1);
    expect(tts.texts.join(" ")).toContain("svar:hei");
    expect(client.errors()).toEqual([]);
  });

  it("STT tillatt men TTS nektet: svaret kommer som tekst, aldri til TTS-behandleren, og helsen røres ikke", async () => {
    const { client, stt, tts, health } = await rig({ block: enforce("openai:stt") });
    await utter(client, "hei");
    const reply = await client.waitFor((m) => m.type === "reply");
    expect(reply["reply"]).toBe("svar:hei");
    await client.waitFor((m) => m["error"] === "speech_egress_denied_tts");
    await settle();
    expect(tts.texts).toEqual([]);
    expect(stt.ends).toBe(1);
    expect(client.errors()).toEqual(["speech_egress_denied_tts"]);
    expect(healthFailures(health, "tts")).toBe(0);
  });

  it("en nekting som kommer med revalideringen slår inn i den løpende sesjonen", async () => {
    const { client, core, stt } = await rig({ block: enforce("openai:stt", "openai:tts") });
    await utter(client, "en");
    await client.waitFor((m) => m.type === "reply");
    core.validateBlock = enforce();
    await utter(client, "to");
    await client.waitFor((m) => m["error"] === "speech_egress_denied_stt");
    await settle();
    expect(stt.ends).toBe(1);
    expect(client.messages.filter((m) => m.type === "final").map((m) => m["text"])).toEqual(["en"]);
  });

  it("uten blokk og uten eget flagg: uendret oppførsel; med eget enforce og intet svar fra Core: nekt (fail closed)", async () => {
    const off = await rig();
    await utter(off.client, "hei");
    await off.client.waitFor((m) => m.type === "tts_frame");
    expect([off.stt.ends, off.client.errors()]).toEqual([1, []]);
    off.client.close();
    await gateway!.close();
    gateway = null;

    const strict = await rig({ own: "enforce" });
    await utter(strict.client, "hei");
    await strict.client.waitFor((m) => m["error"] === "speech_egress_denied_stt");
    expect(strict.stt.streams).toBe(0);
  });

  it("observe: ingenting stoppes", async () => {
    const { client, stt, tts } = await rig({ block: observe() });
    await utter(client, "hei");
    await client.waitFor((m) => m.type === "tts_frame");
    expect([stt.ends, tts.texts.length > 0, client.errors()]).toEqual([1, true, []]);
  });
});

describe("talesiden (web/voice.html, kjørt i vm)", () => {
  const html = readFileSync(fileURLToPath(new URL("../../web/voice.html", import.meta.url)), "utf8");
  const region = (name: string): string => {
    const match = new RegExp(`// @wpv2-begin ${name}\\n([\\s\\S]*?)// @wpv2-end ${name}`).exec(html);
    if (!match) throw new Error(`mangler markør-region ${name}`);
    return match[1] as string;
  };
  const statusFor = (error: string): string => {
    const context = vm.createContext({ setTimeout: () => 0, Date, String, Math, Number, JSON, Uint8Array, Int16Array, Float32Array, AudioContext: class {} });
    const prelude = `
      let playbackCtx = null; let nextPlaybackTime = 0; const pendingPlaybackSources = []; let ttsLevel = 0; let ttsSampleRate = 24000;
      const techLogEl = { textContent: "" }; const statusEl = { textContent: "" }; const liveEl = { textContent: "" }; const enrollPanel = { style: {} };
      const appendTurn = () => undefined; const showMetrics = () => undefined; const showBlockPanel = () => undefined;
      const VOICE_AUTHORITY_DENIAL_TEXT = {}; const stopConversation = () => undefined;`;
    const code = [prelude, region("tech-log"), region("tts-guard"), region("playback"), region("handle-server-message"), "globalThis.run = (e) => { handleServerMessage({ type: \"error\", error: e }); return statusEl.textContent; };"].join("\n");
    vm.runInContext(code, context);
    return (context as unknown as { run(e: string): string }).run(error);
  };

  it("nekt i AI-grensen vises som lesbar tekst, ikke som rå feilkode; andre feil er uendret", () => {
    for (const direction of ["stt", "tts"]) {
      const shown = statusFor(`speech_egress_denied_${direction}`);
      expect(shown).toContain("AI-egress-regelen nektet");
      expect(shown).not.toContain("speech_egress_denied");
    }
    expect(statusFor("speech_egress_denied_stt")).not.toBe(statusFor("speech_egress_denied_tts"));
    expect(statusFor("tts_error")).toBe("Feil: tts_error");
  });
});

describe("failover: nekt i AI-grensen gir lokal reserve uten straff", () => {
  it("lokal reserve tar over, ingen nedkjøling: straks Core åpner brukes den eksterne igjen", async () => {
    const health = new VoiceHealth();
    const primary = new SpyTts("ext-tts", EXT_TTS);
    const reserve = new SpyTts("local-tts", LOCAL);
    const view = new VoiceEgressHolder(enforce());
    const tts = withLocalTtsReserve(guardTtsEgress(primary, "off", () => undefined), reserve, { health, log: () => undefined });
    const context: SpeechCallContext = { memorySpace: "personal", authority: "SERVER_VERIFIED", egress: view };
    const drain = async (): Promise<void> => {
      for await (const _frame of tts.synthesize("hei", undefined, context).frames) void _frame;
    };
    await drain();
    expect([primary.texts, reserve.texts]).toEqual([[], ["hei"]]);
    view.update(enforce("openai:tts"));
    await drain();
    expect(primary.texts).toEqual(["hei"]);
    expect(healthFailures(health, "tts_primary")).toBe(0);
    expect((tts.status?.() as { failover: Record<string, unknown> }).failover).toMatchObject({ primary_in_cooldown: false, last_reason: "egress_denied" });
  });

  it("STT: det samme ved start av strømmen, og lyden går aldri til den eksterne", async () => {
    const health = new VoiceHealth();
    const primary = new SpyStt("ext-stt", EXT_STT);
    const reserve = new SpyStt("local-stt", LOCAL);
    const view = new VoiceEgressHolder(enforce());
    const stt = withLocalSttReserve(guardSttEgress(primary, "off", () => undefined), reserve, { health, log: () => undefined });
    const stream = stt.startStream({ memorySpace: "personal", authority: "SERVER_VERIFIED", egress: view });
    stream.pushAudio(Buffer.from(speechFrame("hallo"), "base64"));
    await expect(stream.end()).resolves.toBe("hallo");
    expect([primary.streams, primary.frames, reserve.ends]).toEqual([0, 0, 1]);
    expect(healthFailures(health, "stt_primary")).toBe(0);
  });

  it("gatewayen med reserve: nektet ekstern, brukeren får fortsatt transkripsjon og tale lokalt", async () => {
    const { client, stt, tts } = await rig({ block: enforce(), reserve: true });
    await utter(client, "lokalt");
    await client.waitFor((m) => m.type === "tts_frame");
    expect([stt.streams, tts.texts]).toEqual([0, []]);
    expect(client.errors()).toEqual([]);
  });
});

describe("HttpCoreClient leser Core sin blokk", () => {
  async function core(body: Record<string, unknown>): Promise<string> {
    const server = createServer((req: IncomingMessage, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("revalidering: blokk videre; uten blokk = null; en blokk som ikke lar seg tolke nekter alt (enforce, tom liste)", async () => {
    const seen: Array<AiVoiceEgressBlock | null> = [];
    for (const body of [{ ok: true, egress: enforce("openai:stt") }, { ok: true }, { ok: true, egress: { mode: "enforce", allowed: ["openai:stt"], extra: 1 } }, { ok: true, egress: { mode: "off", allowed: [] } }, { ok: true, egress: null }]) {
      expect(await new HttpCoreClient(await core(body)).validateSession("tok-x", (b) => seen.push(b))).toBe("ok");
    }
    expect(seen).toEqual([enforce("openai:stt"), null, enforce(), enforce(), enforce()]);
    let called = false;
    expect(await new HttpCoreClient(await core({ ok: false })).validateSession("tok-x", () => (called = true))).toBe("unavailable");
    expect(called).toBe(false);
  });

  it("autorisasjon: blokken følger grantet; en ukjent form feiler parsingen (fail closed)", async () => {
    const grant = grantFor({ person_id: "p", tenant_id: "t", device_id: "d", memory_space: "personal" });
    const ok = await new HttpCoreClient(await core({ ok: true, grant, egress: enforce("openai:tts") })).authorizeVoiceSession({});
    expect(ok).toMatchObject({ ok: true, egress: { mode: "enforce", allowed: ["openai:tts"] } });
    await expect(new HttpCoreClient(await core({ ok: true, grant, egress: { mode: "enforce" } })).authorizeVoiceSession({})).rejects.toThrow();
  });
});

describe("main.ts: komposisjonen", () => {
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts"), "utf8");

  it("begge eksterne kandidatene pakkes i porten FØR failover og før serveren får dem; ingen annen adapter komponeres", () => {
    const guardStt = source.indexOf("selected.stt = guardSttEgress(selected.stt, egressMode);");
    const guardTts = source.indexOf("selected.tts = guardTtsEgress(selected.tts, egressMode);");
    const failover = source.indexOf("withLocalSttReserve(selected.stt");
    const serverAt = source.indexOf("createVoiceGateway({");
    expect(guardStt).toBeGreaterThan(0);
    expect(guardTts).toBeGreaterThan(0);
    expect(Math.max(guardStt, guardTts)).toBeLessThan(failover);
    expect(failover).toBeLessThan(serverAt);
    expect(source).toMatch(/createVoiceGateway\(\{[^}]*\bstt, tts\b/);
  });
});

describe("main.ts: eget flagg", () => {
  const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts");
  async function freePort(): Promise<string> {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((done) => server.close(() => done()));
    return String(port);
  }
  async function run(flag: string, waitFor: string): Promise<{ code: number | null; log: string }> {
    // Sammensatt ved kjøring: en liksom-nøkkel gjør OpenAI-adapterne «tilgjengelige» (ingenting kalles ved oppstart).
    const fakeKey = ["sk", "test", "x".repeat(20)].join("-");
    const port = await freePort();
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", MAIN], {
      env: { PATH: process.env["PATH"] ?? "", JARVIS_VOICE_PORT: port, JARVIS_CORE_URL: "http://127.0.0.1:9", OPENAI_API_KEY: fakeKey, JARVIS_MC_AI_EGRESS: flag },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let log = "";
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail(new Error(`voice main tok for lang tid:\n${log}`));
      }, 60_000);
      const onData = (chunk: Buffer): void => {
        log += chunk.toString();
        if (log.includes(waitFor)) child.kill("SIGTERM");
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => {
        clearTimeout(timer);
        done({ code, log });
      });
    });
  }

  it("en ukjent verdi stopper oppstarten (kode 1) uten å gjengi verdien; enforce står i oppstartslinja", async () => {
    const bad = await run("Enforce-99", "listening");
    expect(bad.code).toBe(1);
    expect(bad.log).toContain("ai_egress_config_invalid");
    expect(bad.log).not.toContain("Enforce-99");
    expect(bad.log).not.toContain("jarvis-voice-gateway listening");
    const good = await run("enforce", "jarvis-voice-gateway listening");
    expect(good.log).toContain('"ai_egress":"enforce"');
    const off = await run("", "jarvis-voice-gateway listening");
    expect(off.log).not.toContain("ai_egress");
  }, 200_000);
});
