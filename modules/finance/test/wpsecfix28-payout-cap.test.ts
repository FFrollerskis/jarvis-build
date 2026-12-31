import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { withMemoryTransaction } from "@jarvis/memory";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type ClassDNotification, type ClassDNotifier } from "@jarvis/tool-gateway";
import {
  BankingService, FinancePayoutCapError, FinanceService, FinanceTransport, FikenCredentialsUnavailableError, NeonomicsCredentialsUnavailableError, StripeCredentialsUnavailableError,
  VippsCredentialsUnavailableError, isPayoutClass, judgePayoutCap, judgePayoutCaps, spentForPayoutCap, StripeFinanceTransport, VippsFinanceTransport,
  type FikenCredentials, type NeonomicsCredentials, type PaymentIntent, type StripeCredentials, type VippsCredentials
} from "../src/index.ts";
import type { InitiateNeonomicsPaymentInput, NeonomicsGateway, NeonomicsPaymentObject } from "../src/neonomics-transport.ts";
import { FikenFake, StripeFake, VippsFake, http, timeoutError } from "./wpf1-fakes.ts";
import { putPayoutCap } from "./payout-cap-fixture.ts";
import { deletePayoutCaps, seedPayoutCap } from "../scripts/lib/money-cleanup.ts";

/**
 * WP-SECFIX28 (D-534 b, JARVIS-141): SAMLET UTBETALINGSGRENSE i betalingskjeden, mot ekte embedded Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS) og ekte FinanceService; kun leverandørgrensen er faket (antall kall telles).
 * Fail closed uten dagsgrense; lik grense er lov, ett øre over nektes; ukjent utfall teller; samtidige utbetalinger kan ikke begge slippe gjennom; innkreving (Stripe/Vipps) veies ikke; uten legitimasjon er atferden uendret.
 * Alt er syntetisk. Sesjonens tidssone er bevisst IKKE UTC, så døgn og måned må være UTC uansett.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let poolA: pg.Pool;
let poolB: pg.Pool;
/** Runtime-rolle med `default_transaction_isolation = repeatable read`: grensen må holde uansett. */
let poolRr: pg.Pool;

const stripeCreds: StripeCredentials = { secretKey: "sk_test_fixture_not_real" };
const fikenCreds: FikenCredentials = { refreshToken: "t-fixture", companySlug: "firma" };
const vippsCreds: VippsCredentials = { clientId: "c", clientSecret: "s-fixture", subscriptionKey: "k", merchantSerialNumber: "1", environment: "test" };
const neoCreds: NeonomicsCredentials = { clientId: "fake-client", clientSecret: "fake-secret-fixture", deviceId: "11111111-2222-3333-4444-555555555555", environment: "sandbox" };
const OWNER = "person-sf28-owner";
const RT = "jarvis_sf28_rt";

class NeoFake implements NeonomicsGateway {
  initiateCalls: InitiateNeonomicsPaymentInput[] = [];
  async listBanks() { return [{ id: "dnb-no", bankDisplayName: "DNB", countryCode: "NO" }]; }
  async createSession(bankId: string) { return { sessionId: `sess-${bankId}-${randomUUID()}` }; }
  async getConsentUrl(sessionId: string) { return { url: `https://bank.example.test/sca?session=${sessionId}` }; }
  async listAccounts() { return [{ id: "prov-acc-1", accountName: "Konto", accountNumber: "12345678903", currency: "NOK", accountType: "checking" }]; }
  async getBalances() { return []; }
  async listTransactions() { return { transactions: [], nextPageToken: null }; }
  async initiateDomesticPayment(input: InitiateNeonomicsPaymentInput): Promise<NeonomicsPaymentObject> {
    this.initiateCalls.push(input);
    return { id: `neo-pay-${randomUUID()}`, status: "PDNG" };
  }
  async getPaymentAuthorizeUrl(_s: string, paymentId: string) { return { url: `https://bank.example.test/pay?p=${paymentId}` }; }
  async getPayment(_s: string, paymentId: string): Promise<NeonomicsPaymentObject> { return { id: paymentId, status: "PDNG" }; }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf28-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT} LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT}`);
  await admin.query(`ALTER ROLE ${RT} SET timezone = 'Pacific/Auckland'`);
  await admin.query(`CREATE ROLE ${RT}_rr LOGIN PASSWORD 'pw3' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT}_rr`);
  await admin.query(`ALTER ROLE ${RT}_rr SET default_transaction_isolation = 'repeatable read'`);
  await admin.query(`INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier')`);
  // Treg reservasjon KUN for kappløps-tenantene: uten serialisering ville begge samtidige vurderinger ha lest før noen av dem committet.
  await admin.query(
    `CREATE FUNCTION sf28_slow_reserve() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state = 'submitted' AND OLD.state = 'draft' THEN PERFORM pg_sleep(0.6); END IF; RETURN NEW; END $$`
  );
  for (const table of ["payment_intents", "stripe_refunds", "vipps_refunds"]) {
    await admin.query(`CREATE TRIGGER sf28_slow_reserve BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (NEW.tenant_id LIKE 't-sf28-race%') EXECUTE FUNCTION sf28_slow_reserve()`);
  }
  poolA = createPool({ ...base, user: RT, password: "pw2" });
  poolB = createPool({ ...base, user: RT, password: "pw2" });
  poolRr = createPool({ ...base, user: `${RT}_rr`, password: "pw3" });
  poolA.on("error", () => undefined);
  poolB.on("error", () => undefined);
  poolRr.on("error", () => undefined);
}, 240_000);

afterAll(async () => {
  await poolA?.end();
  await poolB?.end();
  await poolRr?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

let seq = 0;
async function freshTenant(name: string): Promise<string> {
  seq += 1;
  const tenant = `t-sf28-${name}-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  return tenant;
}

interface World {
  tenant: string;
  finance: FinanceService;
  banking: BankingService;
  stripe: StripeFake;
  vipps: VippsFake;
  fiken: FikenFake;
  neo: NeoFake;
}

interface WireOpts {
  pool?: pg.Pool;
  noCredentials?: boolean;
  stripe?: StripeFake;
  fiken?: FikenFake;
  vipps?: VippsFake;
  /** Leverandørens idempotensvindu (standard 23 t); forlenges der et forsøk flyttes til i går. */
  idempotencyWindowMs?: number;
  /** Innsendingsleasen; 0 lar en fersk reservasjon gjenopptas. */
  leaseMs?: number;
}

function wire(tenant: string, opts: WireOpts = {}): World {
  const pool = opts.pool ?? poolA;
  const stripe = opts.stripe ?? new StripeFake();
  const vipps = opts.vipps ?? new VippsFake();
  const fiken = opts.fiken ?? new FikenFake();
  const neo = new NeoFake();
  const off = opts.noCredentials === true;
  const neoProvider = { getCredentials: async () => (off ? null : neoCreds) };
  const finance = new FinanceService(
    pool, () => fiken,
    { getCredentials: async () => (off ? null : stripeCreds) }, () => stripe, () => "whsec-fixture", () => tenant,
    { getCredentials: async () => (off ? null : vippsCreds) }, () => vipps, () => "vipps-fixture", () => tenant,
    neoProvider, () => neo, () => "neo-webhook-fixture", () => tenant,
    { submitTiming: { ...(opts.idempotencyWindowMs === undefined ? {} : { idempotencyWindowMs: opts.idempotencyWindowMs }), ...(opts.leaseMs === undefined ? {} : { leaseMs: opts.leaseMs }) } }
  );
  return { tenant, finance, banking: new BankingService(pool, neoProvider, () => neo), stripe, vipps, fiken, neo };
}

type Space = "business" | "health" | "personal";

const makeIntent = (w: World, amount: number, extra: Record<string, unknown> = {}, space: Space = "business"): Promise<PaymentIntent> =>
  w.finance.createPaymentIntent(w.tenant, space, {
    idempotency_key: `idem-${randomUUID()}`, purpose: "SF28", amount_ore: amount, vendor_name: `Motpart ${randomUUID().slice(0, 8)}`, account_code: "6540", provider: "fiken",
    counter_account_code: "1920", vendor_provider_ref: "kontakt-1", ...extra
  } as never);

const send = (w: World, intent: PaymentIntent, space: Space = "business") =>
  w.finance.submitPaymentIntent(w.tenant, space, intent.payment_intent_id, { getCredentials: async () => fikenCreds }, OWNER);

const pay = async (w: World, amount: number, extra: Record<string, unknown> = {}, space: Space = "business"): Promise<PaymentIntent> => send(w, await makeIntent(w, amount, extra, space), space);

/** `ok` eller grensekoden. Enhver annen feil er en testfeil. */
async function verdictOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (err) {
    if (err instanceof FinancePayoutCapError) return err.denyCode;
    throw err;
  }
}

const row = async (table: "payment_intents" | "stripe_refunds" | "vipps_refunds", column: string, id: string): Promise<Record<string, unknown>> =>
  (await admin.query(`SELECT * FROM ${table} WHERE ${column} = $1`, [id])).rows[0] as Record<string, unknown>;
const intentRow = (id: string) => row("payment_intents", "payment_intent_id", id);

/** En oppgjort innkreving å refundere (refusjon krever `settled`). Kun tilstandskolonner settes; pengekolonnene er uforanderlige. */
async function settledIntent(w: World, provider: "stripe" | "vipps", amount = 1_000_000, space: Space = "business"): Promise<PaymentIntent> {
  const intent = await makeIntent(w, amount, { provider }, space);
  await send(w, intent, space);
  await admin.query("UPDATE payment_intents SET state = 'settled', settled_at = now() WHERE payment_intent_id = $1", [intent.payment_intent_id]);
  return intent;
}

async function stripeRefund(w: World, amount: number, space: Space = "business") {
  const intent = await settledIntent(w, "stripe", 1_000_000, space);
  return w.finance.createStripeRefund(w.tenant, space, { payment_intent_id: intent.payment_intent_id, idempotency_key: `rf-${randomUUID()}`, amount_ore: amount });
}
async function vippsRefund(w: World, amount: number) {
  const intent = await settledIntent(w, "vipps");
  return w.finance.createVippsRefund(w.tenant, "business", { payment_intent_id: intent.payment_intent_id, idempotency_key: `vrf-${randomUUID()}`, amount_ore: amount });
}
const sendStripeRefund = (w: World, refundId: string, space: Space = "business") => w.finance.submitStripeRefund(w.tenant, space, refundId, OWNER);
const sendVippsRefund = (w: World, refundId: string) => w.finance.submitVippsRefund(w.tenant, "business", refundId, OWNER);

async function bankIntent(w: World, amount: number): Promise<PaymentIntent> {
  const consent = await w.banking.createConsent(w.tenant, "business", { bank_id: "dnb-no", bank_name: "DNB" });
  const { callback_state } = await w.banking.getConsentAuthorizationUrl(w.tenant, "business", consent.consent_id, "https://jarvis.example.test/bank/callback");
  await w.banking.completeConsentCallback(w.tenant, "business", consent.consent_id, callback_state);
  await w.banking.syncAccounts(w.tenant, "business", consent.consent_id);
  const account = (await w.banking.listBankAccounts(w.tenant, "business")).find((a) => a.consent_id === consent.consent_id)!;
  return makeIntent(w, amount, { provider: "neonomics", counter_account_code: account.bank_account_id, vendor_provider_ref: "12345678903" });
}

// UTC-døgnets og -månedens start i databasen (samme klokke som vurderingen), pluss/minus sekunder.
const dayStart = "(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";
const monthStart = "(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";
/** Flytter radens forsøkstidspunkter (kun tidsstempler; `sent` = leasen står igjen, ellers er den utløpt som etter et ukjent utfall). */
async function attemptedAt(table: "payment_intents" | "stripe_refunds" | "vipps_refunds", column: string, id: string, at: string, sent = true): Promise<void> {
  await admin.query(`UPDATE ${table} SET first_submit_attempt_at = ${at}, last_submit_attempt_at = ${at}, submitted_at = ${sent ? at : "NULL"} WHERE ${column} = $1`, [id]);
}

describe("ren avgjørelse", () => {
  it("dagsgrense kreves; alle grenser må holde; lik er lov, ett øre over nektes", () => {
    const cap = (period: "day" | "month", limit: bigint, spent: bigint) => ({ period, limitMinor: limit, spentMinor: spent });
    expect(judgePayoutCaps([], 1n)).toBe("payout_cap_missing");
    expect(judgePayoutCaps([cap("month", 100n, 0n)], 1n)).toBe("payout_cap_missing");
    expect(judgePayoutCaps([cap("day", 100n, 40n)], 60n)).toBeNull();
    expect(judgePayoutCaps([cap("day", 100n, 40n)], 61n)).toBe("payout_cap_exceeded");
    expect(judgePayoutCaps([cap("day", 100n, 0n), cap("month", 100n, 99n)], 2n)).toBe("payout_cap_exceeded");
    expect(judgePayoutCaps([cap("day", 100n, 0n), cap("day", 10n, 0n)], 11n)).toBe("payout_cap_exceeded");
    expect(judgePayoutCaps([cap("day", 0n, 0n)], 1n)).toBe("payout_cap_exceeded");
  });

  it("kun innkreving holdes utenfor; refusjoner og ukjente handlinger teller", () => {
    expect(isPayoutClass("inflow")).toBe(false);
    for (const cls of ["spend", "refund_bounded", null] as const) expect(isPayoutClass(cls)).toBe(true);
  });
});

describe("fail closed: utbetaling uten konfigurert dagsgrense nektes FØR leverandørkall", () => {
  it("Fiken-betaling: nektet med norsk melding, raden urørt, intet kall og ingen hendelse", async () => {
    const tenant = await freshTenant("closed");
    const w = wire(tenant);
    const intent = await makeIntent(w, 5_000);
    const err = await send(w, intent).then(() => null, (e: unknown) => e as FinancePayoutCapError);
    expect(err).toBeInstanceOf(FinancePayoutCapError);
    expect(err!.denyCode).toBe("payout_cap_missing");
    expect(err!.message).toMatch(/^payout_cap_missing: ingen dagsgrense for NOK - utbetalingen er ikke sendt$/);
    expect(err!.message.length).toBeLessThanOrEqual(80);
    expect(w.fiken.calls).toBe(0);
    expect(await intentRow(intent.payment_intent_id)).toMatchObject({ state: "draft", submitted_at: null, first_submit_attempt_at: null, provider_ref: null });
    expect((await admin.query("SELECT count(*)::int AS n FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = 'submitted'", [intent.payment_intent_id])).rows[0].n).toBe(0);
  });

  it("bankbetaling (Neonomics) og begge refusjonstypene nektes likt, uten leverandørkall", async () => {
    const tenant = await freshTenant("closed-all");
    const w = wire(tenant);
    expect(await verdictOf(send(w, await bankIntent(w, 700)))).toBe("payout_cap_missing");
    expect(w.neo.initiateCalls).toHaveLength(0);
    const sr = await stripeRefund(w, 700);
    const vr = await vippsRefund(w, 700);
    expect(await verdictOf(sendStripeRefund(w, sr.refund_id))).toBe("payout_cap_missing");
    expect(await verdictOf(sendVippsRefund(w, vr.refund_id))).toBe("payout_cap_missing");
    expect(w.stripe.refundCalls).toHaveLength(0);
    expect(w.vipps.refundCalls).toHaveLength(0);
    for (const [table, id] of [["stripe_refunds", sr.refund_id], ["vipps_refunds", vr.refund_id]] as const) {
      expect(await row(table, "refund_id", id), table).toMatchObject({ state: "draft", submitted_at: null, first_submit_attempt_at: null });
    }
  });

  it("WP-SYSFIX1: revisjonsraden for et refusjonsavslag bærer sesjon og enhet fra den betrodde konteksten (Stripe og Vipps)", async () => {
    const tenant = await freshTenant("refund-audit");
    const w = wire(tenant);
    const sr = await stripeRefund(w, 700);
    const vr = await vippsRefund(w, 700);
    const context = { identity: { person_id: OWNER, session_id: "sess-sf28-refund", device_id: "dev-sf28" } };
    for (const [transport, refundId] of [[new StripeFinanceTransport(w.finance), sr.refund_id], [new VippsFinanceTransport(w.finance), vr.refund_id]] as const) {
      await expect(transport.invoke("submit_refund", { tenant_id: tenant, memory_space: "business", refund_id: refundId, actor_person_id: OWNER }, undefined, context)).rejects.toThrow(/payout_cap_missing/);
    }
    const { rows } = await admin.query("SELECT tool_id, person_id, session_id, device_id FROM audit_events WHERE tenant_id = $1 AND type = 'finance.payout_cap_denied' ORDER BY tool_id", [tenant]);
    expect(rows).toEqual(["finance_stripe", "finance_vipps"].map((tool_id) => ({ tool_id, person_id: OWNER, session_id: "sess-sf28-refund", device_id: "dev-sf28" })));
  });

  it("kun månedsgrense, pensjonert dagsgrense, et vanlig org-budsjett og en dagsgrense i en annen valuta er ingen konfigurert dagsgrense", async () => {
    const tenant = await freshTenant("notcap");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000_000, period: "month" });
    expect(await verdictOf(pay(w, 100))).toBe("payout_cap_missing");
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    await putPayoutCap(admin, tenant, { hard: 1_000_000, status: "retired" });
    expect(await verdictOf(pay(w, 100))).toBe("payout_cap_missing");
    await admin.query("INSERT INTO finance_budgets (tenant_id, budget_id, version, period, currency, hard_limit_minor, status, created_by) VALUES ($1, 'drift', 1, 'month', 'NOK', 1000000, 'active', 'system:test')", [tenant]);
    await putPayoutCap(admin, tenant, { hard: 1_000_000, currency: "EUR" });
    expect(await verdictOf(pay(w, 100))).toBe("payout_cap_missing");
    expect(w.fiken.calls).toBe(0);
  });

  it("innkreving (Stripe- og Vipps-intensjoner) veies ikke og krever ingen grense", async () => {
    const tenant = await freshTenant("inbound");
    const w = wire(tenant);
    expect((await pay(w, 500_000, { provider: "stripe" })).state).toBe("provider_acknowledged");
    expect((await pay(w, 500_000, { provider: "vipps" })).state).toBe("provider_acknowledged");
    expect(w.stripe.createCalls).toHaveLength(1);
    expect(w.vipps.createCalls).toHaveLength(1);
  });

  it("uten legitimasjon (finans ikke aktivert) er atferden uendret: samme legitimasjonsfeil, aldri en grensefeil", async () => {
    const tenant = await freshTenant("nocreds");
    const on = wire(tenant);
    const fiken = await makeIntent(on, 100);
    const bank = await bankIntent(on, 100);
    const sr = await stripeRefund(on, 100);
    const vr = await vippsRefund(on, 100);
    const off = wire(tenant, { noCredentials: true });
    await expect(off.finance.submitPaymentIntent(tenant, "business", fiken.payment_intent_id, { getCredentials: async () => null }, OWNER)).rejects.toBeInstanceOf(FikenCredentialsUnavailableError);
    await expect(off.finance.submitPaymentIntent(tenant, "business", bank.payment_intent_id, { getCredentials: async () => null }, OWNER)).rejects.toBeInstanceOf(NeonomicsCredentialsUnavailableError);
    await expect(sendStripeRefund(off, sr.refund_id)).rejects.toBeInstanceOf(StripeCredentialsUnavailableError);
    await expect(sendVippsRefund(off, vr.refund_id)).rejects.toBeInstanceOf(VippsCredentialsUnavailableError);
  });
});

describe("grenseverdier, valuta og versjoner", () => {
  it("nøyaktig lik grensen er lov; ett øre over nektes og etterlater intensjonen urørt", async () => {
    const tenant = await freshTenant("edge");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 10_000 });
    expect(await verdictOf(pay(w, 4_000))).toBe("ok");
    expect(await verdictOf(pay(w, 6_000))).toBe("ok");
    const over = await makeIntent(w, 1);
    expect(await verdictOf(send(w, over))).toBe("payout_cap_exceeded");
    await expect(send(w, over)).rejects.toThrow("payout_cap_exceeded: utbetalingsgrensen for NOK er nådd - ikke sendt");
    expect(await intentRow(over.payment_intent_id)).toMatchObject({ state: "draft", first_submit_attempt_at: null });
    expect(w.fiken.calls).toBe(2);
  });

  it("siste versjon gjelder; flere aktive dagsgrenser: den strengeste; 0 stopper alt", async () => {
    const tenant = await freshTenant("ver");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    await putPayoutCap(admin, tenant, { hard: 500 });
    expect(await verdictOf(pay(w, 501))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 500))).toBe("ok");
    await putPayoutCap(admin, tenant, { hard: 1_000_000, budget_id: "annen" });
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    expect(await verdictOf(pay(w, 1_000_000 - 500))).toBe("ok");
    await putPayoutCap(admin, tenant, { hard: 0, budget_id: "annen" });
    expect(await verdictOf(pay(w, 1))).toBe("payout_cap_exceeded");
  });

  it("grensen er pr valuta: EUR og NOK har hver sin, og teller ikke mot hverandre", async () => {
    const tenant = await freshTenant("cur");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    await putPayoutCap(admin, tenant, { hard: 300, currency: "EUR" });
    expect(await verdictOf(sendStripeRefund(w, (await stripeRefund(w, 1_000)).refund_id))).toBe("ok");
    expect(await verdictOf(pay(w, 300, { currency: "EUR" }))).toBe("ok");
    expect(await verdictOf(pay(w, 1, { currency: "EUR" }))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 1))).toBe("payout_cap_exceeded");
    // en betaling i EUR bruker ingenting av NOK-grensen
    const other = await freshTenant("cur-eur-first");
    const o = wire(other);
    await putPayoutCap(admin, other, { hard: 1_000 });
    await putPayoutCap(admin, other, { hard: 1_000, currency: "EUR" });
    expect(await verdictOf(pay(o, 900, { currency: "EUR" }))).toBe("ok");
    expect(await verdictOf(pay(o, 1_000))).toBe("ok");
  });

  it("alle utgående betalinger og refusjoner teller sammen; innkreving teller ikke", async () => {
    const tenant = await freshTenant("sum");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    await pay(w, 900_000, { provider: "stripe" });
    expect(await verdictOf(pay(w, 100))).toBe("ok");
    expect(await verdictOf(sendStripeRefund(w, (await stripeRefund(w, 200)).refund_id))).toBe("ok");
    expect(await verdictOf(sendVippsRefund(w, (await vippsRefund(w, 300)).refund_id))).toBe("ok");
    expect(await verdictOf(send(w, await bankIntent(w, 400)))).toBe("ok");
    expect(await verdictOf(pay(w, 1))).toBe("payout_cap_exceeded");
    expect(await verdictOf(sendStripeRefund(w, (await stripeRefund(w, 1)).refund_id))).toBe("payout_cap_exceeded");
    expect(await verdictOf(sendVippsRefund(w, (await vippsRefund(w, 1)).refund_id))).toBe("payout_cap_exceeded");
  });

  it("betalinger i andre rom (personlig, helse) teller i samme grense", async () => {
    const tenant = await freshTenant("spaces");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    expect(await verdictOf(pay(w, 400, {}, "health"))).toBe("ok");
    expect(await verdictOf(sendStripeRefund(w, (await stripeRefund(w, 300, "personal")).refund_id, "personal"))).toBe("ok");
    expect(await verdictOf(pay(w, 301))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 300))).toBe("ok");
  });

  it("en annen tenants grense gjelder ikke her", async () => {
    const a = await freshTenant("iso-a");
    const b = await freshTenant("iso-b");
    await putPayoutCap(admin, a, { hard: 1_000 });
    expect(await verdictOf(pay(wire(a), 1_000))).toBe("ok");
    expect(await verdictOf(pay(wire(b), 1))).toBe("payout_cap_missing");
  });
});

describe("hva som teller: ukjent utfall ja, entydig avvisning nei", () => {
  it("Fiken-tidsavbrudd etterlater raden sendt uten svar: den teller", async () => {
    const tenant = await freshTenant("unknown-fiken");
    const fiken = new FikenFake();
    const w = wire(tenant, { fiken });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    fiken.fail = timeoutError;
    await expect(pay(w, 800)).rejects.toThrow(/outcome_unknown/);
    fiken.fail = null;
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 200))).toBe("ok");
  });

  it.each(["stripe", "vipps"] as const)("%s-refusjon med ukjent utfall (tilbake i utkast, flagget) teller, og et nytt forsøk på SAMME refusjon veies ikke to ganger", async (provider) => {
    const tenant = await freshTenant(`unknown-${provider}`);
    const fail = () => timeoutError();
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const refund = provider === "stripe" ? await stripeRefund(w, 800) : await vippsRefund(w, 800);
    const retry = () => (provider === "stripe" ? sendStripeRefund(w, refund.refund_id) : sendVippsRefund(w, refund.refund_id));
    const fake = provider === "stripe" ? w.stripe : w.vipps;
    fake.fail = fail;
    await expect(retry()).rejects.toThrow(/outcome_unknown/);
    fake.fail = null;
    const table = provider === "stripe" ? "stripe_refunds" : "vipps_refunds";
    expect((await row(table, "refund_id", refund.refund_id))["anomaly_flags"]).toContain("SUBMIT_OUTCOME_UNKNOWN");
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
    expect(await verdictOf(retry())).toBe("ok");
    expect(await verdictOf(pay(w, 200))).toBe("ok");
  });

  it("entydig avvist (4xx) frigjør beløpet", async () => {
    const tenant = await freshTenant("rejected");
    const fiken = new FikenFake();
    const w = wire(tenant, { fiken });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    fiken.fail = () => http(400, "fiken_bad_request");
    const intent = await makeIntent(w, 900);
    await expect(send(w, intent)).rejects.toThrow(/fiken_bad_request/);
    fiken.fail = null;
    expect(await intentRow(intent.payment_intent_id)).toMatchObject({ first_submit_attempt_at: null, last_submit_attempt_at: null });
    const refund = await stripeRefund(w, 900);
    w.stripe.fail = () => http(400, "stripe_bad_request");
    await expect(sendStripeRefund(w, refund.refund_id)).rejects.toThrow(/stripe_bad_request/);
    w.stripe.fail = null;
    expect(await row("stripe_refunds", "refund_id", refund.refund_id)).toMatchObject({ state: "draft", first_submit_attempt_at: null, last_submit_attempt_at: null });
    expect(await verdictOf(pay(w, 1_000))).toBe("ok");
  });

  it("avbrutt rad med ukjent utfall og feilet rad med motstridende leverandørmelding teller; feilet eller avbrutt uten det teller ikke", async () => {
    const tenant = await freshTenant("closed-rows");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const mark = async (state: string, flags: string[]): Promise<void> => {
      const intent = await makeIntent(w, 300);
      await admin.query("UPDATE payment_intents SET state = $2, anomaly_flags = $3::jsonb, first_submit_attempt_at = now() WHERE payment_intent_id = $1", [intent.payment_intent_id, state, JSON.stringify(flags)]);
    };
    await mark("cancelled", ["SUBMIT_OUTCOME_UNKNOWN"]);
    await mark("failed", ["WEBHOOK_STATE_CONFLICT"]);
    await mark("cancelled", []);
    await mark("failed", []);
    expect(await verdictOf(pay(w, 401))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 400))).toBe("ok");
    const markRefund = async (state: string, flags: string[]): Promise<void> => {
      const refund = await stripeRefund(w, 100);
      await admin.query("UPDATE stripe_refunds SET state = $2, anomaly_flags = $3::jsonb, first_submit_attempt_at = now() WHERE refund_id = $1", [refund.refund_id, state, JSON.stringify(flags)]);
    };
    await putPayoutCap(admin, tenant, { hard: 1_600 });
    await markRefund("cancelled", []);
    await markRefund("failed", []);
    await markRefund("cancelled", ["SUBMIT_OUTCOME_UNKNOWN"]);
    await markRefund("failed", ["WEBHOOK_STATE_CONFLICT"]);
    await markRefund("settled", []);
    // 1000 (betalingene over) + 300 (tre av refusjonene à 100) = 1300 av 1600
    expect(await verdictOf(pay(w, 301))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 300))).toBe("ok");
  });
});

describe("hva som teller: hver forpliktet tilstand", () => {
  it("bekreftet, oppgjort, utkast med forsøk eller flagg og avbrutt med levende leverandørreferanse teller; avsluttet uten pengeflyt teller ikke", async () => {
    const tenant = await freshTenant("states");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const put = async (set: string): Promise<void> => {
      const intent = await makeIntent(w, 100);
      await admin.query(`UPDATE payment_intents SET ${set} WHERE payment_intent_id = $1`, [intent.payment_intent_id]);
    };
    await put("state = 'provider_acknowledged', first_submit_attempt_at = now()");
    await put("state = 'settled', first_submit_attempt_at = now(), settled_at = now()");
    await put("state = 'draft', first_submit_attempt_at = now()");
    await put(`state = 'draft', anomaly_flags = '["SUBMIT_OUTCOME_UNKNOWN"]'::jsonb`); // uten tidsstempel: telles i dag
    await put("state = 'cancelled', provider_ref = 'ref-' || payment_intent_id, provider_status = 'PDNG', first_submit_attempt_at = now()");
    await put("state = 'cancelled', provider_ref = 'ref-' || payment_intent_id, provider_status = 'RJCT', first_submit_attempt_at = now()");
    await put("state = 'draft'");
    expect(await verdictOf(pay(w, 501))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 500))).toBe("ok");
  });

  it("en intensjon med et tidligere forsøk som sendes på nytt, veies ikke mot sitt eget beløp", async () => {
    const tenant = await freshTenant("self");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const intent = await makeIntent(w, 800);
    // `now()`: forsøket må ligge i INNEVÆRENDE døgn uansett klokkeslett, ellers teller det ikke og testen sier ingenting.
    await admin.query("UPDATE payment_intents SET first_submit_attempt_at = now() WHERE payment_intent_id = $1", [intent.payment_intent_id]);
    expect(await verdictOf(send(w, intent))).toBe("ok");
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
  });

  it("gjenopptakelse av en reservert refusjon uten svar veies på nytt: uten gjeldende grense sendes den ikke, og egen rad telles ikke to ganger", async () => {
    const tenant = await freshTenant("resume");
    // Leasen er satt til 0 så en reservasjon fra «nå» kan gjenopptas: raden må ligge i inneværende døgn uansett klokkeslett.
    const w = wire(tenant, { leaseMs: 0 });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const refund = await stripeRefund(w, 800);
    await admin.query("UPDATE stripe_refunds SET state = 'submitted', submitted_at = now(), first_submit_attempt_at = now() WHERE refund_id = $1", [refund.refund_id]);
    await putPayoutCap(admin, tenant, { hard: 1_000, status: "retired" });
    expect(await verdictOf(sendStripeRefund(w, refund.refund_id))).toBe("payout_cap_missing");
    expect(w.stripe.refundCalls).toHaveLength(0);
    await putPayoutCap(admin, tenant, { hard: 800 });
    expect(await verdictOf(sendStripeRefund(w, refund.refund_id))).toBe("ok");
    expect(w.stripe.refundCalls).toHaveLength(1);
  });
});

describe("tidsvinduet: UTC-døgn og -kalendermåned", () => {
  it("gårsdagen teller ikke; døgnets første øyeblikk teller", async () => {
    const tenant = await freshTenant("window");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const old = await pay(w, 600);
    await attemptedAt("payment_intents", "payment_intent_id", old.payment_intent_id, `${dayStart} - interval '1 second'`);
    const atStart = await pay(w, 400);
    await attemptedAt("payment_intents", "payment_intent_id", atStart.payment_intent_id, dayStart);
    expect(await verdictOf(pay(w, 601))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 600))).toBe("ok");
  });

  it("månedsgrensen teller hele måneden og ikke forrige", async () => {
    const tenant = await freshTenant("month");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    await putPayoutCap(admin, tenant, { hard: 1_000, period: "month" });
    const previous = await pay(w, 900);
    await attemptedAt("payment_intents", "payment_intent_id", previous.payment_intent_id, `${monthStart} - interval '1 second'`);
    const first = await pay(w, 700);
    await attemptedAt("payment_intents", "payment_intent_id", first.payment_intent_id, monthStart);
    expect(await verdictOf(pay(w, 301))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 300))).toBe("ok");
  });

  it("en refusjon med ukjent utfall fra i går som sendes på nytt, veies mot og teller i DAGENS grense", async () => {
    const tenant = await freshTenant("rollover");
    const w = wire(tenant, { idempotencyWindowMs: 3 * 24 * 60 * 60 * 1000 });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const refund = await stripeRefund(w, 800);
    w.stripe.fail = timeoutError;
    await expect(sendStripeRefund(w, refund.refund_id)).rejects.toThrow(/outcome_unknown/);
    w.stripe.fail = null;
    await attemptedAt("stripe_refunds", "refund_id", refund.refund_id, `${dayStart} - interval '1 second'`, false);
    const today = await pay(w, 1_000);
    expect(await verdictOf(sendStripeRefund(w, refund.refund_id))).toBe("payout_cap_exceeded");
    expect(w.stripe.refundCalls).toHaveLength(1);
    // dagens betaling var gårsdagens: nå er det plass, og etter sending teller refusjonen i dag
    await attemptedAt("payment_intents", "payment_intent_id", today.payment_intent_id, `${dayStart} - interval '1 second'`);
    expect(await verdictOf(sendStripeRefund(w, refund.refund_id))).toBe("ok");
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 200))).toBe("ok");
  });

  it.each(["stripe", "vipps"] as const)("%s-refusjon: ukjent utfall i går, nytt forsøk i dag med ukjent utfall IGJEN: teller i dagens vindu (submitted_at er nullet)", async (provider) => {
    const tenant = await freshTenant(`reunknown-${provider}`);
    const w = wire(tenant, { idempotencyWindowMs: 3 * 24 * 60 * 60 * 1000 });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const refund = provider === "stripe" ? await stripeRefund(w, 800) : await vippsRefund(w, 800);
    const table = provider === "stripe" ? "stripe_refunds" : "vipps_refunds";
    const retry = () => (provider === "stripe" ? sendStripeRefund(w, refund.refund_id) : sendVippsRefund(w, refund.refund_id));
    const fake = provider === "stripe" ? w.stripe : w.vipps;
    fake.fail = timeoutError;
    await expect(retry()).rejects.toThrow(/outcome_unknown/);
    await attemptedAt(table, "refund_id", refund.refund_id, `${dayStart} - interval '1 second'`, false);
    await expect(retry()).rejects.toThrow(/outcome_unknown/);
    fake.fail = null;
    expect(await row(table, "refund_id", refund.refund_id)).toMatchObject({ state: "draft", submitted_at: null });
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 200))).toBe("ok");
  });

  it("gjenopptakelse: en reservasjon fra i går (krasj), sendt på nytt i dag med ukjent utfall, teller i dag", async () => {
    const tenant = await freshTenant("resume-unknown");
    const w = wire(tenant, { idempotencyWindowMs: 3 * 24 * 60 * 60 * 1000 });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const refund = await stripeRefund(w, 800);
    await admin.query("UPDATE stripe_refunds SET state = 'submitted' WHERE refund_id = $1", [refund.refund_id]);
    await attemptedAt("stripe_refunds", "refund_id", refund.refund_id, `${dayStart} - interval '1 second'`);
    w.stripe.fail = timeoutError;
    await expect(sendStripeRefund(w, refund.refund_id)).rejects.toThrow(/outcome_unknown/);
    w.stripe.fail = null;
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 200))).toBe("ok");
  });

  it("det samme for månedsgrensen: ukjent i forrige måned, ukjent igjen i denne teller i denne", async () => {
    const tenant = await freshTenant("reunknown-month");
    const w = wire(tenant, { idempotencyWindowMs: 40 * 24 * 60 * 60 * 1000 });
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    await putPayoutCap(admin, tenant, { hard: 1_000, period: "month" });
    const refund = await stripeRefund(w, 800);
    w.stripe.fail = timeoutError;
    await expect(sendStripeRefund(w, refund.refund_id)).rejects.toThrow(/outcome_unknown/);
    await attemptedAt("stripe_refunds", "refund_id", refund.refund_id, `${monthStart} - interval '1 second'`, false);
    await expect(sendStripeRefund(w, refund.refund_id)).rejects.toThrow(/outcome_unknown/);
    w.stripe.fail = null;
    expect(await verdictOf(pay(w, 201))).toBe("payout_cap_exceeded");
    expect(await verdictOf(pay(w, 200))).toBe("ok");
  });

  it("en bankbetaling/Fiken-betaling med ukjent utfall sendes aldri på nytt, heller ikke etter døgnskiftet: intet nytt leverandørkall", async () => {
    const tenant = await freshTenant("noretry");
    const fiken = new FikenFake();
    const w = wire(tenant, { fiken });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const intent = await makeIntent(w, 800);
    fiken.fail = timeoutError;
    await expect(send(w, intent)).rejects.toThrow(/outcome_unknown/);
    fiken.fail = null;
    await attemptedAt("payment_intents", "payment_intent_id", intent.payment_intent_id, `${dayStart} - interval '1 second'`, false);
    await expect(send(w, intent)).rejects.toThrow(/reconcile_required/);
    expect(fiken.calls).toBe(1);
  });
});

describe("summen er pr organisasjon", () => {
  it("en annen tenants utbetalinger teller aldri, heller ikke for en tilkobling som går forbi RLS", async () => {
    const a = await freshTenant("sum-a");
    const b = await freshTenant("sum-b");
    await putPayoutCap(admin, a, { hard: 1_000 });
    await putPayoutCap(admin, b, { hard: 1_000 });
    const wa = wire(a);
    expect(await verdictOf(pay(wa, 500))).toBe("ok");
    expect(await verdictOf(sendStripeRefund(wa, (await stripeRefund(wa, 300)).refund_id))).toBe("ok");
    expect(await verdictOf(sendVippsRefund(wa, (await vippsRefund(wa, 200)).refund_id))).toBe("ok");
    // Superbruker (RLS gjelder ikke): bare spørringens eget tenant-filter skiller organisasjonene.
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      for (const period of ["day", "month"] as const) {
        expect(await spentForPayoutCap(client, b, { kind: "payment_intent", id: "ingen", amountMinor: 1n, currency: "NOK" }, period), period).toBe(0n);
      }
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await verdictOf(pay(wire(b), 1_000))).toBe("ok");
    expect(await verdictOf(pay(wa, 1))).toBe("payout_cap_exceeded");
  });
});

describe("isolasjonsnivå: grensen holder selv om databasens standard er repeatable read", () => {
  const settle = (promises: Array<Promise<unknown>>) => Promise.all(promises.map((p) => verdictOf(p)));

  it("to samtidige betalinger og to samtidige refusjoner: nøyaktig én av hver sendes", async () => {
    const tenant = await freshTenant("race-rr");
    const fiken = new FikenFake();
    const a = wire(tenant, { fiken, pool: poolRr });
    const b = wire(tenant, { fiken, pool: poolRr });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const first = await makeIntent(a, 1_000);
    const second = await makeIntent(b, 1_000);
    expect((await settle([send(a, first), send(b, second)])).sort()).toEqual(["ok", "payout_cap_exceeded"]);
    expect(fiken.calls).toBe(1);

    const refunds = await freshTenant("race-rr-refund");
    const r = wire(refunds, { pool: poolRr });
    await putPayoutCap(admin, refunds, { hard: 1_000 });
    const one = await stripeRefund(r, 700);
    const two = await vippsRefund(r, 700);
    expect((await settle([sendStripeRefund(r, one.refund_id), sendVippsRefund(r, two.refund_id)])).sort()).toEqual(["ok", "payout_cap_exceeded"]);
    expect(r.stripe.refundCalls.length + r.vipps.refundCalls.length).toBe(1);
  });

  it("vurderingen avslår en transaksjon som ikke er read committed; med eksplisitt nivå vurderes den", async () => {
    const tenant = await freshTenant("rr-guard");
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    const judge = (client: pg.PoolClient) => judgePayoutCap(client, tenant, { kind: "payment_intent", id: "ingen", amountMinor: 1n, currency: "NOK" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await withMemoryTransaction(poolRr, tenant, ["business"], judge)).toBe("payout_cap_unreadable");
      expect(errors.mock.calls.flat().join("\n")).toContain("finance_payout_cap_isolation");
    } finally {
      errors.mockRestore();
    }
    expect(await withMemoryTransaction(poolRr, tenant, ["business"], judge, { isolation: "read committed" })).toBeNull();
  });
});

describe("revisjon: et avslag fra grensen etterlater spor, uten beløp", () => {
  const capAudits = async (tenant: string) =>
    (await admin.query("SELECT decision, reason, tool_id, action, capability_class, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'finance.payout_cap_denied' ORDER BY audit_id", [tenant])).rows;

  it("betaling og begge refusjonstypene gir én rad pr avslag; vellykkede utbetalinger skriver ingen", async () => {
    const tenant = await freshTenant("audit");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    expect(await verdictOf(pay(w, 1_000))).toBe("ok");
    expect(await capAudits(tenant)).toEqual([]);
    const intent = await makeIntent(w, 1);
    expect(await verdictOf(send(w, intent))).toBe("payout_cap_exceeded");
    const stripe = await stripeRefund(w, 5);
    expect(await verdictOf(sendStripeRefund(w, stripe.refund_id))).toBe("payout_cap_exceeded");
    const vipps = await vippsRefund(w, 5);
    expect(await verdictOf(sendVippsRefund(w, vipps.refund_id))).toBe("payout_cap_exceeded");
    const base = { decision: "deny", reason: "payout_cap_exceeded", capability_class: "D", person_id: OWNER };
    const payload = (subject_kind: string, subject_id: string) => ({ code: "payout_cap_exceeded", currency: "NOK", subject_kind, subject_id });
    expect(await capAudits(tenant)).toEqual([
      { ...base, tool_id: "finance", action: "submit_payment_intent", payload: payload("payment_intent", intent.payment_intent_id) },
      { ...base, tool_id: "finance_stripe", action: "submit_refund", payload: payload("stripe_refund", stripe.refund_id) },
      { ...base, tool_id: "finance_vipps", action: "submit_refund", payload: payload("vipps_refund", vipps.refund_id) }
    ]);
  });

  it("feiler revisjonsskrivingen, er avslaget uendret og feilen logges", async () => {
    const tenant = await freshTenant("audit-broken");
    const w = wire(tenant);
    const intent = await makeIntent(w, 100);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await admin.query("REVOKE INSERT ON audit_events FROM jarvis_app");
    try {
      expect(await verdictOf(send(w, intent))).toBe("payout_cap_missing");
      expect(errors.mock.calls.flat().join("\n")).toContain("finance_payout_cap_audit_write_failed");
    } finally {
      await admin.query("GRANT INSERT ON audit_events TO jarvis_app");
      errors.mockRestore();
    }
    expect(w.fiken.calls).toBe(0);
  });
});

describe("atomisk mot samtidighet: to samtidige utbetalinger kan ikke begge slippe gjennom samme rest", () => {
  const settle = (promises: Array<Promise<unknown>>) => Promise.all(promises.map((p) => verdictOf(p)));

  it("to betalinger fra to prosesser: nøyaktig én sendes", async () => {
    const tenant = await freshTenant("race");
    const fiken = new FikenFake();
    const a = wire(tenant, { fiken });
    const b = wire(tenant, { fiken, pool: poolB });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const first = await makeIntent(a, 1_000);
    const second = await makeIntent(b, 1_000);
    expect((await settle([send(a, first), send(b, second)])).sort()).toEqual(["ok", "payout_cap_exceeded"]);
    expect(fiken.calls).toBe(1);
  });

  it("en refusjon og en betaling (ulike tabeller) deler samme lås", async () => {
    const tenant = await freshTenant("race-mixed");
    const a = wire(tenant);
    const b = wire(tenant, { pool: poolB, stripe: a.stripe });
    await putPayoutCap(admin, tenant, { hard: 1_000 });
    const refund = await stripeRefund(a, 700);
    const intent = await makeIntent(b, 700);
    expect((await settle([sendStripeRefund(a, refund.refund_id), send(b, intent)])).sort()).toEqual(["ok", "payout_cap_exceeded"]);
    expect(a.stripe.refundCalls.length + b.fiken.calls).toBe(1);
  });
});

describe("host-skriptenes grense-hjelpere (scripts/lib/money-cleanup)", () => {
  it("seedPayoutCap gir en gyldig dagsgrense pr valuta; deletePayoutCaps fjerner kun test-tenantens rader og lar triggerne stå igjen", async () => {
    const tenant = await freshTenant("hostseed");
    const other = await freshTenant("hostseed-annen");
    await putPayoutCap(admin, other, { hard: 5 });
    await deletePayoutCaps(admin, tenant); // uten rader: ingenting å gjøre
    await seedPayoutCap(admin, tenant, ["NOK", "EUR"]);
    const rows = async (t: string) => (await admin.query("SELECT kind, period, currency, version, status FROM finance_budgets WHERE tenant_id = $1 ORDER BY currency", [t])).rows;
    expect(await rows(tenant)).toEqual([
      { kind: "payout_cap", period: "day", currency: "EUR", version: 1, status: "active" },
      { kind: "payout_cap", period: "day", currency: "NOK", version: 1, status: "active" }
    ]);
    expect(await verdictOf(pay(wire(tenant), 100))).toBe("ok");
    await deletePayoutCaps(admin, tenant);
    expect(await rows(tenant)).toEqual([]);
    expect(await rows(other)).toHaveLength(1);
    await expect(admin.query("DELETE FROM finance_budgets WHERE tenant_id = $1", [other])).rejects.toThrow(/append_only_table/);
  });
});

describe("ulesbar grense og ToolGateway", () => {
  it("grensen kan ikke leses: avslag (fail closed), intet kall", async () => {
    const tenant = await freshTenant("unreadable");
    const w = wire(tenant);
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    const intent = await makeIntent(w, 100);
    await admin.query("REVOKE SELECT ON finance_budgets FROM jarvis_app");
    try {
      expect(await verdictOf(send(w, intent))).toBe("payout_cap_unreadable");
      expect(w.fiken.calls).toBe(0);
    } finally {
      await admin.query("GRANT SELECT ON finance_budgets TO jarvis_app");
    }
    expect((await intentRow(intent.payment_intent_id))["state"]).toBe("draft");
  });

  it("gjennom klasse D-kjeden: tool_failed med grensekoden, leverandøren kalles ikke og connector-helsen røres ikke", async () => {
    const tenant = await freshTenant("gw");
    const w = wire(tenant);
    const notifier: ClassDNotifier & { sent: ClassDNotification[] } = { sent: [], ready() { return true; }, async notify(n: ClassDNotification) { this.sent.push(n); } };
    const table: Record<string, string> = { JARVIS_FIKEN_REFRESH_TOKEN: "t-fixture", JARVIS_BUSINESS_INTERNAL_TOKEN: "internal-sentinel" };
    const policy = new PolicyGateway({
      devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [tenant] }
    });
    const gateway = new ToolGateway(poolA, policy, { name: "sf28-fixture", get: async (ref: string) => (Object.hasOwn(table, ref) ? table[ref]! : null) }, undefined, undefined, {
      classDPipeline: { enforce: true, notifier },
      credentialBinding: { owner_person_id: OWNER, owner_tenants: [tenant], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) }
    });
    for (const tool of firstWaveTools({ finance: new FinanceTransport(w.finance, { getCredentials: async () => fikenCreds }) })) gateway.register(tool);
    const identity: IdentityContext = { person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-pc", channel: "web", auth_strength: "signed" };
    const intent = await makeIntent(w, 100);
    const result = await gateway.execute({ identity, tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: tenant, payment_intent_id: intent.payment_intent_id }, idempotency_key: `k-${randomUUID()}` });
    expect(result).toEqual({ ok: false, reason: "tool_failed:payout_cap_missing: ingen dagsgrense for NOK - utbetalingen er ikke sendt" });
    expect(w.fiken.calls).toBe(0);
    expect(gateway.health.get("finance")).toBeUndefined();
    expect((await intentRow(intent.payment_intent_id))["state"]).toBe("draft");
  });
});
