import { describe, expect, it } from "vitest";
import { FAILURE_HOLDBACK_MAX_ENTRIES, createFailureHoldback } from "../src/holdback.ts";

/** WP-DX3a: tilbakeholdet for hendelser som nettopp feilet (kun minne, styrt klokke). */
describe("tilbakehold etter feil", () => {
  const clock = () => {
    let time = 1_000_000;
    return { now: () => time, advance: (ms: number) => { time += ms; } };
  };

  it("en feilet id holdes tilbake til tiden er ute, er så «due», og glemmes når den lykkes", () => {
    const c = clock();
    const hold = createFailureHoldback({ holdMs: 60_000, now: c.now });
    expect([hold.held(), hold.due()]).toEqual([[], []]);
    hold.failed("a");
    expect([hold.held(), hold.due()]).toEqual([["a"], []]);
    c.advance(59_999);
    expect([hold.held(), hold.due()]).toEqual([["a"], []]);
    c.advance(1);
    expect([hold.held(), hold.due()]).toEqual([[], ["a"]]);
    hold.succeeded("a");
    expect([hold.held(), hold.due()]).toEqual([[], []]);
  });

  it("ny feil forlenger tilbakeholdet (også for en som var «due»)", () => {
    const c = clock();
    const hold = createFailureHoldback({ holdMs: 10, now: c.now });
    hold.failed("a");
    c.advance(10);
    hold.failed("a");
    expect([hold.held(), hold.due()]).toEqual([["a"], []]);
    c.advance(9);
    expect(hold.held()).toEqual(["a"]);
    c.advance(1);
    expect(hold.due()).toEqual(["a"]);
  });

  it("antall oppføringer er avgrenset: den som har ventet lengst siden sin siste feil glemmes først", () => {
    const hold = createFailureHoldback({ holdMs: 10, maxEntries: 2, now: () => 0 });
    hold.failed("a");
    hold.failed("b");
    hold.failed("a");
    hold.failed("c");
    expect(hold.held()).toEqual(["a", "c"]);
    expect(FAILURE_HOLDBACK_MAX_ENTRIES).toBe(10_000);
  });
});
