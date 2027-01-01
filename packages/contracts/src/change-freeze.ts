/**
 * WP-EV8 del a (HF2 §15, H2-8): ÉN change-freeze-regel. Ren funksjon uten avhengigheter, brukt av utgivelsesporten (`modules/self-modification/src/evolution/release-gate.ts`) og av
 * verdikretsløpets daglige sveip (`modules/executive/src/value/builder-loop.ts`). Regelen fantes før to steder (en duplikat); nå finnes den her og kun her.
 * KJENT-IKKE-LIK-OK: alt som ikke er et ekte svar (`null`, `undefined`, ikke-boolsk, ikke-endelig eller negativt antall) er UKJENT, og ukjent utelukker ikke freeze.
 * Eneste vei til `frozen: false` er at ALLE fire innsignal er målt og friske. Fila er IKKE på konstitusjonens beskyttede liste (listen er endelig for v1): en E3-vernet test
 * (`modules/self-modification/test/ev8-change-freeze.test.ts`) fryser derfor både hele sannhetstabellen og filas innholdsavtrykk.
 */
export interface ChangeFreezeSignals {
  /** Er en hendelse åpen? `null` = UKJENT (kunne ikke telles). */
  incident_open: boolean | null;
  /** Er observerbarhet (SLO-/drift-måling) tilgjengelig? Uten den fryses endringer. */
  observability_ok: boolean;
  /** Antall SLO-brudd akkurat nå. */
  slo_breaches: number;
  /** Er kill switch på? `null` = UKJENT (kunne ikke leses). */
  kill_switch_active: boolean | null;
}

export interface ChangeFreezeVerdict {
  frozen: boolean;
  reasons: string[];
}

/** Årsaker som betyr «kunne ikke måles» (ikke «målt og dårlig»): de gir også `frozen: true`, men en rapport skal kunne si «freeze kan ikke utelukkes» i stedet for å påstå at noe er på. */
export const CHANGE_FREEZE_UNKNOWN_REASONS: readonly string[] = Object.freeze(["kill_switch_unknown", "incident_state_unknown", "observability_missing"]);

export function evaluateChangeFreeze(s: ChangeFreezeSignals): ChangeFreezeVerdict {
  const reasons: string[] = [];
  if (s.kill_switch_active === true) reasons.push("kill_switch_active");
  else if (s.kill_switch_active !== false) reasons.push("kill_switch_unknown");
  if (s.incident_open === true) reasons.push("incident_open");
  else if (s.incident_open !== false) reasons.push("incident_state_unknown");
  const breachesKnown = typeof s.slo_breaches === "number" && Number.isFinite(s.slo_breaches) && s.slo_breaches >= 0;
  if (s.observability_ok !== true || !breachesKnown) reasons.push("observability_missing");
  if (breachesKnown && s.slo_breaches > 0) reasons.push("slo_breached");
  return { frozen: reasons.length > 0, reasons };
}
