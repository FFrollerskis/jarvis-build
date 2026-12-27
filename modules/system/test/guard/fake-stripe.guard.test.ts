import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/**
 * Stripe-fakens kontrakt (WP-MC7b, WP-SYS6): kun betalings- og refusjonsveien StripeTransport i modules/finance/src/stripe-transport.ts sender og leser. Samme
 * idempotensnøkkel gir samme svar (aldri en ny refusjon eller betaling), en annen kropp på samme nøkkel avvises, og alt annet er uhåndtert (404 + uventet utgående trafikk).
 */
let world: FakeWorld;
let vendors: WorldVendors;
let egressBefore = 0;

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
beforeEach(() => {
  egressBefore = world.unexpectedEgress().length;
  vendors.stripe.reset();
});

const call = (method: string, path: string, init: { body?: string; key?: string; auth?: boolean } = {}) =>
  fetch(`${world.url}${path}`, {
    method,
    headers: {
      "x-sys-original-host": "api.stripe.com",
      "content-type": "application/x-www-form-urlencoded",
      ...(init.key === undefined ? {} : { "idempotency-key": init.key }),
      ...(init.auth === false ? {} : { authorization: "Bearer composed-at-runtime" })
    },
    ...(init.body === undefined ? {} : { body: init.body })
  });

const BODY = "payment_intent=pi_sys_guard&amount=12500&reason=requested_by_customer";

describe("Stripe-fake: refusjoner", () => {
  it("oppretter én refusjon per idempotensnøkkel, gjentar samme svar og leser den tilbake", async () => {
    const first = await call("POST", "/v1/refunds", { body: BODY, key: "stripe-refund:sys-guard" });
    expect(first.status).toBe(200);
    const refund = (await first.json()) as Record<string, unknown>;
    expect(refund).toEqual({ id: "re_sys_1", object: "refund", amount: 12500, currency: "nok", status: "succeeded", payment_intent: "pi_sys_guard", reason: "requested_by_customer" });
    const again = await call("POST", "/v1/refunds", { body: BODY, key: "stripe-refund:sys-guard" });
    expect(await again.json()).toEqual(refund);
    expect(vendors.stripe.refunds).toHaveLength(1);
    expect(vendors.stripe.posts.map((p) => [p.idempotencyKey, p.body])).toEqual([["stripe-refund:sys-guard", BODY], ["stripe-refund:sys-guard", BODY]]);
    expect((await (await call("GET", "/v1/refunds/re_sys_1")).json()) as unknown).toEqual(refund);
    expect((await call("GET", "/v1/refunds/re_sys_9")).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("avslår annen kropp på samme nøkkel, manglende nøkkel, ugyldig beløp og manglende authorization; failNext gjelder kun neste POST", async () => {
    expect((await call("POST", "/v1/refunds", { body: BODY, key: "k1" })).status).toBe(200);
    expect((await call("POST", "/v1/refunds", { body: `${BODY}1`, key: "k1" })).status).toBe(400);
    expect((await call("POST", "/v1/refunds", { body: BODY })).status).toBe(400);
    expect((await call("POST", "/v1/refunds", { body: "payment_intent=pi_x&amount=0", key: "k2" })).status).toBe(400);
    expect((await call("POST", "/v1/refunds", { body: "amount=1", key: "k3" })).status).toBe(400);
    expect((await call("POST", "/v1/refunds", { body: BODY, key: "k4", auth: false })).status).toBe(401);
    vendors.stripe.failNext(400);
    expect((await call("POST", "/v1/refunds", { body: BODY, key: "k5" })).status).toBe(400);
    expect((await call("POST", "/v1/refunds", { body: BODY, key: "k5" })).status).toBe(200);
    expect(vendors.stripe.refunds.map((r) => r.idempotencyKey)).toEqual(["k1", "k5"]);
  });

  it("PaymentIntent: én per idempotensnøkkel, metadata gjentas, lesingen følger leverandørens endringer og failNext gjelder kun neste POST", async () => {
    const body = "amount=45000&currency=nok&automatic_payment_methods[enabled]=true&metadata[jarvis_payment_intent_id]=fin-pi-sys-guard";
    const first = await call("POST", "/v1/payment_intents", { body, key: "stripe-submit:sys-guard" });
    expect(first.status).toBe(200);
    const intent = (await first.json()) as Record<string, unknown>;
    expect(intent).toEqual({ id: "pi_sys_1", object: "payment_intent", amount: 45000, currency: "nok", status: "requires_payment_method", metadata: { jarvis_payment_intent_id: "fin-pi-sys-guard" } });
    expect(await (await call("POST", "/v1/payment_intents", { body, key: "stripe-submit:sys-guard" })).json()).toEqual(intent);
    expect((await call("POST", "/v1/payment_intents", { body: `${body}1`, key: "stripe-submit:sys-guard" })).status).toBe(400);
    expect((await call("POST", "/v1/payment_intents", { body })).status).toBe(400);
    expect((await call("POST", "/v1/payment_intents", { body: "amount=0&currency=nok", key: "k2" })).status).toBe(400);
    expect((await call("POST", "/v1/payment_intents", { body: "amount=1&currency=NOK", key: "k3" })).status).toBe(400);
    expect((await call("POST", "/v1/payment_intents", { body, key: "k4", auth: false })).status).toBe(401);
    expect(vendors.stripe.intents).toHaveLength(1);
    expect(vendors.stripe.intentPosts.map((p) => p.idempotencyKey)).toEqual(["stripe-submit:sys-guard", "stripe-submit:sys-guard", "stripe-submit:sys-guard", "", "k2", "k3"]);
    vendors.stripe.setIntentState("pi_sys_1", { status: "succeeded", amount: 44000 });
    expect(await (await call("GET", "/v1/payment_intents/pi_sys_1")).json()).toMatchObject({ status: "succeeded", amount: 44000 });
    expect((await call("GET", "/v1/payment_intents/pi_sys_9")).status).toBe(404);
    vendors.stripe.failNext(500);
    expect((await call("POST", "/v1/payment_intents", { body: "amount=1&currency=nok", key: "k5" })).status).toBe(500);
    expect((await call("POST", "/v1/payment_intents", { body: "amount=1&currency=nok", key: "k5" })).status).toBe(200);
    expect(vendors.stripe.intents.map((i) => i.idempotencyKey)).toEqual(["stripe-submit:sys-guard", "k5"]);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("saldoproben (helsesveipet) svarer med en tom saldo og krever authorization; kun GET", async () => {
    const egress = world.unexpectedEgress().length;
    expect(await (await call("GET", "/v1/balance")).json()).toMatchObject({ object: "balance" });
    expect((await call("GET", "/v1/balance", { auth: false })).status).toBe(401);
    expect(world.unexpectedEgress().length).toBe(egress);
    expect((await call("POST", "/v1/balance", { body: "a=1" })).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(egress + 1);
  });

  it("alt annet er uhåndtert og teller som uventet utgående trafikk", async () => {
    expect((await call("GET", "/v1/balance_transactions")).status).toBe(404);
    expect((await call("POST", "/v1/payment_intents/pi_sys_1/confirm", { body: "amount=1", key: "k9" })).status).toBe(404);
    expect((await call("DELETE", "/v1/refunds/re_sys_1")).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(egressBefore + 3);
  });
});
