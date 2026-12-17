import { describe, expect, it } from "vitest";
import { FALLBACK_SAMPLE_RATE, PlaybackClock, pcm16DurationMs } from "../src/playback-clock.ts";

/**
 * WP-SECFIX10 fiksrunde 2, G3: den beregnede avspillingsklokka. PCM16 mono: varighet = byte / 2 / rate. For hver sendte ramme gjelder
 * `endsAt = max(endsAt, nå) + rammens varighet` (klienten spiller rammene i rekkefølge, og står stille mellom dem hvis det ikke er
 * mer å spille). Ukjent eller ugyldig rate gir LENGRE (tryggere) vern.
 */

describe("pcm16DurationMs", () => {
  it("regner byte / 2 / rate", () => {
    expect(pcm16DurationMs(640, 16_000)).toBe(20);
    expect(pcm16DurationMs(32_000, 16_000)).toBe(1_000);
    expect(pcm16DurationMs(640, 8_000)).toBe(40);
    expect(pcm16DurationMs(48_000, 24_000)).toBe(1_000);
    expect(pcm16DurationMs(640, 24_000)).toBeCloseTo(13.333, 2);
    expect(pcm16DurationMs(44_100, 22_050)).toBe(1_000);
    expect(pcm16DurationMs(2, 16_000)).toBe(0.0625);
  });

  it("ingen byte (eller ugyldig byte-lengde) gir 0", () => {
    expect(pcm16DurationMs(0, 16_000)).toBe(0);
    expect(pcm16DurationMs(-640, 16_000)).toBe(0);
    expect(pcm16DurationMs(Number.NaN, 16_000)).toBe(0);
    expect(pcm16DurationMs(Number.POSITIVE_INFINITY, 16_000)).toBe(0);
  });

  it("ugyldig rate (0, negativ, NaN, Infinity) gir den trygge, LAVE reserveraten: lengre varighet, aldri kortere", () => {
    expect(FALLBACK_SAMPLE_RATE).toBe(8_000);
    for (const bad of [0, -16_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(pcm16DurationMs(640, bad), String(bad)).toBe(40);
      expect(pcm16DurationMs(640, bad), String(bad)).toBeGreaterThan(pcm16DurationMs(640, 16_000));
    }
  });

  it("en gyldig, lav rate under reserveraten brukes som oppgitt (enda lengre varighet)", () => {
    expect(pcm16DurationMs(640, 4_000)).toBe(80);
  });
});

describe("PlaybackClock", () => {
  function clockAt(start = 1_000) {
    const state = { t: start, now: () => state.t };
    return { state, clock: new PlaybackClock(state.now) };
  }

  it("før noen ramme er sendt er slutten 0 (aldri senere enn nå)", () => {
    const { clock } = clockAt();
    expect(clock.audibleUntil()).toBe(0);
  });

  it("første ramme: nå + varighet", () => {
    const { clock } = clockAt(1_000);
    clock.noteFrame(640, 16_000);
    expect(clock.audibleUntil()).toBe(1_020);
  });

  it("rammer sendt umiddelbart etter hverandre legges bak hverandre (kø hos klienten)", () => {
    const { clock } = clockAt(1_000);
    for (let i = 0; i < 100; i += 1) clock.noteFrame(640, 16_000);
    expect(clock.audibleUntil()).toBe(3_000);
  });

  it("en ramme som kommer mens forrige fortsatt spilles legges bak den (max-sammenslåing)", () => {
    const { state, clock } = clockAt(1_000);
    clock.noteFrame(640, 16_000); // spilles til 1020
    state.t = 1_005;
    clock.noteFrame(640, 16_000); // legges bak: 1040
    expect(clock.audibleUntil()).toBe(1_040);
  });

  it("en ramme som kommer etter at alt er spilt ferdig starter fra nå (hull i strømmen gir stillhet, ikke gammel kø)", () => {
    const { state, clock } = clockAt(1_000);
    clock.noteFrame(640, 16_000);
    clock.noteFrame(640, 16_000); // 1040
    state.t = 5_000;
    clock.noteFrame(640, 16_000);
    expect(clock.audibleUntil()).toBe(5_020);
  });

  it("sanntids-takt (en ramme hvert 20. ms) holder slutten like foran nå", () => {
    const { state, clock } = clockAt(0);
    for (let i = 0; i < 50; i += 1) {
      state.t = i * 20;
      clock.noteFrame(640, 16_000);
    }
    expect(clock.audibleUntil()).toBe(1_000);
  });

  it("rammer med ulik rate (byte-lengde og rate avgjør varigheten hver for seg)", () => {
    const { clock } = clockAt(0);
    clock.noteFrame(640, 8_000); // 40
    clock.noteFrame(640, 16_000); // 20
    expect(clock.audibleUntil()).toBe(60);
  });

  it("ugyldig rate forkorter aldri: samme som reserveraten", () => {
    const { clock } = clockAt(0);
    clock.noteFrame(640, Number.NaN);
    expect(clock.audibleUntil()).toBe(40);
  });

  it("reset (klienten stoppet lyden) setter slutten til 0, og neste ramme starter fra nå", () => {
    const { state, clock } = clockAt(1_000);
    for (let i = 0; i < 100; i += 1) clock.noteFrame(640, 16_000);
    expect(clock.audibleUntil()).toBe(3_000);
    clock.reset();
    expect(clock.audibleUntil()).toBe(0);
    state.t = 1_100;
    clock.noteFrame(640, 16_000);
    expect(clock.audibleUntil()).toBe(1_120);
  });

  it("standardklokka er Date.now", () => {
    const clock = new PlaybackClock();
    const before = Date.now();
    clock.noteFrame(32_000, 16_000);
    const after = Date.now();
    expect(clock.audibleUntil()).toBeGreaterThanOrEqual(before + 1_000);
    expect(clock.audibleUntil()).toBeLessThanOrEqual(after + 1_000);
  });
});
