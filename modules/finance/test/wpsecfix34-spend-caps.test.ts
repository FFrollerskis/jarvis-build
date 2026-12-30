import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { withMemoryTransaction } from "@jarvis/memory";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools } from "@jarvis/tool-gateway";
import { CARD_INFLIGHT_WAIT_MS, CardService, type UpdateSpendPolicyInput, type WallesterCredentials } from "../src/card-service.ts";
import { FinanceService } from "../src/service.ts";
import { FinancePayoutCapError, createAdSpendCapPort, exposureFrames, exposureIncrease, judgePayoutCap, judgePayoutCaps, minFrames } from "../src/index.ts";
import { classifyProviderFailure } from "../src/submit-guard.ts";
import { wallesterAmountUnit, wallesterEnvironment, wallesterWriteRefusal } from "../src/wallester-amount.ts";
import {
  WallesterApiError, WallesterTransport, createRsaJwtSigner,
  type CreateWallesterCardInput, type WallesterAccountBalance, type WallesterAuthorizationObject, type WallesterCardLimitsApplied, type WallesterCardLimitsInput,
  type WallesterCardObject, type WallesterGateway, type WallesterPage, type WallesterTransactionObject
} from "../src/wallester-transport.ts";
import { WallesterFinanceTransport } from "../src/wallester-tool-transport.ts";
import { parseWallesterEventEnvelope } from "../src/wallester-webhook.ts";
import { putPayoutCap } from "./payout-cap-fixture.ts";

/**
 * WP-SECFIX34 (D-497): den samlede utbetalingsgrensen teller også ØKT EKSPONERING fra kortgrenser (og, gjennom porten, annonsebudsjetter). Ekte embedded Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS), ekte CardService;
 * kun Wallester er faket. Sesjonens tidssone er bevisst IKKE UTC. Alt er syntetisk; beløp er i øre.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let poolA: pg.Pool;
let poolB: pg.Pool;
/** Runtime-rolle med `default_transaction_isolation = repeatable read`: grensen må holde uansett. */
let poolRr: pg.Pool;
const RT = "jarvis_sf34_rt";
const OWNER = "person-sf34-owner";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const creds: WallesterCredentials = { baseUrl: "https://wallester.test", apiKey: ["api", "key", "fixture"].join("-"), sign: createRsaJwtSigner(privateKey), accountId: "wacc-sf34", environment: "sandbox" };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf34-"));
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
  await admin.query(`CREATE FUNCTION sf34_slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$`);
  await admin.query(`CREATE TRIGGER sf34_slow BEFORE INSERT ON finance_payout_cap_reservations FOR EACH ROW WHEN (NEW.tenant_id LIKE 't-sf34-race%') EXECUTE FUNCTION sf34_slow()`);
  poolA = createPool({ ...base, user: RT, password: "pw2" });
  poolB = createPool({ ...base, user: RT, password: "pw2" });
  poolRr = createPool({ ...base, user: `${RT}_rr`, password: "pw3" });
  for (const pool of [poolA, poolB, poolRr]) pool.on("error", () => undefined);
}, 240_000);

afterAll(async () => {
  await Promise.all([poolA?.end(), poolB?.end(), poolRr?.end()]);
  await admin?.end();
  await stop?.();
}, 120_000);
afterEach(() => vi.unstubAllGlobals());

let seq = 0;
async function freshTenant(name: string): Promise<string> {
  seq += 1;
  const tenant = `t-sf34-${name}-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  return tenant;
}
const cap = (tenant: string, hard: number, period: "day" | "month" = "day", currency = "NOK") => putPayoutCap(admin, tenant, { hard, period, currency });

/** Skriptbar Wallester-falsk: alle kall telles. */
class CardGateway implements WallesterGateway {
  readonly creates: CreateWallesterCardInput[] = [];
  readonly pushes: WallesterCardLimitsInput[] = [];
  /** Hvilke deler hver push sendte (`limits`, `security` eller begge). */
  readonly scopes: string[] = [];
  createImpl: () => Promise<WallesterCardObject> = async () => ({ id: `wc-${randomUUID()}`, status: "active", maskedCardNumber: "…1111", accountId: "wacc-sf34", tokenizationStatus: null });
  updateImpl: (limits: WallesterCardLimitsInput) => Promise<WallesterCardLimitsApplied> = async (limits) => ({ ...limits, confirmed: true });
  createCard(input: CreateWallesterCardInput): Promise<WallesterCardObject> { this.creates.push(input); return this.createImpl(); }
  updateCardLimits(_id: string, limits: WallesterCardLimitsInput, _currency?: string, scope = "all"): Promise<WallesterCardLimitsApplied> {
    this.pushes.push(limits);
    this.scopes.push(scope);
    const answer = this.updateImpl(limits);
    // Som den ekte transporten: en ren sikkerhets-push har intet grense-ekko, og en ren grense-push intet kanal-ekko.
    if (scope === "security") return answer.then((r) => ({ ...r, transactionLimitOre: null, dailyLimitOre: null, weeklyLimitOre: null, monthlyLimitOre: null }));
    return scope === "limits" ? answer.then((r) => ({ ...r, atmEnabled: null, onlineEnabled: null, contactlessEnabled: null })) : answer;
  }
  private nope(): never { throw new Error("not_used_in_this_test"); }
  getCard(): Promise<WallesterCardObject> { return this.nope(); }
  activateCard(): Promise<WallesterCardObject> { return this.nope(); }
  blockCard(): Promise<WallesterCardObject> { return this.nope(); }
  unblockCard(): Promise<WallesterCardObject> { return this.nope(); }
  closeCard(): Promise<WallesterCardObject> { return this.nope(); }
  listAuthorizations(): Promise<WallesterPage<WallesterAuthorizationObject>> { return this.nope(); }
  listTransactions(): Promise<WallesterPage<WallesterTransactionObject>> { return this.nope(); }
  getAccountBalance(): Promise<WallesterAccountBalance> { return this.nope(); }
}

interface World {
  tenant: string;
  cards: CardService;
  gw: CardGateway;
  /** Enheten fabrikken fikk pr leverandøroppslag. */
  units: Array<string | undefined>;
}
const WEBHOOK = { username: "sf34-webhook", password: ["sf34", "wh", "fixture"].join("-") };
interface WorldOptions { pool?: pg.Pool; noCredentials?: boolean; gw?: CardGateway; environment?: "sandbox" | "production"; unit?: string; inflightWaitMs?: number; inflightLeaseMs?: number }
const inflightOptions = (opts: { inflightWaitMs?: number; inflightLeaseMs?: number }) => ({ ...(opts.inflightWaitMs !== undefined ? { inflightWaitMs: opts.inflightWaitMs } : {}), ...(opts.inflightLeaseMs !== undefined ? { inflightLeaseMs: opts.inflightLeaseMs } : {}) });
function world(tenant: string, opts: WorldOptions = {}): World {
  const gw = opts.gw ?? new CardGateway();
  const units: Array<string | undefined> = [];
  const environment = opts.environment ?? "sandbox";
  const cards = new CardService(
    opts.pool ?? poolA, { getCredentials: async () => (opts.noCredentials === true ? null : { ...creds, environment }) },
    (_credentials, unit) => { units.push(unit); return gw; }, () => WEBHOOK, () => tenant, { amountUnit: () => opts.unit, ...inflightOptions(opts) }
  );
  return { tenant, cards, gw, units };
}

interface Limits { tx?: number; day?: number; week?: number; month?: number }
async function draft(w: World, limits: Limits, currency = "NOK"): Promise<string> {
  const card = await w.cards.createCard(w.tenant, "business", {
    idempotency_key: `card-${randomUUID()}`, name: "K", purpose: "P", card_type: "virtual", currency,
    ...(limits.tx !== undefined ? { requested_transaction_limit_ore: limits.tx } : {}),
    ...(limits.day !== undefined ? { requested_daily_limit_ore: limits.day } : {}),
    ...(limits.week !== undefined ? { requested_weekly_limit_ore: limits.week } : {}),
    ...(limits.month !== undefined ? { requested_monthly_limit_ore: limits.month } : {})
  }, OWNER);
  return card.card_id;
}
const submit = (w: World, cardId: string) => w.cards.submitCard(w.tenant, "business", cardId, OWNER);
const update = (w: World, cardId: string, input: UpdateSpendPolicyInput) => w.cards.updateSpendPolicy(w.tenant, "business", cardId, input, OWNER);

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

interface LedgerRow { state: string; day_minor: string; month_minor: string; day_frame_minor: string | null; month_frame_minor: string | null; currency: string; subject_kind: string; subject_id: string; action: string; actor_person_id: string | null }
const ledger = async (tenant: string): Promise<LedgerRow[]> =>
  (await admin.query("SELECT state, day_minor::text, month_minor::text, day_frame_minor::text, month_frame_minor::text, currency, subject_kind, subject_id, action, actor_person_id FROM finance_payout_cap_reservations WHERE tenant_id = $1 ORDER BY seq", [tenant])).rows as LedgerRow[];
/** Det reservasjonene teller nå: [døgn, måned] (frigitte teller ikke). */
const counted = async (tenant: string): Promise<[number, number]> => {
  const { rows } = await admin.query("SELECT COALESCE(sum(day_minor), 0)::text AS d, COALESCE(sum(month_minor), 0)::text AS m FROM finance_payout_cap_reservations WHERE tenant_id = $1 AND state <> 'released'", [tenant]);
  const row = rows[0] as { d: string; m: string };
  return [Number(row.d), Number(row.m)];
};
/** Kortet finnes hos leverandøren (Jarvis har sendt det inn) med grensene i `limits`, uten at testen går gjennom taket (tenanten får en romslig grense først). */
async function submitted(w: World, limits: Limits): Promise<string> {
  await cap(w.tenant, 1_000_000_000_000);
  const id = await draft(w, limits);
  await submit(w, id);
  return id;
}
/** Et kort slik det så ut FØR denne pakken: innsendt, men uten en eneste reservasjon eller lagret sendt policy, og hendelsene mangler pakkens merke. */
async function forgetLedger(tenant: string): Promise<void> {
  await admin.query("DELETE FROM finance_payout_cap_reservations WHERE tenant_id = $1", [tenant]);
  await admin.query("UPDATE card_events SET detail = detail - 'rules' WHERE tenant_id = $1 AND event_type = 'limits_requested'", [tenant]);
  await admin.query("UPDATE card_spend_policies SET submitted_policy = NULL WHERE tenant_id = $1", [tenant]);
}
/** Eierens avklaring som databaseadministrator etter en uavklart innsending (FINANCE_D_CHAIN §11.3 A): leverandøren HAR kortet (knytt det) eller har det IKKE (frigi). */
const linkCard = (cardId: string) => admin.query(
  `UPDATE provider_cards SET provider_card_id = $2, provider_account_id = 'wacc-sf34', provider_state = 'unknown', state = 'pending_provider', anomaly_flags = anomaly_flags - 'CARD_SUBMIT_OUTCOME_UNKNOWN', updated_at = now()
    WHERE card_id = $1 AND state = 'draft' AND provider_card_id IS NULL`, [cardId, `wc-linked-${cardId}`]);
const releaseSubmit = (cardId: string) => admin.query(
  `UPDATE provider_cards SET submitted_at = NULL, anomaly_flags = anomaly_flags - 'CARD_SUBMIT_OUTCOME_UNKNOWN', updated_at = now() WHERE card_id = $1 AND state = 'draft' AND provider_card_id IS NULL`, [cardId]);
/** A.1s andre setning: grunnlaget fra det døde forsøket fjernes, bare om frigivelsen har skjedd. */
const clearSubmitted = (cardId: string) => admin.query(
  `UPDATE card_spend_policies SET submitted_policy = NULL, updated_at = now() WHERE card_id = $1
     AND EXISTS (SELECT 1 FROM provider_cards c WHERE c.tenant_id = card_spend_policies.tenant_id AND c.card_id = card_spend_policies.card_id AND c.state = 'draft' AND c.provider_card_id IS NULL AND c.submitted_at IS NULL)`, [cardId]);
const policyRow = async (cardId: string) => (await admin.query("SELECT * FROM card_spend_policies WHERE card_id = $1", [cardId])).rows[0] as Record<string, unknown>;
const cardRow = async (cardId: string) => (await admin.query("SELECT submitted_at, provider_card_id, state, anomaly_flags FROM provider_cards WHERE card_id = $1", [cardId])).rows[0] as Record<string, unknown>;
const audits = async (tenant: string) =>
  (await admin.query("SELECT decision, reason, tool_id, action, capability_class, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'finance.payout_cap_denied' ORDER BY audit_id", [tenant])).rows as Array<{ decision: string; reason: string; tool_id: string; action: string; capability_class: string; person_id: string; payload: Record<string, unknown> }>;

const timeout = (): Error => Object.assign(new Error("fetch failed"), { name: "TimeoutError" });
const rejected = (status = 422): WallesterApiError => new WallesterApiError(`wallester_api_failed_${status}`, status, false);
const failWith = (w: World, err: () => Error): void => { w.gw.updateImpl = async () => { throw err(); }; };
const succeed = (w: World): void => { w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true }); };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Falsk Wallester bak den EKTE transporten: holder sin egen tilstand og husker hvert kall i rekkefølge. `hooks` kan svare i stedet (`null` = vanlig svar). */
function fakeWallester() {
  const state: { daily: number | null; weekly: number | null; transaction: number | null; online: boolean; contactless: boolean; atm: boolean } = { daily: null, weekly: null, transaction: null, online: true, contactless: true, atm: false };
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const hooks: { security?: (body: Record<string, unknown>) => Response | null | Promise<Response | null>; limits?: (body: Record<string, unknown>) => Response | null | Promise<Response | null> } = {};
  const applyLimits = (b: Record<string, unknown>): void => {
    if (b["daily_purchase"] !== undefined) state.daily = b["daily_purchase"] as number;
    if (b["weekly_purchase"] !== undefined) state.weekly = b["weekly_purchase"] as number;
    if (b["transaction_purchase"] !== undefined) state.transaction = b["transaction_purchase"] as number;
  };
  const applySecurity = (b: Record<string, unknown>): void => { state.online = b["internet_purchase_enabled"] as boolean; state.contactless = b["contactless_enabled"] as boolean; state.atm = b["withdrawal_enabled"] as boolean; };
  const stub = async (url: string, init?: { body?: string }): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    const body = (init?.body ? JSON.parse(init.body) : {}) as Record<string, unknown>;
    calls.push({ path, body });
    if (path === "/v1/cards") {
      applyLimits(body["limits"] as Record<string, unknown>);
      applySecurity(body["security"] as Record<string, unknown>);
      return new Response(JSON.stringify({ id: `wc-${randomUUID()}`, status: "active" }));
    }
    const security = path.endsWith("/security");
    const answer = await (security ? hooks.security : hooks.limits)?.(body);
    if (answer) return answer;
    (security ? applySecurity : applyLimits)(body);
    return new Response(JSON.stringify(body));
  };
  /** Delen (`limits`/`security`) i hvert kall etter opprettelsen. */
  const parts = (): string[] => calls.filter((c) => c.path !== "/v1/cards").map((c) => c.path.split("/").at(-1)!);
  return { state, calls, hooks, stub, parts };
}
/** En verden med den EKTE transporten (kun `fetch` er faket). */
function realWorld(tenant: string, opts: { pool?: pg.Pool; unit?: string; inflightWaitMs?: number } = {}): World {
  const cards = new CardService(opts.pool ?? poolA, { getCredentials: async () => ({ ...creds, environment: "sandbox" as const }) }, undefined, () => WEBHOOK, () => tenant, { amountUnit: () => opts.unit ?? "minor", ...inflightOptions(opts) });
  return { tenant, cards, gw: new CardGateway(), units: [] };
}
/** Det som teller for eieren: ønsket, anvendt og status. */
const view = async (cardId: string) => {
  const p = await policyRow(cardId);
  const n = (v: unknown): number | null => (v === null ? null : Number(v));
  return {
    day: [n(p["requested_daily_limit_ore"]), n(p["applied_daily_limit_ore"])], tx: [n(p["requested_transaction_limit_ore"]), n(p["applied_transaction_limit_ore"])],
    online: [p["requested_online_enabled"], p["applied_online_enabled"]], contactless: [p["requested_contactless_enabled"], p["applied_contactless_enabled"]],
    sync: p["sync_state"]
  };
};
/** Holdt leverandørkall: `release()` lar det lykkes (ekko = det som ble sendt), `fail()` lar det feile. */
function held(w: World): { release(): void; fail(err: Error): void } {
  let resolve!: (value: WallesterCardLimitsApplied) => void;
  let reject!: (err: Error) => void;
  let sent!: WallesterCardLimitsInput;
  w.gw.updateImpl = (limits) => new Promise<WallesterCardLimitsApplied>((ok, no) => { sent = limits; resolve = ok; reject = no; });
  return { release: () => resolve({ ...sent, confirmed: true }), fail: (err) => reject(err) };
}

describe("rene rammer og teller (øre)", () => {
  it("dagramme = minste definerte av dag/uke/måned/total; månedsramme = minste av måned, uke×6, dag×31, total; uten noen: ubegrenset", () => {
    expect(exposureFrames({ dayOre: 100n })).toEqual({ dayMinor: 100n, monthMinor: 3_100n });
    expect(exposureFrames({ weekOre: 100n })).toEqual({ dayMinor: 100n, monthMinor: 600n });
    expect(exposureFrames({ monthOre: 100n })).toEqual({ dayMinor: 100n, monthMinor: 100n });
    expect(exposureFrames({ totalOre: 100n })).toEqual({ dayMinor: 100n, monthMinor: 100n });
    expect(exposureFrames({ dayOre: 100n, weekOre: 50n, monthOre: 1_000n })).toEqual({ dayMinor: 50n, monthMinor: 300n });
    expect(exposureFrames({ dayOre: 100n, monthOre: 2_000n })).toEqual({ dayMinor: 100n, monthMinor: 2_000n });
    expect(exposureFrames({ dayOre: null, weekOre: null, monthOre: null })).toEqual({ dayMinor: null, monthMinor: null });
    expect(exposureFrames({})).toEqual({ dayMinor: null, monthMinor: null });
  });

  it("teller = max(0, ny - gammel) pr periode; ukjent gammel = hele den nye; ubegrenset gammel = 0; ubegrenset NY ramme over en begrenset kan ikke telles (null)", () => {
    const f = exposureFrames;
    expect(exposureIncrease(f({ dayOre: 100n }), f({ dayOre: 150n }))).toEqual({ dayMinor: 50n, monthMinor: 1_550n });
    expect(exposureIncrease(f({ dayOre: 150n }), f({ dayOre: 100n }))).toEqual({ dayMinor: 0n, monthMinor: 0n });
    expect(exposureIncrease(f({ dayOre: 100n }), f({ dayOre: 100n, monthOre: 500n }))).toEqual({ dayMinor: 0n, monthMinor: 0n });
    expect(exposureIncrease(null, f({ dayOre: 100n }))).toEqual({ dayMinor: 100n, monthMinor: 3_100n });
    expect(exposureIncrease(f({}), f({ dayOre: 100n }))).toEqual({ dayMinor: 0n, monthMinor: 0n });
    expect(exposureIncrease(f({}), f({}))).toEqual({ dayMinor: 0n, monthMinor: 0n });
    expect(exposureIncrease(f({ dayOre: 1n }), f({}))).toBeNull();
    expect(exposureIncrease(null, f({}))).toBeNull();
  });

  it("minFrames tar det laveste pr periode, og ubegrenset (null) taper mot alt", () => {
    expect(minFrames({ dayMinor: 10n, monthMinor: null }, { dayMinor: null, monthMinor: 5n })).toEqual({ dayMinor: 10n, monthMinor: 5n });
    expect(minFrames({ dayMinor: 7n, monthMinor: 9n }, { dayMinor: 8n, monthMinor: 3n })).toEqual({ dayMinor: 7n, monthMinor: 3n });
  });

  it("vurderingen: dagsgrense påkrevd; hvert vindu veies med sitt tall; et vindu uten økning nektes aldri", () => {
    const day = (limit: bigint, spent: bigint) => ({ period: "day" as const, limitMinor: limit, spentMinor: spent });
    const month = (limit: bigint, spent: bigint) => ({ period: "month" as const, limitMinor: limit, spentMinor: spent });
    expect(judgePayoutCaps([month(100n, 0n)], 1n, 1n)).toBe("payout_cap_missing");
    expect(judgePayoutCaps([day(100n, 40n)], 60n, 1_000n)).toBeNull();
    expect(judgePayoutCaps([day(100n, 40n)], 61n, 0n)).toBe("payout_cap_exceeded");
    expect(judgePayoutCaps([day(100n, 0n), month(1_000n, 0n)], 100n, 1_001n)).toBe("payout_cap_exceeded");
    expect(judgePayoutCaps([day(100n, 0n), month(1_000n, 1_500n)], 100n, 0n)).toBeNull();
    // uten månedstall gjelder samme beløp i begge (utbetalinger)
    expect(judgePayoutCaps([day(100n, 0n), month(50n, 0n)], 60n)).toBe("payout_cap_exceeded");
  });

  it("avslagstekstene holder seg under gatewayens 80 tegn og sier hva eieren skal gjøre", () => {
    const codes = ["payout_cap_missing", "payout_cap_exceeded", "payout_cap_unreadable", "payout_cap_limit_required", "payout_cap_limit_removal"] as const;
    for (const code of codes) {
      for (const subject of ["payout", "card", "ad_budget"] as const) {
        const text = new FinancePayoutCapError(code, "NOK", subject).message;
        expect(text.startsWith(`${code}: `), text).toBe(true);
        expect(text.length, text).toBeLessThanOrEqual(80);
      }
    }
    expect(new FinancePayoutCapError("payout_cap_limit_required", "NOK", "card").message).toContain("sett en");
    expect(new FinancePayoutCapError("payout_cap_missing", "NOK").message).toContain("utbetalingen er ikke sendt");
    expect(new FinancePayoutCapError("payout_cap_missing", "NOK", "card").message).toContain("endringen er ikke sendt");
  });
});

describe("submit_card: kortet opprettes bare innenfor taket", () => {
  it("uten dag-, uke- eller månedsgrense (også med bare per kjøp): «sett en grense», ingen reservasjon, intet leverandørkall", async () => {
    const tenant = await freshTenant("nolimit");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    for (const limits of [{}, { tx: 500 }] as Limits[]) {
      const id = await draft(w, limits);
      expect(await verdictOf(submit(w, id))).toBe("payout_cap_limit_required");
      expect((await cardRow(id))["submitted_at"]).toBeNull();
    }
    expect(w.gw.creates).toHaveLength(0);
    expect(await ledger(tenant)).toEqual([]);
  });

  it("uten dagsgrense i kortets valuta nektes innsendingen (måned alene holder ikke), og en annen valutas grense teller ikke", async () => {
    const tenant = await freshTenant("nocap");
    const w = world(tenant);
    await cap(tenant, 1_000_000, "month", "NOK");
    await cap(tenant, 1_000_000, "day", "SEK");
    const id = await draft(w, { day: 100 });
    expect(await verdictOf(submit(w, id))).toBe("payout_cap_missing");
    expect(w.gw.creates).toHaveLength(0);
    expect(await ledger(tenant)).toEqual([]);
    expect((await cardRow(id))["submitted_at"]).toBeNull();
    const eur = await draft(w, { day: 100 }, "EUR");
    expect(await verdictOf(submit(w, eur))).toBe("payout_cap_missing");
  });

  it("lik grense er lov, ett øre over nektes; vellykket innsending bekrefter reservasjonen med hele rammen", async () => {
    const tenant = await freshTenant("exact");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const big = await draft(w, { day: 1_001 });
    expect(await verdictOf(submit(w, big))).toBe("payout_cap_exceeded");
    expect(await ledger(tenant)).toEqual([]);
    const exact = await draft(w, { day: 1_000 });
    expect(await verdictOf(submit(w, exact))).toBe("ok");
    expect(await ledger(tenant)).toEqual([
      { state: "confirmed", day_minor: "1000", month_minor: "31000", day_frame_minor: "1000", month_frame_minor: "31000", currency: "NOK", subject_kind: "card", subject_id: exact, action: "submit_card", actor_person_id: OWNER }
    ]);
    expect(w.gw.creates).toHaveLength(1);
    const next = await draft(w, { day: 1 });
    expect(await verdictOf(submit(w, next))).toBe("payout_cap_exceeded");
  });

  it("månedsgrensen i taket veier månedsrammen: uke×6, dag×31 og månedens egen", async () => {
    const tenant = await freshTenant("month");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    await cap(tenant, 30_999, "month");
    expect(await verdictOf(submit(w, await draft(w, { day: 1_000 })))).toBe("payout_cap_exceeded");
    expect(await verdictOf(submit(w, await draft(w, { week: 5_000 })))).toBe("ok");
    expect((await ledger(tenant))[0]).toMatchObject({ day_minor: "5000", month_minor: "30000" });
    expect(await verdictOf(submit(w, await draft(w, { month: 1_000 })))).toBe("payout_cap_exceeded");
    expect(await verdictOf(submit(w, await draft(w, { month: 999 })))).toBe("ok");
    expect(await counted(tenant)).toEqual([5_999, 30_999]);
  });

  it("sikkert avslag fra Wallester frigir (kortet kan sendes på nytt); ukjent utfall beholder; manglende legitimasjon frigir", async () => {
    const tenant = await freshTenant("outcome");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await draft(w, { day: 1_000 });
    w.gw.createImpl = async () => { throw rejected(422); };
    await expect(submit(w, id)).rejects.toThrow("wallester_api_failed_422");
    expect((await ledger(tenant))[0]).toMatchObject({ state: "released" });
    expect((await cardRow(id))["submitted_at"]).toBeNull();
    // uten legitimasjon: intet ble sendt
    const offline = world(tenant, { noCredentials: true, gw: w.gw });
    await expect(submit(offline, id)).rejects.toThrow("wallester_credentials_unavailable");
    expect((await ledger(tenant)).map((r) => r.state)).toEqual(["released", "released"]);
    // ukjent utfall: reservasjonen består og fyller taket
    w.gw.createImpl = async () => { throw timeout(); };
    await expect(submit(w, id)).rejects.toThrow(/outcome|unknown/i);
    expect((await ledger(tenant)).map((r) => r.state)).toEqual(["released", "released", "unknown"]);
    expect(await verdictOf(submit(w, await draft(w, { day: 1 })))).toBe("payout_cap_exceeded");
    expect(await counted(tenant)).toEqual([1_000, 31_000]);
  });

  it("leverandøren svarte, men lagringen feilet: reservasjonen beholdes som ukjent", async () => {
    const tenant = await freshTenant("localwrite");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await draft(w, { day: 600 });
    await admin.query(`CREATE FUNCTION sf34_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'sf34 lagring feilet'; END $$`);
    await admin.query(`CREATE TRIGGER sf34_fail BEFORE UPDATE ON provider_cards FOR EACH ROW WHEN (NEW.tenant_id = '${tenant}' AND NEW.provider_card_id IS NOT NULL) EXECUTE FUNCTION sf34_fail()`);
    try {
      await expect(submit(w, id)).rejects.toThrow(/outcome|unknown|local_write/i);
    } finally {
      await admin.query("DROP TRIGGER sf34_fail ON provider_cards");
      await admin.query("DROP FUNCTION sf34_fail()");
    }
    expect((await ledger(tenant))[0]).toMatchObject({ state: "unknown", day_minor: "600" });
  });
});

describe("update_spend_policy: økningen teller, senking teller ikke", () => {
  it("å heve dagsgrensen teller bare økningen (måned ×31); en ny grense utover taket nektes uten å sende eller lagre noe", async () => {
    const tenant = await freshTenant("raise");
    const w = world(tenant);
    await cap(tenant, 1_000_000_000);
    const id = await draft(w, { day: 100 });
    await submit(w, id);
    await putPayoutCap(admin, tenant, { hard: 150 });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 251 }))).toBe("payout_cap_exceeded");
    expect(w.gw.pushes).toHaveLength(0);
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "100", sync_state: "pending" });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 150 }))).toBe("ok");
    expect(w.gw.pushes).toHaveLength(1);
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "confirmed", day_minor: "50", month_minor: "1550", day_frame_minor: "150", month_frame_minor: "4650", action: "update_spend_policy" });
    expect(await counted(tenant)).toEqual([150, 4_650]);
  });

  it("senking, kanaler og en ekstra grense som strammer inn går uten noen grense i taket", async () => {
    const tenant = await freshTenant("lower");
    const w = world(tenant);
    const id = await submitted(w, { day: 1_000, month: 20_000, tx: 500 });
    await putPayoutCap(admin, tenant, { hard: 1, status: "retired", budget_id: "utbetaling-day-nok" });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 900 }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_weekly_limit_ore: 4_000 }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_monthly_limit_ore: 19_000 }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: 900 }))).toBe("ok");
    expect(w.gw.pushes).toHaveLength(5);
    expect(await counted(tenant)).toEqual([1_000, 20_000]);
    expect((await ledger(tenant)).slice(1).every((r) => r.day_minor === "0" && r.month_minor === "0" && r.state === "confirmed")).toBe(true);
    // en ekte økning uten aktiv grense nektes
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 901 }))).toBe("payout_cap_missing");
    expect(w.gw.pushes).toHaveLength(5);
  });

  it("å fjerne en dag-, uke- eller månedsgrense nektes uten å sende noe; et utkast kan endres fritt", async () => {
    const tenant = await freshTenant("remove");
    const w = world(tenant);
    const id = await submitted(w, { day: 1_000, week: 4_000, month: 20_000, tx: 500 });
    for (const input of [{ requested_daily_limit_ore: null }, { requested_weekly_limit_ore: null }, { requested_monthly_limit_ore: null }] as UpdateSpendPolicyInput[]) {
      expect(await verdictOf(update(w, id, input))).toBe("payout_cap_limit_removal");
    }
    expect(w.gw.pushes).toHaveLength(0);
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "1000", requested_weekly_limit_ore: "4000", requested_monthly_limit_ore: "20000" });
    // per kjøp kan heller ikke fjernes på et sendt kort (PATCH utelater null)
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null }))).toBe("payout_cap_limit_removal");
    // utkast: ingenting er sendt ennå
    const only = await draft(w, { day: 100, month: 500 });
    expect(await verdictOf(update(w, only, { requested_monthly_limit_ore: null }))).toBe("ok");
    expect(await policyRow(only)).toMatchObject({ requested_monthly_limit_ore: null });
  });

  it("avslått av Wallester (4xx) frigir; et nytt forsøk teller økningen én gang", async () => {
    const tenant = await freshTenant("rejected");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("wallester_api_failed_400");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "released", day_minor: "200" });
    expect((await policyRow(id))["sync_state"]).toBe("rejected");
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 300 }))).toBe("ok");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "confirmed", day_minor: "200" });
    expect(await counted(tenant)).toEqual([300, 9_300]);
  });

  it("ukjent utfall beholder reservasjonen; samme forsøk om igjen teller ikke en gang til, et avslag på gjentakelsen opphever ikke det ukjente", async () => {
    const tenant = await freshTenant("unknown");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await putPayoutCap(admin, tenant, { hard: 300 });
    w.gw.updateImpl = async () => { throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("fetch failed");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "200", day_frame_minor: "300" });
    expect(await counted(tenant)).toEqual([300, 9_300]);
    // gjentakelsen får plass selv om taket er fullt, og er én rad
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("wallester_api_failed_400");
    expect(await ledger(tenant)).toHaveLength(2);
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "200" });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 300 }))).toBe("ok");
    expect(await ledger(tenant)).toHaveLength(2);
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "confirmed", day_minor: "200" });
    expect(await counted(tenant)).toEqual([300, 9_300]);
  });

  it("et annet mål etter et ukjent forsøk telles for seg (konservativt)", async () => {
    const tenant = await freshTenant("unknown2");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("fetch failed");
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 400 }))).toBe("ok");
    expect((await counted(tenant))[0]).toBe(100 + 200 + 300);
  });

  it("delvis utført (grensene ble endret, kanalene feilet): reservasjonen beholdes", async () => {
    const tenant = await freshTenant("partial");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw Object.assign(rejected(400), { limitsApplied: true }); };
    await expect(update(w, id, { requested_daily_limit_ore: 300, requested_online_enabled: false })).rejects.toThrow("wallester_api_failed_400");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "200" });
    // grensene ER satt hos leverandøren; kanalen ble sikkert avslått
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "300", requested_online_enabled: true });
  });

  it("den ekte transporten merker feilen når grensene ble satt og sikkerhetsinnstillingene feilet (og ikke når grensene selv avslås)", async () => {
    const limits: WallesterCardLimitsInput = { transactionLimitOre: null, dailyLimitOre: 300, weeklyLimitOre: null, monthlyLimitOre: null, atmEnabled: false, onlineEnabled: true, contactlessEnabled: true };
    const transport = new WallesterTransport(creds.baseUrl, creds.apiKey, creds.sign, creds.accountId);
    vi.stubGlobal("fetch", async (url: string) => new Response(String(url).endsWith("/security") ? JSON.stringify({ error: "nei" }) : "{}", { status: String(url).endsWith("/security") ? 400 : 200 }));
    await expect(transport.updateCardLimits("wc-1", limits)).rejects.toMatchObject({ httpStatus: 400, limitsApplied: true });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
    const failed = await transport.updateCardLimits("wc-1", limits).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(WallesterApiError);
    expect((failed as { limitsApplied?: boolean }).limitsApplied).toBeUndefined();
  });

  it("den ekte transporten sender bare den delen det bes om, og bekrefter bare den", async () => {
    const limits: WallesterCardLimitsInput = { transactionLimitOre: null, dailyLimitOre: 300, weeklyLimitOre: null, monthlyLimitOre: null, atmEnabled: false, onlineEnabled: true, contactlessEnabled: true };
    const transport = new WallesterTransport(creds.baseUrl, creds.apiKey, creds.sign, creds.accountId);
    const paths: string[] = [];
    const echo = (url: string): string => (url.endsWith("/security") ? JSON.stringify({ withdrawal_enabled: false, internet_purchase_enabled: true, contactless_enabled: true }) : JSON.stringify({ daily_purchase: 300 }));
    vi.stubGlobal("fetch", async (url: string) => { paths.push(String(url).split("/").at(-1)!); return new Response(echo(String(url)), { status: 200 }); });
    await expect(transport.updateCardLimits("wc-1", limits, "NOK", "security")).resolves.toMatchObject({ confirmed: true });
    await expect(transport.updateCardLimits("wc-1", limits, "NOK", "limits")).resolves.toMatchObject({ confirmed: true, dailyLimitOre: 300 });
    expect(paths).toEqual(["security", "limits"]);
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
    const failed = await transport.updateCardLimits("wc-1", limits, "NOK", "security").catch((err: unknown) => err);
    expect((failed as { limitsApplied?: boolean }).limitsApplied).toBeUndefined();
  });

  it("legitimasjonen mangler ved endringen: intet sendt, reservasjonen frigis", async () => {
    const tenant = await freshTenant("nocreds");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    const offline = world(tenant, { noCredentials: true, gw: w.gw });
    await expect(update(offline, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("wallester_credentials_unavailable");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "released", day_minor: "200" });
  });

  it("svaret kom, men den lokale lagringen feilet: reservasjonen beholdes (ikke en avvisning)", async () => {
    const tenant = await freshTenant("updatelocal");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await admin.query(`CREATE FUNCTION sf34_fail_policy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'sf34 lagring feilet'; END $$`);
    await admin.query(`CREATE TRIGGER sf34_fail_policy BEFORE UPDATE ON card_spend_policies FOR EACH ROW WHEN (NEW.tenant_id = '${tenant}' AND NEW.sync_state = 'applied') EXECUTE FUNCTION sf34_fail_policy()`);
    try {
      await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("sf34 lagring feilet");
    } finally {
      await admin.query("DROP TRIGGER sf34_fail_policy ON card_spend_policies");
      await admin.query("DROP FUNCTION sf34_fail_policy()");
    }
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "200" });
    expect((await policyRow(id))["sync_state"]).toBe("pending");
    expect((await policyRow(id))["inflight_marker"]).toBeNull(); // markøren er sluppet: neste endring går straks
  });

  it("et avslått løft sendes aldri på nytt: en kanal-endring sender bare sikkerhetsinnstillingene, veies ikke og gir ingen reservasjon", async () => {
    const tenant = await freshTenant("repush");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow("wallester_api_failed_400");
    await putPayoutCap(admin, tenant, { hard: 300 });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
    // grense-pushen sendte også kanalene (ingen var ekkoet ennå); sperringen sender bare sikkerhetsinnstillingene
    expect(w.gw.scopes).toEqual(["all", "security"]);
    expect(await ledger(tenant)).toHaveLength(2);
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "100", requested_online_enabled: false, applied_online_enabled: false });
  });

  it("leverandøren ekkoet en lavere grense enn sendt: neste heving telles fra ekkoet", async () => {
    const tenant = await freshTenant("echo");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async (limits) => ({ ...limits, dailyLimitOre: 100, confirmed: false });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "200", state: "unknown" });
    // et løft leverandøren ikke bekrefter blir ikke «ønsket»
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "100", applied_daily_limit_ore: "100", sync_state: "pending" });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "200", state: "confirmed" });
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "300", applied_daily_limit_ore: "300", sync_state: "applied" });
  });

  it("et ukjent senk etterfulgt av en heving regnes fra det laveste Jarvis har forsøkt", async () => {
    const tenant = await freshTenant("lowunknown");
    const w = world(tenant);
    const id = await submitted(w, { day: 500 });
    w.gw.updateImpl = async () => { throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 100 })).rejects.toThrow("fetch failed");
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 500 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "400", month_minor: "12400" });
  });

  it("leverandøren viser en lavere grense enn sist bekreftet (uten å bekrefte): neste heving telles fra ekkoet", async () => {
    const tenant = await freshTenant("echolower");
    const w = world(tenant);
    const id = await submitted(w, { day: 200 });
    w.gw.updateImpl = async (limits) => ({ ...limits, dailyLimitOre: 100, confirmed: false });
    await update(w, id, { requested_daily_limit_ore: 300 });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "200" });
  });

  it("et avslått senk er ikke historikk: neste heving telles fra det leverandøren har", async () => {
    const tenant = await freshTenant("rejlower");
    const w = world(tenant);
    const id = await submitted(w, { day: 200 });
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 100 })).rejects.toThrow("wallester_api_failed_400");
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "200", sync_state: "rejected" });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "100" });
  });

  it("en senking som fortsatt er i luften da en heving bekreftes (utløpt markør), er historikk når den ender ukjent (den kan være anvendt sist)", async () => {
    const tenant = await freshTenant("overlap");
    const w = world(tenant, { inflightLeaseMs: 1 });
    const id = await submitted(w, { day: 200 });
    let fail!: (err: Error) => void;
    w.gw.updateImpl = () => new Promise<WallesterCardLimitsApplied>((_resolve, reject) => { fail = reject; });
    const lower = update(w, id, { requested_daily_limit_ore: 100 });
    await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(1));
    await sleep(20);
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    fail(timeout());
    await expect(lower).rejects.toThrow("fetch failed");
    await update(w, id, { requested_daily_limit_ore: 400 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "300" });
  });

  it("en ukjent rad gjenbrukes bare når rammene er de samme: raden sier alltid hva som faktisk ble sendt", async () => {
    const tenant = await freshTenant("frames");
    const w = world(tenant);
    const id = await submitted(w, { day: 100, month: 3_100 });
    w.gw.updateImpl = async () => { throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow("fetch failed");
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_monthly_limit_ore: 3_000 });
    // det uavklarte løftet sendes ikke på nytt: den uberørte dagsgrensen går med den sist bekreftede
    expect((await ledger(tenant)).map((r) => [r.state, r.day_frame_minor, r.month_frame_minor])).toEqual([["confirmed", "100", "3100"], ["unknown", "200", "3100"], ["confirmed", "100", "3000"]]);
  });

  it("fjerning nektes også når bare leverandørens ekko har grensen (Jarvis har aldri bedt om den)", async () => {
    const tenant = await freshTenant("echoonly");
    const w = world(tenant);
    const id = await submitted(w, { week: 4_000 });
    await admin.query("UPDATE card_spend_policies SET applied_daily_limit_ore = 500 WHERE card_id = $1", [id]);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: null }))).toBe("payout_cap_limit_removal");
    expect(w.gw.pushes).toHaveLength(0);
  });

  it("per kjøp alene teller ikke", async () => {
    const tenant = await freshTenant("pertx");
    const w = world(tenant);
    const id = await submitted(w, { day: 100, tx: 10 });
    await putPayoutCap(admin, tenant, { hard: 1, status: "retired", budget_id: "utbetaling-day-nok" });
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: 100 }))).toBe("ok");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "0", month_minor: "0" });
  });
});

describe("kort fra før denne pakken (ingen reservasjon)", () => {
  it("innsendt uten grenser: den første grensen er en innstramming (teller 0); kanaler går, per kjøp krever en periodegrense", async () => {
    const tenant = await freshTenant("legacyopen");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await admin.query("UPDATE card_spend_policies SET requested_daily_limit_ore = NULL, requested_transaction_limit_ore = 500 WHERE card_id = $1", [id]);
    await forgetLedger(tenant);
    await putPayoutCap(admin, tenant, { hard: 1, status: "retired", budget_id: "utbetaling-day-nok" });
    expect(await verdictOf(update(w, id, { requested_atm_enabled: true }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: 400 }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: 600 }))).toBe("payout_cap_limit_required");
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null }))).toBe("payout_cap_limit_removal");
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 100_000 }))).toBe("ok");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "0", day_frame_minor: "100000" });
  });

  it("innsendt med grenser og ingen senere endring: bare økningen teller", async () => {
    const tenant = await freshTenant("legacyknown");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await forgetLedger(tenant);
    await update(w, id, { requested_daily_limit_ore: 250 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "150", month_minor: "4650" });
  });

  it("endret uten svar siden innsendingen (ukjent hva kortet har): hele den nye grensen teller", async () => {
    const tenant = await freshTenant("legacyunknown");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow("wallester_api_failed_400");
    await forgetLedger(tenant);
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 250 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "250", month_minor: "7750" });
  });

  it("sist avvist, men et tidligere ekko finnes: det laveste av ekkoet og det ønskede gjelder", async () => {
    const tenant = await freshTenant("legacyecho");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 200 });
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 900 })).rejects.toThrow("wallester_api_failed_400");
    await forgetLedger(tenant);
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 900 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "700" });
  });

  it("etter et ukjent senk: det laveste av ekkoet og det ønskede gjelder", async () => {
    const tenant = await freshTenant("legacylower");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 200 });
    w.gw.updateImpl = async () => { throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 100 })).rejects.toThrow("fetch failed");
    await forgetLedger(tenant);
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "200" });
  });

  it("bare uavklarte reservasjoner: det laveste av det gamle Jarvis vet og reservasjonene gjelder", async () => {
    const tenant = await freshTenant("legacyonlyunknown");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 150 });
    await forgetLedger(tenant);
    w.gw.updateImpl = async () => { throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("fetch failed");
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 400 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "250" });
  });

  it("uten innsendingstidspunkt er historikken ukjent: hele den nye grensen teller", async () => {
    const tenant = await freshTenant("legacynotime");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await forgetLedger(tenant);
    await admin.query("UPDATE provider_cards SET submitted_at = NULL WHERE card_id = $1", [id]);
    await update(w, id, { requested_daily_limit_ore: 150 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "150" });
  });
});

describe("strammere går alltid, og et ubekreftet løft blir aldri grunnlag eller liggende", () => {
  const http = (status: number) => (): Error => new WallesterApiError(`wallester_api_failed_${status}`, status, status === 429);
  /** Ingen gyldig grense: enhver økning som veies, nektes. */
  const retireCap = (tenant: string) => putPayoutCap(admin, tenant, { hard: 1, status: "retired", budget_id: "utbetaling-day-nok" });
  const twoDaysLater = (tenant: string) => admin.query("UPDATE finance_payout_cap_reservations SET reserved_at = reserved_at - interval '2 days' WHERE tenant_id = $1", [tenant]);

  it.each([["aldri endret før pakken", false], ["avvist heving før pakken", true]])("et tidsavbrutt løft på et gammelt kort (%s) går ikke gratis ut igjen", async (_name, legacyRejected) => {
    const tenant = await freshTenant("gratis");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    if (legacyRejected) {
      failWith(w, http(400));
      await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow("wallester_api_failed_400");
      // slik koden før pakken etterlot raden
      await admin.query("UPDATE card_spend_policies SET requested_daily_limit_ore = 200 WHERE card_id = $1", [id]);
    }
    await forgetLedger(tenant);
    failWith(w, timeout);
    await expect(update(w, id, { requested_daily_limit_ore: 10_000 })).rejects.toThrow("fetch failed");
    await twoDaysLater(tenant);
    await retireCap(tenant);
    succeed(w);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 10_000 }))).toBe("payout_cap_missing");
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: legacyRejected ? "200" : "100" });
  });

  it.each([["avvist (422)", http(422), "rejected"], ["utsatt (429)", http(429), "pending"], ["uavklart (tidsavbrudd)", timeout, "pending"]])(
    "et løft som ble %s blir ikke liggende i ønsket policy, og ren sperring og senking går selv uten gyldig grense",
    async (_name, fail, syncState) => {
      const tenant = await freshTenant("liggende");
      const w = world(tenant);
      const id = await submitted(w, { day: 100 });
      failWith(w, fail);
      await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow();
      expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "100", sync_state: syncState });
      await retireCap(tenant);
      succeed(w);
      expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
      expect(w.gw.scopes.at(-1)).toBe("security");
      expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 50 }))).toBe("ok");
      expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 50 });
    }
  );

  it.each([["utsatt (429)", http(429)], ["uavklart (tidsavbrudd)", timeout]])("nødbryteren: etter et løft som ble %s sendes aldri den høyere grensen, og ren sperring og senking går", async (_name, fail) => {
    const tenant = await freshTenant("nodbryter");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, fail);
    await expect(update(w, id, { requested_daily_limit_ore: 5_000 })).rejects.toThrow();
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    succeed(w);
    await expect(update(w, id, { requested_daily_limit_ore: 5_000 })).rejects.toThrow(/kill_switch/);
    await expect(update(w, id, { requested_contactless_enabled: true, requested_daily_limit_ore: 50 })).resolves.toBeTruthy(); // kontaktløst er allerede på
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: 1_000 }))).toBe("ok");
    expect(w.gw.pushes.slice(1).every((p) => (p.dailyLimitOre ?? 0) <= 100)).toBe(true);
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 50, transactionLimitOre: 1_000 });
    await expect(update(w, id, { requested_online_enabled: true })).rejects.toThrow(/kill_switch/);
  });

  it("en per-kjøp-grense kan ikke fjernes (PATCH utelater null): den står, og en senere heving er fortsatt en heving", async () => {
    const tenant = await freshTenant("perkjop");
    const w = world(tenant);
    const id = await submitted(w, { day: 100, tx: 50 });
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null }))).toBe("payout_cap_limit_removal");
    expect(w.gw.pushes).toHaveLength(1);
    expect(await policyRow(id)).toMatchObject({ requested_transaction_limit_ore: "50", applied_transaction_limit_ore: "50" });
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    await expect(update(w, id, { requested_transaction_limit_ore: 60 })).rejects.toThrow(/kill_switch/);
  });

  it("en kanal-endring med ukjent utfall står som ventende til en bekreftet grense-endring viser at alt stemmer", async () => {
    const tenant = await freshTenant("kanalstatus");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 80 });
    failWith(w, timeout);
    await expect(update(w, id, { requested_online_enabled: false })).rejects.toThrow();
    expect(await policyRow(id)).toMatchObject({ sync_state: "pending", requested_online_enabled: false });
    succeed(w);
    // en ren kanal-push rydder ikke det uavklarte utfallet
    await update(w, id, { requested_contactless_enabled: false });
    expect(await policyRow(id)).toMatchObject({ sync_state: "pending", applied_online_enabled: false, applied_daily_limit_ore: "80" });
    await update(w, id, { requested_daily_limit_ore: 70 });
    expect(await policyRow(id)).toMatchObject({ sync_state: "applied", applied_daily_limit_ore: "70" });
  });

  it("en uavklart sperring sendes på nytt med neste grense-endring, så raden aldri sier «anvendt» mens kanalen står på hos leverandøren", async () => {
    const tenant = await freshTenant("ventendesperre");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_online_enabled: true });
    expect(await policyRow(id)).toMatchObject({ applied_online_enabled: true });
    failWith(w, timeout);
    await expect(update(w, id, { requested_online_enabled: false })).rejects.toThrow();
    succeed(w);
    await update(w, id, { requested_daily_limit_ore: 80 });
    expect(w.gw.scopes.at(-1)).toBe("all");
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 80, onlineEnabled: false, contactlessEnabled: true });
    expect(await policyRow(id)).toMatchObject({ applied_online_enabled: false, sync_state: "applied" });
    // ingenting uavklart igjen: neste grense-endring sender bare grenser
    await update(w, id, { requested_daily_limit_ore: 70 });
    expect(w.gw.scopes.at(-1)).toBe("limits");
  });

  it("en ren kanal-endring sier ikke «anvendt» så lenge en ukjent kanal ble sendt som av mot ønsket", async () => {
    const tenant = await freshTenant("kanalulik");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, http(429));
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow();
    await forgetLedger(tenant); // slik koden før pakken etterlot kortet: ingen kanal er ekkoet
    succeed(w);
    await update(w, id, { requested_daily_limit_ore: 100 });
    failWith(w, timeout);
    await expect(update(w, id, { requested_atm_enabled: false })).rejects.toThrow();
    await admin.query("UPDATE card_spend_policies SET applied_atm_enabled = NULL, applied_online_enabled = NULL, applied_contactless_enabled = NULL WHERE card_id = $1", [id]);
    succeed(w);
    await update(w, id, { requested_online_enabled: false });
    expect(w.gw.pushes.at(-1)).toMatchObject({ contactlessEnabled: false });
    expect(await policyRow(id)).toMatchObject({ sync_state: "pending", requested_contactless_enabled: true, applied_contactless_enabled: false });
  });

  it("en kanal uten ekko på et gammelt kort regnes som av: å slå den på løsner, og endres en annen kanal sendes den som av", async () => {
    const tenant = await freshTenant("ukjentkanal");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, http(429));
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow();
    await forgetLedger(tenant);
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    succeed(w);
    await expect(update(w, id, { requested_online_enabled: true })).rejects.toThrow(/kill_switch/);
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
    expect(w.gw.pushes.at(-1)).toMatchObject({ onlineEnabled: false, contactlessEnabled: false });
  });

  it("å slå en kanal på står ikke i ønsket policy før leverandøren har bekreftet det", async () => {
    const tenant = await freshTenant("kanalpaa");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_online_enabled: false });
    failWith(w, timeout);
    await expect(update(w, id, { requested_online_enabled: true })).rejects.toThrow();
    expect(await policyRow(id)).toMatchObject({ requested_online_enabled: false });
  });

  it("leverandøren ekkoet en lavere grense enn det senkede tallet: det laveste er det kortet har", async () => {
    const tenant = await freshTenant("lavereekko");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async (limits) => ({ ...limits, dailyLimitOre: 30, confirmed: false });
    await update(w, id, { requested_daily_limit_ore: 50 });
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    succeed(w);
    await expect(update(w, id, { requested_daily_limit_ore: 40 })).rejects.toThrow(/kill_switch/);
  });

  it("et ubekreftet utfall blir aldri bekreftede rammer: en senking per kjøp på et ukjent kort skriver ingen rad", async () => {
    const tenant = await freshTenant("aldribekreftet");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, http(429));
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow();
    await forgetLedger(tenant);
    w.gw.updateImpl = async (limits) => ({ ...limits, dailyLimitOre: null, confirmed: true });
    await update(w, id, { requested_transaction_limit_ore: 50 });
    failWith(w, timeout);
    await expect(update(w, id, { requested_daily_limit_ore: 10_000 })).rejects.toThrow();
    succeed(w);
    await update(w, id, { requested_transaction_limit_ore: 40 });
    expect(await ledger(tenant)).toHaveLength(1);
  });

  it("en endring fra før pakken gjort mens innsendingen pågikk gjør ønsket policy ubrukelig som grunnlag (innsendingstidspunktet overskrives ved fullføring)", async () => {
    const tenant = await freshTenant("underveis");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await forgetLedger(tenant);
    // Slik den gamle koden etterlot det: ønsket hevet under innsendingen (aldri sendt), hendelsen uten merke og FØR fullføringstidspunktet.
    await admin.query("UPDATE card_spend_policies SET requested_daily_limit_ore = 10000 WHERE card_id = $1", [id]);
    await admin.query(
      `INSERT INTO card_events (card_event_id, tenant_id, memory_space_id, card_id, event_type, detail, created_at)
       SELECT 'cev-underveis-' || c.card_id, c.tenant_id, c.memory_space_id, c.card_id, 'limits_requested', '{"requested":{"daily":10000}}'::jsonb, c.submitted_at - interval '5 seconds'
         FROM provider_cards c WHERE c.card_id = $1`,
      [id]
    );
    await putPayoutCap(admin, tenant, { hard: 1 });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 10_000 }))).toBe("payout_cap_exceeded");
  });

  it("transporten kan ikke bygges ved endringen: intet sendt, reservasjonen frigis og ønsket policy står", async () => {
    const tenant = await freshTenant("ingentransport");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    const broken = new CardService(poolA, { getCredentials: async () => ({ ...creds, environment: "sandbox" }) }, () => { throw new Error("signer_init_failed"); }, () => WEBHOOK, () => tenant);
    await expect(broken.updateSpendPolicy(tenant, "business", id, { requested_daily_limit_ore: 500 }, OWNER)).rejects.toThrow("signer_init_failed");
    expect((await ledger(tenant)).map((row) => row.state)).toEqual(["confirmed", "released"]);
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "100" });
  });

  it("en endring som ikke sender noen periodegrense Jarvis kjenner, skriver ingen rammer (ukjent lagres aldri som «ubegrenset»)", async () => {
    const tenant = await freshTenant("tomrad");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, timeout);
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow();
    await forgetLedger(tenant);
    succeed(w);
    expect(await verdictOf(update(w, id, { requested_weekly_limit_ore: null }))).toBe("ok");
    expect(await ledger(tenant)).toHaveLength(0);
  });

  it("en grense fjernet før pakken kan stå hos leverandøren: uten ekko er den ukjent, ikke 0, og hele den nye teller", async () => {
    const tenant = await freshTenant("fjernet");
    const w = world(tenant);
    const id = await submitted(w, { day: 100, week: 500 });
    w.gw.updateImpl = async (limits) => ({ ...limits, dailyLimitOre: null, confirmed: true });
    await update(w, id, { requested_transaction_limit_ore: 50 });
    // slik koden før pakken etterlot raden: dagsgrensen «fjernet» (utelatt i PATCH), og ekkoet viser den ikke
    await admin.query("UPDATE card_spend_policies SET requested_daily_limit_ore = NULL, applied_daily_limit_ore = NULL WHERE card_id = $1", [id]);
    await forgetLedger(tenant);
    succeed(w);
    await update(w, id, { requested_weekly_limit_ore: 400 }); // strammere: går, og sender ingen dagsgrense
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: null, weeklyLimitOre: 400 });
    await retireCap(tenant);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 100 }))).toBe("payout_cap_missing");
  });

  it("gammelt kort sist anvendt uten et eneste ekko: de ønskede verdiene er ikke grunnlag", async () => {
    const tenant = await freshTenant("uekko");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => ({ transactionLimitOre: null, dailyLimitOre: null, weeklyLimitOre: null, monthlyLimitOre: null, atmEnabled: false, onlineEnabled: true, contactlessEnabled: true, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 200 });
    await forgetLedger(tenant);
    // eldre kode merket raden 'applied' selv uten et eneste grense-ekko
    await admin.query("UPDATE card_spend_policies SET sync_state = 'applied' WHERE card_id = $1", [id]);
    expect(await policyRow(id)).toMatchObject({ sync_state: "applied", applied_daily_limit_ore: null });
    succeed(w);
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "300" });
  });

  it("på et gammelt, aldri endret kort går en senking selv etter at et løft er avvist etter pakken", async () => {
    const tenant = await freshTenant("gammelsenk");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await forgetLedger(tenant);
    failWith(w, http(422));
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow("wallester_api_failed_422");
    await retireCap(tenant);
    succeed(w);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 50 }))).toBe("ok");
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 50 });
  });

  it("en endring mens innsendingen er i luften har aldri nådd leverandøren og sendes ikke av seg selv senere", async () => {
    const tenant = await freshTenant("ifarta");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await draft(w, { day: 100 });
    let release!: () => void;
    w.gw.createImpl = () => new Promise<WallesterCardObject>((resolve) => { release = () => resolve({ id: `wc-${randomUUID()}`, status: "active", maskedCardNumber: null, accountId: "wacc-sf34", tokenizationStatus: null }); });
    const sending = submit(w, id);
    await vi.waitFor(() => expect(w.gw.creates).toHaveLength(1));
    await update(w, id, { requested_daily_limit_ore: 10_000 });
    release();
    await sending;
    await retireCap(tenant);
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: 5 }))).toBe("ok");
    // det innsendingen sendte (100), aldri det uavklarte løftet
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, transactionLimitOre: 5 });
  });

  it("en endring som venter på en heving med ukjent utfall, sender aldri hevingen selv", async () => {
    const tenant = await freshTenant("samtidig");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    const push = held(w);
    const raise = update(w, id, { requested_daily_limit_ore: 500 }).catch((err: unknown) => err);
    await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(1));
    succeed(w);
    const next = update(w, id, { requested_transaction_limit_ore: 50 });
    await sleep(300);
    expect(w.gw.pushes).toHaveLength(1);
    push.fail(timeout());
    await raise;
    await next;
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, transactionLimitOre: 50 });
    expect(await policyRow(id)).toMatchObject({ requested_daily_limit_ore: "100", requested_transaction_limit_ore: "50" });
  });
});

describe("taket er felles, samtidig og pr organisasjon", () => {
  it("kort og utbetalinger deler taket begge veier", async () => {
    const tenant = await freshTenant("shared");
    const w = world(tenant);
    await cap(tenant, 1_000);
    await submit(w, await draft(w, { day: 600 }));
    const payment = (amountMinor: bigint) =>
      withMemoryTransaction(poolA, tenant, ["business"], (client) => judgePayoutCap(client, tenant, { kind: "payment_intent", id: "ingen", amountMinor, currency: "NOK" }), { isolation: "read committed" });
    expect(await payment(400n)).toBeNull();
    expect(await payment(401n)).toBe("payout_cap_exceeded");
    await admin.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, state, purpose, amount_ore, currency, vendor_name, account_code, submitted_at, first_submit_attempt_at)
       VALUES ($1, $2, $1, 'submitted', 'p', 350, 'NOK', 'v', '6540', now(), now())`,
      [`pi-${randomUUID()}`, tenant]
    );
    expect(await verdictOf(submit(w, await draft(w, { day: 51 })))).toBe("payout_cap_exceeded");
    expect(await verdictOf(submit(w, await draft(w, { day: 50 })))).toBe("ok");
  });

  it("reservasjoner fra et annet UTC-døgn teller ikke i døgnet, men i måneden til måneden skifter", async () => {
    const tenant = await freshTenant("window");
    const w = world(tenant);
    await cap(tenant, 1_000);
    await submit(w, await draft(w, { day: 1_000 }));
    await admin.query("UPDATE finance_payout_cap_reservations SET reserved_at = (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 microsecond' WHERE tenant_id = $1", [tenant]);
    expect(await verdictOf(submit(w, await draft(w, { day: 1_000 })))).toBe("ok");
    await admin.query("UPDATE finance_payout_cap_reservations SET reserved_at = (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 microsecond' WHERE tenant_id = $1", [tenant]);
    await cap(tenant, 31_000, "month");
    expect(await verdictOf(submit(w, await draft(w, { day: 1_000 })))).toBe("ok");
    expect(await verdictOf(submit(w, await draft(w, { day: 1 })))).toBe("payout_cap_exceeded");
  });

  it("to samtidige innsendinger mot samme tak: nøyaktig én slipper gjennom", async () => {
    const tenant = await freshTenant("race-submit");
    const a = world(tenant, { pool: poolA });
    const b = world(tenant, { pool: poolB });
    await cap(tenant, 1_000);
    const first = await draft(a, { day: 600 });
    const second = await draft(b, { day: 600 });
    const results = await Promise.all([verdictOf(submit(a, first)), verdictOf(submit(b, second))]);
    expect(results.sort()).toEqual(["ok", "payout_cap_exceeded"]);
    expect(await counted(tenant)).toEqual([600, 18_600]);
    expect(a.gw.creates.length + b.gw.creates.length).toBe(1);
  });

  it("to samtidige hevinger av to kort mot samme rest: nøyaktig én slipper gjennom", async () => {
    const tenant = await freshTenant("race-update");
    const a = world(tenant, { pool: poolA });
    const b = world(tenant, { pool: poolB });
    const one = await submitted(a, { day: 100 });
    const two = await submitted(b, { day: 100 });
    await putPayoutCap(admin, tenant, { hard: 700 });
    const results = await Promise.all([verdictOf(update(a, one, { requested_daily_limit_ore: 500 })), verdictOf(update(b, two, { requested_daily_limit_ore: 500 }))]);
    expect(results.sort()).toEqual(["ok", "payout_cap_exceeded"]);
    expect((await counted(tenant))[0]).toBe(600);
  });

  it("holder også når tilkoblingen ellers kjører repeatable read", async () => {
    const tenant = await freshTenant("race-rr");
    const w = world(tenant, { pool: poolRr });
    await cap(tenant, 1_000);
    const id = await draft(w, { day: 600 });
    expect(await verdictOf(submit(w, id))).toBe("ok");
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 1_200 }))).toBe("payout_cap_exceeded");
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 1_000 }))).toBe("ok");
  });

  it("to organisasjoner: den ene sin grense og sitt forbruk angår aldri den andre, og radene er usynlige på tvers", async () => {
    const a = await freshTenant("orga");
    const b = await freshTenant("orgb");
    const wa = world(a);
    const wb = world(b);
    await cap(a, 1_000);
    await submit(wa, await draft(wa, { day: 1_000 }));
    expect(await verdictOf(submit(wb, await draft(wb, { day: 1 })))).toBe("payout_cap_missing");
    await cap(b, 1_000);
    expect(await verdictOf(submit(wb, await draft(wb, { day: 1_000 })))).toBe("ok");
    expect(await counted(a)).toEqual([1_000, 31_000]);
    const visible = await withMemoryTransaction(poolA, b, ["business"], async (client) => (await client.query("SELECT tenant_id FROM finance_payout_cap_reservations")).rows.map((r) => (r as { tenant_id: string }).tenant_id));
    expect(visible).toEqual([b]);
    // rom-policyen: uten rommet er raden ikke synlig i det hele tatt
    const otherRoom = await withMemoryTransaction(poolA, b, ["personal"], async (client) => (await client.query("SELECT 1 FROM finance_payout_cap_reservations")).rowCount);
    expect(otherRoom).toBe(0);
    // og en rad kan ikke skrives inn i en annen organisasjon
    await expect(
      withMemoryTransaction(poolA, b, ["business"], (client) =>
        client.query(
          `INSERT INTO finance_payout_cap_reservations (reservation_id, tenant_id, memory_space_id, subject_kind, subject_id, tool_id, action, currency, day_minor, month_minor)
           VALUES ('x-cross', $1, 'business', 'card', 'card-x', 'finance_wallester', 'submit_card', 'NOK', 1, 1)`,
          [a]
        )
      )
    ).rejects.toThrow(/row-level security/);
  });
});

describe("revisjon og verktøyveien", () => {
  it("hvert avslag gir én revisjonsrad uten beløp eller grense; tillatte kort gir ingen", async () => {
    const tenant = await freshTenant("audit");
    const w = world(tenant);
    await cap(tenant, 777_000);
    const id = await draft(w, { day: 123_456 });
    await submit(w, id);
    expect(await audits(tenant)).toEqual([]);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 999_999 }))).toBe("payout_cap_exceeded");
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: null }))).toBe("payout_cap_limit_removal");
    const rows = await audits(tenant);
    expect(rows).toEqual([
      { decision: "deny", reason: "payout_cap_exceeded", tool_id: "finance_wallester", action: "update_spend_policy", capability_class: "D", person_id: OWNER, payload: { code: "payout_cap_exceeded", currency: "NOK", subject_kind: "card", subject_id: id } },
      { decision: "deny", reason: "payout_cap_limit_removal", tool_id: "finance_wallester", action: "update_spend_policy", capability_class: "D", person_id: OWNER, payload: { code: "payout_cap_limit_removal", currency: "NOK", subject_kind: "card", subject_id: id } }
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/123456|999999|777000/);
  });

  it("ventetiden på en annen push lar minst fem sekunder av verktøyets tidsfrist til leverandørkallet", () => {
    const tools = firstWaveTools({ finance_wallester: new WallesterFinanceTransport(world("t-sf34-frist").cards) });
    const tool = tools.find((t) => t.tool_id === "finance_wallester" && t.action === "update_spend_policy")!;
    expect(CARD_INFLIGHT_WAIT_MS + 5_000).toBeLessThanOrEqual(tool.timeout_ms);
  });

  it("gjennom ToolGateway: grensekoden kommer ut, leverandøren kalles ikke og connector-helsen røres ikke", async () => {
    const tenant = await freshTenant("gateway");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await putPayoutCap(admin, tenant, { hard: 50 });
    const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [tenant] } });
    const table: Record<string, string> = { JARVIS_WALLESTER_PRIVATE_KEY_PEM: "not-a-real-wallester-key", JARVIS_BUSINESS_INTERNAL_TOKEN: "internal-sentinel" };
    const gateway = new ToolGateway(poolA, policy, { name: "sf34-fixture", get: async (ref: string) => (Object.hasOwn(table, ref) ? table[ref]! : null) }, undefined, undefined, {
      credentialBinding: { owner_person_id: OWNER, owner_tenants: [tenant], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) }
    });
    for (const tool of firstWaveTools({ finance_wallester: new WallesterFinanceTransport(w.cards) })) gateway.register(tool);
    const identity: IdentityContext = { person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-pc", channel: "web", auth_strength: "signed" };
    const result = await gateway.execute({ identity, tool_id: "finance_wallester", action: "update_spend_policy", parameters: { tenant_id: tenant, card_id: id, daily_limit_ore: 200 }, idempotency_key: `k-${randomUUID()}` });
    expect(result).toEqual({ ok: false, reason: "tool_failed:payout_cap_exceeded: utbetalingsgrensen for NOK er nådd - endringen ikke sendt" });
    expect(w.gw.pushes).toHaveLength(0);
    expect(gateway.health.get("finance_wallester")).toBeUndefined();
  });
});

describe("porten for annonsebudsjetter (samme tak)", () => {
  const port = () => createAdSpendCapPort(poolA);
  const request = (tenant: string, extra: Record<string, unknown> = {}) => ({
    tenantId: tenant, memorySpaceId: "business" as const, toolId: "growth_googleads", action: "set_campaign_budget", subjectId: "googleads:1234567890:campaign:101:budget", currency: "NOK" as string | null,
    before: { dayOre: 1_000n }, after: { dayOre: 1_500n }, actorPersonId: OWNER, ...extra
  });

  it("taket gjelder på tvers av minneområder: annonseøkninger i ett rom og kortgrenser i et annet teller i samme sum", async () => {
    const tenant = await freshTenant("spaces");
    await cap(tenant, 1_000);
    await (await port().reserve(request(tenant, { memorySpaceId: "personal", after: { dayOre: 1_600n } })))!.confirm();
    const w = world(tenant);
    expect(await verdictOf(submit(w, await draft(w, { day: 600 })))).toBe("payout_cap_exceeded");
    expect(await verdictOf(submit(w, await draft(w, { day: 300 })))).toBe("ok");
    await expect(port().reserve(request(tenant, { memorySpaceId: "home", after: { dayOre: 1_200n } }))).rejects.toMatchObject({ denyCode: "payout_cap_exceeded" });
  });

  it("økningen reserveres (måned ×31), bekreftes eller frigis; ingen økning gir ingen reservasjon og krever ikke tak", async () => {
    const tenant = await freshTenant("port");
    expect(await port().reserve(request(tenant, { after: { dayOre: 900n } }))).toBeNull();
    expect(await port().reserve(request(tenant, { after: { dayOre: 1_000n } }))).toBeNull();
    expect(await ledger(tenant)).toEqual([]);
    await expect(port().reserve(request(tenant))).rejects.toMatchObject({ denyCode: "payout_cap_missing" });
    await cap(tenant, 500);
    const hold = await port().reserve(request(tenant));
    expect((await ledger(tenant))[0]).toMatchObject({ state: "reserved", day_minor: "500", month_minor: "15500", day_frame_minor: "1500", subject_kind: "ad_budget" });
    await hold!.release();
    expect((await ledger(tenant))[0]).toMatchObject({ state: "released" });
    const second = await port().reserve(request(tenant));
    await second!.confirm();
    await second!.release();
    expect((await ledger(tenant))[1]).toMatchObject({ state: "confirmed" });
  });

  it("ukjent utfall: raden står; samme mål om igjen gjenbruker den, et avslag på gjentakelsen setter den tilbake til ukjent", async () => {
    const tenant = await freshTenant("portunknown");
    await cap(tenant, 500);
    const first = await port().reserve(request(tenant));
    await first!.unknown();
    const again = await port().reserve(request(tenant));
    expect(await ledger(tenant)).toHaveLength(1);
    expect((await ledger(tenant))[0]).toMatchObject({ state: "reserved" });
    await again!.release();
    expect((await ledger(tenant))[0]).toMatchObject({ state: "unknown" });
    const third = await port().reserve(request(tenant));
    await third!.confirm();
    expect((await ledger(tenant))[0]).toMatchObject({ state: "confirmed" });
    expect(await counted(tenant)).toEqual([500, 15_500]);
    // et annet mål, en annen kampanje eller en pågående (fersk) reservasjon gjenbrukes aldri
    const t2 = await freshTenant("portpending");
    await cap(t2, 1_000);
    await port().reserve(request(t2));
    await port().reserve(request(t2));
    expect(await ledger(t2)).toHaveLength(2);
    await expect(port().reserve(request(t2))).rejects.toMatchObject({ denyCode: "payout_cap_exceeded" });
    // en gammel, aldri avsluttet reservasjon (prosessen døde) regnes som ukjent og gjenbrukes
    await admin.query("UPDATE finance_payout_cap_reservations SET reserved_at = now() - interval '6 minutes' WHERE tenant_id = $1", [t2]);
    await port().reserve(request(t2));
    expect(await ledger(t2)).toHaveLength(2);
  });

  it("en ukjent rad gjenbrukes ikke når noe annet er bekreftet for samme mål etterpå", async () => {
    const tenant = await freshTenant("portsuperseded");
    await cap(tenant, 10_000);
    const lost = await port().reserve(request(tenant));
    await lost!.unknown();
    const lower = await port().reserve(request(tenant, { before: { dayOre: 1_500n }, after: { dayOre: 1_600n } }));
    await lower!.confirm();
    await port().reserve(request(tenant));
    expect(await ledger(tenant)).toHaveLength(3);
  });

  it("ukjent gammelt budsjett teller hele det nye; valuta som ikke kan leses nektes når noe øker; total teller i begge", async () => {
    const tenant = await freshTenant("portunknownold");
    await cap(tenant, 100_000);
    await cap(tenant, 100_000, "month");
    await (await port().reserve(request(tenant, { before: null, after: { dayOre: 300n } })))!.confirm();
    expect((await ledger(tenant))[0]).toMatchObject({ day_minor: "300", month_minor: "9300" });
    await expect(port().reserve(request(tenant, { currency: null }))).rejects.toMatchObject({ denyCode: "payout_cap_unreadable" });
    await expect(port().reserve(request(tenant, { currency: "nok" }))).rejects.toMatchObject({ denyCode: "payout_cap_unreadable" });
    expect(await port().reserve(request(tenant, { currency: null, after: { dayOre: 1n } }))).toBeNull();
    await (await port().reserve(request(tenant, { subjectId: "tiktok:advertiser:1:campaign:2:budget", before: { totalOre: 100n }, after: { totalOre: 400n } })))!.confirm();
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "300", month_minor: "300" });
  });

  it("en ren månedsøkning holdes også (porten ser begge vinduene)", async () => {
    const tenant = await freshTenant("portmonth");
    await cap(tenant, 10_000);
    const hold = await port().reserve(request(tenant, { before: { dayOre: 1_000n, monthOre: 1_000n }, after: { dayOre: 1_000n, monthOre: 2_000n } }));
    expect(hold).not.toBeNull();
    expect((await ledger(tenant))[0]).toMatchObject({ day_minor: "0", month_minor: "1000" });
  });

  it("brøkbeløp i valuta uten desimaler: det gamle rundes ned og det nye opp (aldri regnet for lavt)", async () => {
    const tenant = await freshTenant("portrounding");
    await cap(tenant, 100, "day", "JPY");
    await (await port().reserve(request(tenant, { currency: "JPY", before: { dayOre: 150n }, after: { dayOre: 250n } })))!.confirm();
    expect((await ledger(tenant))[0]).toMatchObject({ day_minor: "2", day_frame_minor: "3" });
  });

  it("et budsjett uten ramme (ingen grense oppgitt) nektes", async () => {
    const tenant = await freshTenant("portunbounded");
    await cap(tenant, 100_000);
    await expect(port().reserve(request(tenant, { after: {} }))).rejects.toMatchObject({ denyCode: "payout_cap_limit_required" });
  });

  it("valutaer uten eller med tre desimaler regnes om til minste enhet før de veies", async () => {
    const tenant = await freshTenant("portcurrency");
    await cap(tenant, 100, "day", "JPY");
    await cap(tenant, 100, "day", "KWD");
    // 1 000 000 øre = 10 000 enheter = 10 000 yen (JPY har ingen underenhet)
    await expect(port().reserve(request(tenant, { currency: "JPY", before: { dayOre: 0n }, after: { dayOre: 1_000_000n } }))).rejects.toMatchObject({ denyCode: "payout_cap_exceeded" });
    await (await port().reserve(request(tenant, { currency: "JPY", before: { dayOre: 0n }, after: { dayOre: 10_000n } })))!.confirm();
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "100", currency: "JPY" });
    // KWD har tre desimaler: 100 øre = 1 dinar = 1000 fils
    await expect(port().reserve(request(tenant, { currency: "KWD", before: { dayOre: 0n }, after: { dayOre: 11n } }))).rejects.toMatchObject({ denyCode: "payout_cap_exceeded" });
    await (await port().reserve(request(tenant, { currency: "KWD", before: { dayOre: 0n }, after: { dayOre: 10n } })))!.confirm();
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "100", currency: "KWD" });
  });

  it("avslag revideres med verktøyet og målet, uten beløp", async () => {
    const tenant = await freshTenant("portaudit");
    await cap(tenant, 100);
    await expect(port().reserve(request(tenant, { sessionId: "s-1" }))).rejects.toBeInstanceOf(FinancePayoutCapError);
    expect(await audits(tenant)).toEqual([
      { decision: "deny", reason: "payout_cap_exceeded", tool_id: "growth_googleads", action: "set_campaign_budget", capability_class: "D", person_id: OWNER, payload: { code: "payout_cap_exceeded", currency: "NOK", subject_kind: "ad_budget", subject_id: "googleads:1234567890:campaign:101:budget" } }
    ]);
  });
});

describe("beløpsenheten hos Wallester velges av eieren (JARVIS_WALLESTER_AMOUNT_UNIT)", () => {
  const unitAudits = async (tenant: string) =>
    (await admin.query("SELECT decision, reason, tool_id, action, payload FROM audit_events WHERE tenant_id = $1 AND type = 'finance.card_limit_unit_denied' ORDER BY audit_id", [tenant])).rows as Array<{ decision: string; reason: string; tool_id: string; action: string; payload: Record<string, unknown> }>;
  const major = (): WallesterTransport => new WallesterTransport(creds.baseUrl, creds.apiKey, creds.sign, creds.accountId, "major");
  const minor = (): WallesterTransport => new WallesterTransport(creds.baseUrl, creds.apiKey, creds.sign, creds.accountId);
  const limitsWithDaily = (daily: number): WallesterCardLimitsInput => ({ transactionLimitOre: null, dailyLimitOre: daily, weeklyLimitOre: null, monthlyLimitOre: null, atmEnabled: false, onlineEnabled: true, contactlessEnabled: true });
  const json = (body: unknown): Response => new Response(JSON.stringify(body));

  it("uten verdi skrives grenser bare i sandkassen; en ugyldig verdi skriver aldri; beløp tolkes som minor til en gyldig verdi er satt", () => {
    for (const unset of [undefined, "", "   "]) {
      expect(wallesterWriteRefusal(unset, "sandbox")).toBeNull();
      expect(wallesterWriteRefusal(unset, "production")).toBe("wallester_amount_unit_missing");
    }
    // store/små bokstaver og mellomrom godtas
    for (const ok of ["minor", "major", " major ", "Major", "MINOR"]) expect(wallesterWriteRefusal(ok, "production")).toBeNull();
    for (const bad of ["cent", "øre", "1", "majr"]) {
      expect(wallesterWriteRefusal(bad, "sandbox")).toBe("wallester_amount_unit_invalid");
      expect(wallesterWriteRefusal(bad, "production")).toBe("wallester_amount_unit_invalid");
    }
    // en ugyldig verdi tolkes aldri (verken skriving eller lesing)
    expect([undefined, "", "Major", "minor", "major", " major ", "cent"].map((v) => wallesterAmountUnit(v))).toEqual(["minor", "minor", "major", "minor", "major", "major", "invalid"]);
    // Bare et uttrykkelig «sandbox» er sandkasse (uten miljøvariabel kreves enheten).
    expect([undefined, "", "Sandbox", "production", "sandbox"].map((v) => wallesterEnvironment(v))).toEqual(["production", "production", "production", "production", "sandbox"]);
  });

  it("produksjon uten enhet: innsendingen nektes uten leverandørkall, reservasjon eller reservert kort; egen kode i revisjonen, uten beløp", async () => {
    const tenant = await freshTenant("unitsubmit");
    const w = world(tenant, { environment: "production" });
    await cap(tenant, 1_000_000_000);
    const id = await draft(w, { day: 1_000 });
    await expect(submit(w, id)).rejects.toThrow("wallester_amount_unit_missing: ingen grense sendt - kanalendring alene virker");
    expect(w.gw.creates).toHaveLength(0);
    expect(await ledger(tenant)).toEqual([]);
    expect(await cardRow(id)).toMatchObject({ submitted_at: null, provider_card_id: null, state: "draft" });
    expect(await unitAudits(tenant)).toEqual([{ decision: "deny", reason: "wallester_amount_unit_missing", tool_id: "finance_wallester", action: "submit_card", payload: { code: "wallester_amount_unit_missing", subject_kind: "card", subject_id: id } }]);
    // eieren setter enheten: samme kort går gjennom
    const set = world(tenant, { environment: "production", unit: "major", gw: w.gw });
    await submit(set, id);
    expect(w.gw.creates).toHaveLength(1);
    expect(set.units).toEqual(["major"]);
  });

  it("produksjon uten enhet: enhver skriving av beløp nektes (også senking) uten leverandørkall, reservasjon eller endret ønsket policy; kanal-sperring og frys virker fortsatt", async () => {
    const tenant = await freshTenant("unitupdate");
    const sandbox = world(tenant);
    const id = await submitted(sandbox, { day: 1_000 });
    const w = world(tenant, { environment: "production", gw: sandbox.gw });
    const before = await policyRow(id);
    for (const requested of [900, 1_100]) await expect(update(w, id, { requested_daily_limit_ore: requested })).rejects.toThrow("wallester_amount_unit_missing");
    expect(w.gw.pushes).toHaveLength(0);
    expect(await policyRow(id)).toEqual(before);
    expect(await ledger(tenant)).toHaveLength(1);
    expect((await admin.query("SELECT 1 FROM card_events WHERE card_id = $1 AND event_type = 'limits_requested'", [id])).rows).toHaveLength(0);
    expect((await unitAudits(tenant)).map((a) => a.action)).toEqual(["update_spend_policy", "update_spend_policy"]);
    // en ren kanal-sperring bærer ingen beløp
    await update(w, id, { requested_online_enabled: false });
    expect(w.gw.scopes).toEqual(["security"]);
    w.gw.blockCard = async () => ({ id: "wc", status: "blocked", maskedCardNumber: null, accountId: null, tokenizationStatus: null });
    await expect(w.cards.freezeCard(tenant, "business", id, OWNER)).resolves.toMatchObject({ state: "frozen" });
  });

  it("en ugyldig verdi nektes også i sandkassen", async () => {
    const tenant = await freshTenant("unitbad");
    const w = world(tenant, { unit: "cent" });
    await cap(tenant, 1_000_000_000);
    await expect(submit(w, await draft(w, { day: 100 }))).rejects.toThrow("wallester_amount_unit_invalid: ingen grense sendt - kanalendring alene virker");
    expect(w.gw.creates).toHaveLength(0);
    expect(await ledger(tenant)).toEqual([]);
  });

  it("sandkassen uten verdi bruker minor, og den satte enheten går til transporten", async () => {
    const tenant = await freshTenant("unitsandbox");
    await cap(tenant, 1_000_000_000);
    const cases: Array<[WorldOptions, string]> = [[{}, "minor"], [{ unit: "major" }, "major"], [{ environment: "production", unit: "minor" }, "minor"]];
    for (const [options, expected] of cases) {
      const w = world(tenant, options);
      await submit(w, await draft(w, { day: 100 }));
      expect(w.gw.creates).toHaveLength(1);
      expect(w.units).toEqual([expected]);
    }
  });

  it("major gjennom den ekte transporten: øre sendes som desimaltall, ekkoet bekreftes i øre og taket regner i øre", async () => {
    const tenant = await freshTenant("unitmajor");
    await cap(tenant, 1_000_000_000);
    const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
    let echo: Record<string, unknown> | null = null;
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      const path = new URL(String(url)).pathname;
      const body = init?.body !== undefined ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      sent.push({ path, body });
      if (path === "/v1/cards") return json({ id: "wc-major", status: "active" });
      return json(path.endsWith("/limits") ? (echo ?? body) : body);
    });
    const cards = new CardService(poolA, { getCredentials: async () => ({ ...creds, environment: "production" }) }, undefined, () => null, () => tenant, { amountUnit: () => "major" });
    const w: World = { tenant, cards, gw: new CardGateway(), units: [] };
    const id = await draft(w, { day: 100_000 });
    await submit(w, id);
    expect(sent[0]!.body["limits"]).toEqual({ daily_purchase: 1_000 });
    await update(w, id, { requested_daily_limit_ore: 150_050 });
    expect(sent.find((s) => s.path.endsWith("/limits"))!.body).toEqual({ daily_purchase: 1_500.5 });
    expect(await policyRow(id)).toMatchObject({ applied_daily_limit_ore: "150050", sync_state: "applied" });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "confirmed", day_minor: "50050" });
    // et ekko i minste enhet under `major` er 100 ganger for høyt: ubekreftet, reservasjonen beholdes
    echo = { daily_purchase: 160_000 };
    await update(w, id, { requested_daily_limit_ore: 160_000 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "9950" });
  });

  it("transporten konverterer uten flyttallsavvik og etter valutaens desimaler; minor sendes uendret", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, init?: { body?: string }) => {
      sent.push((JSON.parse(init!.body!) as { limits: Record<string, unknown> }).limits);
      return json({ id: "wc", status: "active" });
    });
    const create = (transport: WallesterTransport, currency: string, daily: number) =>
      transport.createCard({ externalReference: "c", name: "K", type: "virtual", currency, cardholderName: null, limits: limitsWithDaily(daily) });
    const cases = [["EUR", 29, 0.29], ["NOK", 1_234, 12.34], ["EUR", 100, 1], ["JPY", 500, 500], ["KWD", 1_234, 1.234]] as const;
    for (const [currency, amount] of cases) await create(major(), currency, amount);
    await create(minor(), "EUR", 1_234);
    expect(sent.map((limits) => limits["daily_purchase"])).toEqual([...cases.map(([, , expected]) => expected), 1_234]);
  });

  it("lesing: major regnes om til minste enhet, for mange desimaler avvises, og minor er uendret", async () => {
    let payload: unknown = {};
    vi.stubGlobal("fetch", async () => json(payload));
    payload = { authorizations: [{ id: "a1", card_id: "wc", status: "approved", amount: 12.34, currency: "EUR" }, { id: "a2", card_id: "wc", status: "approved", amount: "0.29", currency: "eur" }, { id: "a3", card_id: "wc", status: "approved", amount: 500, currency: "JPY" }] };
    expect((await major().listAuthorizations("wc", null)).items.map((a) => a.amountOre)).toEqual([1_234, 29, 500]);
    payload = { transactions: [{ id: "t1", card_id: "wc", type: "purchase", amount: 100, currency: "NOK" }] };
    expect((await major().listTransactions("wc", null)).items[0]!.amountOre).toBe(10_000);
    expect((await minor().listTransactions("wc", null)).items[0]!.amountOre).toBe(100);
    payload = { available_amount: 1_234.5, currency: "EUR" };
    expect((await major().getAccountBalance()).availableAmountOre).toBe(123_450);
    for (const bad of [1.005, "1e3", "12,50", -1, null]) {
      payload = { available_amount: bad, currency: "EUR" };
      await expect(major().getAccountBalance(), String(bad)).rejects.toThrow("wallester_payload_invalid:balance");
    }
    payload = { available_amount: 12.34, currency: "EUR" };
    await expect(minor().getAccountBalance()).rejects.toThrow("wallester_payload_invalid:balance:amount_not_integer");
  });

  it("major uten kortets valuta sender ingenting, og feilen regnes som «ikke utført»", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => { calls += 1; return json({}); });
    const err = await major().updateCardLimits("wc", limitsWithDaily(100)).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/^invalid_amount_ore:/);
    expect(classifyProviderFailure(err)).toBe("not_executed");
    expect(calls).toBe(0);
  });

  it("webhook-beløp: major regnes om til øre, ellers avvises desimaltall som før", async () => {
    const envelope = (cardId: string, amount: unknown, id = "auth-u1"): Buffer => Buffer.from(JSON.stringify({ event: "notification", type: "authorization", data: { id, card_id: cardId, status: "approved", amount, currency: "EUR" } }));
    expect(parseWallesterEventEnvelope(envelope("wc-u", 12.5), "major")).toMatchObject({ amountOre: 1_250, currency: "EUR", rejection: null });
    expect(parseWallesterEventEnvelope(envelope("wc-u", 12.5)).rejection).toMatch(/amount_invalid/);
    const tenant = await freshTenant("unithook");
    await cap(tenant, 1_000_000_000, "day", "EUR");
    const w = world(tenant, { unit: "major" });
    const id = await draft(w, { day: 100_000 }, "EUR");
    await submit(w, id);
    const authorization = `Basic ${Buffer.from(`${WEBHOOK.username}:${WEBHOOK.password}`).toString("base64")}`;
    await expect(w.cards.ingestWallesterWebhookEvent(envelope(String((await cardRow(id))["provider_card_id"]), 12.5), authorization)).resolves.toMatchObject({ status: "processed" });
    expect((await admin.query("SELECT amount_ore::text AS amount, currency FROM card_authorizations WHERE card_id = $1", [id])).rows).toEqual([{ amount: "1250", currency: "EUR" }]);
  });
});

const blockStub = async (): Promise<WallesterCardObject> => ({ id: "wc", status: "blocked", maskedCardNumber: null, accountId: null, tokenizationStatus: null });

describe("høyst én push i luften pr kort: leverandøren kan aldri få en eldre policy etter en nyere", () => {
  it("en 429-gjentakelse bærer aldri en gammel grense forbi eierens senking (ekte transport)", async () => {
    const tenant = await freshTenant("retry429");
    await cap(tenant, 1_000_000_000);
    const fake = fakeWallester();
    vi.stubGlobal("fetch", fake.stub);
    const w = realWorld(tenant);
    const id = await draft(w, { day: 500, week: 2_000 });
    await submit(w, id);
    let lower: Promise<unknown> | undefined;
    fake.hooks.limits = () => {
      if (lower !== undefined) return null;
      lower = update(w, id, { requested_daily_limit_ore: 100 }); // eierens senking kommer mens A venter på gjentakelsen
      return new Response("{}", { status: 429 });
    };
    await update(w, id, { requested_weekly_limit_ore: 1_900 });
    await lower;
    expect([fake.state.daily, fake.state.weekly]).toEqual([100, 1_900]);
    expect(await view(id)).toMatchObject({ day: [100, 100], sync: "applied" });
  });

  it("en ny endring sendes ikke før den forrige er ferdig, og leser så fersk tilstand", async () => {
    const tenant = await freshTenant("serie");
    const w = world(tenant);
    const id = await submitted(w, { day: 500, week: 2_000 });
    const provider = { daily: 500 };
    const gates: Array<{ limits: WallesterCardLimitsInput; answer: () => void }> = [];
    w.gw.updateImpl = (limits) => new Promise<WallesterCardLimitsApplied>((resolve) => {
      gates.push({ limits, answer: () => { provider.daily = limits.dailyLimitOre ?? provider.daily; resolve({ ...limits, confirmed: true }); } });
    });
    const a = update(w, id, { requested_weekly_limit_ore: 1_900 });
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const b = update(w, id, { requested_daily_limit_ore: 100 });
    await sleep(300);
    expect(gates).toHaveLength(1);
    gates[0]!.answer();
    await a;
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]!.answer();
    await b;
    expect(gates[1]!.limits).toMatchObject({ dailyLimitOre: 100, weeklyLimitOre: 1_900 });
    expect(provider.daily).toBe(100);
    expect(await view(id)).toMatchObject({ day: [100, 100], sync: "applied" });
  });

  it("en bekreftet heving går ikke tapt når en kanal-endring kommer mens den er i luften", async () => {
    const tenant = await freshTenant("hevingkanal");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    const push = held(w);
    const raising = update(w, id, { requested_daily_limit_ore: 500 });
    await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(1));
    succeed(w);
    const block = update(w, id, { requested_contactless_enabled: false });
    await sleep(300);
    expect(w.gw.pushes).toHaveLength(1);
    push.release();
    await raising;
    await block;
    expect(await view(id)).toMatchObject({ day: [500, 500], contactless: [false, false], sync: "applied" });
    await update(w, id, { requested_transaction_limit_ore: 50 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 500, transactionLimitOre: 50 });
  });

  it("henger en push over ventetiden: tydelig avslag fra hvilken som helst prosess og intet nytt kall; frys og nødbryter virker; etterpå går det", async () => {
    const tenant = await freshTenant("henger");
    const w = world(tenant, { inflightWaitMs: 400 });
    const other = world(tenant, { inflightWaitMs: 400, pool: poolB, gw: w.gw }); // api og worker: to prosesser mot samme database
    const id = await submitted(w, { day: 100 });
    const push = held(w);
    const running = update(w, id, { requested_daily_limit_ore: 90 });
    await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(1));
    // markøren dekker hele den lengste pushen (to PATCH, tre forsøk à 20 s)
    const { rows } = await admin.query("SELECT EXTRACT(EPOCH FROM (inflight_expires_at - clock_timestamp())) AS seconds FROM card_spend_policies WHERE card_id = $1", [id]);
    expect(Number((rows[0] as { seconds: string }).seconds)).toBeGreaterThan(125);
    await expect(update(other, id, { requested_online_enabled: false })).rejects.toThrow("card_push_in_flight: endringen av dette kortet sendes akkurat nå, prøv igjen");
    expect(w.gw.pushes).toHaveLength(1);
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    w.gw.blockCard = blockStub;
    await expect(other.cards.freezeCard(tenant, "business", id, OWNER)).resolves.toMatchObject({ state: "frozen" });
    push.release();
    await running;
    succeed(w);
    await update(other, id, { requested_online_enabled: false });
    expect(await view(id)).toMatchObject({ day: [90, 90], online: [false, false], sync: "applied" });
  });

  it("en markør fra en død prosess utløper: uutløpt avslås uten kall, utløpt går gjennom og ryddes", async () => {
    const tenant = await freshTenant("dodprosess");
    const w = world(tenant, { inflightWaitMs: 200 });
    const id = await submitted(w, { day: 100 });
    await admin.query("UPDATE card_spend_policies SET inflight_marker = 'inflight-dead', inflight_expires_at = clock_timestamp() + interval '1 hour' WHERE card_id = $1", [id]);
    await expect(update(w, id, { requested_daily_limit_ore: 90 })).rejects.toThrow("card_push_in_flight");
    expect(w.gw.pushes).toHaveLength(0);
    await admin.query("UPDATE card_spend_policies SET inflight_expires_at = clock_timestamp() - interval '1 second' WHERE card_id = $1", [id]);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 90 }))).toBe("ok");
    expect(await policyRow(id)).toMatchObject({ inflight_marker: null, inflight_expires_at: null });
  });

  it.each([["lykkes", null], ["feiler sikkert", () => rejected(400)], ["feiler uavklart", timeout]] as Array<[string, (() => Error) | null]>)(
    "en push hvis markør er utløpt og overtatt, rører ikke den nyere policyen når den %s",
    async (_name, fail) => {
      const tenant = await freshTenant("utlopt");
      const w = world(tenant, { inflightLeaseMs: 1 });
      const id = await submitted(w, { day: 100 });
      const push = held(w);
      const late = update(w, id, { requested_daily_limit_ore: 60 }).catch((err: unknown) => err);
      await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(1));
      await sleep(20);
      succeed(w);
      await update(w, id, { requested_daily_limit_ore: 60 });
      await update(w, id, { requested_daily_limit_ore: 80 });
      const before = await view(id);
      if (fail === null) push.release(); else push.fail(fail());
      await late;
      expect(await view(id)).toMatchObject({ day: fail === timeout ? [60, 80] : [80, 80], sync: fail !== null && fail !== timeout ? before.sync : "pending" });
      // en overtatt push teller videre som uavklart (selv om leverandøren svarte): bare et sikkert avslag frigir den
      expect((await ledger(tenant))[1]).toMatchObject({ state: fail !== null && fail !== timeout ? "released" : "unknown" });
    }
  );
});

describe("aldri «anvendt» etter et uavklart utfall", () => {
  it("etter et ukjent løft gir en ren kanal-endring aldri «anvendt»; en bekreftet grense-endring retter det", async () => {
    const tenant = await freshTenant("ukjentloft");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 90 });
    const provider = { daily: 90 };
    w.gw.updateImpl = async (limits) => { provider.daily = limits.dailyLimitOre ?? provider.daily; throw timeout(); };
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow("fetch failed");
    succeed(w);
    await update(w, id, { requested_online_enabled: false });
    expect(provider.daily).toBe(500);
    expect(await view(id)).toMatchObject({ day: [90, 90], online: [false, false], sync: "pending" });
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(await view(id)).toMatchObject({ day: [90, 90], sync: "applied" });
  });

  it("mens en ren kanal-push er i luften står raden som ventende", async () => {
    const tenant = await freshTenant("iluften");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 90 });
    await update(w, id, { requested_online_enabled: true });
    expect(await view(id)).toMatchObject({ sync: "applied" });
    const push = held(w);
    const block = update(w, id, { requested_online_enabled: false });
    await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(3));
    expect(await view(id)).toMatchObject({ online: [false, true], sync: "pending" });
    push.release();
    await block;
    expect(await view(id)).toMatchObject({ online: [false, false], sync: "applied" });
  });

  it("en kanal-endring rydder aldri «avvist», og et sikkert avslag av en kanal-endring setter raden tilbake", async () => {
    const tenant = await freshTenant("avvist");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 90 });
    failWith(w, () => rejected(400));
    await expect(update(w, id, { requested_online_enabled: false })).rejects.toThrow("wallester_api_failed_400");
    expect(await view(id)).toMatchObject({ online: [true, true], sync: "applied" });
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow("wallester_api_failed_400");
    expect(await view(id)).toMatchObject({ sync: "rejected" });
    succeed(w);
    await update(w, id, { requested_online_enabled: false });
    expect(await view(id)).toMatchObject({ online: [false, false], sync: "rejected" });
    expect((await cardRow(id))["anomaly_flags"]).toEqual(["CARD_SPEND_POLICY_REJECTED"]);
    failWith(w, timeout);
    await expect(update(w, id, { requested_contactless_enabled: false })).rejects.toThrow("fetch failed");
    expect(await view(id)).toMatchObject({ sync: "rejected" });
  });

  it.each([500, 502, 503, 504, 408, 409])("HTTP %s er et ukjent utfall, aldri «avvist»", async (status) => {
    const tenant = await freshTenant(`ukjent${status}`);
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, () => new WallesterApiError(`wallester_api_failed_${status}`, status, false));
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow(`wallester_api_failed_${status}`);
    expect(await view(id)).toMatchObject({ sync: "pending" });
    expect((await cardRow(id))["anomaly_flags"]).toEqual([]);
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "400" });
  });

  it.each([400, 403, 422])("HTTP %s er et sikkert avslag: «avvist» og flagget", async (status) => {
    const tenant = await freshTenant(`sikker${status}`);
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, () => rejected(status));
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow(`wallester_api_failed_${status}`);
    expect(await view(id)).toMatchObject({ sync: "rejected" });
    expect((await cardRow(id))["anomaly_flags"]).toEqual(["CARD_SPEND_POLICY_REJECTED"]);
  });

  it("en ren kanal-push fjerner ikke avvisningsflagget mens et grenseutfall fortsatt er uavklart; en bekreftet grense-push gjør det", async () => {
    const tenant = await freshTenant("flagguavklart");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, () => rejected(422));
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow("wallester_api_failed_422");
    failWith(w, timeout);
    await expect(update(w, id, { requested_daily_limit_ore: 150 })).rejects.toThrow("fetch failed");
    expect(await view(id)).toMatchObject({ sync: "pending" });
    succeed(w);
    await update(w, id, { requested_online_enabled: false });
    expect((await cardRow(id))["anomaly_flags"]).toEqual(["CARD_SPEND_POLICY_REJECTED"]);
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect((await cardRow(id))["anomaly_flags"]).toEqual([]);
  });

  it("et forsøk som aldri ble sendt (frigitt) teller ikke som uavklart: en kanal-push kan fjerne flagget", async () => {
    const tenant = await freshTenant("flaggfrigitt");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw Object.assign(rejected(400), { limitsApplied: true, limitsEcho: { transactionLimitOre: null, dailyLimitOre: 90, weeklyLimitOre: null, monthlyLimitOre: null } }); };
    await expect(update(w, id, { requested_daily_limit_ore: 90, requested_online_enabled: false })).rejects.toThrow("wallester_api_failed_400");
    expect((await cardRow(id))["anomaly_flags"]).toEqual(["CARD_SPEND_POLICY_REJECTED"]);
    succeed(w);
    const offline = world(tenant, { noCredentials: true, gw: w.gw });
    await expect(update(offline, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("wallester_credentials_unavailable");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "released" });
    await update(w, id, { requested_online_enabled: false });
    expect((await cardRow(id))["anomaly_flags"]).toEqual([]);
  });
});

describe("kanal-ekko diktes aldri opp", () => {
  const securityLimits: WallesterCardLimitsInput = { transactionLimitOre: null, dailyLimitOre: 100, weeklyLimitOre: null, monthlyLimitOre: null, atmEnabled: false, onlineEnabled: false, contactlessEnabled: true };

  it("et manglende felt i svaret fra /security er ukjent og ubekreftet", async () => {
    const transport = new WallesterTransport(creds.baseUrl, creds.apiKey, creds.sign, creds.accountId);
    vi.stubGlobal("fetch", async () => new Response(""));
    await expect(transport.updateCardLimits("wc-1", securityLimits, "NOK", "security")).resolves.toMatchObject({ confirmed: false, atmEnabled: null, onlineEnabled: null, contactlessEnabled: null });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ withdrawal_enabled: false, internet_purchase_enabled: false })));
    await expect(transport.updateCardLimits("wc-1", securityLimits, "NOK", "security")).resolves.toMatchObject({ confirmed: false, atmEnabled: false, onlineEnabled: false, contactlessEnabled: null });
  });

  it("et tomt 2xx-svar på en sperring: raden sier ikke av, og sperringen sendes igjen til den er bekreftet (ekte transport)", async () => {
    const tenant = await freshTenant("tomtsvar");
    await cap(tenant, 1_000_000_000);
    const fake = fakeWallester();
    vi.stubGlobal("fetch", fake.stub);
    const w = realWorld(tenant);
    const id = await draft(w, { day: 100 });
    await submit(w, id);
    fake.hooks.security = () => new Response(""); // 2xx uten innhold, endringen IKKE utført
    await update(w, id, { requested_online_enabled: false });
    expect(fake.state.online).toBe(true);
    expect(await view(id)).toMatchObject({ online: [false, null], sync: "pending" });
    delete fake.hooks.security;
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(fake.parts().slice(-2)).toEqual(["limits", "security"]);
    expect(fake.state.online).toBe(false);
    expect(await view(id)).toMatchObject({ day: [90, 90], online: [false, false], sync: "applied" });
    // alle kanaler er ekkoet: neste grense-endring sender bare grensen
    await update(w, id, { requested_daily_limit_ore: 80 });
    expect(fake.parts().at(-1)).toBe("limits");
  });

  it("et uavklart forsøk på å slå på en kanal gjør det gamle «av»-ekkoet ugyldig: neste grense-endring sender sperringen igjen", async () => {
    const tenant = await freshTenant("ukjentpaa");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_online_enabled: false });
    const provider = { online: false };
    w.gw.updateImpl = async (limits) => { provider.online = limits.onlineEnabled; throw timeout(); };
    await expect(update(w, id, { requested_online_enabled: true })).rejects.toThrow("fetch failed");
    expect(await view(id)).toMatchObject({ online: [false, null], sync: "pending" });
    w.gw.updateImpl = async (limits) => { if (w.gw.scopes.at(-1) !== "limits") provider.online = limits.onlineEnabled; return { ...limits, confirmed: true }; };
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(provider.online).toBe(false);
    expect(await view(id)).toMatchObject({ online: [false, false], sync: "applied" });
  });

  it("et sikkert avslag på å slå på en kanal setter «av»-ekkoet tilbake; et svar uten ekko lar det stå ukjent", async () => {
    const tenant = await freshTenant("avslagpaa");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_online_enabled: false });
    failWith(w, () => rejected(400));
    await expect(update(w, id, { requested_online_enabled: true })).rejects.toThrow("wallester_api_failed_400");
    expect(await view(id)).toMatchObject({ online: [false, false] });
    w.gw.updateImpl = async (limits) => ({ ...limits, onlineEnabled: null, confirmed: false });
    await update(w, id, { requested_online_enabled: true });
    expect(await view(id)).toMatchObject({ online: [false, null], sync: "pending" });
  });

  it("en sperring uten ekko beholder det forrige «på»-ekkoet", async () => {
    const tenant = await freshTenant("sperreutenekko");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_online_enabled: true });
    w.gw.updateImpl = async (limits) => ({ ...limits, onlineEnabled: null, confirmed: false });
    await update(w, id, { requested_online_enabled: false });
    expect(await view(id)).toMatchObject({ online: [false, true], sync: "pending" });
  });

  it("med alle kanaler tillatt sendes de med til de er ekkoet, så raden blir «anvendt»", async () => {
    const tenant = await freshTenant("allepaa");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await draft(w, { day: 100 });
    await update(w, id, { requested_atm_enabled: true });
    await submit(w, id);
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(w.gw.scopes.at(-1)).toBe("all");
    expect(await view(id)).toMatchObject({ day: [90, 90], online: [true, true], sync: "applied" });
    await update(w, id, { requested_daily_limit_ore: 80 });
    expect(w.gw.scopes.at(-1)).toBe("limits");
    expect(await view(id)).toMatchObject({ day: [80, 80], sync: "applied" });
  });

  it("en tidsavbrutt grense i en push med begge deler setter «av»-ekkoet tilbake (sikkerhetsdelen ble aldri sendt)", async () => {
    const tenant = await freshTenant("grensetimeout");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_online_enabled: false });
    failWith(w, timeout);
    await expect(update(w, id, { requested_daily_limit_ore: 90, requested_online_enabled: true })).rejects.toThrow("fetch failed");
    expect(await view(id)).toMatchObject({ online: [false, false], sync: "pending" });
  });

  it("uten kanal-ekko teller hevingene bare den faktiske økningen (ekte transport)", async () => {
    const tenant = await freshTenant("utenkanalekko");
    await cap(tenant, 1_000_000_000);
    const fake = fakeWallester();
    vi.stubGlobal("fetch", fake.stub);
    const w = realWorld(tenant);
    const id = await draft(w, { day: 100 });
    await submit(w, id);
    fake.hooks.security = () => new Response("");
    for (const day of [200, 300, 400]) await update(w, id, { requested_daily_limit_ore: day });
    expect((await counted(tenant))[0]).toBe(400);
    expect((await ledger(tenant)).map((row) => row.state)).toEqual(["confirmed", "confirmed", "confirmed", "confirmed"]);
    expect(await view(id)).toMatchObject({ day: [400, 400], sync: "pending" });
  });

  it.each(["online", "atm"] as const)("et kjøp i en sperret kanal flagges også uten kanal-ekko (%s)", async (channel) => {
    const tenant = await freshTenant(`sperretkjop${channel}`);
    await cap(tenant, 1_000_000_000);
    const fake = fakeWallester();
    vi.stubGlobal("fetch", fake.stub);
    const w = realWorld(tenant);
    const id = await draft(w, { day: 500 });
    await submit(w, id);
    fake.hooks.security = () => new Response("");
    if (channel === "online") await update(w, id, { requested_online_enabled: false }); // minibank er av fra opprettelsen
    const transaction = { id: `tx-${tenant}`, card_id: String((await cardRow(id))["provider_card_id"]), status: "settled", transaction_type: "purchase", amount: 100, currency: "NOK", channel };
    const auth = `Basic ${Buffer.from(`${WEBHOOK.username}:${WEBHOOK.password}`).toString("base64")}`;
    await expect(w.cards.ingestWallesterWebhookEvent(Buffer.from(JSON.stringify({ event: "notification", type: "transaction", data: transaction })), auth)).resolves.toMatchObject({ status: "processed" });
    await w.cards.runCardAnomalyDetection(tenant, "business");
    const { rows } = await admin.query("SELECT anomaly_flags FROM card_transactions WHERE tenant_id = $1", [tenant]);
    expect(rows[0]?.anomaly_flags).toContain(channel === "online" ? "UNEXPECTED_ONLINE_PURCHASE" : "UNEXPECTED_CASH_WITHDRAWAL");
  });

  it.each([["en heving", 600, "100"], ["en senking", 400, "0"]])(
    "delvis utført, %s: grense-ekkoet lagres, raden står ventende (ikke avvist) og reservasjonen er bekreftet (ekte transport)",
    async (_name, day, counted_) => {
      const tenant = await freshTenant("delvis");
      await cap(tenant, 1_000_000_000);
      const fake = fakeWallester();
      vi.stubGlobal("fetch", fake.stub);
      const w = realWorld(tenant);
      const id = await draft(w, { day: 500 });
      await submit(w, id);
      fake.hooks.security = () => new Response(JSON.stringify({ error: "nei" }), { status: 400 });
      await expect(update(w, id, { requested_daily_limit_ore: day })).rejects.toThrow("wallester_api_failed_400");
      expect(fake.state.daily).toBe(day);
      expect(await view(id)).toMatchObject({ day: [day, day], sync: "pending" });
      expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "confirmed", day_minor: counted_, day_frame_minor: String(day) });
      // kanaldelen ble avslått: det følges opp
      expect((await cardRow(id))["anomaly_flags"]).toContain("CARD_SPEND_POLICY_REJECTED");
    }
  );

  it("delvis utført uten grense-ekko: reservasjonen står uavklart og ingenting regnes som anvendt (ekte transport)", async () => {
    const tenant = await freshTenant("delvistomt");
    await cap(tenant, 1_000_000_000);
    const fake = fakeWallester();
    vi.stubGlobal("fetch", fake.stub);
    const w = realWorld(tenant);
    const id = await draft(w, { day: 500 });
    await submit(w, id);
    fake.hooks.limits = () => new Response("");
    fake.hooks.security = () => new Response("", { status: 400 });
    await expect(update(w, id, { requested_daily_limit_ore: 600 })).rejects.toThrow("wallester_api_failed_400");
    expect(await view(id)).toMatchObject({ day: [600, null], sync: "pending" });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "100" });
  });

  it("«anvendt» krever bekreftede kanaler: en bekreftet grense-push med en ukjent kanal står som ventende", async () => {
    const tenant = await freshTenant("ubekreftetkanal");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    failWith(w, () => rejected(400));
    await expect(update(w, id, { requested_daily_limit_ore: 200 })).rejects.toThrow("wallester_api_failed_400");
    await forgetLedger(tenant); // gammelt kort: ingen kanal er ekkoet, og minibank er ekkoet av
    await admin.query("UPDATE card_spend_policies SET applied_atm_enabled = false WHERE card_id = $1", [id]);
    succeed(w);
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(w.gw.scopes.at(-1)).toBe("limits");
    expect(await view(id)).toMatchObject({ day: [90, 90], online: [true, null], sync: "pending" });
  });
});

describe("det innsendingen faktisk sendte er grunnlag (endringer mens den pågår mistror aldri kortet)", () => {
  /** Innsending som henger til `release`, med en endring mens den er i luften. */
  async function submittedWithChangeInFlight(w: World, change: UpdateSpendPolicyInput, first: { day: number; tx?: number } = { day: 100 }, before?: UpdateSpendPolicyInput): Promise<string> {
    await cap(w.tenant, 1_000_000);
    const id = await draft(w, first);
    if (before !== undefined) await update(w, id, before);
    let release!: () => void;
    w.gw.createImpl = () => new Promise<WallesterCardObject>((resolve) => { release = () => resolve({ id: `wc-${randomUUID()}`, status: "active", maskedCardNumber: null, accountId: "wacc-sf34", tokenizationStatus: null }); });
    const sending = submit(w, id);
    await vi.waitFor(() => expect(w.gw.creates).toHaveLength(1));
    await update(w, id, change);
    release();
    await sending;
    return id;
  }

  it("lagrer det innsendingen sendte", async () => {
    const tenant = await freshTenant("sendt");
    const w = world(tenant);
    const id = await submitted(w, { tx: 10, day: 100, week: 500 });
    expect((await policyRow(id))["submitted_policy"]).toEqual({ transaction: 10, daily: 100, weekly: 500, monthly: null, atm: false, online: true, contactless: true });
    // markør- og grunnlagskolonnene er interne: de er aldri en del av policyen kalleren får
    for (const column of ["submitted_policy", "inflight_marker", "inflight_expires_at", "inflight_busy"]) {
      expect(await update(w, id, { requested_daily_limit_ore: 100 })).not.toHaveProperty(column);
      expect(await w.cards.getSpendPolicy(tenant, "business", id)).not.toHaveProperty(column);
    }
  });

  it("kanal-endring under innsendingen: en senking går med nødbryteren på, og sender det innsendingen sendte", async () => {
    const tenant = await freshTenant("kanalunder");
    const w = world(tenant);
    const id = await submittedWithChangeInFlight(w, { requested_contactless_enabled: false });
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 50 }))).toBe("ok");
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 50, onlineEnabled: true, contactlessEnabled: false, atmEnabled: false });
  });

  it("med brukt tak går en senking, og en ren sperring slår ikke av andre kanaler", async () => {
    const tenant = await freshTenant("brukttak");
    const w = world(tenant);
    const id = await submittedWithChangeInFlight(w, { requested_contactless_enabled: false });
    await cap(tenant, 100);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 50 }))).toBe("ok");
    await update(w, id, { requested_contactless_enabled: false });
    expect(w.gw.pushes.at(-1)).toMatchObject({ onlineEnabled: true, contactlessEnabled: false });
  });

  it("et avslått forsøk med en endring i luften, så en vellykket innsending: kortet mistros ikke", async () => {
    const tenant = await freshTenant("avslattforst");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await draft(w, { day: 100 });
    let fail!: () => void;
    w.gw.createImpl = () => new Promise<WallesterCardObject>((_resolve, reject) => { fail = () => reject(rejected(422)); });
    const sending = submit(w, id);
    await vi.waitFor(() => expect(w.gw.creates).toHaveLength(1));
    await update(w, id, { requested_daily_limit_ore: 80 });
    fail();
    await expect(sending).rejects.toThrow("wallester_api_failed_422");
    w.gw.createImpl = async () => ({ id: `wc-${randomUUID()}`, status: "active", maskedCardNumber: null, accountId: "wacc-sf34", tokenizationStatus: null });
    await submit(w, id);
    expect(w.gw.creates.at(-1)!.limits).toMatchObject({ dailyLimitOre: 80 });
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 50 }))).toBe("ok");
  });

  it("et løft gjort under innsendingen ble aldri sendt: det veies som en heving og sendes ikke av seg selv", async () => {
    const tenant = await freshTenant("loftunder");
    const w = world(tenant);
    const id = await submittedWithChangeInFlight(w, { requested_daily_limit_ore: 10_000 });
    await cap(tenant, 150);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 10_000 }))).toBe("payout_cap_exceeded");
    await update(w, id, { requested_transaction_limit_ore: 5 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, transactionLimitOre: 5 });
    expect(await view(id)).toMatchObject({ day: [10_000, 100], sync: "pending" });
  });

  it.each(["atm", "online", "contactless"] as const)(
    "%s slått på under innsendingen ble aldri sendt: en bekreftet grense-push sier ikke «anvendt»",
    async (channel) => {
      const tenant = await freshTenant(`aldrisendt${channel}`);
      const w = world(tenant);
      const field = `requested_${channel}_enabled` as const;
      const id = await submittedWithChangeInFlight(w, { [field]: true }, { day: 100 }, { [field]: false });
      await update(w, id, { requested_daily_limit_ore: 90 });
      expect(w.gw.pushes.at(-1)).toMatchObject({ [`${channel}Enabled`]: false });
      expect((await policyRow(id))[`applied_${channel}_enabled`]).toBe(false);
      expect((await policyRow(id))["sync_state"]).toBe("pending");
    }
  );

  it("en kanal slått på under innsendingen ble aldri sendt: å slå den på er fortsatt en løsning, og en kanal-endring sender den som av", async () => {
    const tenant = await freshTenant("kanalloft");
    const w = world(tenant);
    const id = await submittedWithChangeInFlight(w, { requested_atm_enabled: true });
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    await expect(update(w, id, { requested_atm_enabled: true })).rejects.toThrow(/kill_switch/);
    await update(w, id, { requested_online_enabled: false });
    expect(w.gw.pushes.at(-1)).toMatchObject({ atmEnabled: false, onlineEnabled: false, contactlessEnabled: true });
  });

  it("en grense fjernet under innsendingen står likevel hos leverandøren og kan ikke «fjernes» etterpå", async () => {
    const tenant = await freshTenant("fjernetunder");
    const w = world(tenant);
    const id = await submittedWithChangeInFlight(w, { requested_transaction_limit_ore: null }, { day: 100, tx: 50 });
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null }))).toBe("payout_cap_limit_removal");
    expect(w.gw.pushes).toHaveLength(0);
    // den sendte grensen (50) er fortsatt kjent: å heve den er en løsning, og en urelatert endring sender den
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    await expect(update(w, id, { requested_transaction_limit_ore: 60 })).rejects.toThrow(/kill_switch/);
    await update(w, id, { requested_daily_limit_ore: 90 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ transactionLimitOre: 50, dailyLimitOre: 90 });
  });
});

describe("grunnlaget når innsendingens utfall er uavklart", () => {
  /** Et utkast innsendt med ukjent utfall (flagget, avventer eierens avklaring). */
  async function unknownSubmit(w: World, limits: Limits): Promise<string> {
    const id = await draft(w, limits);
    w.gw.createImpl = async () => { throw timeout(); };
    await expect(submit(w, id)).rejects.toThrow();
    expect((await cardRow(id))["anomaly_flags"]).toContain("CARD_SUBMIT_OUTCOME_UNKNOWN");
    return id;
  }
  const created = async (): Promise<WallesterCardObject> => ({ id: `wc-${randomUUID()}`, status: "active", maskedCardNumber: null, accountId: "wacc-sf34", tokenizationStatus: null });
  const killOn = (tenant: string) => new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
  const basis = async (id: string) => (await policyRow(id))["submitted_policy"];

  it("innsendingens verdier er lagret før leverandøren svarer", async () => {
    const tenant = await freshTenant("lagretfor");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await draft(w, { day: 100 });
    let release!: () => void;
    w.gw.createImpl = () => new Promise<WallesterCardObject>((resolve) => { release = () => void created().then(resolve); });
    const sending = submit(w, id);
    await vi.waitFor(() => expect(w.gw.creates).toHaveLength(1));
    expect(await basis(id)).toMatchObject({ daily: 100, online: true, atm: false });
    release();
    await sending;
    expect(await basis(id)).toMatchObject({ daily: 100 });
  });

  it("en endring på utkastet etter innsendingen blir aldri grunnlag når kortet knyttes manuelt: hevingen går ikke ut, og ny heving stoppes", async () => {
    const tenant = await freshTenant("knyttetheving");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await unknownSubmit(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 50_000 });
    await linkCard(id);
    await killOn(tenant);
    await update(w, id, { requested_weekly_limit_ore: 60_000 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, weeklyLimitOre: 60_000 });
    await expect(update(w, id, { requested_daily_limit_ore: 50_000 })).rejects.toThrow(/kill_switch/);
    expect((await counted(tenant))[0]).toBe(100);
  });

  it("en grense fjernet på utkastet etter innsendingen gjør ikke en senere heving til en innstramming", async () => {
    const tenant = await freshTenant("knyttetfjernet");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await unknownSubmit(w, { day: 100, week: 500 });
    await update(w, id, { requested_daily_limit_ore: null });
    await linkCard(id);
    await killOn(tenant);
    await expect(update(w, id, { requested_daily_limit_ore: 50_000 })).rejects.toThrow(/kill_switch/);
    expect(w.gw.pushes).toHaveLength(0);
  });

  it("en endring mens en innsending med ukjent utfall er i luften, sendes ikke etter manuell tilknytning", async () => {
    const tenant = await freshTenant("knyttetiluften");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await draft(w, { day: 100 });
    let fail!: () => void;
    w.gw.createImpl = () => new Promise<WallesterCardObject>((_resolve, reject) => { fail = () => reject(timeout()); });
    const sending = submit(w, id).catch((err: unknown) => err);
    await vi.waitFor(() => expect(w.gw.creates).toHaveLength(1));
    await update(w, id, { requested_daily_limit_ore: 10_000 });
    fail();
    await sending;
    await linkCard(id);
    await killOn(tenant);
    await update(w, id, { requested_transaction_limit_ore: 40 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, transactionLimitOre: 40 });
  });

  it("en heving etter manuell tilknytning teller fra det innsendingen sendte, ikke hele rammen på nytt", async () => {
    const tenant = await freshTenant("knyttettelling");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await unknownSubmit(w, { day: 100 });
    await linkCard(id);
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await counted(tenant))[0]).toBe(300);
  });

  it("et nytt forsøk etter frigivelse senker aldri grunnlaget fra det forrige uavklarte: det laveste gjelder", async () => {
    const tenant = await freshTenant("nyttforsok");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await unknownSubmit(w, { day: 100 });
    await releaseSubmit(id);
    await update(w, id, { requested_daily_limit_ore: 500, requested_atm_enabled: true });
    w.gw.createImpl = created;
    await submit(w, id);
    expect(w.gw.creates.at(-1)!.limits).toMatchObject({ dailyLimitOre: 500, atmEnabled: true });
    expect(await basis(id)).toMatchObject({ daily: 100, atm: false });
    await killOn(tenant);
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow(/kill_switch/);
    await update(w, id, { requested_weekly_limit_ore: 900 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, weeklyLimitOre: 900, atmEnabled: false });
  });

  it("et nytt forsøk strengere enn det uavklarte blir grunnlaget: en senere heving på utkastet sendes ikke etter tilknytning", async () => {
    const tenant = await freshTenant("strengereforsok");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await unknownSubmit(w, { day: 500 });
    await releaseSubmit(id);
    await update(w, id, { requested_daily_limit_ore: 100, requested_online_enabled: false });
    w.gw.createImpl = async () => { throw timeout(); };
    await expect(submit(w, id)).rejects.toThrow();
    expect(await basis(id)).toMatchObject({ daily: 100, online: false });
    await update(w, id, { requested_daily_limit_ore: 500, requested_online_enabled: true });
    await linkCard(id);
    await killOn(tenant);
    await update(w, id, { requested_weekly_limit_ore: 900 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100, onlineEnabled: false, weeklyLimitOre: 900 });
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow(/kill_switch/);
  });

  it("ved et nytt forsøk får reservasjonen den laveste rammen, så en senere heving teller derfra", async () => {
    const tenant = await freshTenant("rammenyttforsok");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await unknownSubmit(w, { day: 100 });
    await releaseSubmit(id);
    await update(w, id, { requested_daily_limit_ore: 500 });
    w.gw.createImpl = created;
    await submit(w, id);
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "confirmed", day_minor: "500", day_frame_minor: "100" });
    await update(w, id, { requested_daily_limit_ore: 600 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "500", day_frame_minor: "600" });
  });

  it("etter A.1 (frigivelse og fjernet grunnlag) gjelder bare det nye forsøket: senking går under nødbryteren, og en urelatert endring sender ikke gamle verdier", async () => {
    const tenant = await freshTenant("a1fjernet");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const id = await draft(w, { day: 100, week: 400 });
    await update(w, id, { requested_online_enabled: false });
    w.gw.createImpl = async () => { throw timeout(); };
    await expect(submit(w, id)).rejects.toThrow();
    expect((await clearSubmitted(id)).rowCount).toBe(0); // ikke frigitt ennå: ingenting fjernes
    await releaseSubmit(id);
    expect((await clearSubmitted(id)).rowCount).toBe(1);
    await update(w, id, { requested_daily_limit_ore: 500, requested_weekly_limit_ore: null, requested_online_enabled: true });
    w.gw.createImpl = created;
    await submit(w, id);
    await killOn(tenant);
    await update(w, id, { requested_transaction_limit_ore: 40 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 500, weeklyLimitOre: null, onlineEnabled: true, transactionLimitOre: 40 });
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 300 }))).toBe("ok");
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 300 });
  });

  it("et sikkert avslått forsøk etterlater ikke noe grunnlag, og lar et tidligere uavklart stå", async () => {
    const tenant = await freshTenant("avslattgrunnlag");
    const w = world(tenant);
    await cap(tenant, 1_000_000);
    const first = await draft(w, { day: 100 });
    w.gw.createImpl = async () => { throw rejected(422); };
    await expect(submit(w, first)).rejects.toThrow("wallester_api_failed_422");
    expect(await basis(first)).toBeNull();

    const second = await unknownSubmit(w, { day: 100 });
    await releaseSubmit(second);
    await update(w, second, { requested_daily_limit_ore: 500 });
    w.gw.createImpl = async () => { throw rejected(422); };
    await expect(submit(w, second)).rejects.toThrow("wallester_api_failed_422");
    expect(await basis(second)).toMatchObject({ daily: 100 });
  });

  it("endringer på et utkast med uavklart innsending vurderes mot det raden ber om, ikke mot det innsendingen sendte", async () => {
    const tenant = await freshTenant("utkastvurdering");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await unknownSubmit(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 500 });
    await killOn(tenant);
    expect(await verdictOf(update(w, id, { requested_daily_limit_ore: 300 }))).toBe("ok");
    expect(w.gw.pushes).toHaveLength(0);
  });

  it("et manuelt tilknyttet kort uten lagret innsending mistros: ingen verdi i raden er grunnlag", async () => {
    const tenant = await freshTenant("eldretilknytning");
    const w = world(tenant);
    await cap(tenant, 1_000);
    const id = await unknownSubmit(w, { day: 100 });
    await admin.query("UPDATE card_spend_policies SET submitted_policy = NULL WHERE card_id = $1", [id]); // innsendt før kolonnen fantes
    await update(w, id, { requested_daily_limit_ore: 50_000 });
    await linkCard(id);
    await killOn(tenant);
    await expect(update(w, id, { requested_weekly_limit_ore: 60_000 })).rejects.toThrow(/kill_switch/);
    expect(w.gw.pushes).toHaveLength(0);
  });
});

describe("per-kjøp-grensen kan ikke fjernes på et sendt kort", () => {
  it("avslås uttrykkelig (også sammen med en sperring og med nødbryteren på) uten å sende noe; sperringen alene går", async () => {
    const tenant = await freshTenant("perkjopfjern");
    const w = world(tenant);
    const id = await submitted(w, { day: 100, tx: 50 });
    await expect(update(w, id, { requested_transaction_limit_ore: null })).rejects.toThrow("payout_cap_limit_removal: grensen kan ikke fjernes - sett et høyere tall");
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null, requested_online_enabled: false }))).toBe("payout_cap_limit_removal");
    expect(w.gw.pushes).toHaveLength(0);
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
    // et utkast er ikke sendt: fjerningen går, men den er en løsning og stoppes av nødbryteren som ellers
    await new FinanceService(poolA).disableKillSwitch(tenant, OWNER);
    const only = await draft(w, { day: 100, tx: 50 });
    await new FinanceService(poolA).enableKillSwitch(tenant, OWNER, "test");
    await expect(update(w, only, { requested_transaction_limit_ore: null })).rejects.toThrow(/kill_switch/);
    await new FinanceService(poolA).disableKillSwitch(tenant, OWNER);
    await update(w, only, { requested_transaction_limit_ore: null });
    expect(await policyRow(only)).toMatchObject({ requested_transaction_limit_ore: null });
  });
});

describe("en tidsavbrutt senking", () => {
  it("sendes ikke tilbake til den høye verdien av neste urelaterte endring", async () => {
    const tenant = await freshTenant("senketimeout");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    await update(w, id, { requested_daily_limit_ore: 500 });
    failWith(w, timeout);
    await expect(update(w, id, { requested_daily_limit_ore: 100 })).rejects.toThrow("fetch failed");
    succeed(w);
    await update(w, id, { requested_weekly_limit_ore: 900 });
    expect(w.gw.pushes.at(-1)).toMatchObject({ dailyLimitOre: 100 });
  });
});

describe("en ugyldig beløpsenhet avviser også lesing", () => {
  const envelope = (type: string, data: Record<string, unknown>): Buffer => Buffer.from(JSON.stringify({ event: "notification", type, data }));
  const auth = `Basic ${Buffer.from(`${WEBHOOK.username}:${WEBHOOK.password}`).toString("base64")}`;

  it("transporten tolker ingen beløp, webhook-hendelser med beløp ber om ny levering, og frys virker fortsatt", async () => {
    const tenant = await freshTenant("ugyldiglesing");
    await cap(tenant, 1_000_000_000, "day", "EUR");
    const set = world(tenant, { unit: "Major " });
    const id = await draft(set, { day: 100_000 }, "EUR");
    await submit(set, id);
    expect(set.units).toEqual(["major"]);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ transactions: [{ id: "t1", card_id: "wc", type: "purchase", amount: 100, currency: "EUR" }], authorizations: [], available_amount: 100, currency: "EUR" })));
    const transport = new WallesterTransport(creds.baseUrl, creds.apiKey, creds.sign, creds.accountId, wallesterAmountUnit("kroner"));
    await expect(transport.listTransactions("wc", null)).rejects.toThrow("wallester_payload_invalid:transaction:amount_unit_invalid");
    await expect(transport.getAccountBalance()).rejects.toThrow("wallester_payload_invalid:balance:amount_unit_invalid");
    // og ingen grense skrives ut selv om transporten kalles direkte
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { sent.push(String(url)); return new Response("{}"); });
    const amounts: WallesterCardLimitsInput = { transactionLimitOre: null, dailyLimitOre: 100, weeklyLimitOre: null, monthlyLimitOre: null, atmEnabled: false, onlineEnabled: true, contactlessEnabled: true };
    await expect(transport.updateCardLimits("wc-1", amounts, "NOK", "limits")).rejects.toThrow("invalid_amount_ore:amount_unit_invalid");
    expect(sent).toEqual([]);

    const broken = world(tenant, { unit: "kroner", gw: set.gw });
    const providerCardId = String((await cardRow(id))["provider_card_id"]);
    await expect(broken.cards.ingestWallesterWebhookEvent(envelope("authorization", { id: "auth-k1", card_id: providerCardId, status: "approved", amount: 12, currency: "EUR" }), auth)).resolves.toMatchObject({ status: "failed_retryable" });
    expect((await admin.query("SELECT 1 FROM card_authorizations WHERE card_id = $1", [id])).rows).toHaveLength(0);
    expect((await admin.query("SELECT 1 FROM wallester_webhook_events WHERE tenant_id = $1", [tenant])).rows).toHaveLength(0);
    set.gw.blockCard = blockStub;
    await expect(broken.cards.freezeCard(tenant, "business", id, OWNER)).resolves.toMatchObject({ state: "frozen" });
    // samme hendelse behandles når eieren har rettet verdien
    await expect(set.cards.ingestWallesterWebhookEvent(envelope("authorization", { id: "auth-k1", card_id: providerCardId, status: "approved", amount: 12, currency: "EUR" }), auth)).resolves.toMatchObject({ status: "processed" });
  });
});
