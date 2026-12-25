import { PolicyDeniedError } from "@jarvis/tool-gateway";
import type { PaymentIntent, PaymentIntentState } from "./types.ts";

/**
 * Deterministisk Payment Intent-lifecycle. INGEN LLM avgjør om en
 * overgang er gyldig (samme prinsipp som `agreements`/`growth` sin
 * state-machine.ts) - rent oppslag i et statisk kart. Ugyldige overganger
 * feiler trygt (kaster den typede feilen under), aldri en stille
 * ignorering eller en tvunget overgang.
 *
 * `settled`/`failed`/`cancelled` er terminale - INGEN vei videre (i
 * motsetning til kampanje/kontrakt-lifecyclene finnes det INGEN
 * administrativ "korriger tilbake til draft" for en pengehandling som
 * faktisk har rørt en ekstern leverandør - en feilaktig postering
 * korrigeres ved en NY, separat intent, aldri ved å gjenåpne den gamle).
 *
 * `provider_acknowledged -> cancelled` lagt til for D-109 (UA-6 Slice 3,
 * Stripe): Stripe sin egen `canceled`-status representerer en BEVISST
 * avbrutt intensjon (ikke et mislykket forsøk) og kan inntreffe ETTER at
 * Stripe allerede har anerkjent intensjonen - noe Fiken sin synkrone
 * postering aldri produserer (Fiken-flyten trigger derfor ALDRI denne
 * grenen, byte-for-byte uendret oppførsel for `provider='fiken'`, bevist i
 * regresjonstest).
 */
export const PAYMENT_INTENT_TRANSITIONS: Readonly<Record<PaymentIntentState, readonly PaymentIntentState[]>> = {
  draft: ["submitted", "cancelled"],
  submitted: ["provider_acknowledged", "failed"],
  provider_acknowledged: ["settled", "failed", "cancelled"],
  settled: [],
  failed: [],
  cancelled: []
} as const;

export class InvalidPaymentIntentTransitionError extends Error {
  constructor(
    public readonly from: PaymentIntentState,
    public readonly to: PaymentIntentState
  ) {
    super(`invalid_payment_intent_transition:${from}->${to}`);
    this.name = "InvalidPaymentIntentTransitionError";
  }
}

export function canTransitionPaymentIntent(from: PaymentIntentState, to: PaymentIntentState): boolean {
  if (from === to) return true;
  return PAYMENT_INTENT_TRANSITIONS[from].includes(to);
}

export function assertValidPaymentIntentTransition(from: PaymentIntentState, to: PaymentIntentState): void {
  if (!canTransitionPaymentIntent(from, to)) {
    throw new InvalidPaymentIntentTransitionError(from, to);
  }
}

export function isTerminalPaymentIntentState(state: PaymentIntentState): boolean {
  return state === "settled" || state === "failed" || state === "cancelled";
}

/** Leverandørens egne SLUTTstatuser der ingen penger (lenger) kan flyttes: Stripe `canceled`, Vipps `CANCELLED`/`TERMINATED`/`EXPIRED`/`ABORTED`, Neonomics `CANC`/`RJCT`. Alt annet, også ingen status, regnes som åpent. */
export const PROVIDER_TERMINAL_NO_MONEY_STATUSES: readonly string[] = ["canceled", "CANC", "RJCT", "CANCELLED", "TERMINATED", "EXPIRED", "ABORTED"];

/**
 * Kan penger fortsatt flyttes for en betaling som ikke er avsluttet? `false` KUN for et utkast som aldri er forsøkt sendt, og for en bekreftet betaling leverandøren selv har meldt avsluttet. En sendt eller reservert innsending,
 * et utkast med ukjent utfall, og en motstridende leverandørmelding (`WEBHOOK_STATE_CONFLICT`/`PROVIDER_STATE_CONFLICT`) er `true` (feil lukket).
 */
export function moneyMayStillMove(intent: Pick<PaymentIntent, "state" | "provider_ref" | "provider_status" | "first_submit_attempt_at" | "anomaly_flags">): boolean {
  const flags: readonly string[] = intent.anomaly_flags ?? [];
  if (flags.includes("WEBHOOK_STATE_CONFLICT") || flags.includes("PROVIDER_STATE_CONFLICT")) return true;
  if (intent.state === "draft") return intent.provider_ref !== null || intent.first_submit_attempt_at !== null || flags.includes("SUBMIT_OUTCOME_UNKNOWN");
  if (intent.state === "provider_acknowledged") return intent.provider_ref === null || !PROVIDER_TERMINAL_NO_MONEY_STATUSES.includes(intent.provider_status ?? "");
  return true;
}

/** Den lokale avbrytelsen stopper ingenting hos en leverandør, så den tillates kun der ingen penger kan flyttes. Meldingen er holdt under gatewayens 80 tegn. */
export class PaymentCancelNeedsProviderError extends PolicyDeniedError {
  constructor(readonly paymentIntentId: string) {
    super("kan_ikke_avbryte: Penger kan fortsatt flyttes. Avbryt hos leverandør/bank først.");
    this.name = "PaymentCancelNeedsProviderError";
  }
}
