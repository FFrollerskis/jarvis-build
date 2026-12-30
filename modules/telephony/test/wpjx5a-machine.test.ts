import { describe, expect, it } from "vitest";
import {
  CALL_DIRECTIONS, CALL_EVENT_TYPES, CALL_STATES, END_REASONS, END_REASONS_BY_STATE, STATES_BY_DIRECTION, TERMINAL_CALL_STATES, isTerminalState, type CallDirection, type CallState
} from "../src/contract.ts";
import { TRANSITIONS, allTransitionKeys, isAllowedTransition, transitionsFrom } from "../src/machine.ts";

/** WP-JX5a: tilstandsmaskinen. Egenskapene holder uansett hvordan tabellen utvides; utsagnene om hva som ALDRI kan skje er kjernen (ingen automatisk nytt anrop, terminalt er terminalt). */
const pairs = CALL_DIRECTIONS.flatMap((direction) => TRANSITIONS[direction].map((t) => ({ direction, ...t })));

/** Deterministisk pseudo-tilfeldig (mulberry32): feil kan gjenskapes fra frøet. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("tilstandsmaskinen: form", () => {
  it("hver overgang holder seg i retningens tilstandsmengde, og hver hendelse er i den lukkede listen", () => {
    for (const t of pairs) {
      const states = STATES_BY_DIRECTION[t.direction];
      if (t.from !== null) expect(states, `${t.direction} fra ${t.from}`).toContain(t.from);
      expect(states, `${t.direction} til ${t.to}`).toContain(t.to);
      expect(CALL_EVENT_TYPES).toContain(t.event);
    }
  });

  it("ingen duplikater, og hver tilstand i hver retning nås fra start", () => {
    const keys = allTransitionKeys();
    expect(new Set(keys).size).toBe(keys.length);
    for (const direction of CALL_DIRECTIONS) {
      const seen = new Set<CallState>();
      const frontier: (CallState | null)[] = [null];
      while (frontier.length > 0) {
        const from = frontier.pop() as CallState | null;
        for (const t of transitionsFrom(direction, from)) {
          if (!seen.has(t.to)) {
            seen.add(t.to);
            frontier.push(t.to);
          }
        }
      }
      expect([...seen].sort(), direction).toEqual([...STATES_BY_DIRECTION[direction]].sort());
    }
  });

  it("alle tilstander og alle slutt-årsaker har en plass; bare terminale tilstander har slutt-årsaker", () => {
    expect(CALL_STATES.filter((s) => isTerminalState(s)).sort()).toEqual([...TERMINAL_CALL_STATES].sort());
    expect(Object.keys(END_REASONS_BY_STATE).sort()).toEqual([...TERMINAL_CALL_STATES].sort());
    expect([...new Set(Object.values(END_REASONS_BY_STATE).flat())].sort()).toEqual([...END_REASONS].sort());
  });
});

describe("tilstandsmaskinen: det som aldri skal kunne skje", () => {
  it("en terminal tilstand forlates aldri; eneste hendelse etterpå er en retting av hvem som ringte (uendret tilstand)", () => {
    for (const direction of CALL_DIRECTIONS) {
      for (const from of TERMINAL_CALL_STATES) {
        for (const t of transitionsFrom(direction, from)) {
          expect(t.to, `${direction} ${from} -> ${t.to} (${t.event})`).toBe(from);
          expect(t.event).toBe("caller_match_corrected");
        }
      }
    }
  });

  it("`dialing` nås KUN fra `queued` med `dispatch_started`: et ukjent, feilet eller ringende anrop startes aldri på nytt", () => {
    const into = pairs.filter((t) => t.to === "dialing" && t.from !== "dialing");
    expect(into).toEqual([{ direction: "outbound", from: "queued", to: "dialing", event: "dispatch_started" }]);
  });

  it("fra `unknown` finnes ingen vei tilbake til kø eller oppringing", () => {
    for (const t of transitionsFrom("outbound", "unknown")) expect(["queued", "dialing"]).not.toContain(t.to);
  });

  it("`queued` nås kun ved innlegging og ved et avslag FØR leverandøren (`dialing` -> `queued`)", () => {
    const into = pairs.filter((t) => t.to === "queued").map((t) => `${t.from ?? ""}:${t.event}`).sort();
    expect(into).toEqual([":enqueued", "dialing:dispatch_denied"]);
  });

  it("nødsituasjoner i en innkommende samtale fører kun til et menneske eller en tilbakeringing; utgående endrer aldri tilstand (automatikken merkes stoppet)", () => {
    for (const t of pairs.filter((p) => p.event === "emergency_detected")) {
      if (t.direction === "inbound") expect(["transfer_pending", "callback_pending"]).toContain(t.to);
      else expect(t.to).toBe(t.from);
    }
    expect(pairs.some((p) => p.direction === "inbound" && p.from === "ringing" && p.event === "emergency_detected")).toBe(true);
  });

  it("eksempler på overgang som avvises", () => {
    expect(isAllowedTransition("outbound", "queued", "provider_accepted", "ringing")).toBe(false);
    expect(isAllowedTransition("outbound", "failed", "recovered", "ringing")).toBe(false);
    expect(isAllowedTransition("inbound", null, "enqueued", "queued")).toBe(false);
    expect(isAllowedTransition("inbound", "active", "ended", "completed")).toBe(false);
    expect(isAllowedTransition("outbound", "completed", "caller_match_corrected", "completed")).toBe(false);
    expect(isAllowedTransition("inbound", "completed", "caller_match_corrected", "completed")).toBe(true);
    expect(isAllowedTransition("inbound", "active", "emergency_detected", "transfer_pending")).toBe(true);
  });
});

describe("tilstandsmaskinen: egenskapstest (tilfeldige hendelsesrekker)", () => {
  it("uansett hvilke hendelser som forsøkes, holder sesjonen seg i lovlige tilstander og forblir terminal", () => {
    const rand = random(20261230);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    for (let run = 0; run < 400; run += 1) {
      const direction: CallDirection = pick(CALL_DIRECTIONS);
      let state: CallState | null = null;
      let terminal: CallState | null = null;
      for (let step = 0; step < 80; step += 1) {
        const event = pick(CALL_EVENT_TYPES);
        const to = pick(CALL_STATES);
        if (!isAllowedTransition(direction, state, event, to)) continue;
        state = to;
        expect(STATES_BY_DIRECTION[direction]).toContain(state);
        if (terminal !== null) expect(state).toBe(terminal);
        if (isTerminalState(state)) terminal = state;
      }
    }
  });
});
