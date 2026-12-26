import { FINANCE_ORG_COLLECTION_PROVIDERS } from "@jarvis/contracts";
import { PolicyDeniedError } from "@jarvis/tool-gateway";
import type { PaymentIntent, PaymentIntentState, PaymentProvider } from "./types.ts";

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
 * `submitted -> cancelled` (WP-FINFIX1): kun den lokale lukkingen av en innkreving uten leverandørsvar etter nytt-forsøk-vinduet (`localCancelBasis`); ingen annen kaller avbryter en reservert rad.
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
  submitted: ["provider_acknowledged", "failed", "cancelled"],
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

/** Hvorfor en lokal avbrytelse tillates; styrer hva hendelsen sier. Ingen av dem gjør noe hos leverandøren. */
export type LocalCancelBasis = "never_sent" | "provider_closed" | "collection_outcome_unknown" | "fiken_posting";

export const LOCAL_CANCEL_SUMMARIES: Readonly<Record<LocalCancelBasis, string>> = {
  never_sent: "Kansellert (aldri innsendt)",
  provider_closed: "Kansellert lokalt (leverandøren har meldt betalingen avsluttet)",
  collection_outcome_unknown: "Lukket lokalt: utfallet hos leverandøren er UKJENT og må kontrolleres der",
  fiken_posting: "Kansellert lokalt: bilaget i Fiken består og må håndteres i Fiken"
};

/**
 * Når en ikke-avsluttet intensjon kan avbrytes LOKALT (`null` = avslå, feil lukket). Et utkast som aldri er forsøkt sendt, og en bekreftet betaling leverandøren selv har meldt avsluttet: ingen penger kan flyttes. To bevisste unntak:
 * en innkreving (penger INN, telles aldri) med ukjent utfall og uten referanse, ETTER nytt-forsøk-vinduet (den kan da verken sendes på nytt eller avstemmes) - både som utkast og som reservert uten svar - og en bekreftet Fiken-postering
 * (Fiken melder ingen sluttstatus; raden teller fortsatt i budsjettet). Motstridende leverandørmelding (`WEBHOOK_STATE_CONFLICT`/`PROVIDER_STATE_CONFLICT`) avslås alltid.
 */
export function localCancelBasis(
  intent: Pick<PaymentIntent, "state" | "provider" | "provider_ref" | "provider_status" | "first_submit_attempt_at" | "anomaly_flags">,
  retryWindowExpired: boolean
): LocalCancelBasis | null {
  const flags: readonly string[] = intent.anomaly_flags ?? [];
  if (flags.includes("WEBHOOK_STATE_CONFLICT") || flags.includes("PROVIDER_STATE_CONFLICT")) return null;
  const unansweredCollection = retryWindowExpired && intent.provider_ref === null && (FINANCE_ORG_COLLECTION_PROVIDERS as readonly string[]).includes(intent.provider);
  if (intent.state === "draft") {
    if (intent.provider_ref !== null) return null;
    if (intent.first_submit_attempt_at === null && !flags.includes("SUBMIT_OUTCOME_UNKNOWN")) return "never_sent";
    return unansweredCollection ? "collection_outcome_unknown" : null;
  }
  if (intent.state === "submitted") return unansweredCollection ? "collection_outcome_unknown" : null;
  if (intent.state !== "provider_acknowledged" || intent.provider_ref === null) return null;
  if (PROVIDER_TERMINAL_NO_MONEY_STATUSES.includes(intent.provider_status ?? "")) return "provider_closed";
  return intent.provider === "fiken" ? "fiken_posting" : null;
}

/** Den lokale avbrytelsen stopper ingenting hos en leverandør. Meldingene er holdt under gatewayens 80 tegn. */
export class PaymentCancelNeedsProviderError extends PolicyDeniedError {
  constructor(readonly paymentIntentId: string, provider?: PaymentProvider) {
    super(provider === "fiken"
      ? "kan_ikke_avbryte: Utfallet i Fiken er ukjent. Kontroller bilaget i Fiken først."
      : "kan_ikke_avbryte: Penger kan fortsatt flyttes. Avbryt hos leverandør/bank først.");
    this.name = "PaymentCancelNeedsProviderError";
  }
}
