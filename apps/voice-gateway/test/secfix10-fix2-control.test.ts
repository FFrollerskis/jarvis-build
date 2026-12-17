import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_WORDS, MAX_CONTROL_REST, SpokenEchoGuard, type EchoVerdict } from "../src/echo-guard.ts";
import type { CoreReply, VoiceIdentity } from "../src/session.ts";
import { MarkerStt } from "../src/stt.ts";
import type { TtsAdapter, TtsPlayback } from "../src/tts.ts";
import { LOCAL, ScriptedCore, TestClient, silenceFrame, sleep, speechFrame, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-SECFIX10 fiksrunde 2, G2: eierens egne kontrollord (ja, nei, ikke, ...) skal ikke forkastes stille sammen med ekkoet.
 * Før en forkasting beregnes løp og rest; er resten 1 til 3 ord og første ord er et kontrollord fra en LUKKET liste, sendes resten
 * videre som delvis ekko (en ordrett delsekvens av transkripsjonen). Ellers forkastes som før. Alle klokker er injiserte.
 */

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

function show(verdict: EchoVerdict): string {
  if (verdict.kind === "none") return "PASS";
  if (verdict.kind === "echo") return `DROP(${verdict.reason})`;
  return `PARTIAL ${JSON.stringify(verdict.rest)}`;
}

type Row = readonly [reply: string, expected: string];

/** Spørsmål/påstand som er lest opp, og eierens svar med forventet utfall etter fiksen (PASS = ikke ekko, DROP, PARTIAL = rest). */
const MATRIX: ReadonlyArray<readonly [read: string, rows: readonly Row[]]> = [
  [
    "Skal jeg sende e-posten til Per?",
    [
      ["ja", "PASS"],
      ["nei", "PASS"],
      ["ja takk", "PASS"],
      ["send den", "PASS"],
      ["gjør det", "PASS"],
      ["ja send den", "PASS"],
      ["Ja, send e-posten til Per", 'PARTIAL "Ja, send"'],
      ["ja bare send den e-posten til Per i dag", 'PARTIAL "ja bare send den i dag"'],
      ["nei ikke send e-posten til Per", 'PARTIAL "nei ikke send"'],
      ["ikke send e-posten til Per", 'PARTIAL "ikke send"'],
      ["send e-posten til Per", "DROP(short)"],
      ["send e-posten", "PASS"],
      ["ja send e-posten", "PASS"],
      ["send den e-posten til Per nå", 'PARTIAL "send den nå"'],
      ["nei send den til Kari i stedet", "PASS"],
      ["nei send e-posten til Kari", "PASS"],
      ["ja send e-posten til Per i morgen", 'PARTIAL "ja send i morgen"'],
      ["nei vent litt", "PASS"],
      ["stopp", "PASS"],
      ["ja men legg til Kari på kopi", "PASS"],
      ["ja send e-posten til Per og Kari", 'PARTIAL "ja send og Kari"'],
      // kort ekko-regelen (fire ord av fem): ett kontrollord foran
      ["ja e-posten til Per", 'PARTIAL "ja"']
    ]
  ],
  [
    "Jeg sender e-posten til Per nå.",
    [
      ["stopp", "PASS"],
      ["nei stopp", "PASS"],
      ["ikke send e-posten til Per", 'PARTIAL "ikke send"'],
      ["nei ikke send e-posten til Per", 'PARTIAL "nei ikke send"'],
      ["vent, ikke send e-posten", "PASS"],
      ["avbryt sendingen", "PASS"],
      ["stopp, ikke send e-posten til Per nå", 'PARTIAL "stopp, ikke send"']
    ]
  ],
  [
    "Skal jeg flytte møtet til klokka 14:30 i morgen?",
    [
      ["ja", "PASS"],
      ["nei", "PASS"],
      ["ja flytt møtet", "PASS"],
      ["nei klokka tre", "PASS"],
      ["nei klokka tre i morgen", 'PARTIAL "nei"'],
      ["nei legg møtet til klokka tre i morgen", 'PARTIAL "nei legg"'],
      ["ja men legg møtet til klokka tre i morgen tidlig", "DROP(runs_cover)"],
      ["flytt møtet til klokka fjorten tretti i morgen", "DROP(cover)"],
      ["ja flytt møtet til klokka 14:30", 'PARTIAL "ja flytt"'],
      ["nei flytt møtet til klokka ni i morgen", 'PARTIAL "nei flytt"'],
      ["nei flytt det til klokka ni", "PASS"],
      ["nei ikke flytt møtet", "PASS"],
      ["ja flytt det til halv tre i morgen", "PASS"]
    ]
  ],
  [
    "Skal jeg overføre beløpet til konto nummer fem?",
    [
      ["ja", "PASS"],
      ["nei", "PASS"],
      ["ja men overfør til konto nummer seks i stedet", 'PARTIAL "ja men overfør i stedet"'],
      ["nei overfør beløpet til konto nummer seks", 'PARTIAL "nei overfør"'],
      ["nei til konto nummer seks", 'PARTIAL "nei"'],
      ["nei ikke overfør beløpet til konto nummer fem men til konto nummer seks", "DROP(runs_cover)"]
    ]
  ]
];

describe("G2 kontrollord overlever når resten av en tur var ekko (reviewerens matrise)", () => {
  it("hvert svar i matrisen gir forventet utfall", () => {
    for (const [read, rows] of MATRIX) {
      for (const [reply, expected] of rows) {
        const { guard, c } = guardFor(read);
        expect(show(guard.assess(reply, c.t)), `«${read}» -> «${reply}»`).toBe(expected);
      }
    }
  });

  it("delvis ekko med kontrollord telles som delvis ekko, ikke som forkastet tur", () => {
    const { guard, c } = guardFor("Skal jeg sende e-posten til Per?");
    const verdict = guard.assess("Ja, send e-posten til Per", c.t);
    expect(verdict).toEqual({ kind: "partial", rest: "Ja, send", runs: 1, coveredTokens: 4, heardTokens: 6 });
    expect(guard.stats.partialEchoTurns).toBe(1);
    expect(guard.stats.droppedTurns).toBe(0);
    const again = guard.assess("ikke send e-posten til Per", c.t);
    expect(again).toMatchObject({ kind: "partial", rest: "ikke send" });
    expect(guard.stats.partialEchoTurns).toBe(2);
    expect(guard.stats.droppedTurns).toBe(0);
  });

  it("uten kontrollord forkastes som før: «send e-posten til Per» og tallrettelsen uten kontrollord", () => {
    const { guard, c } = guardFor("Skal jeg sende e-posten til Per?");
    expect(guard.assess("send e-posten til Per", c.t)).toEqual({ kind: "echo", reason: "short" });
    expect(guard.stats.droppedTurns).toBe(1);
    expect(guard.stats.partialEchoTurns).toBe(0);
    const read = guardFor("Du har tre møter i dag.");
    expect(read.guard.assess("Jeg har to møter i morgen", read.c.t)).toEqual({ kind: "echo", reason: "runs_cover" });
    expect(read.guard.stats.droppedTurns).toBe(1);
    expect(read.guard.stats.partialEchoTurns).toBe(0);
  });

  it("alle åtte kontrollord virker, hvert for seg (først i resten), med store bokstaver og tegnsetting", () => {
    expect([...CONTROL_WORDS].sort()).toEqual(["avbryt", "greit", "ikke", "ja", "nei", "ok", "stopp", "vent"]);
    for (const word of ["ja", "nei", "ikke", "stopp", "vent", "avbryt", "ok", "greit"]) {
      const { guard, c } = guardFor("alfa beta gamma delta epsilon");
      expect(show(guard.assess(`${word} alfa beta gamma delta`, c.t)), word).toBe(`PARTIAL ${JSON.stringify(word)}`);
      const upper = guardFor("alfa beta gamma delta epsilon");
      const shout = `${word[0]?.toUpperCase()}${word.slice(1)},`;
      expect(show(upper.guard.assess(`${shout} alfa beta gamma delta`, upper.c.t)), shout).toBe(`PARTIAL ${JSON.stringify(shout)}`);
    }
  });

  it("listen er LUKKET: et ord utenfor listen gir forkasting, også når det ligner et kontrollord", () => {
    const outside = ["kanskje", "jo", "javel", "yes", "no", "slutt", "send", "hold", "okay", "nope", "neida", "jada", "ikkje", "kjør", "bekreft", "godkjenn", "fortsett"];
    for (const word of outside) {
      const { guard, c } = guardFor("alfa beta gamma delta epsilon");
      expect(show(guard.assess(`${word} alfa beta gamma delta`, c.t)), word).toMatch(/^DROP\(/u);
    }
  });

  it("bare FØRSTE ord i resten avgjør: et kontrollord senere i resten gjør ingenting", () => {
    const { guard, c } = guardFor("alfa beta gamma delta epsilon");
    expect(show(guard.assess("send ja alfa beta gamma delta", c.t))).toMatch(/^DROP\(/u);
    expect(show(guard.assess("ulv nei alfa beta gamma delta", c.t))).toMatch(/^DROP\(/u);
    expect(show(guard.assess("ja ulv alfa beta gamma delta", c.t))).toBe('PARTIAL "ja ulv"');
  });

  it("grensene for resten: 1, 2 og 3 ord sendes videre, 4 ord (og tom rest) forkastes", () => {
    expect(MAX_CONTROL_REST).toBe(3);
    const read = "alfa beta gamma delta epsilon zeta eta theta iota kappa";
    // rest på 1 ord (løp på 4 av 5 hørte ord)
    const one = guardFor(read);
    expect(show(one.guard.assess("ja alfa beta gamma delta", one.c.t))).toBe('PARTIAL "ja"');
    // rest på 2 ord
    const two = guardFor(read);
    expect(show(two.guard.assess("ja ulv alfa beta gamma delta", two.c.t))).toBe('PARTIAL "ja ulv"');
    // rest på 3 ord (løp på 5 av 8 = 62,5 %: forkastes av løpsregelen, men resten er innenfor grensen)
    const three = guardFor(read);
    expect(show(three.guard.assess("ja ulv hare alfa beta gamma delta epsilon", three.c.t))).toBe('PARTIAL "ja ulv hare"');
    // rest på 4 ord (løp på 6 av 10 = 60 %): over grensen, forkastes
    const four = guardFor(read);
    expect(show(four.guard.assess("ja ulv hare rev alfa beta gamma delta epsilon zeta", four.c.t))).toBe("DROP(runs_cover)");
    // rest på 0 ord (alt er ekko): forkastes
    const none = guardFor(read);
    expect(show(none.guard.assess("alfa beta gamma delta epsilon", none.c.t))).toBe("DROP(cover)");
  });

  it("kontrollord foran løp også når det er dekningsregelen eller kort-ekko-regelen som slår til", () => {
    // dekningsregelen (a): 6 av 7 ord finnes i det sagte
    const cover = guardFor("Send e-posten til Per i dag");
    expect(show(cover.guard.assess("ja e-posten til Per i dag", cover.c.t))).toBe('PARTIAL "ja"');
    expect(show(cover.guard.assess("hei e-posten til Per i dag", cover.c.t))).toBe("DROP(cover)");
    // kort ekko (b): fire av fem
    const short = guardFor("Skal jeg sende e-posten til Per?");
    expect(show(short.guard.assess("ja e-posten til Per", short.c.t))).toBe('PARTIAL "ja"');
    expect(show(short.guard.assess("hei e-posten til Per", short.c.t))).toBe("DROP(short)");
  });

  it("et eksakt ekko på 3 ord som BEGYNNER med et kontrollord har ingen løp (under 4 ord) og forkastes helt, aldri sendt videre som «rest»", () => {
    // Uten løp er «resten» hele transkripsjonen, altså selve ekkoet: det skal aldri bli en tur.
    for (const word of ["ja", "nei", "ikke", "stopp", "vent", "avbryt", "ok", "greit"]) {
      const { guard, c } = guardFor(`${word} alfa beta gamma delta`);
      expect(show(guard.assess(`${word} alfa beta`, c.t)), word).toBe("DROP(cover)");
      expect(guard.stats.droppedTurns, word).toBe(1);
      expect(guard.stats.partialEchoTurns, word).toBe(0);
    }
  });

  it("resten er en ordrett delsekvens av transkripsjonen (skilletegn og store bokstaver beholdes)", () => {
    const { guard, c } = guardFor("Skal jeg sende e-posten til Per?");
    const verdict = guard.assess("Nei, ikke send e-posten til Per", c.t);
    expect(verdict.kind).toBe("partial");
    if (verdict.kind !== "partial") return;
    expect(verdict.rest).toBe("Nei, ikke send");
    let i = 0;
    for (const ch of "Nei, ikke send e-posten til Per") {
      if (ch === verdict.rest[i]) i += 1;
    }
    expect(i).toBe(verdict.rest.length);
  });

  it("1 til 2 ord røres aldri, og uten løp i det sagte skjer ingenting", () => {
    const { guard, c } = guardFor("Skal jeg sende e-posten til Per?");
    expect(guard.assess("ja", c.t)).toEqual({ kind: "none" });
    expect(guard.assess("ja nei", c.t)).toEqual({ kind: "none" });
    expect(guard.assess("ja nei stopp", c.t)).toEqual({ kind: "none" });
    expect(guard.stats).toMatchObject({ droppedTurns: 0, partialEchoTurns: 0 });
  });

  it("KJENT BEGRENSNING (DEFERRED): tallverdier bevares ikke, så en rettelse som bare endrer et tall kan bli en bare «ja»", () => {
    // Alle tall er likeverdige i ekkovernet; rest «ja» ligner da en bekreftelse av det opprinnelige forslaget. Verdibevisst
    // normalisering er ikke bygget (se runbooken). Testen låser dagens oppførsel så endringen blir et bevisst valg.
    const { guard, c } = guardFor("Skal jeg overføre beløpet til konto nummer fem?");
    expect(show(guard.assess("ja til konto nummer seks", c.t))).toBe('PARTIAL "ja"');
    expect(show(guard.assess("ja til konto nummer fem", c.t))).toBe('PARTIAL "ja"');
  });
});

// --- Ende til ende gjennom ekte gateway --------------------------------------------------------------------------------------

class FixedReplyCore extends ScriptedCore {
  constructor(private readonly replies: readonly string[]) {
    super();
  }
  override async chat(identity: VoiceIdentity, message: string): Promise<CoreReply> {
    const reply = this.replies[Math.min(this.chatCalls.length, this.replies.length - 1)] as string;
    this.chatCalls.push({ identity, message });
    return { reply, routed: "fast", session_id: "sess-echo-fix2" };
  }
}

class LoopbackTts implements TtsAdapter {
  readonly name = "loopback-tts-fix2";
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
  await gateway?.close();
  gateway = undefined;
});

async function ownerUtters(client: TestClient, text: string): Promise<void> {
  client.send({ type: "audio", data: speechFrame(text) });
  client.send({ type: "audio", data: speechFrame() });
  await sleep(800);
  client.send({ type: "audio", data: silenceFrame() });
}

describe("G2 gjennom ekte gateway", () => {
  it("«Ja, send e-posten til Per» etter spørsmålet «Skal jeg sende e-posten til Per?» blir turen «Ja, send»", async () => {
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
    expect(core.chatCalls.map((c) => c.message)).toEqual(["les opp beskjeden", "Ja, send"]);
    client.close();
  }, 25_000);

  it("uten kontrollord er den samme setningen fortsatt ekko: ingen tur når Core", async () => {
    const core = new FixedReplyCore(["Skal jeg sende e-posten til Per?", "ok"]);
    gateway = await startGateway({ core, stt: new MarkerStt(5), tts: new LoopbackTts() });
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
