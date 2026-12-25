/**
 * WP-SECFIX8 (H2, LOW-2 og INFO-5): ÉN felles tre-tilstands parser (`on` | `off` | `invalid`) for boolske vernebrytere. En skrivefeil (`True` i en `true`-bryter, `On` i en `on`-bryter) skal stoppe oppstarten,
 * aldri slå kontrollen stille av. Hver bryter beholder NØYAKTIG de gyldige stavemåtene den har hatt (se spesifikasjonen der bryteren eies); tom og usatt gir bryterens egen standard, og blanke eller store bokstaver er
 * IKKE gyldige. Ren tolkning uten sideeffekt og logging, og feilen bærer aldri den mottatte verdien (den kan være hva som helst, også en hemmelighet).
 */
export type GuardSwitchState = "on" | "off" | "invalid";

export interface GuardSwitchSpec {
  /** Miljøvariabelen. */
  readonly name: string;
  /** Nøyaktige stavemåter som slår PÅ. */
  readonly on: readonly string[];
  /** Nøyaktige stavemåter som slår AV (tom og usatt trenger ikke å stå her). */
  readonly off: readonly string[];
  /** Det usatt eller tom verdi betyr. */
  readonly fallback: "on" | "off";
}

export function guardSwitchState(env: Readonly<Record<string, string | undefined>>, spec: GuardSwitchSpec): GuardSwitchState {
  const raw = env[spec.name];
  if (raw === undefined || raw === "") return spec.fallback;
  if (spec.on.includes(raw)) return "on";
  if (spec.off.includes(raw)) return "off";
  return "invalid";
}

function describeSwitch(spec: GuardSwitchSpec): string {
  return `${spec.name} har en ugyldig verdi (gyldig: ${[...spec.on, ...spec.off].join(", ")}, tom eller usatt)`;
}

/** Kastes ved oppstart. Meldingen har variabelnavn og gyldige verdier, aldri den mottatte verdien. */
export class GuardSwitchInvalidError extends Error {
  readonly code = "guard_switch_invalid";
  constructor(readonly switches: readonly GuardSwitchSpec[]) {
    super(`guard_switch_invalid: ${switches.map(describeSwitch).join("; ")} (verdien er ikke gjengitt)`);
    this.name = "GuardSwitchInvalidError";
  }
}

/** Kaster med ALLE ugyldige brytere samlet (eieren skal ikke måtte rette dem én oppstart av gangen). */
export function assertGuardSwitches(env: Readonly<Record<string, string | undefined>>, specs: readonly GuardSwitchSpec[]): void {
  const invalid = specs.filter((spec) => guardSwitchState(env, spec) === "invalid");
  if (invalid.length > 0) throw new GuardSwitchInvalidError(invalid);
}
