import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Stripe REST, KUN betalings- og refusjonsveien: `POST /v1/payment_intents`, `GET /v1/payment_intents/{id}`, `POST /v1/refunds` (skjema-kodet kropp,
 * `idempotency-key`) og `GET /v1/refunds/{id}`. Formen er tatt fra StripeTransport i modules/finance/src/stripe-transport.ts (`createPaymentIntent`,
 * `getPaymentIntent`, `createRefund`, `getRefund`, `paymentIntentFrom`, `refundFrom`, `encodeStripeForm`), ikke gjettet og ikke fra dokumentasjonen
 * (docs.stripe.com er ikke tilgjengelig herfra). Fakens jobb er å bevise VÅR side av kontrakten (hva transporten sender og leser), aldri å påstå hva Stripe
 * faktisk gjør: en grønn hermetisk kjøring er ikke VERIFIED.
 *
 * Modellert (det koden vår sender/leser):
 * - Hvert kall må ha `authorization` (verdien er maskert av FakeWorld: fakes kan bare kreve at den ER til stede).
 * - `POST /v1/refunds` krever `payment_intent`, `amount` (positivt heltall) og `idempotency-key`. Samme nøkkel med samme kropp gir DET SAMME svaret igjen (ingen ny
 *   refusjon); samme nøkkel med en annen kropp gir 400.
 * - Svaret: `{ id, object: "refund", amount, currency: "nok", status: "succeeded", payment_intent, reason }`.
 * - `POST /v1/payment_intents` krever `amount` (positivt heltall), `currency` (tre små bokstaver) og `idempotency-key`, med samme idempotensregel. Svaret:
 *   `{ id, object: "payment_intent", amount, currency, status: "requires_payment_method", metadata }` (`metadata[...]`-feltene gjentas). `GET` leser den
 *   tilbake; `setIntentState` lar en flyt simulere at leverandøren flytter den (status eller et annet rapportert beløp).
 * - `failNext(status)`: neste `POST` svarer med den statusen (400 er «ikke utført»: tjenesten setter refusjonen tilbake til `draft`); ingen refusjon opprettes.
 * - `GET /v1/balance` gir en tom saldo: connector-helsesveipets probe (SYSXX, `checkStripeBalance`).
 *
 * NOT VERIFIED: statuskoder og feiltekster; at ekte Stripe svarer `succeeded`/`requires_payment_method` straks; alt annet.
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): andre PaymentIntent-handlinger (confirm/cancel/capture), webhooks
 * (flytene signerer selv) og alle andre endepunkter.
 */
export const STRIPE_API_HOST = "api.stripe.com";

export interface FakeStripeRefund {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly paymentIntent: string;
  readonly amount: number;
  readonly reason: string | null;
}

export interface FakeStripeIntent {
  readonly id: string;
  readonly idempotencyKey: string;
  amount: number;
  readonly currency: string;
  status: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface FakeStripePost {
  readonly seq: number;
  readonly idempotencyKey: string;
  readonly body: string;
}

export class StripeFake {
  /** Opprettede refusjoner, i rekkefølge (én per idempotensnøkkel). */
  readonly refunds: FakeStripeRefund[] = [];
  /** Alle mottatte `POST /v1/refunds`, også gjentakelser og avslåtte. */
  readonly posts: FakeStripePost[] = [];
  /** Opprettede PaymentIntents, i rekkefølge (én per idempotensnøkkel). */
  readonly intents: FakeStripeIntent[] = [];
  /** Alle mottatte `POST /v1/payment_intents`, også gjentakelser og avslåtte. */
  readonly intentPosts: FakeStripePost[] = [];
  readonly #byKey = new Map<string, { readonly body: string; readonly refund: FakeStripeRefund }>();
  readonly #intentByKey = new Map<string, { readonly body: string; readonly intent: FakeStripeIntent }>();
  #failNext: number | undefined;

  failNext(status: number): void {
    this.#failNext = status;
  }

  takeFailure(): number | undefined {
    const status = this.#failNext;
    this.#failNext = undefined;
    return status;
  }

  lookup(idempotencyKey: string): { readonly body: string; readonly refund: FakeStripeRefund } | undefined {
    return this.#byKey.get(idempotencyKey);
  }

  create(input: Omit<FakeStripeRefund, "id">, body: string): FakeStripeRefund {
    const refund: FakeStripeRefund = { id: `re_sys_${this.refunds.length + 1}`, ...input };
    this.refunds.push(refund);
    this.#byKey.set(input.idempotencyKey, { body, refund });
    return refund;
  }

  find(id: string): FakeStripeRefund | undefined {
    return this.refunds.find((r) => r.id === id);
  }

  lookupIntent(idempotencyKey: string): { readonly body: string; readonly intent: FakeStripeIntent } | undefined {
    return this.#intentByKey.get(idempotencyKey);
  }

  createIntent(input: Omit<FakeStripeIntent, "id" | "status">, body: string): FakeStripeIntent {
    const intent: FakeStripeIntent = { id: `pi_sys_${this.intents.length + 1}`, status: "requires_payment_method", ...input };
    this.intents.push(intent);
    this.#intentByKey.set(input.idempotencyKey, { body, intent });
    return intent;
  }

  findIntent(id: string): FakeStripeIntent | undefined {
    return this.intents.find((i) => i.id === id);
  }

  /** Leverandøren flytter en intent (status og/eller rapportert beløp); lesingen (`GET`) viser det nye. Ukjent id er en feil i flyten. */
  setIntentState(id: string, change: { readonly status?: string; readonly amount?: number }): void {
    const intent = this.findIntent(id);
    if (intent === undefined) throw new Error(`sys_fake_stripe_unknown_intent:${id}`);
    if (change.status !== undefined) intent.status = change.status;
    if (change.amount !== undefined) intent.amount = change.amount;
  }

  reset(): void {
    this.refunds.length = 0;
    this.posts.length = 0;
    this.intents.length = 0;
    this.intentPosts.length = 0;
    this.#byKey.clear();
    this.#intentByKey.clear();
    this.#failNext = undefined;
  }
}

const json = (status: number, value: unknown): WorldResponse => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const refusal = (status: number, message: string): WorldResponse => json(status, { error: { type: "invalid_request_error", message } });
const view = (r: FakeStripeRefund) => ({ id: r.id, object: "refund", amount: r.amount, currency: "nok", status: "succeeded", payment_intent: r.paymentIntent, reason: r.reason });
const intentView = (i: FakeStripeIntent) => ({ id: i.id, object: "payment_intent", amount: i.amount, currency: i.currency, status: i.status, metadata: i.metadata });

function createIntent(fake: StripeFake, request: WorldRequest): WorldResponse {
  const key = request.headers["idempotency-key"] ?? "";
  fake.intentPosts.push({ seq: request.seq, idempotencyKey: key, body: request.bodyText });
  const failure = fake.takeFailure();
  if (failure !== undefined) return refusal(failure, "sys_fake_stripe_failure");
  if (key === "") return refusal(400, "sys_fake_stripe_missing_idempotency_key");
  const prior = fake.lookupIntent(key);
  if (prior !== undefined) return prior.body === request.bodyText ? json(200, intentView(prior.intent)) : refusal(400, "sys_fake_stripe_key_reused");
  const form = new URLSearchParams(request.bodyText);
  const amount = Number(form.get("amount"));
  const currency = form.get("currency") ?? "";
  if (!Number.isSafeInteger(amount) || amount <= 0 || !/^[a-z]{3}$/.test(currency)) return refusal(400, "sys_fake_stripe_bad_payment_intent");
  const metadata: Record<string, string> = {};
  for (const [field, value] of form) {
    const named = /^metadata\[([^\]]+)\]$/.exec(field);
    if (named !== null) metadata[named[1] as string] = value;
  }
  return json(200, intentView(fake.createIntent({ idempotencyKey: key, amount, currency, metadata }, request.bodyText)));
}

function createRefund(fake: StripeFake, request: WorldRequest): WorldResponse {
  const key = request.headers["idempotency-key"] ?? "";
  fake.posts.push({ seq: request.seq, idempotencyKey: key, body: request.bodyText });
  const failure = fake.takeFailure();
  if (failure !== undefined) return refusal(failure, "sys_fake_stripe_failure");
  if (key === "") return refusal(400, "sys_fake_stripe_missing_idempotency_key");
  const prior = fake.lookup(key);
  if (prior !== undefined) return prior.body === request.bodyText ? json(200, view(prior.refund)) : refusal(400, "sys_fake_stripe_key_reused");
  const form = new URLSearchParams(request.bodyText);
  const paymentIntent = form.get("payment_intent") ?? "";
  const amount = Number(form.get("amount"));
  if (paymentIntent === "" || !Number.isSafeInteger(amount) || amount <= 0) return refusal(400, "sys_fake_stripe_bad_refund");
  return json(200, view(fake.create({ idempotencyKey: key, paymentIntent, amount, reason: form.get("reason") }, request.bodyText)));
}

export function registerStripe(world: FakeWorld): StripeFake {
  const fake = new StripeFake();
  const vendor: Vendor = {
    id: "stripe",
    hosts: [STRIPE_API_HOST],
    pathPrefixes: [],
    handle(request) {
      if (request.path === "/v1/balance" && request.method === "GET") {
        if ((request.headers["authorization"] ?? "") === "") return refusal(401, "sys_fake_stripe_no_authorization");
        return json(200, { object: "balance", available: [{ amount: 0, currency: "nok" }], pending: [{ amount: 0, currency: "nok" }] });
      }
      const single = /^\/v1\/(refunds|payment_intents)\/([A-Za-z0-9_]+)$/.exec(request.path);
      const collection = /^\/v1\/(refunds|payment_intents)$/.exec(request.path);
      if (!(collection !== null && request.method === "POST") && !(single !== null && request.method === "GET")) return undefined;
      if ((request.headers["authorization"] ?? "") === "") return refusal(401, "sys_fake_stripe_no_authorization");
      if (collection !== null) return collection[1] === "refunds" ? createRefund(fake, request) : createIntent(fake, request);
      const [, kind, id] = single as RegExpExecArray;
      if (kind === "payment_intents") {
        const intent = fake.findIntent(id as string);
        return intent === undefined ? refusal(404, "sys_fake_stripe_unknown_payment_intent") : json(200, intentView(intent));
      }
      const found = fake.find(id as string);
      return found === undefined ? refusal(404, "sys_fake_stripe_unknown_refund") : json(200, view(found));
    }
  };
  world.addVendor(vendor);
  return fake;
}
