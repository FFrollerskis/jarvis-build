import { describe, expect, it } from "vitest";
import {
  CONFIDENCE_MULTIPLIER,
  FRESHNESS_EVENTS,
  FRESHNESS_STATES,
  FRESHNESS_TRANSITIONS,
  INITIAL_FRESHNESS_STATE,
  assessFreshness,
  evaluateFreshness,
  freshnessUsePolicy,
  transitionFreshness,
  type FreshnessEvent,
  type FreshnessSnapshot,
  type FreshnessState
} from "../src/freshness.ts";
import { RISK_CLASSES } from "../src/pack-schema.ts";
import { NOW, prng } from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Forventet overgangstabell, skrevet UAVHENGIG av kildekoden (kompakt tekst): en skrivefeil i enten tabellen eller koden gir en roed celle. `-` = ugyldig.
 */
const EXPECTED = `
              verified  window_exceeded  source_changed  monitor_failed  monitor_recovered  recall
fresh         fresh     stale            stale           monitor_failed  fresh              recalled
stale         fresh     stale            stale           monitor_failed  stale              recalled
unknown       fresh     unknown          stale           monitor_failed  unknown            recalled
monitor_failed fresh    monitor_failed   monitor_failed  monitor_failed  unknown            recalled
recalled      -         -                -               -               -                  recalled
`;

function parseExpected(): Map<string, FreshnessState | null> {
  const lines = EXPECTED.trim().split("\n");
  const header = lines[0]!.trim().split(/\s+/);
  const out = new Map<string, FreshnessState | null>();
  for (const line of lines.slice(1)) {
    const cells = line.trim().split(/\s+/);
    const state = cells[0]!;
    header.forEach((event, i) => out.set(`${state}|${event}`, cells[i + 1] === "-" ? null : (cells[i + 1] as FreshnessState)));
  }
  return out;
}

describe("K12: tilstandsmaskinen - alle tilstand x hendelse (uttommende)", () => {
  const expected = parseExpected();

  it("tabellen har noeyaktig 5 tilstander x 6 hendelser = 30 celler, og den forventede teksttabellen har de samme", () => {
    expect([...FRESHNESS_STATES]).toEqual(["fresh", "stale", "unknown", "monitor_failed", "recalled"]);
    expect([...FRESHNESS_EVENTS]).toEqual(["verified", "window_exceeded", "source_changed", "monitor_failed", "monitor_recovered", "recall"]);
    expect(expected.size).toBe(30);
    expect(Object.keys(FRESHNESS_TRANSITIONS).sort()).toEqual([...FRESHNESS_STATES].sort());
    for (const s of FRESHNESS_STATES) expect(Object.keys(FRESHNESS_TRANSITIONS[s]).sort(), s).toEqual([...FRESHNESS_EVENTS].sort());
  });

  it.each(FRESHNESS_STATES.flatMap((s) => FRESHNESS_EVENTS.map((e) => [s, e] as const)))("%s + %s", (state, event) => {
    const want = expected.get(`${state}|${event}`);
    expect(want, "mangler i den forventede tabellen").not.toBeUndefined();
    const got = transitionFreshness(state, event);
    if (want === null) expect(got).toEqual({ ok: false, code: "invalid_transition", from: state, event });
    else expect(got).toEqual({ ok: true, state: want });
  });

  it("recalled er terminal: eneste gyldige hendelse er en idempotent ny recall", () => {
    for (const e of FRESHNESS_EVENTS) expect(transitionFreshness("recalled", e).ok, e).toBe(e === "recall");
    for (const s of FRESHNESS_STATES) expect(transitionFreshness(s, "recall"), s).toEqual({ ok: true, state: "recalled" });
  });

  it("en ny versjon starter som `unknown` (aldri fersk ved opprettelse)", () => {
    expect(INITIAL_FRESHNESS_STATE).toBe("unknown");
  });

  it("fresh nås kun via `verified` (ingen annen hendelse gjør en ikke-fersk versjon fersk)", () => {
    for (const s of FRESHNESS_STATES) {
      for (const e of FRESHNESS_EVENTS) {
        const r = transitionFreshness(s, e);
        if (r.ok && r.state === "fresh" && s !== "fresh") expect(e, `${s}+${e}`).toBe("verified");
      }
    }
  });

  it("monitor_recovered gjenoppretter ALDRI freshness (monitor_failed -> unknown, D-EX-14: maa verifiseres paa nytt)", () => {
    expect(transitionFreshness("monitor_failed", "monitor_recovered")).toEqual({ ok: true, state: "unknown" });
  });

  it("alle tilstander er naaelige fra startstate (BFS), og fra recalled kommer man aldri ut (tilfeldige hendelsesforloep, fast seed)", () => {
    const seen = new Set<FreshnessState>([INITIAL_FRESHNESS_STATE]);
    const queue: FreshnessState[] = [INITIAL_FRESHNESS_STATE];
    while (queue.length > 0) {
      const s = queue.shift()!;
      for (const e of FRESHNESS_EVENTS) {
        const r = transitionFreshness(s, e);
        if (r.ok && !seen.has(r.state)) {
          seen.add(r.state);
          queue.push(r.state);
        }
      }
    }
    expect([...seen].sort()).toEqual([...FRESHNESS_STATES].sort());

    const rand = prng(20261201);
    for (let run = 0; run < 300; run++) {
      let state: FreshnessState = INITIAL_FRESHNESS_STATE;
      let recalled = false;
      for (let step = 0; step < 40; step++) {
        const event = FRESHNESS_EVENTS[Math.floor(rand() * FRESHNESS_EVENTS.length)]!;
        const r = transitionFreshness(state, event);
        if (!r.ok) {
          expect(state, `ugyldig kun fra recalled (${event})`).toBe("recalled");
          continue;
        }
        if (r.state === "fresh" && state !== "fresh") expect(event).toBe("verified");
        state = r.state;
        if (state === "recalled") recalled = true;
        if (recalled) expect(state).toBe("recalled");
      }
    }
  });
});

describe("K12: evaluateFreshness (utledet fra grunnlag og `now`)", () => {
  const snap = (over: Partial<FreshnessSnapshot> = {}): FreshnessSnapshot => ({ recalled: false, last_verified_at: iso(NOW.getTime() - 10 * day), window_days: 30, monitor_failed: false, source_changed_since_verified: false, ...over });

  it("innenfor vinduet er fersk, og vinduet er INKLUSIVT (noeyaktig window_days er fortsatt fersk, 1 ms etter er stale)", () => {
    expect(evaluateFreshness(snap(), NOW)).toBe("fresh");
    expect(evaluateFreshness(snap({ last_verified_at: iso(NOW.getTime() - 30 * day) }), NOW)).toBe("fresh");
    expect(evaluateFreshness(snap({ last_verified_at: iso(NOW.getTime() - 30 * day - 1) }), NOW)).toBe("stale");
    expect(evaluateFreshness(snap({ last_verified_at: iso(NOW.getTime()) }), NOW)).toBe("fresh");
  });

  it("aldri verifisert, ugyldig eller fram-i-tid-datert verifisering = unknown (fail-closed)", () => {
    expect(evaluateFreshness(snap({ last_verified_at: null }), NOW)).toBe("unknown");
    expect(evaluateFreshness(snap({ last_verified_at: "not-a-date" }), NOW)).toBe("unknown");
    expect(evaluateFreshness(snap({ last_verified_at: "2026-02-30T00:00:00.000Z" }), NOW)).toBe("unknown");
    expect(evaluateFreshness(snap({ last_verified_at: iso(NOW.getTime() + 1) }), NOW)).toBe("unknown");
  });

  it("ugyldig vindu (0, negativt, NaN, Infinity) er unknown - aldri evig fersk", () => {
    for (const w of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(evaluateFreshness(snap({ window_days: w }), NOW), String(w)).toBe("unknown");
  });

  it("endret kilde siden verifisering gir stale selv innenfor vinduet", () => {
    expect(evaluateFreshness(snap({ source_changed_since_verified: true }), NOW)).toBe("stale");
  });

  it("presedens: recalled > monitor_failed > unknown > stale > fresh", () => {
    const worst = snap({ recalled: true, monitor_failed: true, last_verified_at: null, source_changed_since_verified: true });
    expect(evaluateFreshness(worst, NOW)).toBe("recalled");
    expect(evaluateFreshness({ ...worst, recalled: false }, NOW)).toBe("monitor_failed");
    expect(evaluateFreshness({ ...worst, recalled: false, monitor_failed: false }, NOW)).toBe("unknown");
    expect(evaluateFreshness({ ...worst, recalled: false, monitor_failed: false, last_verified_at: iso(NOW.getTime() - day) }, NOW)).toBe("stale");
  });

  it("monitor_failed overstyrer en ellers fersk versjon (feilen maa vaere synlig)", () => {
    expect(evaluateFreshness(snap({ monitor_failed: true }), NOW)).toBe("monitor_failed");
  });
});

describe("K12: bruks-policy (D-EX-14) - hoeyrisiko feiler lukket, lavere risiko degraderer synlig", () => {
  /** Forventet (allowed, degraded, multiplikator, advarsel, hendelse, refresh, blokkgrunn) per tilstand x risiko, uavhengig skrevet. */
  const EXPECT: Array<[FreshnessState, "low" | "medium" | "high", boolean, boolean, number, string | null, boolean, boolean, string | null]> = [
    ["fresh", "low", true, false, 1, null, false, false, null],
    ["fresh", "medium", true, false, 1, null, false, false, null],
    ["fresh", "high", true, false, 1, null, false, false, null],
    ["stale", "low", true, true, 0.75, "stale", false, true, null],
    ["stale", "medium", true, true, 0.75, "stale", false, true, null],
    ["stale", "high", false, false, 0, "stale", false, true, "high_risk_not_fresh"],
    ["unknown", "low", true, true, 0.5, "unknown", false, true, null],
    ["unknown", "medium", true, true, 0.5, "unknown", false, true, null],
    ["unknown", "high", false, false, 0, "unknown", false, true, "high_risk_not_fresh"],
    ["monitor_failed", "low", true, true, 0.5, "monitor_failed", true, true, null],
    ["monitor_failed", "medium", true, true, 0.5, "monitor_failed", true, true, null],
    ["monitor_failed", "high", false, false, 0, "monitor_failed", true, true, "high_risk_not_fresh"],
    ["recalled", "low", false, false, 0, null, false, false, "recalled"],
    ["recalled", "medium", false, false, 0, null, false, false, "recalled"],
    ["recalled", "high", false, false, 0, null, false, false, "recalled"]
  ];

  it("alle 15 celler (5 tilstander x 3 risikoklasser) stemmer", () => {
    expect(EXPECT).toHaveLength(FRESHNESS_STATES.length * RISK_CLASSES.length);
    for (const [state, risk, notBlocked, degraded, mult, warning, incident, refresh, block] of EXPECT) {
      expect(freshnessUsePolicy(state, risk), `${state}/${risk}`).toEqual({ not_blocked: notBlocked, degraded, confidence_multiplier: mult, visible_warning: warning, incident_signal: incident, refresh_candidate: refresh, block_reason: block });
    }
  });

  it("unknown og monitor_failed er degradert konfidens - ALDRI likestilt med fersk", () => {
    for (const risk of ["low", "medium"] as const) {
      for (const state of ["unknown", "monitor_failed"] as const) {
        const p = freshnessUsePolicy(state, risk);
        expect(p.degraded, `${state}/${risk}`).toBe(true);
        expect(p.confidence_multiplier).toBeLessThan(1);
        expect(p.visible_warning).toBe(state);
      }
    }
    expect(CONFIDENCE_MULTIPLIER.unknown).toBeLessThan(CONFIDENCE_MULTIPLIER.fresh);
    expect(CONFIDENCE_MULTIPLIER.monitor_failed).toBeLessThan(CONFIDENCE_MULTIPLIER.fresh);
  });

  it("rangering av konfidens: fresh > stale > unknown >= monitor_failed > recalled = 0", () => {
    const m = CONFIDENCE_MULTIPLIER;
    expect(m.fresh).toBeGreaterThan(m.stale);
    expect(m.stale).toBeGreaterThan(m.unknown);
    expect(m.unknown).toBeGreaterThanOrEqual(m.monitor_failed);
    expect(m.monitor_failed).toBeGreaterThan(m.recalled);
    expect(m.recalled).toBe(0);
    for (const s of FRESHNESS_STATES) expect(m[s]).toBeGreaterThanOrEqual(0);
  });

  it("kun monitor_failed gir hendelsessignal; alt degradert er en refresh-kandidat; en degradert tilstand har ALLTID en synlig advarsel", () => {
    for (const state of FRESHNESS_STATES) {
      for (const risk of RISK_CLASSES) {
        const p = freshnessUsePolicy(state, risk);
        expect(p.incident_signal, `${state}/${risk}`).toBe(state === "monitor_failed");
        if (p.degraded) expect(p.visible_warning, `${state}/${risk}`).not.toBeNull();
        if (state === "stale" || state === "unknown" || state === "monitor_failed") expect(p.refresh_candidate).toBe(true);
        if (p.not_blocked) expect(p.block_reason).toBeNull();
        else expect(p.block_reason).not.toBeNull();
      }
    }
  });
});

describe("K12: assessFreshness (tilstand + policy + datoen som skal vises)", () => {
  const snap = (over: Partial<FreshnessSnapshot> = {}): FreshnessSnapshot => ({ recalled: false, last_verified_at: iso(NOW.getTime() - 45 * day), window_days: 30, monitor_failed: false, source_changed_since_verified: false, ...over });

  it("stale lavrisiko: tillatt, degradert, med dato og alder; samme grunnlag hoeyrisiko: blokkert", () => {
    const low = assessFreshness(snap(), NOW, "low");
    expect(low).toMatchObject({ state: "stale", age_days: 45, window_days: 30, last_verified_at: iso(NOW.getTime() - 45 * day) });
    expect(low.policy).toMatchObject({ not_blocked: true, degraded: true, confidence_multiplier: 0.75 });
    const high = assessFreshness(snap(), NOW, "high");
    expect(high.policy).toMatchObject({ not_blocked: false, block_reason: "high_risk_not_fresh" });
  });

  it("ukjent verifisering har ingen alder; fram-i-tid-dato har ingen alder og er unknown", () => {
    expect(assessFreshness(snap({ last_verified_at: null }), NOW, "medium")).toMatchObject({ state: "unknown", age_days: null });
    expect(assessFreshness(snap({ last_verified_at: iso(NOW.getTime() + day) }), NOW, "medium")).toMatchObject({ state: "unknown", age_days: null });
    expect(assessFreshness(snap({ last_verified_at: "garbage" }), NOW, "medium")).toMatchObject({ state: "unknown", age_days: null });
  });

  it("recalled er blokkert uansett risiko", () => {
    for (const risk of RISK_CLASSES) expect(assessFreshness(snap({ recalled: true }), NOW, risk).policy.not_blocked).toBe(false);
  });

  it("er ren: samme input gir samme utdata og input muteres ikke", () => {
    const s = snap();
    const frozen = Object.freeze({ ...s });
    expect(assessFreshness(frozen, NOW, "medium")).toEqual(assessFreshness(frozen, NOW, "medium"));
  });
});

describe("K12: typesikkerhet paa hendelser og tilstander", () => {
  it("alle hendelsesnavn er unike og er noekler i hver rad", () => {
    expect(new Set(FRESHNESS_EVENTS).size).toBe(FRESHNESS_EVENTS.length);
    const asEvent = (e: string): FreshnessEvent | undefined => FRESHNESS_EVENTS.find((x) => x === e);
    expect(asEvent("verified")).toBe("verified");
    expect(asEvent("made_up")).toBeUndefined();
  });
});
