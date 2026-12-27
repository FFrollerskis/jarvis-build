import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * FI-02: de fire betalings-webhookene gjennom en ekte api-prosess. Testen er leverandøren: den signerer selv (Stripe `t=,v1=`, Vipps forespørselssignering,
 * Neonomics `x-api-key`, Wallester Basic), siden inngående kall ikke har noen leverandør-fake. Beviset er radene: betalingstilstanden etter statusmappingen,
 * autorisasjonsraden for kortet og webhook-journalen. NOT VERIFIED: at de ekte leverandørene signerer og navngir feltene slik (kontrakten er vår side).
 */
const flow = defineFlow("FI-02");

type Provider = "stripe" | "vipps" | "neonomics" | "wallester";
const PATHS: Readonly<Record<Provider, string>> = {
  stripe: "/webhooks/stripe", vipps: "/webhooks/vipps", neonomics: "/webhooks/neonomics", wallester: "/webhooks/wallester"
};
const EVENT_TABLES: Readonly<Record<Provider, string>> = {
  stripe: "stripe_webhook_events", vipps: "vipps_webhook_events", neonomics: "neonomics_webhook_events", wallester: "wallester_webhook_events"
};
const PROVIDERS = Object.keys(PATHS) as Provider[];

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

describe(`${flow.id} betalings-webhooks: signatur, statusmapping og tilstand for Stripe, Vipps, Neonomics og Wallester`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  const secrets = {} as { stripe: string; vipps: string; neonomics: string; wallesterUser: string; wallesterPassword: string };

  const seedIntent = async (provider: "stripe" | "vipps" | "neonomics", ref: string, tenant: TenantSeed = owner, amountOre = 10_000): Promise<string> => {
    const id = `fin-pi-sys-fi02-${ref}`;
    await system.db.adminPool.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, state, purpose, amount_ore, currency, vendor_name, account_code, provider, provider_ref, owner_person_id, submitted_at)
       VALUES ($1, $2, $3, 'provider_acknowledged', 'sys-fi02', $4, 'NOK', 'Syntetisk mottaker', '6540', $5, $6, $7, now())`,
      [id, tenant.tenantId, `idem-${id}`, amountOre, provider, ref, tenant.personId]
    );
    return id;
  };
  const seedCard = async (providerCardId: string, tenant: TenantSeed = owner): Promise<string> => {
    const cardId = `card-sys-fi02-${providerCardId}`;
    await system.db.adminPool.query(
      `INSERT INTO provider_cards (card_id, tenant_id, provider_card_id, idempotency_key, name, purpose, card_type, state) VALUES ($1, $2, $3, $4, 'Syntetisk kort', 'sys-fi02', 'virtual', 'active')`,
      [cardId, tenant.tenantId, providerCardId, `idem-${cardId}`]
    );
    return cardId;
  };
  const intent = async (id: string, tenant: TenantSeed = owner): Promise<Row> => (await system.rows.of("payment_intents", tenant.tenantId, { column: "payment_intent_id", value: id }))[0] as Row;
  const state = async (id: string): Promise<[unknown, unknown]> => {
    const row = await intent(id);
    return [row["state"], row["provider_status"]];
  };
  const authorization = async (cardId: string): Promise<Array<[unknown, unknown, unknown]>> =>
    (await system.rows.of("card_authorizations", owner.tenantId, { column: "card_id", value: cardId })).map((r) => [r["provider_authorization_id"], r["status"], String(r["amount_ore"])]);
  const eventRows = async (tenant: TenantSeed = owner): Promise<Record<Provider, number>> => {
    const counts = {} as Record<Provider, number>;
    for (const provider of PROVIDERS) counts[provider] = await system.rows.count(EVENT_TABLES[provider], tenant.tenantId);
    return counts;
  };

  const send = async (provider: Provider, body: string, headers: Record<string, string>): Promise<Answer> => {
    const res = await fetch(`${api.baseUrl}${PATHS[provider]}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const stripeHeaders = (body: string, secret = secrets.stripe, at = Math.floor(Date.now() / 1000)): Record<string, string> => ({
    "stripe-signature": `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${body}`).digest("hex")}`
  });
  const vippsHeaders = (body: string, secret = secrets.vipps): Record<string, string> => {
    const date = new Date().toUTCString();
    const hash = createHash("sha256").update(body).digest("base64");
    const signature = createHmac("sha256", secret).update(`POST\n${PATHS.vipps}\n${date};${new URL(api.baseUrl).host};${hash}`).digest("base64");
    return { "x-ms-date": date, "x-ms-content-sha256": hash, authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${signature}` };
  };
  const neonomicsHeaders = (key = secrets.neonomics): Record<string, string> => ({ "x-api-key": key });
  const wallesterHeaders = (password = secrets.wallesterPassword): Record<string, string> => ({
    authorization: `Basic ${Buffer.from(`${secrets.wallesterUser}:${password}`).toString("base64")}`
  });

  let stripeSeq = 0;
  const stripeEvent = (type: string, ref: string, status: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      id: `evt_sys_fi02_${(stripeSeq += 1)}`, type, api_version: "2024-06-20", created: Math.floor(Date.now() / 1000),
      data: { object: { id: ref, object: "payment_intent", amount: 10_000, currency: "nok", status, ...extra } }
    });
  const vippsEvent = (reference: string, name: string): string =>
    JSON.stringify({ reference, name, amount: { value: 10_000, currency: "NOK" }, timestamp: new Date().toISOString(), msn: "000000", success: true });
  const neonomicsEvent = (paymentId: string, status: string): string => JSON.stringify({ paymentId, status });
  const wallesterEvent = (type: string, id: string, cardId: string, status: string): string =>
    JSON.stringify({ event: "notification", type, event_id: `evt-sys-fi02-${id}-${status}`, data: { id, card_id: cardId, status, amount: 2_500, currency: "EUR", merchant_name: "Syntetisk butikk" } });

  const stripeSend = (body: string): Promise<Answer> => send("stripe", body, stripeHeaders(body));
  const vippsSend = (body: string): Promise<Answer> => send("vipps", body, vippsHeaders(body));
  const neonomicsSend = (body: string): Promise<Answer> => send("neonomics", body, neonomicsHeaders());
  const wallesterSend = (body: string): Promise<Answer> => send("wallester", body, wallesterHeaders());
  const processed = (answer: Answer, status = "processed"): void => {
    expect([answer.status, answer.body["status"]], JSON.stringify(answer.body)).toEqual([200, status]);
  };

  beforeAll(async () => {
    system = await System.create({ label: "fi02" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    secrets.stripe = `sys-whsig-${randomBytes(16).toString("hex")}`;
    secrets.vipps = `sys-vipps-${randomBytes(16).toString("hex")}`;
    secrets.neonomics = `sys-neo-${randomBytes(16).toString("hex")}`;
    secrets.wallesterUser = "sys-wallester";
    secrets.wallesterPassword = `sys-wl-${randomBytes(16).toString("hex")}`;
    for (const [name, value] of [["stripe_webhook_secret", secrets.stripe], ["vipps_webhook_secret", secrets.vipps], ["neonomics_webhook_key", secrets.neonomics], ["wallester_webhook_password", secrets.wallesterPassword]] as const) {
      system.scanner.addCanary(name, value);
    }
    system.scanner.addCanary("wallester_basic_header", Buffer.from(`${secrets.wallesterUser}:${secrets.wallesterPassword}`).toString("base64"));
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_STRIPE_WEBHOOK_SECRET: secrets.stripe,
        JARVIS_STRIPE_TENANT_ID: owner.tenantId,
        JARVIS_VIPPS_WEBHOOK_SECRET: secrets.vipps,
        JARVIS_VIPPS_TENANT_ID: owner.tenantId,
        JARVIS_NEONOMICS_WEBHOOK_API_KEY: secrets.neonomics,
        JARVIS_NEONOMICS_TENANT_ID: owner.tenantId,
        JARVIS_WALLESTER_WEBHOOK_BASIC_USER: secrets.wallesterUser,
        JARVIS_WALLESTER_WEBHOOK_BASIC_PASSWORD: secrets.wallesterPassword,
        JARVIS_WALLESTER_TENANT_ID: owner.tenantId
      }
    });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("Stripe: `processing` endrer bare leverandørstatus, `succeeded` gir oppgjort, `payment_failed` gir feilet med årsak, og samme hendelse igjen er duplikat", async () => {
    const ok = await seedIntent("stripe", "pi_sys_fi02_ok");
    const bad = await seedIntent("stripe", "pi_sys_fi02_bad");
    const processing = stripeEvent("payment_intent.processing", "pi_sys_fi02_ok", "processing");
    processed(await stripeSend(processing));
    expect(await state(ok)).toEqual(["provider_acknowledged", "processing"]);
    const succeeded = stripeEvent("payment_intent.succeeded", "pi_sys_fi02_ok", "succeeded");
    processed(await stripeSend(succeeded));
    expect(await state(ok)).toEqual(["settled", "succeeded"]);
    processed(await stripeSend(succeeded), "duplicate");

    processed(await stripeSend(stripeEvent("payment_intent.payment_failed", "pi_sys_fi02_bad", "requires_payment_method", { last_payment_error: { message: "sys-kortet ble avvist" } })));
    expect(await intent(bad)).toMatchObject({ state: "failed", failure_reason: "sys-kortet ble avvist" });
    expect(await state(ok), "en annen betaling røres ikke").toEqual(["settled", "succeeded"]);
  });

  flow.step("Vipps: `AUTHORIZED` holder betalingen anerkjent, `TERMINATED` og `ABORTED` gir kansellert", async () => {
    const authorized = await seedIntent("vipps", "vipps-sys-fi02-authorized");
    const terminated = await seedIntent("vipps", "vipps-sys-fi02-terminated");
    const aborted = await seedIntent("vipps", "vipps-sys-fi02-aborted");
    processed(await vippsSend(vippsEvent("vipps-sys-fi02-authorized", "AUTHORIZED")));
    expect(await state(authorized)).toEqual(["provider_acknowledged", "AUTHORIZED"]);
    processed(await vippsSend(vippsEvent("vipps-sys-fi02-terminated", "TERMINATED")));
    processed(await vippsSend(vippsEvent("vipps-sys-fi02-aborted", "ABORTED")));
    expect(await state(terminated)).toEqual(["cancelled", "TERMINATED"]);
    expect(await state(aborted)).toEqual(["cancelled", "ABORTED"]);
  });

  flow.step("Neonomics: `ACSC` gir oppgjort, `RJCT` gir feilet, en uavklart status endrer ikke tilstanden og samme status igjen er duplikat", async () => {
    const settled = await seedIntent("neonomics", "neo-sys-fi02-settled");
    const rejected = await seedIntent("neonomics", "neo-sys-fi02-rejected");
    const pending = await seedIntent("neonomics", "neo-sys-fi02-pending");
    const acsc = neonomicsEvent("neo-sys-fi02-settled", "ACSC");
    processed(await neonomicsSend(acsc));
    processed(await neonomicsSend(acsc), "duplicate");
    processed(await neonomicsSend(neonomicsEvent("neo-sys-fi02-rejected", "RJCT")));
    processed(await neonomicsSend(neonomicsEvent("neo-sys-fi02-pending", "ACTC")));
    expect(await state(settled)).toEqual(["settled", "ACSC"]);
    expect(await state(rejected)).toEqual(["failed", "RJCT"]);
    expect(await state(pending)).toEqual(["provider_acknowledged", "ACTC"]);
  });

  flow.step("Wallester: en kortautorisasjon gir en rad, en frigivelse flytter den til reversert, og en ukjent status blir aldri til godkjent", async () => {
    const cardId = await seedCard("wl-card-sys-fi02");
    processed(await wallesterSend(wallesterEvent("authorization", "auth-sys-fi02-a", "wl-card-sys-fi02", "approved")));
    expect(await authorization(cardId)).toEqual([["auth-sys-fi02-a", "approved", "2500"]]);
    processed(await wallesterSend(wallesterEvent("authorization_release", "auth-sys-fi02-a", "wl-card-sys-fi02", "reversed")));
    processed(await wallesterSend(wallesterEvent("authorization", "auth-sys-fi02-b", "wl-card-sys-fi02", "mystisk")));
    expect((await authorization(cardId)).sort()).toEqual([["auth-sys-fi02-a", "reversed", "2500"], ["auth-sys-fi02-b", "unknown", "2500"]]);
  });

  flow.negative("feil signatur, nøkkel eller passord, endret kropp og foreldet tidsstempel avvises: ingen hendelsesrad og ingen tilstandsendring", async () => {
    const stripe = await seedIntent("stripe", "pi_sys_fi02_neg");
    const vipps = await seedIntent("vipps", "vipps-sys-fi02-neg");
    const neonomics = await seedIntent("neonomics", "neo-sys-fi02-neg");
    const cardId = await seedCard("wl-card-sys-fi02-neg");
    const before = await Promise.all([stripe, vipps, neonomics].map((id) => intent(id)));
    const eventsBefore = await eventRows();
    const stripeBody = stripeEvent("payment_intent.succeeded", "pi_sys_fi02_neg", "succeeded");
    const vippsBody = vippsEvent("vipps-sys-fi02-neg", "TERMINATED");
    const neonomicsBody = neonomicsEvent("neo-sys-fi02-neg", "ACSC");
    const wallesterBody = wallesterEvent("authorization", "auth-sys-fi02-neg", "wl-card-sys-fi02-neg", "approved");
    // Feil verdi med SAMME lengde som den riktige, så en kontroll som bare sammenligner lengden også feller testen.
    const sameLengthWrong = (value: string): string => `${value.slice(0, -1)}${value.endsWith("x") ? "y" : "x"}`;
    const wrong = sameLengthWrong(secrets.stripe);
    const attempts: Array<readonly [string, Provider, string, Record<string, string>, number, string]> = [
      ["stripe uten signatur", "stripe", stripeBody, {}, 400, "invalid_signature"],
      ["stripe med feil hemmelighet", "stripe", stripeBody, stripeHeaders(stripeBody, wrong), 400, "invalid_signature"],
      ["stripe med endret kropp", "stripe", stripeBody.replace("10000", "99999"), stripeHeaders(stripeBody), 400, "invalid_signature"],
      ["stripe med foreldet tidsstempel", "stripe", stripeBody, stripeHeaders(stripeBody, secrets.stripe, Math.floor(Date.now() / 1000) - 3_600), 400, "invalid_signature"],
      ["vipps med feil hemmelighet", "vipps", vippsBody, vippsHeaders(vippsBody, wrong), 401, "invalid_signature"],
      ["vipps med endret kropp", "vipps", vippsBody.replace("TERMINATED", "AUTHORIZED"), vippsHeaders(vippsBody), 401, "invalid_signature"],
      ["neonomics uten nøkkel", "neonomics", neonomicsBody, {}, 401, "invalid_api_key"],
      ["neonomics med feil nøkkel", "neonomics", neonomicsBody, neonomicsHeaders(sameLengthWrong(secrets.neonomics)), 401, "invalid_api_key"],
      ["wallester uten autentisering", "wallester", wallesterBody, {}, 401, "invalid_basic_auth"],
      ["wallester med feil passord", "wallester", wallesterBody, wallesterHeaders(sameLengthWrong(secrets.wallesterPassword)), 401, "invalid_basic_auth"]
    ];
    for (const [label, provider, body, headers, status, error] of attempts) {
      const answer = await send(provider, body, headers);
      expect([answer.status, answer.body["error"], answer.body["received"]], label).toEqual([status, error, undefined]);
    }
    expect(await eventRows()).toEqual(eventsBefore);
    expect(await Promise.all([stripe, vipps, neonomics].map((id) => intent(id)))).toEqual(before);
    expect(await authorization(cardId)).toEqual([]);
    for (const provider of PROVIDERS) {
      await until(`fi02_refusal_${provider}`, async () => (await system.startupFailures()).some((line) => line.includes('"finance_webhook_refused"') && line.includes(`"provider":"${provider}"`)), 10_000);
      system.allowStderr({ msg: "finance_webhook_refused", match: { provider, reason: "credential_rejected" }, reason: "de ti forsøkene over mangler eller har feil signatur, nøkkel eller passord" });
    }
    // Samme kropper med riktig signatur virker: avslagene skyldtes autentiseringen, ikke innholdet.
    processed(await stripeSend(stripeBody));
    processed(await wallesterSend(wallesterBody));
    expect(await state(stripe)).toEqual(["settled", "succeeded"]);
    expect((await authorization(cardId)).map((r) => r[1])).toEqual(["approved"]);
  });

  flow.tenantProbe("en korrekt signert hendelse for den konfigurerte tenanten rører aldri tenant b sine betalinger eller kort, og b ser ingen webhook-rader", async () => {
    const bStripe = await seedIntent("stripe", "pi_sys_fi02_b", tenantB);
    const bVipps = await seedIntent("vipps", "vipps-sys-fi02-b", tenantB);
    const bNeonomics = await seedIntent("neonomics", "neo-sys-fi02-b", tenantB);
    const bCard = await seedCard("wl-card-sys-fi02-b", tenantB);
    const before = await Promise.all([bStripe, bVipps, bNeonomics].map((id) => intent(id, tenantB)));
    processed(await stripeSend(stripeEvent("payment_intent.succeeded", "pi_sys_fi02_b", "succeeded")), "unsupported");
    processed(await vippsSend(vippsEvent("vipps-sys-fi02-b", "TERMINATED")), "unsupported");
    processed(await neonomicsSend(neonomicsEvent("neo-sys-fi02-b", "ACSC")), "unsupported");
    processed(await wallesterSend(wallesterEvent("authorization", "auth-sys-fi02-tb", "wl-card-sys-fi02-b", "approved")), "unsupported");
    expect(await Promise.all([bStripe, bVipps, bNeonomics].map((id) => intent(id, tenantB)))).toEqual(before);
    expect(await system.rows.of("card_authorizations", tenantB.tenantId, { column: "card_id", value: bCard })).toEqual([]);
    expect(await eventRows(tenantB)).toEqual({ stripe: 0, vipps: 0, neonomics: 0, wallester: 0 });

    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["payment_intents", "provider_cards", "card_authorizations", ...Object.values(EVENT_TABLES)]) expect(report.populated, table).toContain(table);
    expect(system.world.requests("stripe"), "innkommende webhooks gir ingen utgående kall").toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
