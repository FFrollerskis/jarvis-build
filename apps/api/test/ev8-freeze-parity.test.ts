import { describe, expect, it } from "vitest";
import { evaluateChangeFreeze, type ChangeFreezeSignals } from "@jarvis/contracts";
import { deriveChangeFreeze } from "@jarvis/executive";
import { changeFreeze } from "@jarvis/self-modification";

/**
 * WP-EV8 del a (krav 1): paritet over HELE sannhetstabellen FØR duplikatet fjernes. `evaluateChangeFreeze` (contracts) sammenlignes med de to eksisterende implementasjonene:
 * utgivelsesportens `changeFreeze` (identisk på ALT, også utenfor typene) og verdikretsløpets `deriveChangeFreeze` (identisk på det typede domenet; utenfor det alltid minst like streng).
 */
const FLAGS: readonly unknown[] = [true, false, null, undefined, 0, 1, "", "yes"];
const BREACHES: readonly unknown[] = [0, -0, 1, 5, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, undefined, "0", "5"];
const TYPED_BOOL: readonly boolean[] = [true, false];
const TYPED_BREACHES: readonly number[] = [0, 1, 7];

const signals = (kill: unknown, incident: unknown, obs: unknown, breaches: unknown): ChangeFreezeSignals =>
  ({ kill_switch_active: kill, incident_open: incident, observability_ok: obs, slo_breaches: breaches }) as unknown as ChangeFreezeSignals;

describe("WP-EV8a: felles freeze-regel er lik utgivelsesportens changeFreeze", () => {
  it("identiske svar (frosset og årsaker i rekkefølge) for hver kombinasjon, også utenfor typene", () => {
    let n = 0;
    for (const kill of FLAGS) {
      for (const incident of FLAGS) {
        for (const obs of FLAGS) {
          for (const breaches of BREACHES) {
            const s = signals(kill, incident, obs, breaches);
            expect(evaluateChangeFreeze(s), JSON.stringify([kill, incident, obs, String(breaches)])).toEqual(changeFreeze(s));
            n += 1;
          }
        }
      }
    }
    expect(n).toBe(FLAGS.length ** 3 * BREACHES.length);
  });
});

describe("WP-EV8a: felles freeze-regel er lik verdikretsløpets deriveChangeFreeze der typene gjelder", () => {
  it("identiske svar for alle 24 typede kombinasjoner", () => {
    let n = 0;
    for (const kill of TYPED_BOOL) {
      for (const incident of TYPED_BOOL) {
        for (const obs of TYPED_BOOL) {
          for (const breaches of TYPED_BREACHES) {
            const s = { kill_switch_active: kill, incident_open: incident, observability_ok: obs, slo_breaches: breaches };
            expect(evaluateChangeFreeze(s), JSON.stringify(s)).toEqual(deriveChangeFreeze(s));
            n += 1;
          }
        }
      }
    }
    expect(n).toBe(24);
  });

  it("utenfor typene er den felles regelen aldri mildere (fryser alt duplikatet frøs, og mer)", () => {
    for (const kill of FLAGS) {
      for (const incident of FLAGS) {
        for (const obs of FLAGS) {
          for (const breaches of BREACHES) {
            const s = signals(kill, incident, obs, breaches);
            const old = deriveChangeFreeze(s as never);
            const next = evaluateChangeFreeze(s);
            if (old.frozen) expect(next.frozen, JSON.stringify([kill, incident, obs, String(breaches)])).toBe(true);
          }
        }
      }
    }
  });
});
