import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpCoreClient } from "../src/server.ts";
import type { CoreReply, CoreTurnOptions, VoiceIdentity } from "../src/session.ts";
import { MarkerStt } from "../src/stt.ts";
import { ScriptedCore, TestClient, silenceFrame, sleep, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-SECFIX29: Core får vite at en melding er den live transkripsjonen av talen i gjeldende tur (`live_transcript`) kun når ekkovakten er aktiv, og aldri for avspilling (`replay_final`).
 */
const SAID = "finn pizzasteder i Bergen";

class OptionsCore extends ScriptedCore {
  readonly turns: Array<{ message: string; options: CoreTurnOptions | undefined }> = [];
  override async chat(identity: VoiceIdentity, message: string, options?: CoreTurnOptions): Promise<CoreReply> {
    this.turns.push({ message, options });
    return super.chat(identity, message);
  }
}

let gateway: RunningGateway | undefined;
afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  vi.unstubAllGlobals();
});

async function boot(echoWindowMs?: number) {
  const core = new OptionsCore();
  gateway = await startGateway({ core, stt: new MarkerStt(5), session: echoWindowMs === undefined ? {} : { echoWindowMs } });
  const client = await new TestClient(gateway.url).connect();
  await client.startProven();
  return { core, client };
}

async function speak(client: TestClient): Promise<void> {
  client.send({ type: "audio", data: speechFrame(SAID) });
  client.send({ type: "audio", data: speechFrame() });
  await sleep(800); // over VAD-hangover (700 ms)
  client.send({ type: "audio", data: silenceFrame() });
}

async function firstTurn(core: OptionsCore): Promise<{ message: string; options: CoreTurnOptions | undefined }> {
  const deadline = Date.now() + 5_000;
  while (core.turns.length === 0 && Date.now() < deadline) await sleep(20);
  expect(core.turns).toHaveLength(1);
  return core.turns[0]!;
}

describe("live transkripsjon merkes kun etter ekkovakten", () => {
  it("levende tale med ekkovakten på (standard): turen merkes live_transcript", async () => {
    const { core, client } = await boot();
    await speak(client);
    expect(await firstTurn(core)).toEqual({ message: SAID, options: { live_transcript: true } });
  });

  it("en strømmende tur merkes på samme måte", async () => {
    const { core, client } = await boot();
    core.chatStream = async (_identity, message, _onEvent, _signal, options?: CoreTurnOptions) => {
      core.turns.push({ message, options });
      return { reply: "ok", routed: "fast", session_id: "s" };
    };
    await speak(client);
    expect(await firstTurn(core)).toEqual({ message: SAID, options: { live_transcript: true } });
  });

  it("ekkovakten av (vindu 0): ingen merking", async () => {
    const { core, client } = await boot(0);
    await speak(client);
    expect(await firstTurn(core)).toEqual({ message: SAID, options: undefined });
  });

  it("avspilling (replay_final) merkes aldri", async () => {
    const { core, client } = await boot();
    client.send({ type: "replay_final", utterance_id: "u-replay-1", text: SAID });
    expect(await firstTurn(core)).toEqual({ message: SAID, options: undefined });
  });
});

describe("HttpCoreClient: kroppen mot /chat", () => {
  const identity = { person_id: "p", tenant_id: "t", device_id: "d", memory_space: "personal", channel: "voice", grant_token: "grt-test" } as unknown as VoiceIdentity;

  it("bærer live_transcript kun når turen er merket (chat og chatStream)", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return new Response(`event: done\ndata: {"reply":"ok","routed":"fast","session_id":"s"}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const client = new HttpCoreClient("http://core");
    await client.chatStream(identity, "hei", () => undefined, undefined, { live_transcript: true });
    await client.chatStream(identity, "hei", () => undefined);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return new Response(JSON.stringify({ reply: "ok", routed: "fast", session_id: "s" }), { status: 200 });
    }));
    await client.chat(identity, "hei", { live_transcript: true });
    await client.chat(identity, "hei");
    expect(bodies.map((body) => Object.keys(body).sort().join(","))).toEqual(["grant_token,live_transcript,message", "grant_token,message", "grant_token,live_transcript,message", "grant_token,message"]);
    expect(bodies[0]!["live_transcript"]).toBe(true);
  });
});
