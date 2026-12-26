import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Stripe REST, KUN refusjonsveien: `POST /v1/refunds` (skjema-kodet kropp, `idempotency-key`) og `GET /v1/refunds/{id}`. Formen er tatt fra StripeTransport
 * i modules/finance/src/stripe-transport.ts (`createRefund`, `getRefund`, `refundFrom`, `encodeStripeForm`), ikke gjettet og ikke fra dokumentasjonen
 * (docs.stripe.com er ikke tilgjengelig herfra). Fakens jobb er å bevise VÅR side av kontrakten (hva transporten sender og leser), aldri å påstå hva Stripe
 * faktisk gjør: en grønn hermetisk kjøring er ikke VERIFIED.
 *
 * Modellert (det koden vår sender/leser):
 * - Hvert kall må ha `authorization` (verdien er maskert av FakeWorld: fakes kan bare kreve at den ER til stede).
 * - `POST /v1/refunds` krever `payment_intent`, `amount` (positivt heltall) og `idempotency-key`. Samme nøkkel med samme kropp gir DET SAMME svaret igjen (ingen ny
 *   refusjon); samme nøkkel med en annen kropp gir 400.
 * - Svaret: `{ id, object: "refund", amount, currency: "nok", status: "succeeded", payment_intent, reason }`.
 * - `failNext(status)`: neste `POST` svarer med den statusen (400 er «ikke utført»: tjenesten setter refusjonen tilbake til `draft`); ingen refusjon opprettes.
 *
 * NOT VERIFIED: statuskoder og feiltekster; at ekte Stripe svarer `succeeded` straks; alt annet.
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): PaymentIntents, saldo, webhooks og alle andre endepunkter.
 */
export const STRIPE_API_HOST = "api.stripe.com";

export interface FakeStripeRefund {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly paymentIntent: string;
  readonly amount: number;
  readonly reason: string | null;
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
  readonly #byKey = new Map<string, { readonly body: string; readonly refund: FakeStripeRefund }>();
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

  reset(): void {
    this.refunds.length = 0;
    this.posts.length = 0;
    this.#byKey.clear();
    this.#failNext = undefined;
  }
}

const json = (status: number, value: unknown): WorldResponse => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const refusal = (status: number, message: string): WorldResponse => json(status, { error: { type: "invalid_request_error", message } });
const view = (r: FakeStripeRefund) => ({ id: r.id, object: "refund", amount: r.amount, currency: "nok", status: "succeeded", payment_intent: r.paymentIntent, reason: r.reason });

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
      const single = /^\/v1\/refunds\/([A-Za-z0-9_]+)$/.exec(request.path);
      const collection = request.path === "/v1/refunds";
      if (!(collection && request.method === "POST") && !(single !== null && request.method === "GET")) return undefined;
      if ((request.headers["authorization"] ?? "") === "") return refusal(401, "sys_fake_stripe_no_authorization");
      if (collection) return createRefund(fake, request);
      const found = fake.find((single as RegExpExecArray)[1] as string);
      return found === undefined ? refusal(404, "sys_fake_stripe_unknown_refund") : json(200, view(found));
    }
  };
  world.addVendor(vendor);
  return fake;
}
