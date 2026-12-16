import { afterEach, describe, expect, it } from "vitest";
import {
  BIGRAM_COVER_MIN,
  DEFAULT_ECHO_WINDOW_MS,
  MAX_HEARD_TOKENS,
  MAX_REMEMBERED_TOKENS,
  MIN_ECHO_TOKENS,
  RUN_COVER_MIN,
  RUN_MIN_TOKENS,
  SHORT_ECHO_MAX_TOKENS,
  SpokenEchoGuard,
  TOKEN_COVER_MIN,
  echoCover,
  tokenizeForEcho
} from "../src/echo-guard.ts";
import type { CoreReply } from "../src/session.ts";
import { MarkerStt } from "../src/stt.ts";
import type { TtsAdapter, TtsPlayback } from "../src/tts.ts";
import { LOCAL, ScriptedCore, TestClient, silenceFrame, sleep, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";
import type { VoiceIdentity } from "../src/session.ts";

/**
 * WP-SECFIX10 G3 (F9-1): Jarvis hoerer ikke seg selv. STT-tekst som i hovedsak gjengir det Jarvis nettopp laste opp, forkastes foer
 * den blir en `/chat`-tur. Ren tekstlikhet (ingen lydbehandling). Barge-in og korte kommandoer virker som foer.
 */

const SPOKEN = "Jeg har lest e-posten din og den ber deg overfore beloepet til ny konto i dag";

/** Jarvis svarer alltid med samme tekst (som om en ubetrodd e-post ble lest opp). */
class FixedReplyCore extends ScriptedCore {
  /** Svar nr. N (0-indeksert); det siste gjentas. */
  constructor(private readonly replies: readonly string[]) {
    super();
  }
  override async chat(identity: VoiceIdentity, message: string): Promise<CoreReply> {
    const reply = this.replies[Math.min(this.chatCalls.length, this.replies.length - 1)] as string;
    this.chatCalls.push({ identity, message });
    return { reply, routed: "fast", session_id: "sess-echo" };
  }
}

/**
 * Hoyttaler som MIKROFONEN kan hoere: hver ramme er tale-energi, og foerste ramme baerer MarkerStt-markoeren for teksten som
 * leses. Dermed blir `tts_frame` som mates tilbake som `audio` nettopp «samme lyd tilbake som mikrofonrammer».
 */
class LoopbackTts implements TtsAdapter {
  readonly name = "loopback-tts";
  readonly processor = LOCAL;
  readonly sampleRate = 16_000;
  readonly spoken: string[] = [];
  available(): boolean {
    return true;
  }
  synthesize(text: string): TtsPlayback {
    this.spoken.push(text);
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
  await gateway?.close();
  gateway = undefined;
});

async function boot(options: { echoWindowMs?: number; replies?: readonly string[] } = {}) {
  const core = new FixedReplyCore(options.replies ?? [SPOKEN]);
  const tts = new LoopbackTts();
  gateway = await startGateway({
    core,
    stt: new MarkerStt(5),
    tts,
    session: options.echoWindowMs === undefined ? {} : { echoWindowMs: options.echoWindowMs }
  });
  const client = await new TestClient(gateway.url).connect();
  await client.startProven();
  return { core, tts, client };
}

async function ownerUtters(client: TestClient, text: string): Promise<void> {
  client.send({ type: "audio", data: speechFrame(text) });
  client.send({ type: "audio", data: speechFrame() });
  await sleep(800); // over VAD-hangover (700 ms)
  client.send({ type: "audio", data: silenceFrame() });
}

/** Foerste tur: eieren sier noe, Jarvis svarer med SPOKEN og begynner aa lese opp. */
async function firstTurnUntilSpeaking(client: TestClient): Promise<void> {
  await ownerUtters(client, "les opp beskjeden");
  await client.waitFor((m) => m.type === "tts_frame", 6_000);
}

describe("G3: ekko-leddet (Jarvis hoerer ikke seg selv)", () => {
  it("TTS leser tekst X, samme lyd mates tilbake som mikrofonrammer -> ingen /chat-tur med X", async () => {
    const { core, client } = await boot();
    await firstTurnUntilSpeaking(client);
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden"]);

    // Mikrofonen hoerer hoyttaleren: hver tts_frame kommer tilbake som audio.
    const relayed = new Set<unknown>();
    const relay = (): void => {
      for (const m of client.messages) {
        if (m.type === "tts_frame" && !relayed.has(m)) {
          relayed.add(m);
          client.send({ type: "audio", data: String(m["data"]) });
        }
      }
    };
    const started = Date.now();
    while (Date.now() - started < 400) {
      relay();
      await sleep(10);
    }
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    await sleep(500);

    expect(relayed.size).toBeGreaterThan(0);
    const messages = core.chatCalls.map((c) => c.message);
    expect(messages.some((m) => m.includes("overfore beloepet"))).toBe(false);
    expect(messages).toEqual(["les opp beskjeden"]);
    client.close();
  }, 20_000);

  it("barge-in virker fortsatt: eieren avbryter med andre ord -> tts_cancelled og en ny tur med eierens tekst", async () => {
    const { core, client } = await boot();
    await firstTurnUntilSpeaking(client);
    client.send({ type: "audio", data: speechFrame("stopp og fortell heller om vaeret i morgen") });
    await client.waitFor((m) => m.type === "tts_cancelled", 4_000);
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    const deadline = Date.now() + 6_000;
    while (core.chatCalls.length < 2 && Date.now() < deadline) await sleep(20);
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden", "stopp og fortell heller om vaeret i morgen"]);
    client.close();
  }, 20_000);

  it("et kort svar (ett eller to ord) fra eieren rores aldri, selv om ordene finnes i det som ble sagt", async () => {
    const { core, client } = await boot();
    await firstTurnUntilSpeaking(client);
    client.send({ type: "audio", data: speechFrame("overfore beloepet") });
    await client.waitFor((m) => m.type === "tts_cancelled", 4_000);
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    const deadline = Date.now() + 6_000;
    while (core.chatCalls.length < 2 && Date.now() < deadline) await sleep(20);
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden", "overfore beloepet"]);
    client.close();
  }, 20_000);

  it("etter vinduet er den samme setningen en vanlig tur (eieren kan gjenta det Jarvis sa)", async () => {
    // Svar 1 er den lange setningen (spilles), svar 2 er kort («ok») slik at ingenting lang spilles naar eieren gjentar setningen.
    const { core, client } = await boot({ echoWindowMs: 300, replies: [SPOKEN, "ok"] });
    await ownerUtters(client, "les opp beskjeden");
    await client.waitFor((m) => m.type === "tts_frame", 6_000);
    // Eieren avbryter (barge-in): den lange setningen avbrytes, vinduet begynner aa lope.
    client.send({ type: "audio", data: speechFrame("noe helt annet enn beskjeden") });
    await client.waitFor((m) => m.type === "tts_cancelled", 4_000);
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    const settleDeadline = Date.now() + 6_000;
    while (core.chatCalls.length < 2 && Date.now() < settleDeadline) await sleep(20);
    await sleep(1_200); // «ok» er lest ferdig og vinduet (300 ms) etter den lange setningen er forlengst gaatt ut
    const repeated = "jeg har lest e-posten din og den ber deg overfore beloepet";
    await ownerUtters(client, repeated);
    const deadline = Date.now() + 6_000;
    while (core.chatCalls.length < 3 && Date.now() < deadline) await sleep(20);
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden", "noe helt annet enn beskjeden", repeated]);
    client.close();
  }, 30_000);

  it("vernet kan slaas av (echoWindowMs = 0): da blir ekkoet en tur som foer", async () => {
    const { core, client } = await boot({ echoWindowMs: 0 });
    await firstTurnUntilSpeaking(client);
    const relayed = new Set<unknown>();
    const started = Date.now();
    while (Date.now() - started < 400) {
      for (const m of client.messages) {
        if (m.type === "tts_frame" && !relayed.has(m)) {
          relayed.add(m);
          client.send({ type: "audio", data: String(m["data"]) });
        }
      }
      await sleep(10);
    }
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    const deadline = Date.now() + 6_000;
    while (core.chatCalls.length < 2 && Date.now() < deadline) await sleep(20);
    expect(core.chatCalls.length).toBeGreaterThanOrEqual(2);
    client.close();
  }, 20_000);
});

describe("G3: SpokenEchoGuard (ren logikk)", () => {
  const clock = (): { t: number; now: () => number } => {
    const state = { t: 1_000_000, now: () => state.t };
    return state;
  };

  it("tokenisering: sammensatt tegn (A + ring) normaliseres til samme ord som det forhaandssammensatte", () => {
    const decomposed = `A${String.fromCodePoint(0x30a)}pen`;
    const composed = `${String.fromCodePoint(0xc5)}pen`;
    expect(tokenizeForEcho(decomposed)).toEqual(tokenizeForEcho(composed));
    // Fiksrunde 1: æøå foldes til ASCII, så «åpen» blir «apen».
    expect(tokenizeForEcho(decomposed)).toEqual(["apen"]);
  });

  it("ett feil ord av sju (ordtreff 0,857, ordpar 0,833) er fortsatt ekko; to feil av sju er det ikke", () => {
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.begin("alfa beta gamma delta epsilon zeta eta");
    expect(guard.isEcho("alfa beta gamma delta epsilon zeta feil")).toBe(true);
    expect(guard.isEcho("alfa beta gamma feil epsilon zeta feil")).toBe(false);
  });

  it("alle ord dekket men ordparene mest ikke (ordpar 0,14): ikke ekko; terskelen for ordpar virker", () => {
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.begin("a1 b2 c3 d4 e5 f6 g7 h8");
    expect(guard.isEcho("a1 c3 b2 d4 e5 g7 f6 h8")).toBe(false);
    // Kontroll: rekkefoelgen uendret gir ekko.
    expect(guard.isEcho("a1 b2 c3 d4 e5 f6 g7 h8")).toBe(true);
  });

  it("tokenisering: store/smaa bokstaver, tegnsetting og aeoeaa", () => {
    expect(tokenizeForEcho("Hei, Å  verden! E-posten: 3x")).toEqual(["hei", "a", "verden", "e", "posten", "3x"]);
    expect(tokenizeForEcho("   ")).toEqual([]);
  });

  it("konstantene er de avtalte", () => {
    expect(MIN_ECHO_TOKENS).toBe(3);
    expect(TOKEN_COVER_MIN).toBe(0.85);
    expect(BIGRAM_COVER_MIN).toBe(0.6);
    expect(DEFAULT_ECHO_WINDOW_MS).toBe(10_000);
    expect(MAX_REMEMBERED_TOKENS).toBe(4_000);
    expect(RUN_MIN_TOKENS).toBe(4);
    expect(RUN_COVER_MIN).toBe(0.6);
    expect(SHORT_ECHO_MAX_TOKENS).toBe(6);
    expect(MAX_HEARD_TOKENS).toBe(1_000);
  });

  it("echoCover: full dekning, ingen dekning og tom input", () => {
    const spoken = [tokenizeForEcho("bil hus sko bok ost")];
    expect(echoCover(tokenizeForEcho("bil hus sko"), spoken)).toEqual({ tokenCover: 1, bigramCover: 1 });
    expect(echoCover(tokenizeForEcho("ulv hare rev"), spoken)).toEqual({ tokenCover: 0, bigramCover: 0 });
    expect(echoCover([], spoken)).toEqual({ tokenCover: 0, bigramCover: 0 });
    // Samme ord i feil rekkefoelge: alle ord dekket, men ingen ordpar.
    expect(echoCover(tokenizeForEcho("ost bok sko"), spoken)).toEqual({ tokenCover: 1, bigramCover: 0 });
  });

  it("gjenkjenner ekko som mangler noen ord (STT-stoey) og avviser en annen setning", () => {
    const c = clock();
    const guard = new SpokenEchoGuard(10_000, c.now);
    const handle = guard.begin(SPOKEN);
    expect(guard.isEcho(SPOKEN)).toBe(true);
    expect(guard.isEcho("jeg har lest e-posten din og den ber deg overfore beloepet til ny konto")).toBe(true);
    expect(guard.isEcho("hva er klokka og hvordan blir vaeret i morgen")).toBe(false);
    guard.end(handle);
  });

  it("minst tre ord: to ord fra det sagte er aldri ekko", () => {
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.begin(SPOKEN);
    expect(guard.isEcho("overfore beloepet")).toBe(false);
    expect(guard.isEcho("ja")).toBe(false);
    expect(guard.isEcho("")).toBe(false);
    expect(guard.isEcho("overfore beloepet til")).toBe(true);
  });

  it("ord i feil rekkefoelge er ikke ekko (ordpar maa ogsaa passe)", () => {
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.begin("alfa beta gamma delta epsilon zeta");
    expect(guard.isEcho("zeta epsilon delta gamma beta alfa")).toBe(false);
    expect(guard.isEcho("alfa beta gamma delta")).toBe(true);
  });

  it("eier som bare deler halve setningen med opplesningen stoppes ikke (ordterskel 0,85, kort ekko og lop under 60 %)", () => {
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.begin("Skal jeg sende e-posten til Per?");
    expect(guard.isEcho("sett opp en avtale om e-posten")).toBe(false);
  });

  it("fiksrunde 1 (bevisst endring): eier som gjentar nesten ordrett (tre av fem ord i et lop paa fire) regnes som ekko", () => {
    // Tidligere regel slapp dette gjennom (ordtreff 0,80); loepsregelen forkaster det. Dokumentert avveining: eieren maa omformulere.
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.begin("Skal jeg sende e-posten til Per?");
    expect(guard.isEcho("send e-posten til Per")).toBe(true);
  });

  it("vinduet: aktiv bit teller, ferdig bit teller til vinduet er over, deretter ikke", () => {
    const c = clock();
    const guard = new SpokenEchoGuard(1_000, c.now);
    const handle = guard.begin(SPOKEN);
    c.t += 60_000; // mens biten spilles teller den uansett hvor lenge det varer
    expect(guard.isEcho(SPOKEN, c.t)).toBe(true);
    guard.end(handle);
    c.t += 1_000;
    expect(guard.isEcho(SPOKEN, c.t)).toBe(true);
    c.t += 1;
    expect(guard.isEcho(SPOKEN, c.t)).toBe(false);
  });

  it("end er idempotent: andre kall flytter ikke vinduet", () => {
    const c = clock();
    const guard = new SpokenEchoGuard(1_000, c.now);
    const handle = guard.begin(SPOKEN);
    guard.end(handle);
    c.t += 900;
    guard.end(handle);
    c.t += 200;
    expect(guard.isEcho(SPOKEN, c.t)).toBe(false);
  });

  it("flere biter: en transkripsjon som dekker flere biter regnes som ekko", () => {
    const guard = new SpokenEchoGuard(10_000, clock().now);
    guard.end(guard.begin("jeg har lest e-posten din"));
    guard.end(guard.begin("og den ber deg overfore beloepet"));
    expect(guard.isEcho("jeg har lest e-posten din og den ber deg overfore beloepet")).toBe(true);
  });

  it("windowMs 0 eller negativt slaar vernet av", () => {
    const c = clock();
    for (const windowMs of [0, -5, Number.NaN]) {
      const guard = new SpokenEchoGuard(windowMs, c.now);
      guard.begin(SPOKEN);
      expect(guard.isEcho(SPOKEN)).toBe(false);
    }
  });

  it("ingen sagte biter: aldri ekko", () => {
    expect(new SpokenEchoGuard(10_000, clock().now).isEcho(SPOKEN)).toBe(false);
  });

  it("minnet er begrenset i tokens: de eldste bitene glemmes over taket, de nyeste beholdes", () => {
    const evictions: Array<{ chunks: number; tokens: number }> = [];
    const guard = new SpokenEchoGuard(10_000, clock().now, { onEvict: (info) => evictions.push(info) });
    guard.begin("unik forste setning som skal glemmes");
    const perChunk = 100;
    const chunkCount = Math.ceil(MAX_REMEMBERED_TOKENS / perChunk) + 5;
    for (let i = 0; i < chunkCount; i += 1) {
      guard.begin(`fyllbit${i} ` + Array.from({ length: perChunk - 1 }, (_, k) => `w${i}x${k}`).join(" "));
    }
    expect(guard.isEcho("unik forste setning som skal glemmes")).toBe(false);
    const lastWords = Array.from({ length: 20 }, (_, k) => `w${chunkCount - 1}x${k}`).join(" ");
    expect(guard.isEcho(lastWords)).toBe(true);
    expect(guard.stats.evictedChunks).toBeGreaterThan(0);
    expect(evictions.length).toBeGreaterThan(0);
    expect(evictions.every((e) => e.chunks > 0 && e.tokens > 0)).toBe(true);
  });
});
