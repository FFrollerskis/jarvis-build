import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTHORITY_MAX_AGE_CAP_MS, VoiceAuthorityMonitor, type VoiceAuthorityStatus } from "../src/authority-monitor.ts";
import { resolveLimits } from "../src/limits.ts";
import { HttpCoreClient } from "../src/server.ts";
import { VoiceSession, type CoreClient, type CoreReply, type SessionEvents, type VoiceIdentity } from "../src/session.ts";
import { MarkerStt, type SttAdapter, type SttStream } from "../src/stt.ts";
import type { TtsAdapter, TtsPlayback } from "../src/tts.ts";
import { EnergyVad, type VadAdapter, type VadEvent } from "../src/vad.ts";
import { IDENTITY, LOCAL, PROOF, ScriptedCore, TestClient, silenceFrame, sleep, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-SECFIX20: en bevist talesesjon revalideres mot Core mens lyd flyter og før lyd går til STT. Ekte gateway og WebSocket, skriptet Core og opptaks-STT (ingen nettverk utover loopback).
 */

/** Deterministisk VAD: en ramme med energi starter/holder en tur, stillhet avslutter den. */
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

/** Teller hva STT-adapteren (og dermed en ekstern behandler) faktisk får. */
class RecordingStt implements SttAdapter {
  readonly name = "recording-test";
  readonly processor = LOCAL;
  streams = 0;
  frames = 0;
  ends = 0;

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

/** Core som teller revalideringer og kan holde dem tilbake. */
class CountingCore extends ScriptedCore {
  validations = 0;
  hold: Array<(status: VoiceAuthorityStatus) => void> = [];
  holding = false;

  override async validateSession(): Promise<VoiceAuthorityStatus> {
    this.validations += 1;
    if (this.holding) return new Promise((resolve) => this.hold.push(resolve));
    return super.validateSession();
  }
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface Rig {
  core: CountingCore;
  stt: RecordingStt;
  client: TestClient;
}

async function provenRig(options: { core?: CountingCore; limits?: { authorityMaxAgeMs: number } } = {}): Promise<Rig> {
  const core = options.core ?? new CountingCore();
  const stt = new RecordingStt();
  gateway = await startGateway({ core, stt, vad: scriptedVad, ...(options.limits ? { limits: options.limits } : {}) });
  const client = await new TestClient(gateway.url).connect();
  clients.push(client);
  await client.startProven();
  return { core, stt, client };
}

const audio = (client: TestClient, data: string): void => client.send({ type: "audio", data });

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timeout i waitUntil");
    await sleep(5);
  }
}

describe("friskt grant", () => {
  it("ytringen transkriberes og besvares, og revalideres før STT (ved start og før avslutning)", async () => {
    const { core, stt, client } = await provenRig();
    audio(client, speechFrame("hei"));
    audio(client, silenceFrame());
    const reply = await client.waitFor((m) => m.type === "reply");
    expect(reply["reply"]).toBe("svar:hei");
    expect(client.errors()).toEqual([]);
    expect(core.validations).toBe(2);
    expect([stt.streams, stt.ends]).toEqual([1, 1]);
  });

  it("en ubevist sesjon revalideres aldri (intet grant å spørre om)", async () => {
    const core = new CountingCore();
    gateway = await startGateway({ core, stt: new RecordingStt(), vad: scriptedVad });
    const client = await new TestClient(gateway.url).connect();
    clients.push(client);
    await client.startUnproven();
    audio(client, speechFrame("hei"));
    audio(client, silenceFrame());
    await client.waitFor((m) => m.type === "final");
    expect(core.validations).toBe(0);
  });

  it("revalideringen er periodisk: eldre enn grensen fornyes før neste ramme, ellers ikke", async () => {
    const { core, client } = await provenRig({ limits: { authorityMaxAgeMs: 800 } });
    for (let i = 0; i < 10; i += 1) audio(client, silenceFrame());
    await sleep(100);
    expect(core.validations).toBe(0);
    await sleep(850);
    audio(client, silenceFrame());
    await waitUntil(() => core.validations === 1);
    for (let i = 0; i < 10; i += 1) audio(client, silenceFrame());
    await sleep(100);
    expect(core.validations).toBe(1);
    expect(client.errors()).toEqual([]);
  });
});

describe("tilbakekalt eller ubekreftet grant river sesjonen", () => {
  it("midt i tale: feilkode, ingen flere rammer til STT, ingen avslutning og ingen tur", async () => {
    const { core, stt, client } = await provenRig({ limits: { authorityMaxAgeMs: 100 } });
    audio(client, speechFrame("hemmelig"));
    await waitUntil(() => stt.frames > 0);
    core.validation = "denied";
    await sleep(150);
    audio(client, speechFrame("mer"));
    await client.waitFor((m) => m.type === "error" && m["error"] === "voice_authority_revoked");
    const before = stt.frames;
    audio(client, speechFrame("enda mer"));
    audio(client, silenceFrame());
    await client.waitFor((m) => m.type === "error" && m["error"] === "no_session");
    expect(stt.frames).toBe(before);
    expect(stt.ends).toBe(0);
    expect(core.chatCalls).toEqual([]);
    expect(client.messages.some((m) => m.type === "final" || m.type === "reply")).toBe(false);
  });

  it("før en ytring: STT får aldri en strøm", async () => {
    const { core, stt, client } = await provenRig();
    core.validation = "denied";
    audio(client, speechFrame("hemmelig"));
    await client.waitFor((m) => m.type === "error" && m["error"] === "voice_authority_revoked");
    audio(client, silenceFrame());
    await client.waitFor((m) => m.type === "error" && m["error"] === "no_session");
    expect([stt.streams, stt.frames, stt.ends]).toEqual([0, 0, 0]);
    expect(core.chatCalls).toEqual([]);
  });

  it("mellom tale og avslutning: den ferdige ytringen sendes ikke til STT-avslutningen og gir ingen tur", async () => {
    const { core, stt, client } = await provenRig();
    audio(client, speechFrame("hemmelig"));
    await waitUntil(() => stt.frames > 0);
    core.validation = "denied";
    audio(client, silenceFrame());
    await client.waitFor((m) => m.type === "error" && m["error"] === "voice_authority_revoked");
    await sleep(100);
    expect(stt.ends).toBe(0);
    expect(core.chatCalls).toEqual([]);
    expect(client.messages.some((m) => m.type === "final" || m.type === "reply")).toBe(false);
    expect(client.errors()).toEqual(["voice_authority_revoked"]);
  });

  it("Core utilgjengelig: samme riving med egen feilkode", async () => {
    const { core, stt, client } = await provenRig();
    core.validation = "unavailable";
    audio(client, speechFrame("hei"));
    await client.waitFor((m) => m.type === "error" && m["error"] === "voice_authority_unavailable");
    expect([stt.streams, stt.frames]).toEqual([0, 0]);
  });

  it("en revalidering som kaster regnes som utilgjengelig", async () => {
    const core = new CountingCore();
    core.validateSession = async () => {
      throw new Error("socket hang up");
    };
    const { stt, client } = await provenRig({ core });
    audio(client, speechFrame("hei"));
    await client.waitFor((m) => m.type === "error" && m["error"] === "voice_authority_unavailable");
    expect([stt.streams, stt.frames]).toEqual([0, 0]);
  });

  it("en Core-klient som ikke kan revalidere gir ingen bevist sesjon", async () => {
    const scripted = new ScriptedCore();
    const core: CoreClient = {
      authorizeVoiceSession: (evidence) => scripted.authorizeVoiceSession(evidence),
      chat: (identity: VoiceIdentity, message: string): Promise<CoreReply> => scripted.chat(identity, message)
    };
    gateway = await startGateway({ core });
    const client = await new TestClient(gateway.url).connect();
    clients.push(client);
    client.send({ type: "start", identity: IDENTITY, device_proof: PROOF });
    await client.waitFor((m) => m.type === "error" && m["error"] === "voice_authority_unavailable");
    expect(client.messages.some((m) => m.type === "started")).toBe(false);
    expect(scripted.authorizeCalls).toEqual([]);
  });

  it.each([
    ["forbindelsen lukkes", async (client: TestClient): Promise<void> => {
      client.close();
      await client.waitClosed();
    }],
    ["en ny sesjon erstatter den gamle", async (client: TestClient): Promise<void> => {
      client.send({ type: "start", identity: IDENTITY, device_proof: PROOF });
      await waitUntil(() => client.messages.filter((m) => m.type === "started").length === 2);
    }]
  ])("%s mens den siste bekreftelsen (før avslutning) er underveis: STT avsluttes aldri", async (_title, tearDown) => {
    const { core, stt, client } = await provenRig();
    audio(client, speechFrame("hemmelig"));
    await waitUntil(() => stt.frames > 0);
    core.holding = true;
    audio(client, silenceFrame());
    await waitUntil(() => core.hold.length === 1);
    core.holding = false;
    await tearDown(client);
    await sleep(50);
    for (const resolve of core.hold.splice(0)) resolve("ok");
    await sleep(100);
    expect(stt.ends).toBe(0);
    expect(core.chatCalls).toEqual([]);
  });

  it("et sent svar fra forrige sesjon river ikke den nye på samme forbindelse", async () => {
    const { core, stt, client } = await provenRig();
    core.holding = true;
    audio(client, speechFrame("gammel"));
    await waitUntil(() => core.hold.length === 1);
    client.send({ type: "start", identity: IDENTITY, device_proof: PROOF });
    await waitUntil(() => client.messages.filter((m) => m.type === "started").length === 2);
    core.holding = false;
    for (const resolve of core.hold.splice(0)) resolve("denied");
    await sleep(100);
    expect(client.errors()).toEqual([]);
    audio(client, speechFrame("ny"));
    audio(client, silenceFrame());
    const reply = await client.waitFor((m) => m.type === "reply");
    expect(reply["reply"]).toBe("svar:ny");
    expect([stt.streams, stt.ends]).toEqual([1, 1]);
  });

  it("forbindelsen lukkes mens bekreftelsen er underveis: ingen STT-strøm åpnes etterpå", async () => {
    const { core, stt, client } = await provenRig();
    core.holding = true;
    audio(client, speechFrame("hei"));
    await waitUntil(() => core.hold.length === 1);
    client.close();
    await client.waitClosed();
    await sleep(50);
    for (const resolve of core.hold.splice(0)) resolve("ok");
    await sleep(100);
    expect([stt.streams, stt.frames]).toEqual([0, 0]);
  });
});

describe("«test stemmen» går til TTS-behandleren og krever fersk autoritet", () => {
  async function sampleRig(proven = true, limits: { voiceSampleMinIntervalMs?: number; authorityMaxAgeMs?: number } = {}) {
    const core = new CountingCore();
    const spoken: string[] = [];
    const tts: TtsAdapter = {
      name: "recording-tts",
      processor: LOCAL,
      available: () => true,
      synthesize: (text: string): TtsPlayback => {
        spoken.push(text);
        return { frames: (async function* () {})(), cancel: () => undefined };
      }
    };
    gateway = await startGateway({ core, stt: new RecordingStt(), tts, vad: scriptedVad, limits });
    const client = await new TestClient(gateway.url).connect();
    clients.push(client);
    await (proven ? client.startProven() : client.startUnproven());
    return { core, spoken, client };
  }

  it("friskt grant: ett nytt kall til Core, så opplesningen", async () => {
    const { core, spoken, client } = await sampleRig();
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length > 0);
    expect(core.validations).toBe(1);
    expect(client.errors()).toEqual([]);
  });

  it.each(["denied", "unavailable"] as const)("%s: ingenting går til TTS, sesjonen rives", async (status) => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 1 });
    core.validation = status;
    client.send({ type: "voice_sample" });
    await client.waitFor((m) => m.type === "error" && m["error"] === (status === "denied" ? "voice_authority_revoked" : "voice_authority_unavailable"));
    client.send({ type: "voice_sample" });
    await client.waitFor((m) => m.type === "error" && m["error"] === "no_session");
    expect(spoken).toEqual([]);
  });

  it("forbindelsen lukkes mens bekreftelsen er underveis: ingen opplesning etterpå", async () => {
    const { core, spoken, client } = await sampleRig();
    core.holding = true;
    client.send({ type: "voice_sample" });
    await waitUntil(() => core.hold.length === 1);
    client.close();
    await client.waitClosed();
    await sleep(50);
    for (const resolve of core.hold.splice(0)) resolve("ok");
    await sleep(100);
    expect(spoken).toEqual([]);
  });

  const busy = (client: TestClient): number => client.errors().filter((e) => e === "voice_busy").length;
  /** En ugyldig ramme besvares ved mottak: når svaret er her, har serveren tatt imot alt som ble sendt før den. */
  const received = async (client: TestClient): Promise<void> => {
    const count = (): number => client.errors().filter((e) => e === "invalid_json").length;
    const before = count();
    client.sendRaw("{");
    await waitUntil(() => count() > before);
  };

  it("en byge gir ett kall til Core og én opplesning; resten får voice_busy, og økten står", async () => {
    const { core, spoken, client } = await sampleRig();
    for (let i = 0; i < 10; i++) client.send({ type: "voice_sample" });
    await waitUntil(() => busy(client) + spoken.length >= 10);
    await sleep(100);
    expect([core.validations, spoken.length], "kall til Core og opplesninger").toEqual([1, 1]);
    expect(busy(client)).toBe(9);
    expect(client.closeEvent).toBeNull();
    expect(client.errors().filter((e) => e !== "voice_busy")).toEqual([]);
  });

  it("standarden er minst ett sekund mellom to", () => {
    expect(resolveLimits().voiceSampleMinIntervalMs).toBe(1_000);
  });

  it("for tidlig etter en ferdig opplesning avvises uten kall", async () => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 60_000 });
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length === 1);
    client.send({ type: "voice_sample" });
    await waitUntil(() => busy(client) + spoken.length >= 2);
    await sleep(50);
    expect([core.validations, spoken.length]).toEqual([1, 1]);
  });

  it("etter avstanden slippes neste gjennom, med en ny bekreftelse", async () => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 50 });
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length === 1);
    await sleep(120);
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length === 2);
    expect(core.validations).toBe(2);
    expect(busy(client)).toBe(0);
  });

  it("høyst én om gangen: mens en bekreftelse er underveis avvises neste, også etter avstanden", async () => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 1 });
    core.holding = true;
    client.send({ type: "voice_sample" });
    await waitUntil(() => core.hold.length === 1);
    await sleep(50);
    client.send({ type: "voice_sample" });
    await received(client);
    core.holding = false;
    for (const resolve of core.hold.splice(0)) resolve("ok");
    await waitUntil(() => spoken.length >= 1);
    await sleep(100);
    expect([core.validations, spoken.length]).toEqual([1, 1]);
    expect(busy(client)).toBe(1);
  });

  it("plassen frigis av opplesningen selv, ikke av en melding som lå foran i køen", async () => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 1, authorityMaxAgeMs: 100 });
    await sleep(150); // neste lydramme spør Core før den går videre
    core.holding = true;
    audio(client, silenceFrame());
    await waitUntil(() => core.hold.length === 1);
    client.send({ type: "voice_sample" }); // i køen bak lydrammen
    await received(client);
    core.hold.splice(0, 1)[0]!("ok"); // lydrammen er ferdig
    await waitUntil(() => core.hold.length === 1); // nå venter opplesningen på sin bekreftelse
    await sleep(20);
    client.send({ type: "voice_sample" }); // den første er ikke ferdig: avvises
    await received(client);
    core.holding = false;
    for (const resolve of core.hold.splice(0)) resolve("ok");
    await waitUntil(() => spoken.length >= 1);
    await sleep(100);
    expect([core.validations, spoken.length, busy(client)]).toEqual([2, 1, 1]);
  });

  async function withShiftedWallClock(shiftMs: number, run: () => Promise<void>): Promise<void> {
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + shiftMs);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
  }

  it("avstanden måles monotont: et hopp frem i veggklokken slipper ikke neste gjennom", async () => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 60_000 });
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length === 1);
    await withShiftedWallClock(300_000, async () => {
      client.send({ type: "voice_sample" });
      await waitUntil(() => busy(client) + spoken.length >= 2);
      await sleep(50);
    });
    expect([core.validations, spoken.length]).toEqual([1, 1]);
  });

  it("avstanden måles monotont: et hopp tilbake i veggklokken låser ikke ute neste", async () => {
    const { core, spoken, client } = await sampleRig(true, { voiceSampleMinIntervalMs: 50 });
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length === 1);
    await withShiftedWallClock(-3_600_000, async () => {
      await sleep(120);
      client.send({ type: "voice_sample" });
      await waitUntil(() => busy(client) + spoken.length >= 2);
    });
    expect([core.validations, spoken.length]).toEqual([2, 2]);
  });

  it("en ubevist sesjon har intet grant å spørre om og leses opp som før", async () => {
    const { core, spoken, client } = await sampleRig(false);
    client.send({ type: "voice_sample" });
    await waitUntil(() => spoken.length > 0);
    expect(core.validations).toBe(0);
  });
});

describe("talepauser måles fra når lyden KOM, ikke fra når den ble behandlet (VAD bak en treg revalidering)", () => {
  async function energyRig(): Promise<Rig> {
    const core = new CountingCore();
    const stt = new RecordingStt();
    gateway = await startGateway({ core, stt, vad: () => new EnergyVad(), limits: { authorityMaxAgeMs: 100 } });
    const client = await new TestClient(gateway.url).connect();
    clients.push(client);
    await client.startProven();
    return { core, stt, client };
  }
  const releaseAll = (core: CountingCore): void => {
    core.holding = false;
    for (const resolve of core.hold.splice(0)) resolve("ok");
  };

  it("en kort pause som ventet på en treg sjekk avslutter ikke ytringen", async () => {
    const { core, stt, client } = await energyRig();
    audio(client, speechFrame("hei "));
    await waitUntil(() => stt.frames > 0);
    await sleep(150); // bekreftelsen er nå eldre enn grensen
    core.holding = true;
    audio(client, silenceFrame()); // kort pause: rammen venter på den trege bekreftelsen
    await waitUntil(() => core.hold.length === 1);
    audio(client, speechFrame("igjen")); // talen fortsetter straks
    await sleep(800); // lenger enn VAD-ens 700 ms
    releaseAll(core);
    await sleep(150);
    expect([stt.streams, stt.ends, stt.frames], "samme ytring, ikke avsluttet").toEqual([1, 0, 3]);
    await sleep(750);
    audio(client, silenceFrame()); // en ekte pause avslutter den
    expect((await client.waitFor((m) => m.type === "reply"))["reply"]).toBe("svar:hei igjen");
    expect([stt.streams, stt.ends]).toEqual([1, 1]);
  });

  it("en stillhetsramme som stod i køen bak en treg sjekk stemples med når den kom, ikke når den ble hentet ut", async () => {
    const { core, stt, client } = await energyRig();
    audio(client, speechFrame("hei "));
    await waitUntil(() => stt.frames > 0);
    await sleep(150);
    core.holding = true;
    audio(client, speechFrame("og ")); // venter på den trege bekreftelsen
    await waitUntil(() => core.hold.length === 1);
    audio(client, silenceFrame()); // kom rett etter talen, men behandles først når sjekken er ferdig
    await sleep(800);
    releaseAll(core);
    await sleep(150);
    expect([stt.streams, stt.ends, stt.frames], "samme ytring, ikke avsluttet").toEqual([1, 0, 3]);
  });

  it("en ekte pause som kom mens vi ventet avslutter fortsatt ytringen (rammene limes ikke sammen)", async () => {
    const { core, stt, client } = await energyRig();
    await sleep(150);
    core.holding = true;
    audio(client, speechFrame("hei")); // første ramme venter på bekreftelsen
    await waitUntil(() => core.hold.length === 1);
    await sleep(800);
    audio(client, silenceFrame()); // 800 ms etter talen
    await sleep(50);
    releaseAll(core);
    expect((await client.waitFor((m) => m.type === "reply"))["reply"]).toBe("svar:hei");
    expect([stt.streams, stt.ends]).toEqual([1, 1]);
  });
});

describe("VoiceAuthorityMonitor", () => {
  function monitorWithClock(status: () => VoiceAuthorityStatus, maxAgeMs?: number) {
    const clock = { now: 1_000 };
    const calls: number[] = [];
    const lost: string[] = [];
    const monitor = new VoiceAuthorityMonitor(
      async () => {
        calls.push(clock.now);
        return status();
      },
      (reason) => lost.push(reason),
      maxAgeMs,
      () => clock.now
    );
    return { clock, calls, lost, monitor };
  }

  it("maksimal alder kan ikke settes løsere enn taket, og er strengere når den settes lavere", async () => {
    expect(AUTHORITY_MAX_AGE_CAP_MS).toBeLessThanOrEqual(10_000);
    for (const [configured, effective] of [[60_000, AUTHORITY_MAX_AGE_CAP_MS], [1_000, 1_000]] as const) {
      const { clock, calls, monitor } = monitorWithClock(() => "ok", configured);
      clock.now += effective - 1;
      await monitor.ensureFresh();
      expect(calls).toEqual([]);
      clock.now += 1;
      await monitor.ensureFresh();
      expect(calls).toHaveLength(1);
    }
  });

  it("ferskheten måles fra kallets START, ikke fra svaret", async () => {
    const clock = { now: 0 };
    let resolveFirst!: (s: VoiceAuthorityStatus) => void;
    let calls = 0;
    const monitor = new VoiceAuthorityMonitor(
      () => {
        calls += 1;
        return new Promise<VoiceAuthorityStatus>((resolve) => (resolveFirst = resolve));
      },
      () => undefined,
      1_000,
      () => clock.now
    );
    const pending = monitor.confirm();
    clock.now = 900;
    resolveFirst("ok");
    await pending;
    clock.now = 1_000;
    void monitor.ensureFresh();
    expect(calls).toBe(2);
  });

  it("et hopp i veggklokken utsetter ikke revalideringen (intervallene måles monotont)", async () => {
    let wall = 1_700_000_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => wall);
    try {
      let calls = 0;
      const monitor = new VoiceAuthorityMonitor(async () => { calls += 1; return "ok"; }, () => undefined, 30);
      wall -= 3_600_000; // klokken stilles en time tilbake
      await sleep(60);
      await monitor.ensureFresh();
      expect(calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("samtidige periodiske spørsmål deler ett kall", async () => {
    const clock = { now: 0 };
    const resolvers: Array<(s: VoiceAuthorityStatus) => void> = [];
    const monitor = new VoiceAuthorityMonitor(() => new Promise((resolve) => resolvers.push(resolve)), () => undefined, 100, () => clock.now);
    clock.now = 200;
    const first = monitor.ensureFresh();
    const second = monitor.ensureFresh();
    expect(resolvers).toHaveLength(1);
    resolvers[0]?.("ok");
    expect(await Promise.all([first, second])).toEqual([true, true]);
  });

  it("et nei varsles én gang, og deretter spørres ingen", async () => {
    let status: VoiceAuthorityStatus = "denied";
    const { clock, calls, lost, monitor } = monitorWithClock(() => status, 100);
    expect(await Promise.all([monitor.confirm(), monitor.confirm()])).toEqual([false, false]);
    expect(lost).toEqual(["denied"]);
    status = "ok";
    clock.now += 1_000;
    const before = calls.length;
    expect(await monitor.ensureFresh()).toBe(false);
    expect(await monitor.confirm()).toBe(false);
    expect(calls).toHaveLength(before);
  });
});

describe("HttpCoreClient.validateSession", () => {
  async function fakeCore(handler: (req: IncomingMessage, body: string) => { status: number; body?: string; headers?: Record<string, string> } | "hang") {
    const seen: Array<{ url: string; method: string; body: string }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", method: req.method ?? "", body });
        const answer = handler(req, body);
        if (answer === "hang") return;
        res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
        res.end(answer.body ?? "");
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  it("sender kun grantet til validate-ruten", async () => {
    const { url, seen } = await fakeCore(() => ({ status: 200, body: JSON.stringify({ ok: true, expires_at_ms: 1 }) }));
    expect(await new HttpCoreClient(url).validateSession("tok-x")).toBe("ok");
    expect(seen).toEqual([{ url: "/voice/session/validate", method: "POST", body: JSON.stringify({ grant_token: "tok-x" }) }]);
  });

  it.each([
    [200, JSON.stringify({ ok: false }), "unavailable"],
    [200, "ikke json", "unavailable"],
    [200, "{}", "unavailable"],
    [401, "{}", "denied"],
    [403, "{}", "denied"],
    [404, "{}", "unavailable"],
    [429, "{}", "unavailable"],
    [500, "{}", "unavailable"]
  ] as const)("status %i (%s) gir %s", async (status, body, expected) => {
    const { url } = await fakeCore(() => ({ status, body }));
    expect(await new HttpCoreClient(url).validateSession("tok-x")).toBe(expected);
  });

  it("en hengende Core gir unavailable innen fristen", async () => {
    const { url } = await fakeCore(() => "hang");
    const started = Date.now();
    expect(await new HttpCoreClient(url, { validateTimeoutMs: 200 }).validateSession("tok-x")).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("en omdirigering følges ikke (grantet forlater aldri Core-verten)", async () => {
    const target = await fakeCore(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const { url } = await fakeCore(() => ({ status: 307, headers: { location: `${target.url}/voice/session/validate` } }));
    expect(await new HttpCoreClient(url).validateSession("tok-x")).toBe("unavailable");
    expect(target.seen).toEqual([]);
  });

  it("ingen tilkobling gir unavailable", async () => {
    const { url } = await fakeCore(() => "hang");
    const server = servers.pop() as Server;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await new HttpCoreClient(url, { validateTimeoutMs: 500 }).validateSession("tok-x")).toBe("unavailable");
  });
});

describe("en revet sesjon (etter disconnect) behandler ingen lyd og melder ingenting mer", () => {
  const idle = (): SessionEvents => ({
    onState: () => undefined,
    onPartial: () => undefined,
    onFinal: () => undefined,
    onReply: () => undefined,
    onTtsFrame: () => undefined,
    onTtsCancelled: () => undefined,
    onMetrics: () => undefined,
    onError: () => undefined,
    onToolActivity: () => undefined
  });
  const tts: TtsAdapter = { name: "silent-tts", processor: LOCAL, available: () => true, synthesize: (): TtsPlayback => ({ frames: (async function* () {})(), cancel: () => undefined }) };
  const speech = (): Buffer => Buffer.alloc(640, 1);
  const silence = (): Buffer => Buffer.alloc(640);
  const voiceSession = (core: CountingCore, stt: SttAdapter, events: SessionEvents): VoiceSession =>
    new VoiceSession({ ...IDENTITY, channel: "voice" }, core, stt, tts, events, undefined, scriptedVad());

  it("lyd som kommer etter disconnect når verken VAD eller STT", () => {
    const stt = new RecordingStt();
    const session = voiceSession(new CountingCore(), stt, idle());
    session.disconnect();
    session.pushAudio(speech(), 1_000);
    session.pushAudio(speech(), 1_050);
    expect([stt.streams, stt.frames]).toEqual([0, 0]);
  });

  it("et transkript som kommer etter disconnect gir verken `final` eller en Core-tur", async () => {
    let finish!: (text: string) => void;
    const slow: SttAdapter = {
      name: "slow-stt",
      processor: LOCAL,
      available: () => true,
      startStream: (): SttStream => ({ pushAudio: () => undefined, onPartial: () => undefined, end: () => new Promise<string>((resolve) => { finish = resolve; }) })
    };
    const finals: string[] = [];
    const core = new CountingCore();
    const session = voiceSession(core, slow, { ...idle(), onFinal: (text) => finals.push(text) });
    session.pushAudio(speech(), 1_000);
    session.pushAudio(silence(), 1_900);
    await waitUntil(() => finish !== undefined);
    session.disconnect();
    finish("hei jarvis");
    await sleep(30);
    expect([finals, core.chatCalls]).toEqual([[], []]);
  });
});
