import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHANGE_FREEZE_UNKNOWN_REASONS, evaluateChangeFreeze, type ChangeFreezeSignals } from "@jarvis/contracts";
import { changeFreeze, FREEZE_UNKNOWN_REASONS } from "../src/index.ts";

/**
 * WP-EV8 del a (krav 1): ÉN freeze-regel i `packages/contracts`, brukt av utgivelsesporten og verdikretsløpets sveip. Regelfila er IKKE på konstitusjonens beskyttede liste (listen er endelig for v1), så denne
 * E3-vernede testen fryser BÅDE hele sannhetstabellen (en tabell skrevet her, uavhengig av implementasjonen) og filas innholdsavtrykk: enhver endring av regelen krever derfor et E3-endringssett.
 * Paritet mot de to gamle implementasjonene (release-gate og executive) ble kjørt grønn FØR duplikatet ble fjernet (commit «felles change-freeze-regel ...»); etterpå er tabellen under orakelet.
 */
const RULE_FILE = fileURLToPath(new URL("../../../packages/contracts/src/change-freeze.ts", import.meta.url));
const RULE_SHA256 = "af7f1376df1056874bad8dfb89c726a1c09080e2f5d0b636e089b77590fb3528";

const FLAGS: readonly unknown[] = [true, false, null, undefined, 0, 1, "", "yes"];
const BREACHES: readonly unknown[] = [0, -0, 1, 5, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, undefined, "0", "5"];

/** Hver signalkategori gir sine årsaker; dommen er sammenslåingen i fast rekkefølge (kill switch, hendelse, observerbarhet/brudd). */
const KILL: Record<string, readonly string[]> = { yes: ["kill_switch_active"], no: [], unknown: ["kill_switch_unknown"] };
const INCIDENT: Record<string, readonly string[]> = { yes: ["incident_open"], no: [], unknown: ["incident_state_unknown"] };
const OBSERVED: Record<string, readonly string[]> = {
  "seen,none": [], "seen,some": ["slo_breached"], "seen,unknown": ["observability_missing"],
  "blind,none": ["observability_missing"], "blind,some": ["observability_missing", "slo_breached"], "blind,unknown": ["observability_missing"]
};
const tri = (v: unknown): "yes" | "no" | "unknown" => (v === true ? "yes" : v === false ? "no" : "unknown");
const breachKind = (v: unknown): "none" | "some" | "unknown" => (typeof v !== "number" || !Number.isFinite(v) || v < 0 ? "unknown" : v > 0 ? "some" : "none");

const signals = (kill: unknown, incident: unknown, obs: unknown, breaches: unknown): ChangeFreezeSignals =>
  ({ kill_switch_active: kill, incident_open: incident, observability_ok: obs, slo_breaches: breaches }) as unknown as ChangeFreezeSignals;

describe("WP-EV8a: den felles freeze-regelen (hele sannhetstabellen)", () => {
  it("hver kombinasjon, også utenfor typene, gir nøyaktig tabellens årsaker, og frozen er sann nøyaktig når det finnes minst én", () => {
    let n = 0;
    let open = 0;
    for (const kill of FLAGS) {
      for (const incident of FLAGS) {
        for (const obs of FLAGS) {
          for (const breaches of BREACHES) {
            const expected = [...KILL[tri(kill)]!, ...INCIDENT[tri(incident)]!, ...OBSERVED[`${obs === true ? "seen" : "blind"},${breachKind(breaches)}`]!];
            const s = signals(kill, incident, obs, breaches);
            const verdict = evaluateChangeFreeze(s);
            expect(verdict, JSON.stringify([kill, incident, obs, String(breaches)])).toEqual({ frozen: expected.length > 0, reasons: expected });
            expect(changeFreeze(s), "utgivelsesporten delegerer").toEqual(verdict);
            n += 1;
            if (!verdict.frozen) open += 1;
          }
        }
      }
    }
    expect(n).toBe(FLAGS.length ** 3 * BREACHES.length);
    // Eneste vei til «ikke frosset»: kill switch av, ingen hendelse, observerbarhet PÅ og null brudd (0 og -0).
    expect(open).toBe(2);
  });

  it("ukjent-årsakene er de samme i porten og kontrakten, frosne, og hver av dem kan faktisk produseres", () => {
    expect(FREEZE_UNKNOWN_REASONS).toBe(CHANGE_FREEZE_UNKNOWN_REASONS);
    expect(Object.isFrozen(CHANGE_FREEZE_UNKNOWN_REASONS)).toBe(true);
    expect(CHANGE_FREEZE_UNKNOWN_REASONS).toEqual(["kill_switch_unknown", "incident_state_unknown", "observability_missing"]);
    expect(evaluateChangeFreeze(signals(null, null, false, 0)).reasons).toEqual(CHANGE_FREEZE_UNKNOWN_REASONS);
  });

  it("regelfila er uendret siden tabellen over ble godkjent (endringer krever et E3-endringssett: oppdater tabell og avtrykk i samme commit)", () => {
    expect(createHash("sha256").update(readFileSync(RULE_FILE)).digest("hex")).toBe(RULE_SHA256);
  });
});
