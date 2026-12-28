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
import { CardService, type UpdateSpendPolicyInput, type WallesterCredentials } from "../src/card-service.ts";
import { FinancePayoutCapError, createAdSpendCapPort, exposureFrames, exposureIncrease, judgePayoutCap, judgePayoutCaps, minFrames } from "../src/index.ts";
import {
  WallesterApiError, WallesterTransport, createRsaJwtSigner,
  type CreateWallesterCardInput, type WallesterAccountBalance, type WallesterAuthorizationObject, type WallesterCardLimitsApplied, type WallesterCardLimitsInput,
  type WallesterCardObject, type WallesterGateway, type WallesterPage, type WallesterTransactionObject
} from "../src/wallester-transport.ts";
import { WallesterFinanceTransport } from "../src/wallester-tool-transport.ts";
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
  createImpl: () => Promise<WallesterCardObject> = async () => ({ id: `wc-${randomUUID()}`, status: "active", maskedCardNumber: "…1111", accountId: "wacc-sf34", tokenizationStatus: null });
  updateImpl: (limits: WallesterCardLimitsInput) => Promise<WallesterCardLimitsApplied> = async (limits) => ({ ...limits, confirmed: true });
  createCard(input: CreateWallesterCardInput): Promise<WallesterCardObject> { this.creates.push(input); return this.createImpl(); }
  updateCardLimits(_id: string, limits: WallesterCardLimitsInput): Promise<WallesterCardLimitsApplied> { this.pushes.push(limits); return this.updateImpl(limits); }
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
}
function world(tenant: string, opts: { pool?: pg.Pool; noCredentials?: boolean; gw?: CardGateway } = {}): World {
  const gw = opts.gw ?? new CardGateway();
  const cards = new CardService(opts.pool ?? poolA, { getCredentials: async () => (opts.noCredentials === true ? null : creds) }, () => gw, () => null, () => tenant);
  return { tenant, cards, gw };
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
/** Et kort slik det så ut FØR denne pakken: innsendt, men uten en eneste reservasjon. */
async function forgetLedger(tenant: string): Promise<void> {
  await admin.query("DELETE FROM finance_payout_cap_reservations WHERE tenant_id = $1", [tenant]);
}
const policyRow = async (cardId: string) => (await admin.query("SELECT * FROM card_spend_policies WHERE card_id = $1", [cardId])).rows[0] as Record<string, unknown>;
const cardRow = async (cardId: string) => (await admin.query("SELECT submitted_at, provider_card_id, state, anomaly_flags FROM provider_cards WHERE card_id = $1", [cardId])).rows[0] as Record<string, unknown>;
const audits = async (tenant: string) =>
  (await admin.query("SELECT decision, reason, tool_id, action, capability_class, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'finance.payout_cap_denied' ORDER BY audit_id", [tenant])).rows as Array<{ decision: string; reason: string; tool_id: string; action: string; capability_class: string; person_id: string; payload: Record<string, unknown> }>;

const timeout = (): Error => Object.assign(new Error("fetch failed"), { name: "TimeoutError" });
const rejected = (status = 422): WallesterApiError => new WallesterApiError(`wallester_api_failed_${status}`, status, false);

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
    // per kjøp er ikke en ramme og kan fjernes så lenge en periodegrense står
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null }))).toBe("ok");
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
    await expect(update(w, id, { requested_daily_limit_ore: 300 })).rejects.toThrow("wallester_api_failed_400");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ state: "unknown", day_minor: "200" });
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
  });

  it("et avslått løft som fortsatt ligger som ønsket grense, veies når en kanal-endring sender det med", async () => {
    const tenant = await freshTenant("repush");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async () => { throw rejected(400); };
    await expect(update(w, id, { requested_daily_limit_ore: 500 })).rejects.toThrow("wallester_api_failed_400");
    await putPayoutCap(admin, tenant, { hard: 300 });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("payout_cap_exceeded");
    expect(w.gw.pushes).toHaveLength(1);
    await putPayoutCap(admin, tenant, { hard: 1_000_000 });
    expect(await verdictOf(update(w, id, { requested_online_enabled: false }))).toBe("ok");
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "400" });
  });

  it("leverandøren ekkoet en lavere grense enn sendt: neste heving telles fra ekkoet", async () => {
    const tenant = await freshTenant("echo");
    const w = world(tenant);
    const id = await submitted(w, { day: 100 });
    w.gw.updateImpl = async (limits) => ({ ...limits, dailyLimitOre: 100, confirmed: false });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "200", state: "unknown" });
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "200", state: "confirmed" });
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
    w.gw.updateImpl = async (limits) => ({ ...limits, confirmed: true });
    await update(w, id, { requested_daily_limit_ore: 300 });
    expect((await ledger(tenant)).at(-1)).toMatchObject({ day_minor: "100" });
  });

  it("en senking som fortsatt er i luften da en heving bekreftes, er historikk når den ender ukjent (den kan være anvendt sist)", async () => {
    const tenant = await freshTenant("overlap");
    const w = world(tenant);
    const id = await submitted(w, { day: 200 });
    let fail!: (err: Error) => void;
    w.gw.updateImpl = () => new Promise<WallesterCardLimitsApplied>((_resolve, reject) => { fail = reject; });
    const lower = update(w, id, { requested_daily_limit_ore: 100 });
    await vi.waitFor(() => expect(w.gw.pushes).toHaveLength(1));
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
    expect((await ledger(tenant)).map((r) => [r.state, r.day_frame_minor, r.month_frame_minor])).toEqual([["confirmed", "100", "3100"], ["unknown", "200", "3100"], ["confirmed", "200", "3000"]]);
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
    expect(await verdictOf(update(w, id, { requested_transaction_limit_ore: null }))).toBe("payout_cap_limit_required");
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
