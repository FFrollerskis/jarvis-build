import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { firstWaveTools } from "@jarvis/tool-gateway";
import {
  FinanceService, FinanceTransport, type FikenCredentials, type PaymentIntent, type StripeCredentials, type SubmitTiming, type VippsCredentials
} from "../src/index.ts";
import { BankingService } from "../src/banking-service.ts";
import { NeonomicsPaymentAuthorizationRequiredError, type NeonomicsGateway } from "../src/neonomics-transport.ts";
import { StripeTransport } from "../src/stripe-transport.ts";
import { VippsTransport } from "../src/vipps-transport.ts";
import { FikenFake, Gate, StripeFake, VippsFake, http, timeoutError } from "./wpf1-fakes.ts";

/**
 * WP-FINFIX1: innsendings- og refusjonskjeden mot ekte embedded Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS). Kun leverandørgrensen er faket.
 * Invarianten: et forsøk leverandøren ikke har besvart forsvinner aldri fra raden, uansett hva et senere forsøk ender med, og en lokal avbrytelse skjer kun etter de samme reglene.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const TENANT = "tenant-finfix1";
const fixtureToken = (...parts: string[]): string => parts.join("-"); // fikstur-tokens bygges sammensatt ved kjøring
const stripeCreds: StripeCredentials = { secretKey: fixtureToken("sk", "fixture", "not", "a", "key") };
const vippsCreds: VippsCredentials = { clientId: "c", clientSecret: fixtureToken("s", "fixture"), subscriptionKey: "k", merchantSerialNumber: "1", environment: "test" };
const fikenCreds: FikenCredentials = { refreshToken: fixtureToken("t", "fixture"), companySlug: "firma" };
const neonomicsCreds = { clientId: "c", clientSecret: fixtureToken("s", "fixture"), deviceId: "11111111-2222-3333-4444-555555555555", environment: "sandbox" as const };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-finfix1-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_finfix1 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_finfix1");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'FINFIX1', 'business')", [TENANT]);
  app = createPool({ ...base, user: "jarvis_finfix1", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(() => { vi.unstubAllGlobals(); });

/** Banken (Neonomics) fakes kun ved nettverksgrensen. */
class BankFake {
  initiations = 0;
  fail: (() => Error) | null = null;
  async createSession() { return { sessionId: `sess-${randomUUID()}` }; }
  async getConsentUrl() { return { url: "https://bank.example.test/sca" }; }
  async listAccounts() { return [{ id: "prov-acc-1", accountName: "Konto", accountNumber: "0000.00.00000", currency: "NOK", accountType: "checking" }]; }
  async initiateDomesticPayment() {
    this.initiations += 1;
    if (this.fail) throw this.fail();
    return { id: `neo-${randomUUID()}`, status: "PDNG" };
  }
}

interface Setup { stripe?: StripeFake; vipps?: VippsFake; fiken?: FikenFake; bank?: BankFake; pool?: pg.Pool; timing?: Partial<SubmitTiming>; stripeFactory?: ConstructorParameters<typeof FinanceService>[3] }

function services(s: Setup = {}) {
  const stripe = s.stripe ?? new StripeFake();
  const vipps = s.vipps ?? new VippsFake();
  const fiken = s.fiken ?? new FikenFake();
  const bank = s.bank ?? new BankFake();
  const gateway = bank as unknown as NeonomicsGateway;
  const neonomics = { getCredentials: async () => neonomicsCreds };
  const finance = new FinanceService(
    s.pool ?? app, () => fiken, { getCredentials: async () => stripeCreds }, s.stripeFactory ?? (() => stripe), () => "whsec-fixture", () => TENANT,
    { getCredentials: async () => vippsCreds }, () => vipps, () => "vipps-fixture", () => TENANT,
    neonomics, () => gateway, () => "neo-fixture", () => TENANT, s.timing ? { submitTiming: s.timing } : {}
  );
  return { finance, stripe, vipps, fiken, bank, banking: new BankingService(app, neonomics, () => gateway) };
}

type Provider = "stripe" | "vipps" | "fiken" | "neonomics";
const makeIntent = (finance: FinanceService, provider: Provider, extra: Record<string, unknown> = {}): Promise<PaymentIntent> =>
  finance.createPaymentIntent(TENANT, "business", {
    idempotency_key: `idem-${randomUUID()}`, purpose: "FINFIX1", amount_ore: 10_000, vendor_name: `Motpart ${randomUUID().slice(0, 8)}`,
    account_code: provider === "fiken" ? "6540" : "kategori", provider, ...(provider === "fiken" ? { counter_account_code: "1920", vendor_provider_ref: "kontakt-1" } : {}), ...extra
  } as never);
const submit = (finance: FinanceService, id: string) => finance.submitPaymentIntent(TENANT, "business", id, { getCredentials: async () => fikenCreds });
const cancel = (finance: FinanceService, id: string) => finance.cancelPaymentIntent(TENANT, "business", id);

async function bankIntent(w: ReturnType<typeof services>): Promise<PaymentIntent> {
  const consent = await w.banking.createConsent(TENANT, "business", { bank_id: "bank-fixture" });
  const { callback_state } = await w.banking.getConsentAuthorizationUrl(TENANT, "business", consent.consent_id, "https://jarvis.internal/bank/callback");
  await w.banking.completeConsentCallback(TENANT, "business", consent.consent_id, callback_state);
  await w.banking.syncAccounts(TENANT, "business", consent.consent_id);
  const account = (await w.banking.listBankAccounts(TENANT, "business")).find((a) => a.consent_id === consent.consent_id)!;
  return makeIntent(w.finance, "neonomics", { vendor_provider_ref: "0000.00.00000", counter_account_code: account.bank_account_id });
}

type Row = Record<string, unknown> & { state: string; anomaly_flags: string[]; first_submit_attempt_at: Date | null; submitted_at: Date | null; provider_ref: string | null };
const rowOf = async (table: string, column: string, id: string): Promise<Row> => (await admin.query(`SELECT * FROM ${table} WHERE ${column} = $1`, [id])).rows[0] as Row;
const intentRow = (id: string) => rowOf("payment_intents", "payment_intent_id", id);
const force = (table: string, column: string, id: string, set: string) => admin.query(`UPDATE ${table} SET ${set} WHERE ${column} = $1`, [id]);
const forceIntent = (id: string, set: string) => force("payment_intents", "payment_intent_id", id, set);
const UNKNOWN = `anomaly_flags = '["SUBMIT_OUTCOME_UNKNOWN"]'::jsonb`;
const events = async (id: string, type: string): Promise<string[]> =>
  (await admin.query("SELECT summary FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = $2 ORDER BY created_at", [id, type])).rows.map((r) => (r as { summary: string }).summary);
const waitFor = async (condition: () => boolean) => { const t0 = Date.now(); while (!condition()) { if (Date.now() - t0 > 10_000) throw new Error("waitFor_timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type ChildKind = "stripe_refund" | "vipps_capture" | "vipps_refund";
interface Child { table: string; column: string; id: string; fake: { fail: (() => Error) | null }; calls: () => number; submit: () => Promise<unknown> }

async function child(w: ReturnType<typeof services>, kind: ChildKind): Promise<Child> {
  const provider = kind === "stripe_refund" ? "stripe" : "vipps";
  const intent = await makeIntent(w.finance, provider);
  const settled = kind !== "vipps_capture";
  await forceIntent(intent.payment_intent_id, `state = '${settled ? "settled" : "provider_acknowledged"}', provider_ref = 'ref-fixture-${intent.payment_intent_id}', provider_status = 'AUTHORIZED'`);
  const input = { idempotency_key: `ch-${randomUUID()}`, payment_intent_id: intent.payment_intent_id, amount_ore: 1_000 };
  if (kind === "stripe_refund") {
    const refund = await w.finance.createStripeRefund(TENANT, "business", input);
    return { table: "stripe_refunds", column: "refund_id", id: refund.refund_id, fake: w.stripe, calls: () => w.stripe.refundCalls.length, submit: () => w.finance.submitStripeRefund(TENANT, "business", refund.refund_id) };
  }
  if (kind === "vipps_capture") {
    const capture = await w.finance.createVippsCapture(TENANT, "business", input);
    return { table: "vipps_captures", column: "capture_id", id: capture.capture_id, fake: w.vipps, calls: () => w.vipps.captureCalls.length, submit: () => w.finance.submitVippsCapture(TENANT, "business", capture.capture_id) };
  }
  const refund = await w.finance.createVippsRefund(TENANT, "business", input);
  return { table: "vipps_refunds", column: "refund_id", id: refund.refund_id, fake: w.vipps, calls: () => w.vipps.refundCalls.length, submit: () => w.finance.submitVippsRefund(TENANT, "business", refund.refund_id) };
}

const CHILDREN: ChildKind[] = ["stripe_refund", "vipps_capture", "vipps_refund"];

describe("et ubesvart forsøk blir stående på raden uansett hva et senere forsøk ender med", () => {
  const cases: Array<["stripe" | "vipps", number]> = [["stripe", 429], ["stripe", 400], ["vipps", 429], ["vipps", 402]];

  it.each(cases)("%s: en %i på det neste forsøket beholder førstetidspunktet og flagget, og etter vinduet kreves avstemming uten nytt kall", async (provider, status) => {
    const w = services();
    const fake = provider === "stripe" ? w.stripe : w.vipps;
    const intent = await makeIntent(w.finance, provider);
    fake.fail = timeoutError;
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const first = await intentRow(intent.payment_intent_id);
    fake.fail = () => http(status);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError", message: `outcome_unknown:provider_${status}` });
    const after = await intentRow(intent.payment_intent_id);
    expect(after.state).toBe("draft");
    expect(after.submitted_at).toBeNull();
    expect(after.first_submit_attempt_at).toEqual(first.first_submit_attempt_at);
    expect(after.anomaly_flags).toContain("SUBMIT_OUTCOME_UNKNOWN");
    expect((await events(intent.payment_intent_id, "anomaly_flagged")).at(-1)).toContain("tidligere forsøk");
    await forceIntent(intent.payment_intent_id, "first_submit_attempt_at = now() - interval '24 hours'");
    fake.fail = null;
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toThrow("submit_window_expired_reconcile_required");
    expect(fake.createCalls).toHaveLength(2);
  });

  it.each([
    ["en reservasjon uten svar (ingen flagg)", "state = 'submitted', submitted_at = now() - interval '10 minutes', first_submit_attempt_at = now() - interval '10 minutes'"],
    ["en reservasjon uten registrert førstetidspunkt", "state = 'submitted', submitted_at = now() - interval '10 minutes'"],
    ["et utkast med førstetidspunkt", "first_submit_attempt_at = now() - interval '1 hour'"]
  ])("%s: en avvisning gir ukjent utfall og flagg, og førstetidspunktet røres ikke", async (_label, set) => {
    const w = services();
    const intent = await makeIntent(w.finance, "stripe");
    await forceIntent(intent.payment_intent_id, set);
    const before = await intentRow(intent.payment_intent_id);
    w.stripe.fail = () => http(429);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const after = await intentRow(intent.payment_intent_id);
    expect(after.state).toBe("draft");
    expect(after.first_submit_attempt_at).toEqual(before.first_submit_attempt_at);
    expect(after.anomaly_flags).toContain("SUBMIT_OUTCOME_UNKNOWN");
  });

  it("en leverandør uten idempotensnøkkel: et flagget utkast blir stående reservert etter en avvisning (aldri et nytt kall av seg selv)", async () => {
    const w = services();
    const intent = await makeIntent(w.finance, "fiken");
    await forceIntent(intent.payment_intent_id, UNKNOWN);
    w.fiken.fail = () => http(429);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const after = await intentRow(intent.payment_intent_id);
    expect(after.state).toBe("submitted");
    expect(after.anomaly_flags).toEqual(["SUBMIT_OUTCOME_UNKNOWN"]);
    w.fiken.fail = null;
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toThrow("submit_outcome_unknown_reconcile_required");
    expect(w.fiken.calls).toBe(1);
  });

  it("en ren avvisning av det FØRSTE forsøket nullstiller som før (rå feil, intet flagg)", async () => {
    const w = services();
    const intent = await makeIntent(w.finance, "stripe");
    w.stripe.fail = () => http(429);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ message: "provider_429" });
    const after = await intentRow(intent.payment_intent_id);
    expect([after.state, after.submitted_at, after.first_submit_attempt_at]).toEqual(["draft", null, null]);
    expect(after.anomaly_flags).not.toContain("SUBMIT_OUTCOME_UNKNOWN");
  });

  it.each(CHILDREN)("%s: en avvisning på det neste forsøket beholder førstetidspunktet og flagget, og etter vinduet kreves avstemming uten nytt kall", async (kind) => {
    const w = services();
    const c = await child(w, kind);
    c.fake.fail = timeoutError;
    await expect(c.submit()).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const first = await rowOf(c.table, c.column, c.id);
    c.fake.fail = () => http(429);
    await expect(c.submit()).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError", message: "outcome_unknown:provider_429" });
    const after = await rowOf(c.table, c.column, c.id);
    expect(after.state).toBe("draft");
    expect(after.first_submit_attempt_at).toEqual(first.first_submit_attempt_at);
    expect(after.anomaly_flags).toEqual(["SUBMIT_OUTCOME_UNKNOWN"]);
    await force(c.table, c.column, c.id, "first_submit_attempt_at = now() - interval '24 hours'");
    c.fake.fail = null;
    await expect(c.submit()).rejects.toThrow("submit_window_expired_reconcile_required");
    expect(c.calls()).toBe(2);
  });

  it.each(CHILDREN)("%s: en reservasjon uten svar som avvises ved gjenopptakelse blir flagget, ikke nullstilt", async (kind) => {
    const w = services();
    const c = await child(w, kind);
    await force(c.table, c.column, c.id, "state = 'submitted', submitted_at = now() - interval '10 minutes', first_submit_attempt_at = now() - interval '10 minutes'");
    const before = await rowOf(c.table, c.column, c.id);
    c.fake.fail = () => http(429);
    await expect(c.submit()).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const after = await rowOf(c.table, c.column, c.id);
    expect(after.state).toBe("draft");
    expect(after.first_submit_attempt_at).toEqual(before.first_submit_attempt_at);
    expect(after.anomaly_flags).toEqual(["SUBMIT_OUTCOME_UNKNOWN"]);
  });

  it("en sen avvisning av det første kallet rører ikke reservasjonen til et senere kall som fortsatt pågår (intensjon og refusjon)", async () => {
    for (const kind of ["intent", "refund"] as const) {
      const w = services({ timing: { leaseMs: 1 } });
      const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
      let table = "payment_intents", column = "payment_intent_id", id: string, run: () => Promise<unknown>;
      if (kind === "intent") {
        const intent = await makeIntent(w.finance, "stripe");
        id = intent.payment_intent_id;
        run = () => submit(w.finance, id);
        w.stripe.createPaymentIntent = (input) => new Promise((resolve, reject) => {
          pending.push({ resolve: () => resolve({ id: "pi_late", object: "payment_intent", amount: input.amountOre, currency: "nok", status: "requires_payment_method", metadata: {} }), reject });
        });
      } else {
        const c = await child(w, "stripe_refund");
        [table, column, id, run] = [c.table, c.column, c.id, c.submit];
        w.stripe.createRefund = (input) => new Promise((resolve, reject) => {
          pending.push({ resolve: () => resolve({ id: "re_late", object: "refund", amount: input.amountOre, currency: "nok", status: "succeeded", payment_intent: input.stripePaymentIntentId, reason: null }), reject });
        });
      }
      const first = run().catch((e: unknown) => e);
      await waitFor(() => pending.length === 1);
      await sleep(30);
      const second = run();
      await waitFor(() => pending.length === 2);
      const reserved = await rowOf(table, column, id);
      pending[0]!.reject(http(429));
      expect(await first).toMatchObject({ message: "provider_429" });
      const after = await rowOf(table, column, id);
      expect(after.state, kind).toBe("submitted");
      expect(after.first_submit_attempt_at, kind).toEqual(reserved.first_submit_attempt_at);
      expect(after.submitted_at, kind).toEqual(reserved.submitted_at);
      pending[1]!.resolve();
      await second;
      expect((await rowOf(table, column, id)).provider_ref, kind).toBe(kind === "intent" ? "pi_late" : "re_late");
    }
  });

  it("eldre rader med flagg uten førstetidspunkt: ingen ny innsending uten avstemming (intensjon og refusjon)", async () => {
    const w = services();
    const intent = await makeIntent(w.finance, "stripe");
    await forceIntent(intent.payment_intent_id, UNKNOWN);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toThrow("submit_window_expired_reconcile_required");
    const c = await child(w, "vipps_refund");
    await force(c.table, c.column, c.id, UNKNOWN);
    await expect(c.submit()).rejects.toThrow("submit_window_expired_reconcile_required");
    expect(w.stripe.createCalls).toHaveLength(0);
    expect(c.calls()).toBe(0);
    expect((await w.finance.checkSubmitPaymentIntent(TENANT, "business", intent.payment_intent_id))?.checks.reservation).toBe("window_expired");
  });
});

describe("transportenes egne nye forsøk: en senere avvisning opphever ikke et tidligere ubesvart forsøk", () => {
  type Step = number | "refused";
  /** `tokens` styrer Vipps sin token-utveksling (kort levetid = hentes på nytt ved hvert forsøk). */
  function stubFetch(steps: Step[], tokens: number[] = []): void {
    let step = 0;
    let token = 0;
    vi.stubGlobal("fetch", async (url: unknown) => {
      if (String(url).includes("/accesstoken/get")) {
        const status = tokens[token++] ?? 200;
        return new Response(JSON.stringify(status === 200 ? { access_token: fixtureToken("access", "fixture"), expires_in: 30 } : {}), { status });
      }
      const next = steps[step++];
      if (next === "refused") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      return new Response("{}", { status: next ?? 500 });
    });
  }
  const stripeCall = () => new StripeTransport(stripeCreds.secretKey).createPaymentIntent({ amountOre: 100, currency: "NOK", metadata: {}, idempotencyKey: "k-fixture" });
  const vippsCall = () => new VippsTransport("c", vippsCreds.clientSecret, "k", "1", "test").capturePayment({ reference: "ref-fixture", amountOre: 100, currency: "NOK", idempotencyKey: "k-fixture" });

  it.each([
    ["stripe", stripeCall, [500, 429, 429], [], 500], ["stripe", stripeCall, [502, "refused"], [], 502], ["stripe", stripeCall, [429, 429, 429], [], 429], ["stripe", stripeCall, [503, 503, 503], [], 503],
    ["stripe", stripeCall, [429, 500, 429], [], 500], ["vipps", vippsCall, [500, 429, 429], [], 500], ["vipps", vippsCall, [504, "refused"], [], 504], ["vipps", vippsCall, [500], [200, 401], 500],
    ["vipps", vippsCall, [429, 429, 429], [], 429], ["vipps", vippsCall, [429, 500, 429], [], 500]
  ] as Array<[string, () => Promise<unknown>, Step[], number[], number]>)("%s %#: svaret speiler det tidligere ubesvarte forsøket, ellers den siste avvisningen", async (_provider, call, steps, tokens, expected) => {
    stubFetch(steps, tokens);
    await expect(call()).rejects.toMatchObject({ httpStatus: expected });
  });

  it("hele kjeden: 500 fulgt av 429 i samme innsending gir ukjent utfall og beholder førstetidspunktet", async () => {
    const w = services({ stripeFactory: (credentials) => new StripeTransport(credentials.secretKey) });
    const intent = await makeIntent(w.finance, "stripe");
    stubFetch([500, 429, 429]);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const after = await intentRow(intent.payment_intent_id);
    expect(after.state).toBe("draft");
    expect(after.first_submit_attempt_at).not.toBeNull();
    expect(after.anomaly_flags).toContain("SUBMIT_OUTCOME_UNKNOWN");
  });
});

describe("cancel_payment uten leverandørreferanse følger reglene for lokal avbrytelse", () => {
  const vippsCancel = (finance: FinanceService, id: string) => finance.cancelVippsPayment(TENANT, "business", id);

  it("ubesvart forsøk: avslås innenfor vinduet (raden urørt), lukkes etter vinduet med ærlig tekst", async () => {
    const w = services();
    const intent = await makeIntent(w.finance, "vipps");
    w.vipps.fail = timeoutError;
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const before = await intentRow(intent.payment_intent_id);
    await expect(vippsCancel(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "PaymentCancelNeedsProviderError" });
    expect(await intentRow(intent.payment_intent_id)).toEqual(before);
    expect(await events(intent.payment_intent_id, "cancelled")).toEqual([]);
    await forceIntent(intent.payment_intent_id, "first_submit_attempt_at = now() - interval '24 hours'");
    expect((await vippsCancel(w.finance, intent.payment_intent_id)).state).toBe("cancelled");
    expect(await events(intent.payment_intent_id, "cancelled")).toEqual(["Lukket lokalt: utfallet hos leverandøren er UKJENT og må kontrolleres der"]);
    expect(w.vipps.cancelCalls).toHaveLength(0);
  });

  it("aldri innsendt: lokal avbrytelse som før, med Vipps-teksten", async () => {
    const w = services();
    const intent = await makeIntent(w.finance, "vipps");
    expect((await vippsCancel(w.finance, intent.payment_intent_id)).state).toBe("cancelled");
    expect(await events(intent.payment_intent_id, "cancelled")).toEqual(["Kansellert (aldri innsendt til Vipps)"]);
  });
});

describe("banken krever autorisering uten å oppgi betalings-id: utfallet er ukjent", () => {
  it("raden står reservert og flagget, kan verken sendes på nytt eller avbrytes lokalt", async () => {
    const bank = new BankFake();
    const w = services({ bank });
    const intent = await bankIntent(w);
    bank.fail = () => new NeonomicsPaymentAuthorizationRequiredError("payment authorization required");
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    const after = await intentRow(intent.payment_intent_id);
    expect(after.state).toBe("submitted");
    expect(after.first_submit_attempt_at).not.toBeNull();
    expect(after.anomaly_flags).toEqual(["SUBMIT_OUTCOME_UNKNOWN"]);
    expect((await events(intent.payment_intent_id, "anomaly_flagged")).at(-1)).toContain("autorisering uten å oppgi betalings-id");
    bank.fail = null;
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toThrow("submit_outcome_unknown_reconcile_required");
    await expect(cancel(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "PaymentCancelNeedsProviderError" });
    expect(bank.initiations).toBe(1);
  });
});

describe("en reservert innkreving uten leverandørsvar kan lukkes lokalt først etter vinduet", () => {
  const old = "now() - interval '24 hours'";

  it.each(["stripe", "vipps"] as const)("%s: lukkes etter vinduet med flagg og ærlig tekst; en ny innsending gjør ingenting hos leverandøren", async (provider) => {
    const w = services();
    const intent = await makeIntent(w.finance, provider);
    await forceIntent(intent.payment_intent_id, `state = 'submitted', submitted_at = ${old}, first_submit_attempt_at = ${old}`);
    const closed = provider === "vipps" ? await w.finance.cancelVippsPayment(TENANT, "business", intent.payment_intent_id) : await cancel(w.finance, intent.payment_intent_id);
    expect(closed.state).toBe("cancelled");
    expect(closed.anomaly_flags).toContain("SUBMIT_OUTCOME_UNKNOWN");
    expect(await events(intent.payment_intent_id, "cancelled")).toEqual(["Lukket lokalt: utfallet hos leverandøren er UKJENT og må kontrolleres der"]);
    await expect(submit(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "PaymentIntentAlreadySubmittedError" });
    expect(w.stripe.createCalls.length + w.vipps.createCalls.length).toBe(0);
  });

  it.each([
    ["før vinduet", "stripe", "state = 'submitted', submitted_at = now() - interval '1 hour', first_submit_attempt_at = now() - interval '1 hour'"],
    ["et kall pågår (ny lease)", "stripe", `state = 'submitted', submitted_at = now(), first_submit_attempt_at = ${old}`],
    ["ukjent førstetidspunkt", "stripe", `state = 'submitted', submitted_at = ${old}`],
    ["referanse hos leverandøren", "stripe", `state = 'submitted', submitted_at = ${old}, first_submit_attempt_at = ${old}, provider_ref = 'ref-fixture'`],
    ["motstridende leverandørmelding", "vipps", `state = 'submitted', submitted_at = ${old}, first_submit_attempt_at = ${old}, anomaly_flags = '["WEBHOOK_STATE_CONFLICT"]'::jsonb`],
    ["bokføring", "fiken", `state = 'submitted', submitted_at = ${old}, first_submit_attempt_at = ${old}`],
    ["bankbetaling", "neonomics", `state = 'submitted', submitted_at = ${old}, first_submit_attempt_at = ${old}`]
  ] as Array<[string, Provider, string]>)("%s: avslås og raden er urørt", async (_label, provider, set) => {
    const w = services();
    const intent = await makeIntent(w.finance, provider);
    await forceIntent(intent.payment_intent_id, set);
    const before = await intentRow(intent.payment_intent_id);
    await expect(cancel(w.finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "PaymentCancelNeedsProviderError" });
    expect(await intentRow(intent.payment_intent_id)).toEqual(before);
  });
});

describe("avbrytelsen skriver kun når tilstanden er uendret", () => {
  it("endres tilstanden mellom lesingen og skrivingen, avslås avbrytelsen og ingenting lagres", async () => {
    const intent = await makeIntent(services().finance, "stripe");
    let changed = false;
    const pool = {
      connect: async () => {
        const client = await app.connect();
        return {
          query: async (sql: string, params?: unknown[]) => {
            if (!changed && sql.includes("SET state = 'cancelled'")) {
              changed = true;
              await client.query("UPDATE payment_intents SET state = 'submitted' WHERE payment_intent_id = $1", [intent.payment_intent_id]);
            }
            return client.query(sql, params as never);
          },
          release: () => client.release()
        };
      }
    } as unknown as pg.Pool;
    await expect(cancel(services({ pool }).finance, intent.payment_intent_id)).rejects.toMatchObject({ name: "PaymentCancelNeedsProviderError" });
    expect(changed).toBe(true);
    expect((await intentRow(intent.payment_intent_id)).state).toBe("draft");
    expect(await events(intent.payment_intent_id, "cancelled")).toEqual([]);
  });

  it("samtidig avbrytelse og innsending: nøyaktig én av dem vinner", async () => {
    const w = services();
    for (let round = 0; round < 8; round += 1) {
      const intent = await makeIntent(w.finance, "stripe");
      const calls = w.stripe.createCalls.length;
      const [cancelled, sent] = await Promise.allSettled([cancel(w.finance, intent.payment_intent_id), submit(w.finance, intent.payment_intent_id)]);
      const row = await intentRow(intent.payment_intent_id);
      if (row.state === "cancelled") {
        expect([cancelled.status, sent.status, w.stripe.createCalls.length - calls]).toEqual(["fulfilled", "rejected", 0]);
      } else {
        expect([row.state, cancelled.status, sent.status]).toEqual(["provider_acknowledged", "rejected", "fulfilled"]);
      }
    }
  });
});

describe("verktøyteksten", () => {
  it("sier at det er en bekreftet Fiken-postering som kan avbrytes lokalt", () => {
    const finance = services().finance;
    const tool = firstWaveTools({ finance: new FinanceTransport(finance, { getCredentials: async () => fikenCreds }) }).find((t) => t.tool_id === "finance" && t.action === "cancel_payment_intent")!;
    expect(tool.description).toContain("en bekreftet Fiken-postering");
  });
});
