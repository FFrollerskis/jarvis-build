import { afterEach, describe, expect, it } from "vitest";
import { MAX_AUDIBLE_AHEAD_MS, SpokenEchoGuard } from "../src/echo-guard.ts";
import type { CoreReply, VoiceIdentity } from "../src/session.ts";
import { MarkerStt } from "../src/stt.ts";
import type { TtsAdapter, TtsPlayback } from "../src/tts.ts";
import { LOCAL, ScriptedCore, TestClient, silenceFrame, sleep, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-SECFIX10 fiksrunde 2, G3: ekkovinduet regnes fra slutten av AVSPILLINGEN, ikke fra slutten av syntesen. En TTS som leverer
 * raskere enn sanntid er ferdig med syntesen lenge før klienten er ferdig med å spille lyden; mikrofonen fanger lyden mens den
 * spilles, og et vindu som bare teller fra syntesens slutt har da løpt ut. Sesjonen holder derfor en beregnet avspillingsklokke
 * (byte-lengde og adapterens faktiske samplingsrate) og gir `end(handle, audibleUntil)` den beregnede slutten. Klientens faktiske
 * bufring og ekte TTS-hastighet er NOT VERIFIED.
 */

const clock = (start = 1_000_000) => {
  const state = { t: start, now: () => state.t };
  return state;
};

const TEXT = "lang opplesning om noe viktig som tar tid";

describe("G3 end(handle, audibleUntil): vinduet teller til beregnet slutt, og parameteren kan aldri forkorte det", () => {
  /**
   * Opplesningen begynner ved t=0 og `end(handle, audibleUntil)` kalles ved t=`endNow` med et vindu på 1000 ms. Sjekker at SISTE
   * talestart som regnes som ekko er `expectedLastStart` (og at neste millisekund ikke er det). «Nå» settes til talestarten slik at
   * den ikke klemmes, og så nær at opplesningen ikke er kastet fra minnet.
   */
  function expectLastEchoStart(endNow: number, audibleUntil: number | undefined, expectedLastStart: number, label: string): void {
    const c = clock(0);
    const guard = new SpokenEchoGuard(1_000, c.now);
    const handle = guard.begin(TEXT);
    c.t = endNow;
    guard.end(handle, audibleUntil);
    c.t = expectedLastStart + 1;
    expect(guard.isEcho(TEXT, expectedLastStart), `${label}: siste ekkostart ${expectedLastStart}`).toBe(true);
    expect(guard.isEcho(TEXT, expectedLastStart + 1), `${label}: ${expectedLastStart + 1} er ikke lenger ekko`).toBe(false);
  }

  it("uten slutt (undefined) er `lastEndAt` = nå som før: siste ekkostart = nå + vindu", () => {
    expectLastEchoStart(100, undefined, 1_100, "undefined");
  });

  it("slutt framover i tid (lyden spilles lenger enn syntesen): vinduet teller fra den beregnede slutten", () => {
    expectLastEchoStart(100, 5_000, 6_000, "5 s");
    expectLastEchoStart(100, 100_000, 101_000, "100 s");
    expectLastEchoStart(100, 101, 1_101, "1 ms foran");
  });

  it("slutt lik nå gir det samme som ingen slutt", () => {
    expectLastEchoStart(100, 100, 1_100, "lik nå");
  });

  it("slutt bakover i tid (klokke bakover, eller lyden er ferdig spilt) forkorter ALDRI vinduet", () => {
    expectLastEchoStart(100, 99, 1_100, "1 ms bak");
    expectLastEchoStart(100, 50, 1_100, "50");
    expectLastEchoStart(100, 0, 1_100, "0");
    expectLastEchoStart(100, -5_000, 1_100, "negativ");
    expectLastEchoStart(100, Number.MIN_SAFE_INTEGER, 1_100, "svært negativ");
  });

  it("ugyldige verdier (NaN, Infinity, -Infinity) ignoreres: hverken kortere eller uendelig vindu", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expectLastEchoStart(100, bad, 1_100, String(bad));
    }
  });

  it("en urimelig lang slutt klemmes til MAX_AUDIBLE_AHEAD_MS fra nå", () => {
    expect(MAX_AUDIBLE_AHEAD_MS).toBe(30 * 60_000);
    expectLastEchoStart(100, 100 + 24 * 3_600_000, 100 + MAX_AUDIBLE_AHEAD_MS + 1_000, "ett døgn");
    expectLastEchoStart(100, 100 + MAX_AUDIBLE_AHEAD_MS, 100 + MAX_AUDIBLE_AHEAD_MS + 1_000, "akkurat taket");
    expectLastEchoStart(100, 100 + MAX_AUDIBLE_AHEAD_MS - 1, 100 + MAX_AUDIBLE_AHEAD_MS + 999, "like under taket");
  });

  it("end er fortsatt idempotent: andre kall (også med senere slutt) endrer ingenting", () => {
    const c = clock(0);
    const guard = new SpokenEchoGuard(1_000, c.now);
    const handle = guard.begin(TEXT);
    c.t = 100;
    guard.end(handle, 5_000);
    c.t = 200;
    guard.end(handle, 90_000);
    guard.end(handle);
    c.t = 6_001;
    expect(guard.isEcho(TEXT, 6_000)).toBe(true);
    expect(guard.isEcho(TEXT, 6_001)).toBe(false);
  });

  it("flere biter i en opplesning: den siste bitens beregnede slutt gjelder, og en bit som begynner mens forrige fortsatt spilles er i samme gruppe", () => {
    const c = clock(0);
    const guard = new SpokenEchoGuard(1_000, c.now);
    const first = guard.begin("første bit av en lang opplesning om noe viktig");
    c.t = 100;
    guard.end(first, 3_000); // rask syntese, lyden spilles til 3 s
    c.t = 200;
    const second = guard.begin("andre bit av samme opplesning om noe helt annet");
    c.t = 300;
    guard.end(second, 7_000);
    c.t = 8_001;
    // Begge biter er med i samme gruppe og holdes til 1 s etter 7 s.
    expect(guard.isEcho("første bit av en lang opplesning om noe viktig", 8_000)).toBe(true);
    expect(guard.isEcho("første bit av en lang opplesning om noe viktig", 8_001)).toBe(false);
  });

  it("mens lyden fortsatt spilles (slutt 20 s fram) er teksten ekko selv om syntesen var ferdig for lenge siden", () => {
    const c = clock(0);
    const guard = new SpokenEchoGuard(1_000, c.now);
    const handle = guard.begin(TEXT);
    c.t = 100;
    guard.end(handle, 20_000);
    c.t = 15_000;
    expect(guard.isEcho(TEXT, 14_000)).toBe(true);
    // Uten den beregnede slutten (gammel oppførsel) ville vinduet ha løpt ut ved 1,1 s.
    const old = new SpokenEchoGuard(1_000, c.now);
    c.t = 0;
    const oldHandle = old.begin(TEXT);
    c.t = 100;
    old.end(oldHandle);
    c.t = 15_000;
    expect(old.isEcho(TEXT, 14_000)).toBe(false);
  });
});

// --- Ende til ende gjennom ekte gateway --------------------------------------------------------------------------------------

const SPOKEN = "Jeg har lest e-posten din og den ber deg overføre beløpet til ny konto i dag";

class FixedReplyCore extends ScriptedCore {
  override async chat(identity: VoiceIdentity, message: string): Promise<CoreReply> {
    this.chatCalls.push({ identity, message });
    return { reply: this.chatCalls.length === 1 ? SPOKEN : "ok", routed: "fast", session_id: "sess-fix2-playback" };
  }
}

/**
 * 100 rammer à 640 byte. `realtime`: 20 ms-takt (som ekte sanntidssyntese). Ellers leveres alle rammer umiddelbart (rask syntese;
 * klienten spiller fortsatt). `sampleRate` er adapterens ERKLÆRTE rate: 640 byte er 20 ms ved 16 kHz, 40 ms ved 8 kHz og 13,3 ms ved
 * 24 kHz. Udefinert rate (feltet finnes ikke) regnes som 24 kHz, slik klienten får beskjed om i `started`.
 */
function makeTts(realtime: boolean, sampleRate?: number): TtsAdapter {
  const base: TtsAdapter = {
    name: "fix2-playback-tts",
    processor: LOCAL,
    available: () => true,
    synthesize(text: string): TtsPlayback {
      let cancelled = false;
      async function* generate(): AsyncIterable<Buffer> {
        for (let i = 0; i < 100; i += 1) {
          if (cancelled) return;
          if (realtime) await sleep(20);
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
  };
  return sampleRate === undefined ? base : { ...base, sampleRate };
}

let gateway: RunningGateway | undefined;
afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

/** Eieren ber om opplesning; lyden fanges igjen av mikrofonen `echoDelayMs` etter at første lydramme kom; returnerer turene Core så. */
async function scenario(tts: TtsAdapter, echoDelayMs: number, echoWindowMs = 300): Promise<string[]> {
  const core = new FixedReplyCore();
  gateway = await startGateway({ core, stt: new MarkerStt(5), tts, session: { echoWindowMs } });
  const client = await new TestClient(gateway.url).connect();
  await client.startProven();
  client.send({ type: "audio", data: speechFrame("les opp beskjeden") });
  client.send({ type: "audio", data: speechFrame() });
  await sleep(800);
  client.send({ type: "audio", data: silenceFrame() });
  await client.waitFor((m) => m.type === "tts_frame", 6_000);
  await sleep(echoDelayMs);
  const frames = client.messages.filter((m) => m.type === "tts_frame");
  for (const m of frames.slice(0, 3)) client.send({ type: "audio", data: String(m["data"]) });
  client.send({ type: "audio", data: speechFrame() });
  await sleep(800);
  client.send({ type: "audio", data: silenceFrame() });
  await sleep(1_500);
  const turns = core.chatCalls.map((c) => c.message);
  client.close();
  return turns;
}

describe("G3 gjennom ekte gateway: rask syntese, klienten spiller fortsatt (vindu 300 ms, 2 s lyd, ekko 1,2 s etter start)", () => {
  it("KONTROLL: sanntids-TTS, ekko 1,2 s etter start (midt i opplesningen): forkastet (uendret)", async () => {
    expect(await scenario(makeTts(true, 16_000), 1_200)).toEqual(["les opp beskjeden"]);
  }, 30_000);

  it("rask TTS (alle rammer sendt umiddelbart): ekkoet 1,2 s etter start når IKKE Core som tur", async () => {
    expect(await scenario(makeTts(false, 16_000), 1_200)).toEqual(["les opp beskjeden"]);
  }, 30_000);

  it("avspillingsklokka bruker adapterens ERKLÆRTE rate: 8 kHz gir 4 s lyd, så ekko etter 3 s er fortsatt ekko", async () => {
    expect(await scenario(makeTts(false, 8_000), 3_000)).toEqual(["les opp beskjeden"]);
  }, 30_000);

  it("udefinert rate regnes som 24 kHz (som klienten får beskjed om): 100 rammer er 1,33 s, ekko etter 1,2 s er ekko", async () => {
    expect(await scenario(makeTts(false), 1_200)).toEqual(["les opp beskjeden"]);
  }, 30_000);

  it("klokka er ikke uendelig: ekko LENGE etter beregnet slutt pluss vindu (2,6 s mot 2,0 s + 0,3 s) er en vanlig tur", async () => {
    expect(await scenario(makeTts(false, 16_000), 2_600)).toEqual(["les opp beskjeden", SPOKEN]);
  }, 30_000);

  it("klokka er ikke uendelig, 24 kHz: 1,33 s lyd + 0,3 s vindu, ekko etter 2,2 s er en vanlig tur", async () => {
    expect(await scenario(makeTts(false), 2_200)).toEqual(["les opp beskjeden", SPOKEN]);
  }, 30_000);

  it("barge-in nullstiller klokka: lyd som klienten aldri spilte (stoppet av tts_cancelled) teller ikke, så en gjentakelse etterpå er en vanlig tur", async () => {
    // Opplesningen sender 100 rammer (2 s) umiddelbart og henger så (syntesen er ikke ferdig), slik at barge-in avbryter en aktiv avspilling.
    const hanging: TtsAdapter = {
      ...makeTts(false, 16_000),
      synthesize(text: string): TtsPlayback {
        let cancelled = false;
        let release: (() => void) | undefined;
        async function* generate(): AsyncIterable<Buffer> {
          for (let i = 0; i < 100; i += 1) {
            if (cancelled) return;
            yield Buffer.from(speechFrame(i === 0 ? text : undefined), "base64");
          }
          if (text === SPOKEN) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
        }
        return {
          frames: generate(),
          cancel(): void {
            cancelled = true;
            release?.();
          }
        };
      }
    };
    const core = new FixedReplyCore();
    gateway = await startGateway({ core, stt: new MarkerStt(5), tts: hanging, session: { echoWindowMs: 300 } });
    const client = await new TestClient(gateway.url).connect();
    await client.startProven();
    client.send({ type: "audio", data: speechFrame("les opp beskjeden") });
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    await client.waitFor((m) => m.type === "tts_frame", 6_000);
    await sleep(300);
    client.send({ type: "audio", data: speechFrame("stopp og hør her") });
    await client.waitFor((m) => m.type === "tts_cancelled", 4_000);
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    const deadline = Date.now() + 8_000;
    while (core.chatCalls.length < 2 && Date.now() < deadline) await sleep(20);
    // Eieren gjentar nå selv setningen som ble lest opp (aldri ferdig spilt): en vanlig tur, ikke ekko.
    client.send({ type: "audio", data: speechFrame(SPOKEN) });
    client.send({ type: "audio", data: speechFrame() });
    await sleep(800);
    client.send({ type: "audio", data: silenceFrame() });
    while (core.chatCalls.length < 3 && Date.now() < deadline + 6_000) await sleep(20);
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden", "stopp og hør her", SPOKEN]);
    client.close();
  }, 40_000);
});
