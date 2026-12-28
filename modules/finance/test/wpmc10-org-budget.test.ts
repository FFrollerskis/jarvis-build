import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FinanceOrgAuditType, FinanceOrgSignal, IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type ClassDNotification, type ClassDNotifier } from "@jarvis/tool-gateway";
import {
  FinanceOrgBudgetDeniedError, FinanceService, FinanceTransport, PgFinanceOrgAuditSink, PossibleDuplicatePaymentError,
  type FikenCredentials, type FinanceOrgPort, type PaymentIntent, type StripeCredentials, type VippsCredentials
} from "../src/index.ts";
import { seedPayoutCaps } from "./payout-cap-fixture.ts";
import { FikenFake, StripeFake, VippsFake, timeoutError } from "./wpf1-fakes.ts";

/**
 * WP-MC10 del a: org-budsjettet INNE i finanskjeden, mot ekte embedded Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS), ekte FinanceService og (der det gjelder) ekte ToolGateway med klasse D-pipeline.
 * Kun leverandørgrensen er faket (antall kall telles). Alt er syntetisk. Sesjonens tidssone er bevisst IKKE UTC, så periodene må være UTC uansett.
 * Forbruk er utbetalinger (Fiken/Neonomics); Stripe og Vipps er innkreving fra kunde og veies ikke.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let poolA: pg.Pool;
let poolB: pg.Pool;

const stripeCreds: StripeCredentials = { secretKey: "sk_test_fixture_not_real" };
const fikenCreds: FikenCredentials = { refreshToken: "t-fixture", companySlug: "firma" };
const vippsCreds: VippsCredentials = { clientId: "c", clientSecret: "s-fixture", subscriptionKey: "k", merchantSerialNumber: "1", environment: "test" };
const OWNER = "person-wpmc10-owner";
const RT = "jarvis_wpmc10_rt";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wpmc10-"));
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
  await admin.query(`INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier')`);
  poolA = createPool({ ...base, user: RT, password: "pw2" });
  poolB = createPool({ ...base, user: RT, password: "pw2" });
  poolA.on("error", () => undefined);
  poolB.on("error", () => undefined);
}, 240_000);

afterAll(async () => {
  await poolA?.end();
  await poolB?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

let seq = 0;
async function freshTenant(name: string): Promise<string> {
  seq += 1;
  const tenant = `t-mc10-${name}-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  // WP-SECFIX28 (D-534 b): uten en aktiv dagsgrense nektes hver utgående betaling; romslig grense så org-budsjettet alene avgjør testene under.
  await seedPayoutCaps(admin, [tenant]);
  return tenant;
}

/** WP-SECFIX28: kun kolonnene utbetalingsgrensen leser er lesbare for runtime - en org-budsjettlesing (som trenger flere kolonner) feiler da. */
const PAYOUT_CAP_COLUMNS = "tenant_id, budget_id, version, kind, period, currency, hard_limit_minor, status";
async function onlyPayoutColumnsReadable(run: () => Promise<void>): Promise<void> {
  await admin.query("REVOKE SELECT ON finance_budgets FROM jarvis_app");
  await admin.query(`GRANT SELECT (${PAYOUT_CAP_COLUMNS}) ON finance_budgets TO jarvis_app`);
  try {
    await run();
  } finally {
    await admin.query(`REVOKE SELECT (${PAYOUT_CAP_COLUMNS}) ON finance_budgets FROM jarvis_app`);
    await admin.query("GRANT SELECT ON finance_budgets TO jarvis_app");
  }
}

interface BudgetOver {
  budget_id?: string; hard: number | bigint; soft?: number; provider?: string; category?: string; period?: "month" | "quarter" | "year"; currency?: string; status?: "active" | "retired"; business_unit_id?: string;
}

async function putBudget(tenant: string, over: BudgetOver): Promise<void> {
  const id = over.budget_id ?? "drift";
  const next = (await admin.query("SELECT COALESCE(max(version), 0) + 1 AS v FROM finance_budgets WHERE tenant_id = $1 AND budget_id = $2", [tenant, id])).rows[0].v as number;
  await admin.query(
    `INSERT INTO finance_budgets (tenant_id, budget_id, version, business_unit_id, provider, category, period, currency, hard_limit_minor, soft_limit_minor, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'system:test')`,
    [tenant, id, next, over.business_unit_id ?? null, over.provider ?? null, over.category ?? null, over.period ?? "month", over.currency ?? "NOK", String(over.hard), over.soft === undefined ? null : String(over.soft), over.status ?? "active"]
  );
}

class FakeNotifier implements ClassDNotifier {
  sent: ClassDNotification[] = [];
  ready() { return true; }
  async notify(n: ClassDNotification) { this.sent.push(n); }
}

interface World {
  finance: FinanceService;
  gateway: ToolGateway;
  stripe: StripeFake;
  vipps: VippsFake;
  fiken: FikenFake;
  signals: FinanceOrgSignal[];
  notifier: FakeNotifier;
  identity: IdentityContext;
  tenant: string;
  port: FinanceOrgPort | undefined;
}

interface WireOpts {
  mode?: "off" | "observe" | "enforce";
  pool?: pg.Pool;
  stripe?: StripeFake;
  fiken?: FikenFake;
  submitTiming?: { idempotencyWindowMs: number };
  stripeCredentials?: StripeCredentials | null;
  audit?: FinanceOrgPort["audit"];
  signalSink?: FinanceOrgPort["signals"];
}

function wire(tenant: string, opts: WireOpts = {}): World {
  const pool = opts.pool ?? poolA;
  const stripe = opts.stripe ?? new StripeFake();
  const fiken = opts.fiken ?? new FikenFake();
  const vipps = new VippsFake();
  const signals: FinanceOrgSignal[] = [];
  const notifier = new FakeNotifier();
  const mode = opts.mode ?? "enforce";
  const port: FinanceOrgPort | undefined = mode === "off"
    ? undefined
    : { mode, audit: opts.audit ?? new PgFinanceOrgAuditSink(pool), signals: opts.signalSink ?? { emit: (s) => { signals.push(s); } } };
  const creds = opts.stripeCredentials === undefined ? stripeCreds : opts.stripeCredentials;
  const finance = new FinanceService(
    pool, () => fiken, { getCredentials: async () => creds }, () => stripe, () => "whsec-fixture", () => tenant,
    { getCredentials: async () => vippsCreds }, () => vipps, () => "vipps-fixture", () => tenant,
    undefined, undefined, undefined, undefined, { ...(port === undefined ? {} : { orgFinance: port }), ...(opts.submitTiming === undefined ? {} : { submitTiming: opts.submitTiming }) }
  );
  const table: Record<string, string> = { JARVIS_STRIPE_SECRET_KEY: "sk_test_fixture_not_real", JARVIS_FIKEN_REFRESH_TOKEN: "t-fixture", JARVIS_BUSINESS_INTERNAL_TOKEN: "internal-sentinel" };
  const policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [tenant] }
  });
  const gateway = new ToolGateway(pool, policy, { name: "wpmc10-fixture", get: async (ref: string) => (Object.hasOwn(table, ref) ? table[ref]! : null) }, undefined, undefined, {
    classDPipeline: { enforce: true, notifier },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [tenant], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) }
  });
  for (const tool of firstWaveTools({ finance: new FinanceTransport(finance, { getCredentials: async () => fikenCreds }) })) gateway.register(tool);
  const identity: IdentityContext = { person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-pc", channel: "web", auth_strength: "signed" };
  return { finance, gateway, stripe, vipps, fiken, signals, notifier, identity, tenant, port };
}

const makeIntent = (w: World, amount: number, extra: Record<string, unknown> = {}, space: "business" | "health" | "personal" = "business"): Promise<PaymentIntent> =>
  w.finance.createPaymentIntent(w.tenant, space, {
    idempotency_key: `idem-${randomUUID()}`, purpose: "WPMC10", amount_ore: amount, vendor_name: `Motpart ${randomUUID().slice(0, 8)}`, account_code: "6540", provider: "fiken",
    counter_account_code: "1920", vendor_provider_ref: "kontakt-1", ...extra
  } as never);

const send = (w: World, intent: PaymentIntent, space: "business" | "health" | "personal" = "business") =>
  w.finance.submitPaymentIntent(w.tenant, space, intent.payment_intent_id, { getCredentials: async () => fikenCreds }, OWNER);

/** `ok` eller den interne nektkoden. */
async function verdictOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (err) {
    if (err instanceof FinanceOrgBudgetDeniedError) return err.denyCode;
    throw err;
  }
}

const intentRow = async (id: string): Promise<Record<string, unknown>> => (await admin.query("SELECT * FROM payment_intents WHERE payment_intent_id = $1", [id])).rows[0] as Record<string, unknown>;
const auditRows = async (tenant: string) =>
  (await admin.query("SELECT type, decision, reason, tool_id, action, capability_class, person_id, session_id, device_id, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE 'finance\\_org.%' ORDER BY audit_id", [tenant])).rows as Array<
    { type: FinanceOrgAuditType; decision: string; reason: string; tool_id: string; action: string; capability_class: string; person_id: string; session_id: string | null; device_id: string | null; payload: Record<string, unknown> }>;

/** Setter en rad i en bestemt tilstand (kun tilstandskolonnene; pengekolonnene er uforanderlige). */
async function force(intentId: string, set: string, params: unknown[] = []): Promise<void> {
  await admin.query(`UPDATE payment_intents SET ${set} WHERE payment_intent_id = $1`, [intentId, ...params]);
}

describe("flagg av = main: ingen spørring, blokk, revisjon eller signal", () => {
  it("uten porten sendes en betaling som budsjettet ellers ville nektet, ingen org-budsjettlesing skjer (kun utbetalingsgrensens kolonner er lesbare), forhåndsblokken finnes ikke", async () => {
    const tenant = await freshTenant("off");
    await putBudget(tenant, { hard: 1 });
    await onlyPayoutColumnsReadable(async () => {
      const w = wire(tenant, { mode: "off" });
      const a = await makeIntent(w, 5_000);
      const check = await w.finance.checkSubmitPaymentIntent(tenant, "business", a.payment_intent_id);
      expect(Object.hasOwn(check!.checks, "org_finance")).toBe(false);
      expect(await verdictOf(send(w, a))).toBe("ok");
      expect(w.fiken.calls).toBe(1);
      expect(w.signals).toEqual([]);
      expect(await auditRows(tenant)).toEqual([]);
    });
  });
});

describe("grunnregler (enforce)", () => {
  it("(iv) ingen budsjettrad = ingen grense; likt med taket er lov, ett øre over nektes og etterlater intensjonen urørt uten leverandørkall", async () => {
    const tenant = await freshTenant("basic");
    const w = wire(tenant);
    expect(await verdictOf(send(w, await makeIntent(w, 999_999_999)))).toBe("ok");
    await putBudget(tenant, { budget_id: "tak", hard: 999_999_999 + 1_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 1_000)))).toBe("ok");
    const over = await makeIntent(w, 1);
    expect(await verdictOf(send(w, over))).toBe("budget_exceeded");
    expect(await intentRow(over.payment_intent_id)).toMatchObject({ state: "draft", submitted_at: null, first_submit_attempt_at: null, provider_ref: null });
    expect(w.fiken.calls).toBe(2);
    // feilen kalleren ser er KUN klientkoden
    await expect(send(w, over)).rejects.toMatchObject({ name: "FinanceOrgBudgetDeniedError", message: "finance_budget_exceeded" });
  });

  it("versjonering: høyeste versjon gjelder; en pensjonert versjon er ingen grense; ALLE treffende budsjetter må holde", async () => {
    const tenant = await freshTenant("ver");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 1 });
    await putBudget(tenant, { hard: 100_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 40_000)))).toBe("ok");
    await putBudget(tenant, { budget_id: "aar", period: "year", hard: 60_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 30_000)))).toBe("budget_exceeded");
    await putBudget(tenant, { budget_id: "aar", period: "year", hard: 60_000, status: "retired" });
    expect(await verdictOf(send(w, await makeIntent(w, 30_000)))).toBe("ok");
    expect(await verdictOf(send(w, await makeIntent(w, 30_001)))).toBe("budget_exceeded");
  });

  it("filtrene: leverandør og kategori (firesifret hovedkonto) avgjør både hvem som telles og hvem som treffes", async () => {
    const tenant = await freshTenant("filter");
    const w = wire(tenant);
    await putBudget(tenant, { budget_id: "fiken", provider: "fiken", hard: 10_000 });
    await putBudget(tenant, { budget_id: "kat", category: "6800", hard: 500 });
    // historikk hos en annen leverandør teller verken mot fiken-budsjettet eller mot 6800
    const bank = await makeIntent(w, 50_000, { provider: "neonomics" });
    await force(bank.payment_intent_id, "state = 'provider_acknowledged', first_submit_attempt_at = now()");
    const fiken = (amount: number, account: string) => makeIntent(w, amount, { account_code: account });
    expect(await verdictOf(send(w, await fiken(400, "6800:10001")))).toBe("ok");
    expect(await verdictOf(send(w, await fiken(101, "6800")))).toBe("budget_exceeded");
    expect(await verdictOf(send(w, await fiken(100, "6800")))).toBe("ok");
    expect(await verdictOf(send(w, await fiken(9_400, "6540")))).toBe("ok");
    expect(await verdictOf(send(w, await fiken(101, "6540")))).toBe("budget_exceeded");
    // en betaling hos en annen leverandør treffes ikke av fiken-budsjettet, og en annen kategori ikke av 6800
    const other = await makeIntent(w, 50_000, { provider: "neonomics" });
    expect((await w.finance.checkSubmitPaymentIntent(tenant, "business", other.payment_intent_id))!.checks.org_finance).toMatchObject({ verdict: "allow" });
  });

  it("et kategoribudsjett for en annen leverandør nekter ikke en betaling med en konto som ikke kan leses", async () => {
    const tenant = await freshTenant("cat-other");
    const w = wire(tenant);
    await putBudget(tenant, { provider: "fiken", category: "6540", hard: 1 });
    const bank = await makeIntent(w, 100, { provider: "neonomics", account_code: "kategori-tag" });
    expect((await w.finance.checkSubmitPaymentIntent(tenant, "business", bank.payment_intent_id))!.checks.org_finance).toEqual({ v: 1, mode: "enforce", verdict: "allow", code: null });
    expect(w.signals).toEqual([]);
  });

  it("en kategori-grense med en konto som ikke kan leses som konto nektes (budget_category_unreadable)", async () => {
    const tenant = await freshTenant("cat");
    const w = wire(tenant);
    await putBudget(tenant, { category: "6540", hard: 1_000_000 });
    const free = await makeIntent(w, 100, { provider: "neonomics", account_code: "kategori-tag" });
    expect(await verdictOf(send(w, free))).toBe("budget_category_unreadable");
    expect((await intentRow(free.payment_intent_id))["state"]).toBe("draft");
  });

  it("(iii) valuta som avviker fra et treffende budsjett, en BU-scopet rad og et ulesbart budsjett nektes (feil lukket)", async () => {
    const currency = await freshTenant("cur");
    const a = wire(currency);
    await putBudget(currency, { currency: "EUR", hard: 1_000_000 });
    expect(await verdictOf(send(a, await makeIntent(a, 100)))).toBe("budget_currency_mismatch");
    await expect(send(a, await makeIntent(a, 100))).rejects.toMatchObject({ message: "finance_org_unavailable" });

    const bu = await freshTenant("bu");
    const b = wire(bu);
    await admin.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ($1, $2, 'Enhet')", [`bu-${bu}`, bu]);
    await putBudget(bu, { business_unit_id: `bu-${bu}`, hard: 1_000_000_000 });
    expect(await verdictOf(send(b, await makeIntent(b, 100)))).toBe("budget_scope_unsupported");

    const broken = await freshTenant("broken");
    const c = wire(broken);
    await putBudget(broken, { hard: 1_000_000 });
    await admin.query("REVOKE SELECT ON finance_budgets FROM jarvis_app");
    try {
      const intent = await makeIntent(c, 100);
      expect(await verdictOf(send(c, intent))).toBe("budget_unreadable");
      expect((await intentRow(intent.payment_intent_id))["state"]).toBe("draft");
      expect(c.fiken.calls).toBe(0);
    } finally {
      await admin.query("GRANT SELECT ON finance_budgets TO jarvis_app");
    }
  });

  it("historikk i en annen valuta veksles ikke og telles ikke (dokumentert begrensning)", async () => {
    const tenant = await freshTenant("hist-cur");
    const w = wire(tenant);
    const foreign = await makeIntent(w, 900, { currency: "EUR", provider: "neonomics" });
    await force(foreign.payment_intent_id, "state = 'settled', first_submit_attempt_at = now(), settled_at = now()");
    await putBudget(tenant, { hard: 1_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 1_000)))).toBe("ok");
  });
});

describe("forbruket: tilstander, perioder, rom og utfall", () => {
  it.each([
    ["submitted", "state = 'submitted', first_submit_attempt_at = now()", true],
    ["provider_acknowledged", "state = 'provider_acknowledged', first_submit_attempt_at = now()", true],
    ["settled", "state = 'settled', first_submit_attempt_at = now(), settled_at = now()", true],
    ["submitted uten tidsstempel (gammel rad)", "state = 'submitted'", true],
    ["utkast med ubekreftet forsøk", "first_submit_attempt_at = now()", true],
    ["utkast med ukjent utfall-flagg", "anomaly_flags = '[\"SUBMIT_OUTCOME_UNKNOWN\"]'::jsonb", true],
    ["avbrutt med ukjent utfall", "state = 'cancelled', cancelled_at = now(), anomaly_flags = '[\"SUBMIT_OUTCOME_UNKNOWN\"]'::jsonb", true],
    ["avbrutt, men leverandøren har meldt noe annet", "state = 'cancelled', cancelled_at = now(), anomaly_flags = '[\"WEBHOOK_STATE_CONFLICT\"]'::jsonb", true],
    ["avbrutt lokalt med referanse hos leverandøren uten status", "state = 'cancelled', cancelled_at = now(), provider_ref = 'ref-fixture'", true],
    ["avbrutt lokalt med referanse og åpen status", "state = 'cancelled', cancelled_at = now(), provider_ref = 'ref-fixture', provider_status = 'ACCP'", true],
    ...["canceled", "CANC", "CANCELLED", "TERMINATED", "EXPIRED", "ABORTED", "RJCT"].map((status): [string, string, boolean] =>
      [`avbrutt hos leverandøren (${status})`, `state = 'cancelled', cancelled_at = now(), provider_ref = 'ref-fixture', provider_status = '${status}'`, false]),
    ["feilet, men leverandøren meldte vellykket", "state = 'failed', failed_at = now(), anomaly_flags = '[\"WEBHOOK_STATE_CONFLICT\"]'::jsonb", true],
    ["urørt utkast", "purpose = purpose", false],
    ["avbrutt uten ukjent utfall", "state = 'cancelled', cancelled_at = now()", false],
    ["feilet uten konflikt", "state = 'failed', failed_at = now()", false]
  ] as Array<[string, string, boolean]>)("%s: telles=%s", async (_label, set, counted) => {
    const tenant = await freshTenant("state");
    const w = wire(tenant);
    const old = await makeIntent(w, 1_000);
    await force(old.payment_intent_id, set);
    await putBudget(tenant, { hard: 1_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe(counted ? "budget_exceeded" : "ok");
  });

  it.each([
    ["month", "month", "1 month"], ["quarter", "quarter", "3 months"], ["year", "year", "1 year"]
  ] as const)("perioden %s er UTC-kalender: start telles, ett sekund før gjør ikke, neste periodes start gjør ikke", async (period, unit, step) => {
    const tenant = await freshTenant(`period-${period}`);
    const w = wire(tenant);
    const start = (await admin.query(`SELECT (date_trunc('${unit}', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS t, ((date_trunc('${unit}', now() AT TIME ZONE 'UTC') + interval '${step}') AT TIME ZONE 'UTC') AS u`)).rows[0] as { t: Date; u: Date };
    const at = async (when: Date): Promise<string> => {
      const t = await freshTenant(`p-${period}`);
      const world = wire(t);
      const old = await makeIntent(world, 1_000);
      await force(old.payment_intent_id, "state = 'settled', first_submit_attempt_at = $2", [when]);
      await putBudget(t, { period, hard: 1_000 });
      return verdictOf(send(world, await makeIntent(world, 1)));
    };
    expect(await at(start.t)).toBe("budget_exceeded");
    expect(await at(new Date(start.t.getTime() - 1_000))).toBe("ok");
    expect(await at(new Date(start.u.getTime() - 1_000))).toBe("budget_exceeded");
    expect(await at(start.u)).toBe("ok");
    expect(w.signals).toEqual([]);
  });

  it("alle rom teller (også helse, hentet i egen spørring): en betaling i et annet rom er ikke usynlig for taket; rommet settes tilbake etterpå", async () => {
    const tenant = await freshTenant("space");
    const w = wire(tenant);
    for (const space of ["personal", "health"] as const) {
      const other = await makeIntent(w, 400, {}, space);
      expect(await verdictOf(send(w, other, space))).toBe("ok");
    }
    await putBudget(tenant, { hard: 1_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 201)))).toBe("budget_exceeded");
    const last = await makeIntent(w, 200);
    expect(await verdictOf(send(w, last))).toBe("ok");
    // reservasjonen og hendelsene skrives fortsatt i intensjonens eget rom
    expect((await intentRow(last.payment_intent_id))["memory_space_id"]).toBe("business");
    expect((await admin.query("SELECT count(*)::int AS n FROM payment_intent_events WHERE payment_intent_id = $1 AND memory_space_id <> 'business'", [last.payment_intent_id])).rows[0].n).toBe(0);
  });

  it("ukjent utfall teller alltid (mot andre), et nytt forsøk sender ingenting, og et eget tidligere forsøk telles ikke to ganger", async () => {
    const tenant = await freshTenant("unknown");
    const fiken = new FikenFake();
    const w = wire(tenant, { fiken });
    await putBudget(tenant, { hard: 10_000 });
    const a = await makeIntent(w, 8_000);
    fiken.fail = () => new Error("socket reset before response");
    await expect(send(w, a)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    expect(await intentRow(a.payment_intent_id)).toMatchObject({ state: "submitted" });
    fiken.fail = null;
    // en annen betaling ser det ukjente utfallet
    expect(await verdictOf(send(w, await makeIntent(w, 2_001)))).toBe("budget_exceeded");
    // samme intensjon på nytt: avstemming kreves, ingenting sendes, raden teller fortsatt
    await expect(send(w, a)).rejects.toThrow("submit_outcome_unknown_reconcile_required");
    expect(fiken.calls).toBe(1);
    expect(await verdictOf(send(w, await makeIntent(w, 2_001)))).toBe("budget_exceeded");
    // et utkast med et tidligere forsøk sendes med sitt eget beløp holdt utenfor summen
    const b = await makeIntent(w, 2_000);
    await force(b.payment_intent_id, "first_submit_attempt_at = now() - interval '1 hour'");
    expect((await send(w, b)).state).toBe("provider_acknowledged");
  });

  it("et avvist leverandørkall (not_executed) teller ikke", async () => {
    const tenant = await freshTenant("notexec");
    const fiken = new FikenFake();
    const w = wire(tenant, { fiken });
    await putBudget(tenant, { hard: 1_000 });
    fiken.fail = () => Object.assign(new Error("fiken_bad_request"), { status: 400 });
    await expect(send(w, await makeIntent(w, 1_000))).rejects.toThrow("fiken_bad_request");
    fiken.fail = null;
    expect(await verdictOf(send(w, await makeIntent(w, 1_000)))).toBe("ok");
  });
});

describe("(vi) org-isolasjon", () => {
  it("org A sitt budsjett påvirker og belastes aldri av org B, begge retninger", async () => {
    const a = await freshTenant("iso-a");
    const b = await freshTenant("iso-b");
    const wa = wire(a);
    const wb = wire(b);
    await putBudget(a, { hard: 10_000 });
    expect(await verdictOf(send(wb, await makeIntent(wb, 9_000)))).toBe("ok"); // B har ingen grense
    expect(await verdictOf(send(wa, await makeIntent(wa, 10_000)))).toBe("ok"); // B sitt forbruk teller ikke hos A
    expect(await verdictOf(send(wa, await makeIntent(wa, 1)))).toBe("budget_exceeded");
    await putBudget(b, { hard: 50_000 });
    expect(await verdictOf(send(wb, await makeIntent(wb, 41_000)))).toBe("ok"); // A sitt forbruk teller ikke hos B
    expect(await verdictOf(send(wb, await makeIntent(wb, 1)))).toBe("budget_exceeded");
  });
});

describe("(i) samtidighet: to som hver for seg går, men ikke sammen", () => {
  it("nøyaktig ÉN lykkes (to pooler, reservasjonen bremset av en trigger); den andre nektes og forblir utkast; ett leverandørkall", async () => {
    const tenant = await freshTenant("race");
    const fiken = new FikenFake();
    const w1 = wire(tenant, { pool: poolA, fiken });
    const w2 = wire(tenant, { pool: poolB, fiken });
    await putBudget(tenant, { hard: 10_000 });
    const a = await makeIntent(w1, 6_000);
    const b = await makeIntent(w1, 6_001);
    await admin.query(`CREATE FUNCTION wpmc10_slow_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tenant_id = '${tenant}' AND OLD.state = 'draft' AND NEW.state = 'submitted' THEN PERFORM pg_sleep(0.8); END IF;
        RETURN NEW;
      END $$`);
    await admin.query("CREATE TRIGGER wpmc10_slow BEFORE UPDATE ON payment_intents FOR EACH ROW EXECUTE FUNCTION wpmc10_slow_reservation()");
    try {
      const results = await Promise.all([verdictOf(send(w1, a)), verdictOf(send(w2, b))]);
      expect(results.sort()).toEqual(["budget_exceeded", "ok"]);
      expect(fiken.calls).toBe(1);
      const states = [(await intentRow(a.payment_intent_id))["state"], (await intentRow(b.payment_intent_id))["state"]].sort();
      expect(states).toEqual(["draft", "provider_acknowledged"]);
    } finally {
      await admin.query("DROP TRIGGER wpmc10_slow ON payment_intents");
      await admin.query("DROP FUNCTION wpmc10_slow_reservation()");
    }
  }, 60_000);

  it("fast låserekkefølge (intensjon, duplikatlås, budsjettlås): samtidige duplikater og ulike betalinger via begge veier gir ingen vranglås", async () => {
    const tenant = await freshTenant("locks");
    const w1 = wire(tenant, { pool: poolA });
    const w2 = wire(tenant, { pool: poolB });
    await putBudget(tenant, { hard: 1_000_000 });
    const guard = (w: World, i: PaymentIntent, ack: string[] = []) =>
      w.finance.submitPaymentIntent(tenant, "business", i.payment_intent_id, { getCredentials: async () => fikenCreds }, OWNER, { duplicateGuard: { confirmedDuplicateOf: ack } });
    for (let round = 0; round < 4; round += 1) {
      const vendor = `Dobbel ${randomUUID().slice(0, 6)}`;
      const a = await makeIntent(w1, 500, { vendor_name: vendor });
      const b = await makeIntent(w1, 500, { vendor_name: vendor });
      const c = await makeIntent(w1, 700 + round);
      const d = await makeIntent(w1, 800 + round);
      const settled = await Promise.allSettled([guard(w1, a), guard(w2, b), guard(w1, c), guard(w2, d)]);
      const failures = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected").map((s) => s.reason as Error);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(PossibleDuplicatePaymentError);
    }
    // en bekreftet duplikat teller fortsatt mot budsjettet
    const vendor = `Bekreftet ${randomUUID().slice(0, 6)}`;
    const a = await makeIntent(w1, 600_000, { vendor_name: vendor });
    const b = await makeIntent(w1, 600_000, { vendor_name: vendor });
    expect((await guard(w1, a)).state).toBe("provider_acknowledged");
    await expect(guard(w1, b, [a.payment_intent_id])).rejects.toMatchObject({ denyCode: "budget_exceeded" });
  }, 120_000);
});

describe("(ii) revisjon og signaler", () => {
  it("et avslag gir ÉN revisjonsrad med faste felt og koder (aldri beløp eller mottaker), aktør, sesjon og enhet; signalet har kun de lukkede feltene", async () => {
    const tenant = await freshTenant("audit");
    const w = wire(tenant);
    await putBudget(tenant, { budget_id: "tak", hard: 100 });
    const intent = await makeIntent(w, 5_555);
    expect(await verdictOf(w.finance.submitPaymentIntent(tenant, "business", intent.payment_intent_id, { getCredentials: async () => fikenCreds }, OWNER, { correlation: { sessionId: "s-1", deviceId: "d-1" } }))).toBe("budget_exceeded");
    const rows = await auditRows(tenant);
    expect(rows).toEqual([{
      type: "finance_org.denied", decision: "deny", reason: "budget_exceeded", tool_id: "finance", action: "submit_payment_intent", capability_class: "D", person_id: OWNER, session_id: "s-1", device_id: "d-1",
      payload: { code: "budget_exceeded", payment_intent_id: intent.payment_intent_id, budget_id: "tak", version: 1 }
    }]);
    expect(JSON.stringify(rows)).not.toContain("5555");
    expect(w.signals).toHaveLength(1);
    expect(Object.keys(w.signals[0]!).sort()).toEqual(["at_ms", "budget_id", "code", "mode", "payment_intent_id", "stage", "tenant_id", "type"]);
    expect(w.signals[0]).toMatchObject({ type: "budget_denied", stage: "reservation", mode: "enforce", tenant_id: tenant, payment_intent_id: intent.payment_intent_id, code: "budget_exceeded", budget_id: "tak" });
    expect(JSON.stringify(w.signals)).not.toContain("5555");
  });

  it("uten aktør står aktøren som system; en revisjons- eller signalskriver som feiler endrer aldri avgjørelsen", async () => {
    const tenant = await freshTenant("sinkfail");
    const w = wire(tenant, {
      audit: { record: async () => { throw new Error("audit_down"); } },
      signalSink: { emit: () => { throw new Error("signal_down"); } }
    });
    await putBudget(tenant, { hard: 100 });
    const intent = await makeIntent(w, 101);
    expect(await verdictOf(send(w, intent))).toBe("budget_exceeded");
    expect((await intentRow(intent.payment_intent_id))["state"]).toBe("draft");
    expect(await verdictOf(send(w, await makeIntent(w, 100)))).toBe("ok");

    const tenant2 = await freshTenant("sys");
    const w2 = wire(tenant2);
    await putBudget(tenant2, { hard: 100 });
    const b = await makeIntent(w2, 101);
    expect(await verdictOf(w2.finance.submitPaymentIntent(tenant2, "business", b.payment_intent_id, { getCredentials: async () => null }))).toBe("budget_exceeded");
    expect((await auditRows(tenant2))[0]).toMatchObject({ person_id: "system", session_id: null, device_id: null });
  });

  it("(vii) mykt tak krysset = signal og ingen nekt; eksakt på mykt tak er ikke krysset; avvist reservasjon gir intet mykt signal", async () => {
    const tenant = await freshTenant("soft");
    const w = wire(tenant);
    await putBudget(tenant, { budget_id: "mykt", hard: 10_000, soft: 1_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 1_000)))).toBe("ok");
    expect(w.signals).toEqual([]);
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe("ok");
    expect(w.signals).toMatchObject([{ type: "budget_soft_limit", stage: "reservation", mode: "enforce", code: null, budget_id: "mykt" }]);
    expect(await auditRows(tenant)).toEqual([]);
    w.signals.length = 0;
    const noCreds = wire(tenant);
    await expect(noCreds.finance.submitPaymentIntent(tenant, "business", (await makeIntent(noCreds, 1)).payment_intent_id, { getCredentials: async () => null }, OWNER)).rejects.toMatchObject({ name: "FikenCredentialsUnavailableError" });
    expect(noCreds.signals).toEqual([]);
  });
});

describe("(v) observe endrer aldri utfallet", () => {
  it("samme utfall som AV (sendt, ett leverandørkall), men en would_deny-revisjon og et signal; også når reservasjonen rulles tilbake overlever revisjonen", async () => {
    const tenant = await freshTenant("observe");
    const w = wire(tenant, { mode: "observe" });
    await putBudget(tenant, { budget_id: "tak", hard: 100 });
    const intent = await makeIntent(w, 5_000);
    expect(await verdictOf(send(w, intent))).toBe("ok");
    expect(w.fiken.calls).toBe(1);
    expect(await auditRows(tenant)).toMatchObject([{ type: "finance_org.would_deny", decision: "would_deny", reason: "budget_exceeded" }]);
    expect(w.signals).toMatchObject([{ type: "budget_denied", mode: "observe" }]);

    const rolled = wire(tenant, { mode: "observe" });
    const second = await makeIntent(rolled, 6_000);
    await expect(rolled.finance.submitPaymentIntent(tenant, "business", second.payment_intent_id, { getCredentials: async () => null }, OWNER)).rejects.toMatchObject({ name: "FikenCredentialsUnavailableError" });
    expect((await intentRow(second.payment_intent_id))["state"]).toBe("draft");
    expect((await auditRows(tenant)).filter((r) => r.payload["payment_intent_id"] === second.payment_intent_id)).toHaveLength(1);
  });

  it("et ulesbart budsjett forgifter ikke transaksjonen i observe (betalingen går som uten budsjett)", async () => {
    const tenant = await freshTenant("obs-broken");
    const w = wire(tenant, { mode: "observe" });
    await putBudget(tenant, { hard: 1_000_000 });
    await onlyPayoutColumnsReadable(async () => {
      expect(await verdictOf(send(w, await makeIntent(w, 100)))).toBe("ok");
      expect(w.fiken.calls).toBe(1);
    });
    expect(await auditRows(tenant)).toMatchObject([{ type: "finance_org.would_deny", reason: "budget_unreadable" }]);
  });
});

describe("forhåndsvisningen og gatewayen (klasse D-kjeden)", () => {
  const viaGateway = (w: World, intent: PaymentIntent) =>
    w.gateway.execute({ identity: w.identity, tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: w.tenant, payment_intent_id: intent.payment_intent_id }, idempotency_key: `k-${randomUUID()}` });

  it("enforce: preflight avviser med klientkoden (ingen beløp), leverandøren kalles ikke, og connector-helsen er uendret", async () => {
    const tenant = await freshTenant("gw");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 100 });
    const intent = await makeIntent(w, 101);
    const check = await w.finance.checkSubmitPaymentIntent(tenant, "business", intent.payment_intent_id);
    expect(check!.checks.org_finance).toEqual({ v: 1, mode: "enforce", verdict: "deny", code: "finance_budget_exceeded" });
    expect(JSON.stringify(check!.checks.org_finance)).not.toContain("100");
    expect(await viaGateway(w, intent)).toEqual({ ok: false, reason: "preflight_invalid:finance_budget_exceeded" });
    expect(w.fiken.calls).toBe(0);
    expect(w.signals.filter((s) => s.stage === "preflight").length).toBeGreaterThan(0);
  });

  it("observe: forhåndsvisningen sier would_deny, men gatewayen sender som før", async () => {
    const tenant = await freshTenant("gw-obs");
    const w = wire(tenant, { mode: "observe" });
    await putBudget(tenant, { hard: 100 });
    const intent = await makeIntent(w, 101);
    const check = await w.finance.checkSubmitPaymentIntent(tenant, "business", intent.payment_intent_id);
    expect(check!.checks.org_finance).toEqual({ v: 1, mode: "observe", verdict: "would_deny", code: "finance_budget_exceeded" });
    expect((await viaGateway(w, intent)).ok).toBe(true);
    expect(w.fiken.calls).toBe(1);
    // gatewayens sesjon og enhet følger med til revisjonen
    expect(await auditRows(tenant)).toMatchObject([{ type: "finance_org.would_deny", session_id: `sess-${tenant}`, device_id: "dev-pc", person_id: OWNER }]);
    // blokken finnes ikke for en intensjon som ikke lenger kan sendes (readback)
    expect(Object.hasOwn((await w.finance.checkSubmitPaymentIntent(tenant, "business", intent.payment_intent_id))!.checks, "org_finance")).toBe(false);
  });

  it("enforce innen budsjettet: gatewayen utfører, og blokken sier allow", async () => {
    const tenant = await freshTenant("gw-ok");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 10_000 });
    const intent = await makeIntent(w, 101);
    const check = await w.finance.checkSubmitPaymentIntent(tenant, "business", intent.payment_intent_id);
    expect(check!.checks.org_finance).toEqual({ v: 1, mode: "enforce", verdict: "allow", code: null });
    expect((await viaGateway(w, intent)).ok).toBe(true);
    expect(w.fiken.calls).toBe(1);
  });
});

// Nye regler: retning (innkreving veies ikke), lokal avbrytelse, periodenøkkelen, rekkefølgen mellom portene.
const lease = "state = 'submitted', submitted_at = now() - interval '1 hour', first_submit_attempt_at = now() - interval '1 hour'";
const gatewayRun = (w: World, action: string, intent: PaymentIntent) =>
  w.gateway.execute({ identity: w.identity, tool_id: "finance", action, parameters: { tenant_id: w.tenant, payment_intent_id: intent.payment_intent_id }, idempotency_key: `k-${randomUUID()}` });

describe("retning: innkreving fra kunde (Stripe, Vipps) er ikke forbruk", () => {
  it.each(["enforce", "observe"] as const)("%s: sendes uansett tak, uten blokk, revisjon, signal eller budsjettlåsing, og teller ikke mot utbetalinger", async (mode) => {
    const tenant = await freshTenant("inbound");
    const w = wire(tenant, { mode });
    await putBudget(tenant, { hard: 1, soft: 0 });
    for (const provider of ["stripe", "vipps"] as const) {
      const collect = await makeIntent(w, 50_000, { provider });
      expect(Object.hasOwn((await w.finance.checkSubmitPaymentIntent(tenant, "business", collect.payment_intent_id))!.checks, "org_finance"), provider).toBe(false);
      expect((await send(w, collect)).state, provider).toBe("provider_acknowledged");
    }
    expect(w.stripe.createCalls).toHaveLength(1);
    expect(w.vipps.createCalls).toHaveLength(1);
    expect(w.signals).toEqual([]);
    expect(await auditRows(tenant)).toEqual([]);
    // en utbetaling innenfor taket ser ingenting av innkrevingen
    await putBudget(tenant, { hard: 100 });
    expect(await verdictOf(send(w, await makeIntent(w, 100)))).toBe("ok");
  });

  it("en innkreving med ukjent utfall eller en gjenopptakelse veies heller ikke (også etter at taket er senket)", async () => {
    const tenant = await freshTenant("inbound-resume");
    const stripe = new StripeFake();
    const w = wire(tenant, { stripe });
    await putBudget(tenant, { hard: 1_000_000 });
    const collect = await makeIntent(w, 5_000, { provider: "stripe" });
    stripe.fail = timeoutError;
    await expect(send(w, collect)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    stripe.fail = null;
    const resumed = await makeIntent(w, 5_000, { provider: "stripe" });
    await force(resumed.payment_intent_id, lease);
    await putBudget(tenant, { hard: 1 });
    const preview = await w.finance.checkSubmitPaymentIntent(tenant, "business", resumed.payment_intent_id);
    expect(preview!.checks.reservation).toBe("resumable");
    expect(Object.hasOwn(preview!.checks, "org_finance")).toBe(false);
    expect((await send(w, collect)).state).toBe("provider_acknowledged");
    expect((await send(w, resumed)).state).toBe("provider_acknowledged");
    expect(w.signals).toEqual([]);
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe("ok");
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe("budget_exceeded");
  });
});

describe("gjeldende budsjett gjelder når betalingen utføres", () => {
  it("senket budsjett nekter et nytt forsøk uten leverandørkall; heves (eller pensjoneres) budsjettet, går det gjennom", async () => {
    const tenant = await freshTenant("lowered");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 10_000 });
    const b = await makeIntent(w, 2_000);
    await force(b.payment_intent_id, "first_submit_attempt_at = now() - interval '1 hour'");
    await putBudget(tenant, { hard: 1_000 });
    expect(await verdictOf(send(w, b))).toBe("budget_exceeded");
    expect(w.fiken.calls).toBe(0);
    await putBudget(tenant, { hard: 1_000, status: "retired" });
    expect(await verdictOf(send(w, b))).toBe("ok");
    expect(w.fiken.calls).toBe(1);
  });

  it("finansnødbryteren vinner også i reservasjonen: ingen budsjettrevisjon eller signal", async () => {
    const tenant = await freshTenant("kill");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 100 });
    const b = await makeIntent(w, 101);
    await w.finance.enableKillSwitch(tenant, OWNER, "test");
    await expect(send(w, b)).rejects.toMatchObject({ name: "FinanceKillSwitchActiveError" });
    expect(await auditRows(tenant)).toEqual([]);
    expect(w.signals).toEqual([]);
  });

  it("forhåndsvisningen melder ikke budsjettavslag når nødbryteren eller en uavklart reservasjon er grunnen", async () => {
    const tenant = await freshTenant("preview-order");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 100 });
    const stuck = await makeIntent(w, 101);
    await force(stuck.payment_intent_id, lease);
    const unresolved = await w.finance.checkSubmitPaymentIntent(tenant, "business", stuck.payment_intent_id);
    expect(unresolved!.checks.reservation).toBe("reconcile_required");
    expect(Object.hasOwn(unresolved!.checks, "org_finance")).toBe(false);
    const blocked = await makeIntent(w, 101);
    await w.finance.enableKillSwitch(tenant, OWNER, "test");
    const check = await w.finance.checkSubmitPaymentIntent(tenant, "business", blocked.payment_intent_id);
    expect(check!.checks.kill_switch_active).toBe(true);
    expect(Object.hasOwn(check!.checks, "org_finance")).toBe(false);
    expect(w.signals).toEqual([]);
  });

  it("et avslag i reservasjonen rører ikke connector-helsen", async () => {
    const tenant = await freshTenant("health");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 100 });
    const b = await makeIntent(w, 101);
    const real = w.finance.checkSubmitPaymentIntent.bind(w.finance);
    w.finance.checkSubmitPaymentIntent = async (...args) => {
      const check = await real(...args);
      if (check) delete (check.checks as { org_finance?: unknown }).org_finance;
      return check;
    };
    expect(await gatewayRun(w, "submit_payment_intent", b)).toEqual({ ok: false, reason: "tool_failed:finance_budget_exceeded" });
    expect(w.gateway.health.get("finance")).toBeUndefined();
    expect(w.fiken.calls).toBe(0);
  });
});

describe("periodenøkkelen er den samme for summen og vurderingen", () => {
  const lastMonth = "(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 day') AT TIME ZONE 'UTC'";

  it.each([
    ["kun sendt-tidspunkt forrige måned", `state = 'submitted', submitted_at = ${lastMonth}`, false],
    ["kun oppgjørs-tidspunkt forrige måned", `state = 'settled', settled_at = ${lastMonth}`, false],
    ["kun sendt-tidspunkt nå", "state = 'submitted', submitted_at = now()", true],
    ["kun oppgjørs-tidspunkt nå", "state = 'settled', settled_at = now()", true],
    ["første forsøk forrige måned, oppgjort nå", `state = 'settled', first_submit_attempt_at = ${lastMonth}, settled_at = now()`, false],
    ["ingen tidsstempel", "state = 'settled'", true],
    ["første forsøk forrige måned, sendt-tidspunktet fornyet nå", `state = 'submitted', first_submit_attempt_at = ${lastMonth}, submitted_at = now()`, false],
    ["første forsøk nå, sendt-tidspunktet forrige måned", `state = 'submitted', first_submit_attempt_at = now(), submitted_at = ${lastMonth}`, true]
  ] as Array<[string, string, boolean]>)("%s: telles i inneværende måned=%s", async (_label, set, counted) => {
    const tenant = await freshTenant("key");
    const w = wire(tenant);
    const old = await makeIntent(w, 1_000);
    await force(old.payment_intent_id, set);
    await putBudget(tenant, { hard: 1_000 });
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe(counted ? "budget_exceeded" : "ok");
  });

  it("et forsøk fra forrige periode veies mot DEN perioden (både forhåndsvisningen og reservasjonen), ikke mot inneværende", async () => {
    const full = await freshTenant("resume-old-full");
    const w = wire(full);
    const spentThen = await makeIntent(w, 900);
    await force(spentThen.payment_intent_id, `state = 'settled', first_submit_attempt_at = ${lastMonth}`);
    await putBudget(full, { hard: 1_000 });
    const pending = await makeIntent(w, 200);
    await force(pending.payment_intent_id, `first_submit_attempt_at = ${lastMonth}`);
    expect((await w.finance.checkSubmitPaymentIntent(full, "business", pending.payment_intent_id))!.checks.org_finance).toMatchObject({ verdict: "deny" });
    expect(await verdictOf(send(w, pending))).toBe("budget_exceeded");
    expect(w.fiken.calls).toBe(0);

    const room = await freshTenant("resume-old-room");
    const v = wire(room);
    const spentNow = await makeIntent(v, 900);
    await force(spentNow.payment_intent_id, "state = 'settled', first_submit_attempt_at = now()");
    const noStamp = await makeIntent(v, 900);
    await force(noStamp.payment_intent_id, "state = 'settled'");
    await putBudget(room, { hard: 2_000 });
    const older = await makeIntent(v, 1_200);
    await force(older.payment_intent_id, `first_submit_attempt_at = ${lastMonth}`);
    expect((await v.finance.checkSubmitPaymentIntent(room, "business", older.payment_intent_id))!.checks.org_finance).toMatchObject({ verdict: "allow" });
    expect(await verdictOf(send(v, older))).toBe("ok");
    // nytt utkast uten forsøk veies mot inneværende måned (900 + 900 uten tidsstempel + 201 > 2000)
    expect(await verdictOf(send(v, await makeIntent(v, 201)))).toBe("budget_exceeded");
  });
});

describe("generisk avbrytelse av en betalingsintensjon (kun der ingen penger kan flyttes)", () => {
  const cancel = (w: World, intent: PaymentIntent) => w.finance.cancelPaymentIntent(w.tenant, "business", intent.payment_intent_id, OWNER);
  const refusal = { name: "PaymentCancelNeedsProviderError" };

  it("urørt utkast og en betaling leverandøren har avsluttet kan avbrytes; avbrytelsen teller ikke i budsjettet", async () => {
    const tenant = await freshTenant("cancel-ok");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 1_000 });
    expect((await cancel(w, await makeIntent(w, 900))).state).toBe("cancelled");
    for (const status of ["canceled", "CANC", "CANCELLED", "TERMINATED", "EXPIRED", "ABORTED", "RJCT"]) {
      const sent = await makeIntent(w, 900);
      await force(sent.payment_intent_id, `state = 'provider_acknowledged', provider_ref = 'ref-fixture', provider_status = '${status}', first_submit_attempt_at = now()`);
      expect((await cancel(w, sent)).state, status).toBe("cancelled");
      const events = await admin.query("SELECT summary FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = 'cancelled'", [sent.payment_intent_id]);
      expect(events.rows, status).toEqual([{ summary: "Kansellert lokalt (leverandøren har meldt betalingen avsluttet)" }]);
    }
    expect(await verdictOf(send(w, await makeIntent(w, 1_000)))).toBe("ok");
  });

  it("sendt og bekreftet (penger kan flyttes) avvises med et tydelig avslag; status, budsjett og connector-helse er uendret", async () => {
    const tenant = await freshTenant("cancel-sent");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 1_000 });
    const sent = await makeIntent(w, 1_000, { provider: "neonomics" });
    await force(sent.payment_intent_id, "state = 'provider_acknowledged', provider_ref = 'ref-fixture', provider_status = 'ACCP', first_submit_attempt_at = now()");
    await expect(cancel(w, sent)).rejects.toMatchObject(refusal);
    const viaGateway = await gatewayRun(w, "cancel_payment_intent", sent);
    expect(viaGateway).toEqual({ ok: false, reason: "tool_failed:kan_ikke_avbryte: Penger kan fortsatt flyttes. Avbryt hos leverandør/bank først." });
    expect(w.gateway.health.get("finance")).toBeUndefined();
    expect((await intentRow(sent.payment_intent_id))["state"]).toBe("provider_acknowledged");
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe("budget_exceeded");
  });

  it.each([
    ["innsending i gang", "state = 'submitted', submitted_at = now(), first_submit_attempt_at = now()"],
    ["ukjent utfall hos en leverandør uten idempotens", "state = 'submitted', first_submit_attempt_at = now(), anomaly_flags = '[\"SUBMIT_OUTCOME_UNKNOWN\"]'::jsonb"],
    ["utkast med ukjent utfall", "first_submit_attempt_at = now(), anomaly_flags = '[\"SUBMIT_OUTCOME_UNKNOWN\"]'::jsonb"],
    ["utkast med flagget alene", "anomaly_flags = '[\"SUBMIT_OUTCOME_UNKNOWN\"]'::jsonb"],
    ["utkast med et ubekreftet forsøk", "first_submit_attempt_at = now()"],
    ["utkast med referanse hos leverandøren", "provider_ref = 'ref-fixture'"],
    ["leverandøren har meldt noe annet", "anomaly_flags = '[\"WEBHOOK_STATE_CONFLICT\"]'::jsonb"],
    ["bekreftet med åpen status", "state = 'provider_acknowledged', provider_ref = 'ref-fixture', provider_status = 'ACCP'", "neonomics"],
    ["bekreftet uten status", "state = 'provider_acknowledged', provider_ref = 'ref-fixture'", "neonomics"],
    ["bekreftet uten referanse", "state = 'provider_acknowledged', provider_status = 'CANC'", "neonomics"],
    ["bokføring bekreftet uten referanse", "state = 'provider_acknowledged'"],
    ["bokføring med konflikt", "state = 'provider_acknowledged', provider_ref = 'ref-fixture', anomaly_flags = '[\"WEBHOOK_STATE_CONFLICT\"]'::jsonb"],
    ["avsluttet status, men leverandøren har meldt noe annet", "state = 'provider_acknowledged', provider_ref = 'ref-fixture', provider_status = 'CANC', anomaly_flags = '[\"WEBHOOK_STATE_CONFLICT\"]'::jsonb", "neonomics"],
    ["avsluttet status med leverandørkonflikt", "state = 'provider_acknowledged', provider_ref = 'ref-fixture', provider_status = 'TERMINATED', anomaly_flags = '[\"PROVIDER_STATE_CONFLICT\"]'::jsonb", "vipps"]
  ] as Array<[string, string, string?]>)("%s: avvises og raden er urørt", async (_label, set, provider) => {
    const tenant = await freshTenant("cancel-no");
    const w = wire(tenant);
    const intent = await makeIntent(w, 100, provider === undefined ? {} : { provider });
    await force(intent.payment_intent_id, set);
    const before = await intentRow(intent.payment_intent_id);
    await expect(cancel(w, intent)).rejects.toMatchObject(refusal);
    expect(await intentRow(intent.payment_intent_id)).toEqual(before);
  });

  it("oppgjorte captures (Vipps) stopper avbrytelsen selv om statusen er avsluttet; en oppgjort eller feilet intensjon gir den vanlige overgangsfeilen", async () => {
    const tenant = await freshTenant("cancel-captures");
    const w = wire(tenant);
    const vipps = await makeIntent(w, 1_000, { provider: "vipps" });
    await force(vipps.payment_intent_id, "state = 'provider_acknowledged', provider_ref = 'ref-fixture', provider_status = 'TERMINATED', first_submit_attempt_at = now()");
    await admin.query(
      "INSERT INTO vipps_captures (capture_id, tenant_id, memory_space_id, payment_intent_id, idempotency_key, state, amount_ore, currency) VALUES ($1, $2, 'business', $3, $4, 'settled', 500, 'NOK')",
      [`cap-${randomUUID()}`, tenant, vipps.payment_intent_id, `k-${randomUUID()}`]
    );
    await expect(cancel(w, vipps)).rejects.toMatchObject({ name: "CancelBlockedByCapturesError" });
    expect((await intentRow(vipps.payment_intent_id))["state"]).toBe("provider_acknowledged");
    for (const state of ["settled", "failed"]) {
      const done = await makeIntent(w, 100);
      await force(done.payment_intent_id, `state = '${state}', first_submit_attempt_at = now()`);
      await expect(cancel(w, done)).rejects.toMatchObject({ name: "InvalidPaymentIntentTransitionError" });
    }
  });
});

describe("lokal lukking av en innkreving med ukjent utfall (først etter nytt-forsøk-vinduet)", () => {
  const cancel = (w: World, intent: PaymentIntent) => w.finance.cancelPaymentIntent(w.tenant, "business", intent.payment_intent_id, OWNER);
  const refusal = { name: "PaymentCancelNeedsProviderError" };
  async function unknownDraft(w: World, provider: string, age: string | null, extra = "", flags: string[] = ["SUBMIT_OUTCOME_UNKNOWN"]): Promise<PaymentIntent> {
    const intent = await makeIntent(w, 900, { provider });
    await force(intent.payment_intent_id, `${age === null ? "" : `first_submit_attempt_at = now() - interval '${age}', `}anomaly_flags = '${JSON.stringify(flags)}'::jsonb${extra}`);
    return intent;
  }
  const summaries = async (intent: PaymentIntent) =>
    (await admin.query("SELECT summary FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = 'cancelled'", [intent.payment_intent_id])).rows.map((r) => (r as { summary: string }).summary);

  it.each(["stripe", "vipps"])("%s: før vinduet avslås; etter vinduet lukkes den, flagget beholdes og hendelsen sier ærlig at utfallet er ukjent", async (provider) => {
    const tenant = await freshTenant("close");
    const w = wire(tenant);
    const early = await unknownDraft(w, provider, "22 hours 59 minutes");
    await expect(cancel(w, early)).rejects.toMatchObject(refusal);
    expect((await intentRow(early.payment_intent_id))["state"]).toBe("draft");
    const late = await unknownDraft(w, provider, "23 hours 1 minute");
    await expect(send(w, late)).rejects.toThrow("submit_window_expired_reconcile_required");
    const closed = await cancel(w, late);
    expect(closed.state).toBe("cancelled");
    expect(closed.anomaly_flags).toEqual(["SUBMIT_OUTCOME_UNKNOWN"]);
    expect(await summaries(late)).toEqual(["Lukket lokalt: utfallet hos leverandøren er UKJENT og må kontrolleres der"]);
    expect(w.stripe.createCalls).toHaveLength(0);
    expect(w.vipps.createCalls).toHaveLength(0);
  });

  it("etter vinduet avslås fortsatt: leverandørreferanse, konflikt, ukjent forsøkstidspunkt og leverandører som ikke er innkreving", async () => {
    const tenant = await freshTenant("close-no");
    const w = wire(tenant);
    const unknown = ["SUBMIT_OUTCOME_UNKNOWN"];
    const cases: Array<[string, string | null, string, string[]]> = [
      ["stripe", "48 hours", ", provider_ref = 'ref-fixture'", unknown],
      ["stripe", "48 hours", "", [...unknown, "WEBHOOK_STATE_CONFLICT"]],
      ["vipps", "48 hours", "", [...unknown, "PROVIDER_STATE_CONFLICT"]],
      ["stripe", null, "", unknown],
      ["fiken", "48 hours", "", unknown],
      ["neonomics", "48 hours", "", unknown]
    ];
    for (const [provider, age, extra, flags] of cases) {
      const intent = await unknownDraft(w, provider, age, extra, flags);
      const before = await intentRow(intent.payment_intent_id);
      await expect(cancel(w, intent), `${provider} ${age} ${extra} ${flags.join()}`).rejects.toMatchObject(refusal);
      expect(await intentRow(intent.payment_intent_id)).toEqual(before);
    }
  });

  it("vinduet er det tjenesten selv bruker for et nytt forsøk", async () => {
    const tenant = await freshTenant("close-window");
    const w = wire(tenant, { submitTiming: { idempotencyWindowMs: 60 * 60 * 1000 } });
    expect((await cancel(w, await unknownDraft(w, "stripe", "2 hours"))).state).toBe("cancelled");
    await expect(cancel(w, await unknownDraft(w, "stripe", "30 minutes"))).rejects.toMatchObject(refusal);
  });
});

describe("lokal avbrytelse av en bokføring i Fiken", () => {
  const cancel = (w: World, intent: PaymentIntent) => w.finance.cancelPaymentIntent(w.tenant, "business", intent.payment_intent_id, OWNER);

  it("en bekreftet Fiken-postering kan avbrytes; raden teller fortsatt, og hendelsen sier at bilaget må håndteres i Fiken", async () => {
    const tenant = await freshTenant("fiken-cancel");
    const w = wire(tenant);
    await putBudget(tenant, { hard: 1_000 });
    const booked = await makeIntent(w, 1_000);
    expect((await send(w, booked)).state).toBe("provider_acknowledged");
    expect(await gatewayRun(w, "cancel_payment_intent", booked)).toMatchObject({ ok: true });
    const row = await intentRow(booked.payment_intent_id);
    expect(row["state"]).toBe("cancelled");
    expect(row["provider_ref"]).not.toBeNull();
    const events = await admin.query("SELECT summary FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = 'cancelled'", [booked.payment_intent_id]);
    expect(events.rows).toEqual([{ summary: "Kansellert lokalt: bilaget i Fiken består og må håndteres i Fiken" }]);
    expect(await verdictOf(send(w, await makeIntent(w, 1)))).toBe("budget_exceeded");
    // et gjentatt kall gjør ingenting: ingen ny hendelse, samme tidspunkt
    const again = await cancel(w, booked);
    expect(again.state).toBe("cancelled");
    expect(String(again.cancelled_at)).toBe(String(row["cancelled_at"]));
    expect((await admin.query("SELECT count(*)::int AS n FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = 'cancelled'", [booked.payment_intent_id])).rows[0]).toEqual({ n: 1 });
  });

  it("et ukjent utfall i Fiken avslås med en tekst som gjelder bokføring", async () => {
    const tenant = await freshTenant("fiken-unknown");
    const fiken = new FikenFake();
    const w = wire(tenant, { fiken });
    const booked = await makeIntent(w, 100);
    fiken.fail = () => new Error("socket reset before response");
    await expect(send(w, booked)).rejects.toMatchObject({ name: "ProviderOutcomeUnknownError" });
    await expect(cancel(w, booked)).rejects.toMatchObject({ name: "PaymentCancelNeedsProviderError" });
    expect(await gatewayRun(w, "cancel_payment_intent", booked)).toEqual({ ok: false, reason: "tool_failed:kan_ikke_avbryte: Utfallet i Fiken er ukjent. Kontroller bilaget i Fiken først." });
  });

  it("verktøyteksten beskriver når den lokale avbrytelsen tillates", () => {
    const w = wire("t-verktoytekst");
    const tool = firstWaveTools({ finance: new FinanceTransport(w.finance, { getCredentials: async () => fikenCreds }) }).find((t) => t.tool_id === "finance" && t.action === "cancel_payment_intent")!;
    expect(tool.description).not.toContain("kun gyldig fra draft");
    for (const part of ["LOKALT", "aldri er forsøkt sendt", "meldt avsluttet", "Fiken", "Stripe/Vipps", "nytt-forsøk-vinduet", "Ellers avslås den"]) expect(tool.description, part).toContain(part);
    expect(tool.rollback_procedure).not.toContain("ALDRI innsendt");
  });
});
