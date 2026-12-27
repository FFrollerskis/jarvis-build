import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfirmationStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { FORBIDDEN_MODEL_TOOL_IDS, MeshToolExecutor, ToolGateway, buildToolManifest, chatReadTierMeshTools, firstWaveTools, type MeshToolGuards } from "@jarvis/tool-gateway";
import {
  FinanceReconciliationService, FinanceService, FinanceTransport, StripeFinanceTransport, fikenPostingDescription, findPaymentIntentSpaces, runFinanceReconciliationForAllTenants, runFinanceSpendIntegritySweepForAllTenants,
  runNeonomicsSweepForAllTenants, runStripePaymentSyncForAllTenants, runVippsPaymentSyncForAllTenants, runWallesterSweepForAllTenants, withOwnerFinanceTenant, type FinanceSweepOptions, type StripePaymentWriter
} from "@jarvis/finance";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { financeOwnerPaymentsEnabled, parseOwnerPaymentCreate } from "../src/finance-actions.ts";
import { OWNER_INTENT_TARGET_TOOLS, createOwnerIntentTargetResolver } from "../src/finance-owner-wiring.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-WIRE-FIN (hull 1): eierens opprettelse av en betalingsintensjon via `POST /finance/actions` `create_payment_intent`, mot ekte API-server, ekte ToolGateway (policy,
 * nødbrems, frys, revisjon) og ekte FinanceService over embedded Postgres. Flagg AV = handlingen finnes ikke (identisk med main). Flagg PÅ = KUN eier, KUN web-kanal,
 * step-up, validert beløp/valuta/mottaker, idempotensnøkkel og revisjon. Selve innsendingen er uendret klasse D (wpf1) og bevises ende til ende i FI-01.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let urlOn = "";
let urlOff = "";
const closers: Array<() => Promise<void>> = [];
let finance: FinanceService;
let gateway: ToolGateway;

const TENANT = "tenant-wirefin";
const TENANT_B = "tenant-wirefin-b";
const TENANT_BIZ = "tenant-wirefin-biz";
const OWNER = "person-wirefin-owner";
const GUEST = "person-wirefin-guest";
const OTHER = "person-wirefin-other";

/** Leverandørenes konfigurerte tenant (`JARVIS_*_TENANT_ID`); en test kan flytte bindingen og setter den tilbake. */
const providerTenant: { stripe: string | null; vipps: string | null; neonomics: string | null } = { stripe: TENANT, vipps: null, neonomics: null };

const providerCalls: string[] = [];
const stripe = new Proxy({} as StripePaymentWriter, {
  get: (_t, name) => async () => { providerCalls.push(String(name)); throw new Error("sys: leverandøren skal aldri kalles ved opprettelse"); }
});

interface Grant { person_id: string; tenant_id: string; memory_space: string; session_id: string; device_id: string; channel: string; auth_strength: string }
const grant = (channel: string, over: Partial<Grant> = {}): Grant => ({
  person_id: OWNER, tenant_id: TENANT, memory_space: "personal", session_id: `s-${channel}`, device_id: "dev-own", channel, auth_strength: "signed", ...over
});
const GRANTS: Record<string, Grant> = {
  "owner-web": grant("web"),
  "owner-active": grant("web", { auth_strength: "active" }),
  "owner-passive": grant("web", { auth_strength: "passive" }),
  "owner-telegram": grant("telegram"),
  "owner-voice": grant("voice"),
  "owner-desktop": grant("desktop"),
  "owner-api": grant("api"),
  "owner-mobile": grant("mobile"),
  "owner-delegated": grant("web", { session_id: "s-delegated" }),
  "guest-web": grant("web", { person_id: GUEST }),
  "other-web": grant("web", { person_id: OTHER, tenant_id: TENANT_B })
};

const killSwitch = new KillSwitch();
const controls = new OwnerControls(killSwitch);

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wirefin-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_wirefin LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_wirefin");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'Eier', 'person'), ('${TENANT_B}', 'Annen', 'person'), ('${TENANT_BIZ}', 'Syntetisk bedrift', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier'), ('${GUEST}', 'Gjest'), ('${OTHER}', 'Annen');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}'), ('${GUEST}', '${TENANT}'), ('${OTHER}', '${TENANT_B}');
  `);
  appPool = createPool({ ...base, user: "jarvis_wirefin", password: "pw2" });
  finance = new FinanceService(
    appPool, () => ({ createGeneralJournalEntry: async () => { throw new Error("nei"); }, listCompanies: async () => [] }),
    { getCredentials: async () => ({ secretKey: ["sk", "test", "fixture"].join("_") }) }, () => stripe, () => "whsec-fixture", () => providerTenant.stripe,
    undefined, undefined, undefined, () => providerTenant.vipps, undefined, undefined, undefined, () => providerTenant.neonomics
  );
  const policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch,
    authority: { owner_person_id: OWNER, owner_tenants: [TENANT] }
  });
  gateway = new ToolGateway(appPool, policy, { name: "wirefin", get: async (ref: string) => `fixture-${ref}` }, controls, undefined, {
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [TENANT], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) }
  });
  for (const tool of firstWaveTools({
    finance: new FinanceTransport(finance, { getCredentials: async () => ({ refreshToken: "t", companySlug: "firma" }) }, new FinanceReconciliationService(appPool)),
    finance_stripe: new StripeFinanceTransport(finance)
  })) gateway.register(tool);

  const depsFor = (extra: Record<string, unknown>): ApiDeps => ({
    grants: { verify: async (token: string) => (GRANTS[token] ? { ok: true, grant: GRANTS[token] } : { ok: false, reason: "grant_invalid" }) },
    identity: {
      resolveIdentity: async (i: Record<string, string>) => ({
        ok: true,
        identity: {
          person_id: i["person_id"], tenant_id: i["tenant_id"], memory_space_id: i["memory_space"], session_id: i["session_id"], device_id: i["device_id"], channel: i["channel"], auth_strength: i["auth_strength"],
          // Grant bærer ingen delegasjon i dag; identitetstjenesten kan gjøre det. Ruten skal nekte uansett kilde.
          ...(i["session_id"] === "s-delegated" ? { delegation_id: "deleg-wirefin" } : {})
        }
      })
    },
    executive: { gateway },
    confirmations: new ConfirmationStore(appPool),
    owner: { tenant_id: TENANT, person_id: OWNER },
    ...extra
  } as unknown as ApiDeps);
  for (const [extra, set] of [[{ financeOwnerPayments: true }, (u: string) => { urlOn = u; }], [{}, (u: string) => { urlOff = u; }]] as const) {
    const server = createApiServer(depsFor(extra));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    set(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  }
}, 240_000);

afterAll(async () => {
  for (const close of closers) await close();
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

type Json = Record<string, unknown>;
type Reply = { status: number; body: Json };
const post = async (base: string, path: string, body: unknown): Promise<Reply> => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Json };
};
const fin = (token: string | undefined, action: string, parameters: Json, base = urlOn): Promise<Reply> =>
  post(base, "/finance/actions", { ...(token === undefined ? {} : { grant_token: token }), action, parameters });

let keyCounter = 0;
const input = (over: Json = {}): Json => ({
  idempotency_key: `wirefin-key-${++keyCounter}`, purpose: "Syntetisk formål", amount_ore: 12_500, currency: "NOK", vendor_name: "Syntetisk mottaker", account_code: "kategori", provider: "stripe", ...over
});
const create = (token: string | undefined, over: Json = {}, base = urlOn): Promise<Reply> => fin(token, "create_payment_intent", input(over), base);
const rowCount = async (): Promise<number> => (await adminPool.query("SELECT count(*)::int AS n FROM payment_intents")).rows[0].n as number;
const data = (r: Reply): Json => r.body["data"] as Json;

describe("flagget er kun eksakt `on` (etter trim)", () => {
  it.each([["on", true], [" on ", true], ["ON", false], ["true", false], ["1", false], ["off", false], ["onn", false], ["", false], [undefined, false]] as const)("%j -> %s", (value, expected) => {
    expect(financeOwnerPaymentsEnabled(value === undefined ? {} : { JARVIS_FINANCE_OWNER_PAYMENTS: value })).toBe(expected);
  });
});

describe("flagg AV: handlingen finnes ikke - samme svar som en ukjent action, før grant og uten skriving", () => {
  it("create_payment_intent er action_not_allowed for alle, også eieren, og identisk med en ukjent action", async () => {
    const before = await rowCount();
    for (const token of ["owner-web", "owner-telegram", "ugyldig-grant", undefined]) {
      const res = await create(token, {}, urlOff);
      const unknown = await fin(token, "noe_annet", {}, urlOff);
      // Uten grant avvises kroppen (401) før action-sjekken, med eller uten flagget - ellers er det action-avslaget.
      expect([res.status, res.body["error"]]).toEqual(token === undefined ? [401, expect.any(String)] : [400, "malformed_request"]);
      expect({ status: unknown.status, error: unknown.body["error"], reason: unknown.body["reason"] }).toEqual({ status: res.status, error: res.body["error"], reason: res.body["reason"] });
    }
    expect(await rowCount()).toBe(before);
  });

  it("de andre handlingene svarer likt med og uten flagget", async () => {
    for (const [action, parameters] of [["preview", { tool: "finance.submit_payment_intent", payment_intent_id: "fin-pi-finnes-ikke" }], ["reconciliation_status", {}]] as const) {
      const on = await fin("owner-web", action, parameters);
      const off = await fin("owner-web", action, parameters, urlOff);
      expect([on.status, on.body["error"], on.body["reason"]]).toEqual([off.status, off.body["error"], off.body["reason"]]);
    }
  });
});

describe("flagg PÅ: eieren oppretter et utkast - rad, hendelse, revisjon og ingenting til leverandøren", () => {
  it("200 med utkastet; raden ligger i eierens business-rom med eier og leverandør; hendelsen og revisjonsraden bærer eieren; preview finner den", async () => {
    const params = input({ amount_ore: 45_000, currency: "NOK", vendor_name: "Syntetisk mottaker AS", vendor_provider_ref: "acct-syntetisk", counter_account_code: "motkonto" });
    const res = await fin("owner-web", "create_payment_intent", params);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["ok"]).toBe(true);
    expect(data(res)).toMatchObject({ tool: "finance.create_payment_intent", state: "draft", amount_ore: 45_000, currency: "NOK", vendor_name: "Syntetisk mottaker AS", provider: "stripe" });
    const id = String(data(res)["payment_intent_id"]);
    const row = (await adminPool.query("SELECT * FROM payment_intents WHERE payment_intent_id = $1", [id])).rows[0] as Json;
    expect(row).toMatchObject({ tenant_id: TENANT, memory_space_id: "business", state: "draft", provider: "stripe", provider_ref: null, owner_person_id: OWNER, idempotency_key: params["idempotency_key"], vendor_provider_ref: "acct-syntetisk", counter_account_code: "motkonto" });
    expect(String(row["amount_ore"])).toBe("45000");
    const events = (await adminPool.query("SELECT event_type, actor_person_id FROM payment_intent_events WHERE payment_intent_id = $1", [id])).rows;
    expect(events).toEqual([{ event_type: "intent_created", actor_person_id: OWNER }]);
    const audit = (await adminPool.query("SELECT type, tool_id, action, person_id, tenant_id, decision FROM audit_events WHERE tool_id = 'finance' AND action = 'create_payment_intent' ORDER BY audit_id DESC LIMIT 1")).rows[0] as Json;
    expect(audit).toMatchObject({ type: "tool.executed", person_id: OWNER, tenant_id: TENANT });
    expect(providerCalls).toEqual([]);
    const preview = await fin("owner-web", "preview", { tool: "finance.submit_payment_intent", payment_intent_id: id });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(data(preview)).toMatchObject({ allowed: true, binding: { expected_amount_ore: 45_000, expected_currency: "NOK" } });
  });
});

describe("KUN eier, KUN web, KUN med step-up: alt annet får avslag og ingen rad", () => {
  it.each([
    [undefined, 401, undefined, undefined],
    ["ugyldig-grant", 403, "identity_denied", "grant_invalid"],
    ["owner-active", 403, "step_up_required", "step_up_required:signed_device_session"],
    ["owner-passive", 403, "step_up_required", "step_up_required:signed_device_session"],
    ["owner-telegram", 403, "step_up_required", "step_up_required:channel_telegram_not_allowed"],
    ["owner-voice", 403, "step_up_required", "step_up_required:channel_voice_not_allowed"],
    ["owner-desktop", 403, "channel_not_allowed", "finance_create_requires_web_channel"],
    ["owner-api", 403, "channel_not_allowed", "finance_create_requires_web_channel"],
    ["owner-mobile", 403, "channel_not_allowed", "finance_create_requires_web_channel"],
    ["owner-delegated", 403, "owner_only", "finance_actions_require_owner"],
    ["guest-web", 403, "owner_only", "finance_actions_require_owner"],
    ["other-web", 403, "owner_only", "finance_actions_require_owner"]
  ] as const)("%s -> %s", async (token, status, error, reason) => {
    const before = await rowCount();
    const res = await create(token);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    if (error !== undefined) expect(res.body["error"]).toBe(error);
    if (reason !== undefined) expect(res.body["reason"]).toBe(reason);
    expect(await rowCount()).toBe(before);
  });
});

describe("validering: identitet kommer aldri fra klienten, og beløp/valuta/mottaker/leverandør/nøkkel må være gyldige", () => {
  it.each([
    [{ tenant_id: TENANT_B }, "unknown_parameter:tenant_id"],
    [{ memory_space: "personal" }, "unknown_parameter:memory_space"],
    [{ owner_person_id: OTHER }, "unknown_parameter:owner_person_id"],
    [{ actor_person_id: OTHER }, "unknown_parameter:actor_person_id"],
    [{ tool: "finance.submit_payment_intent" }, "unknown_parameter:tool"],
    [{ amount_ore: 0 }, "amount_ore_invalid"],
    [{ amount_ore: -1 }, "amount_ore_invalid"],
    [{ amount_ore: 1.5 }, "amount_ore_invalid"],
    [{ amount_ore: "100" }, "amount_ore_invalid"],
    [{ amount_ore: 1_000_000_001 }, "amount_ore_invalid"],
    [{ currency: "nok" }, "currency_invalid"],
    [{ currency: "NOKK" }, "currency_invalid"],
    [{ currency: undefined }, "currency_invalid"],
    [{ currency: "JPY" }, "currency_invalid"],
    [{ currency: "KWD" }, "currency_invalid"],
    [{ currency: "PLN" }, "currency_invalid"],
    [{ vendor_name: "" }, "vendor_name_invalid"],
    [{ vendor_name: "   " }, "vendor_name_invalid"],
    [{ vendor_name: "x".repeat(121) }, "vendor_name_invalid"],
    [{ vendor_name: "A\u202Eki" }, "vendor_name_invalid"],
    [{ vendor_name: "linje\nskift" }, "vendor_name_invalid"],
    [{ vendor_name: "Bygg \u{1F468}\u200D\u{1F469}" }, "vendor_name_invalid"],
    [{ purpose: "a\u200bb" }, "purpose_invalid"],
    [{ purpose: "x".repeat(201) }, "purpose_invalid"],
    [{ provider: "paypal" }, "provider_invalid"],
    [{ provider: undefined }, "provider_invalid"],
    [{ account_code: "med mellomrom" }, "account_code_invalid"],
    [{ account_code: undefined }, "account_code_invalid"],
    [{ counter_account_code: "" }, "counter_account_code_invalid"],
    [{ vendor_provider_ref: "" }, "vendor_provider_ref_invalid"],
    [{ vendor_id: "a b" }, "vendor_id_invalid"],
    [{ idempotency_key: "kort" }, "idempotency_key_invalid"],
    [{ idempotency_key: "med mellomrom nøkkel" }, "idempotency_key_invalid"],
    [{ idempotency_key: undefined }, "idempotency_key_invalid"]
  ] as Array<[Json, string]>)("%j -> %s", async (over, reason) => {
    const before = await rowCount();
    const res = await create("owner-web", over);
    expect([res.status, res.body["error"], res.body["reason"]], JSON.stringify(over)).toEqual([400, "malformed_request", reason]);
    expect(await rowCount()).toBe(before);
  });

  it("en emoji satt sammen med nullbredde-binder er lov i formålet, men aldri i mottakernavnet (strengere regel for den eieren skal kjenne igjen)", async () => {
    const res = await create("owner-web", { purpose: "Familietur \u{1F468}\u200D\u{1F469}" });
    expect([res.status, res.body["ok"]], JSON.stringify(res.body)).toEqual([200, true]);
  });

  it("Fiken er ikke tilgjengelig for eierens utkast (400, ingen rad), og domenets egne regler gjelder fortsatt: en ukjent leverandør-id er 404", async () => {
    const before = await rowCount();
    const fiken = await create("owner-web", { provider: "fiken", account_code: "6540" });
    expect([fiken.status, fiken.body["error"], fiken.body["reason"]], JSON.stringify(fiken.body)).toEqual([400, "malformed_request", "provider_fiken_not_available"]);
    const vendor = await create("owner-web", { vendor_id: "vendor-finnes-ikke" });
    expect([vendor.status, vendor.body["error"]], JSON.stringify(vendor.body)).toEqual([404, "vendor_not_found"]);
    expect(await rowCount()).toBe(before);
  });
});

describe("idempotens: samme nøkkel gir samme intensjon, aldri en ekstra, og aldri en stille annen betaling", () => {
  it("samme nøkkel og parametre to ganger, og fem samtidige, gir én rad og én hendelse", async () => {
    const before = await rowCount();
    const params = input({ idempotency_key: "wirefin-replay-0001" });
    const first = await fin("owner-web", "create_payment_intent", params);
    const second = await fin("owner-web", "create_payment_intent", params);
    const parallel = await Promise.all(Array.from({ length: 5 }, () => fin("owner-web", "create_payment_intent", params)));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const id = data(first)["payment_intent_id"];
    for (const r of [second, ...parallel]) expect([r.status, data(r)["payment_intent_id"]], JSON.stringify(r.body)).toEqual([200, id]);
    expect(await rowCount()).toBe(before + 1);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM payment_intent_events WHERE payment_intent_id = $1 AND event_type = 'intent_created'", [id])).rows[0].n).toBe(1);
  });

  it.each([["amount_ore", 99_999], ["vendor_name", "En annen mottaker"], ["currency", "SEK"], ["provider", "vipps"]] as const)(
    "samme nøkkel med annen %s er 409 idempotency_conflict, ingen ny rad og ingen endring", async (field, value) => {
      const params = input({ idempotency_key: `wirefin-conflict-${field}` });
      const first = await fin("owner-web", "create_payment_intent", params);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const before = await rowCount();
      const res = await fin("owner-web", "create_payment_intent", { ...params, [field]: value });
      expect([res.status, res.body["error"]], JSON.stringify(res.body)).toEqual([409, "idempotency_conflict"]);
      expect(await rowCount()).toBe(before);
    });

  it("samme nøkkel med en annen leverandør-identitet (vendor_id) er også konflikt, ikke den gamle raden", async () => {
    await adminPool.query(
      "INSERT INTO finance_vendors (vendor_id, tenant_id, memory_space_id, name, created_by_person_id) VALUES ('fin-vendor-wirefin-1', $1, 'business', 'V1', $2)", [TENANT, OWNER]
    );
    const params = input({ idempotency_key: "wirefin-conflict-vendor", vendor_id: "fin-vendor-wirefin-1" });
    const first = await fin("owner-web", "create_payment_intent", params);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const res = await fin("owner-web", "create_payment_intent", { ...params, vendor_id: undefined });
    expect([res.status, res.body["error"]], JSON.stringify(res.body)).toEqual([409, "idempotency_conflict"]);
  });
});

describe("valuta og rom: kun todesimalvalutaer, og en nøkkel fra et annet rom er en konflikt", () => {
  it("ruten godtar nøyaktig todesimalvalutaene (ren tolking - hver valuta som lagres er bevist i tjenestetestene)", () => {
    for (const currency of ["NOK", "SEK", "DKK", "EUR", "USD", "GBP", "CHF"]) expect(parseOwnerPaymentCreate(input({ currency })).ok, currency).toBe(true);
    for (const currency of ["JPY", "ISK", "KWD", "BHD", "PLN", "nok", ""]) {
      expect(parseOwnerPaymentCreate(input({ currency })), currency).toEqual({ ok: false, reason: "currency_invalid" });
    }
  });

  it("en sådd JPY-rad gir verken kort eller leverandørkall: ingen beløp i feil skala, ingen bekreftelse, og direkte innsending stoppes i preflight", async () => {
    const id = `fin-pi-wirefin-jpy-${++keyCounter}`;
    await adminPool.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, memory_space_id, idempotency_key, purpose, amount_ore, currency, vendor_name, account_code, provider)
       VALUES ($1, $2, 'business', $3, 'Syntetisk', 12500, 'JPY', 'Syntetisk mottaker', 'kategori', 'stripe')`,
      [id, TENANT, `wirefin-jpy-${keyCounter}`]
    );
    const cards = async (): Promise<number> => (await adminPool.query("SELECT count(*)::int AS n FROM action_confirmations")).rows[0].n as number;
    const before = await cards();
    const target = { tool: "finance.submit_payment_intent", payment_intent_id: id };
    const preview = await fin("owner-web", "preview", target);
    expect(data(preview), JSON.stringify(preview.body)).toMatchObject({ allowed: false, reason: "currency_not_supported" });
    expect(String(data(preview)["summary"])).toContain("beløp ikke vist");
    expect(String(data(preview)["summary"])).not.toContain("125,00");
    const request = await fin("owner-web", "request", target);
    expect([request.status, request.body["error"], request.body["reason"]], JSON.stringify(request.body)).toEqual([409, "not_submittable", "currency_not_supported"]);
    expect(await cards()).toBe(before);
    const direct = await gateway.execute({
      identity: { person_id: OWNER, tenant_id: TENANT, memory_space_id: "business", session_id: "s-web", device_id: "dev-own", channel: "web", auth_strength: "signed" } as IdentityContext,
      tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: TENANT, memory_space: "business", payment_intent_id: id }, idempotency_key: `wirefin-direct-${keyCounter}`
    });
    expect([direct.ok, direct.ok ? "" : direct.reason]).toEqual([false, "preflight_invalid:currency_not_supported"]);
    expect((await adminPool.query("SELECT state FROM payment_intents WHERE payment_intent_id = $1", [id])).rows[0].state).toBe("draft");
    expect(providerCalls).toEqual([]);
  });

  it("en nøkkel som bare finnes i et annet rom gir 409 idempotency_conflict uten intern feiltekst og uten ny rad", async () => {
    const key = `wirefin-other-room-${++keyCounter}`;
    await finance.createPaymentIntent(TENANT, "personal", {
      idempotency_key: key, purpose: "Syntetisk formål", amount_ore: 12_500, currency: "NOK", vendor_name: "Syntetisk mottaker", account_code: "kategori", provider: "stripe"
    });
    const before = await rowCount();
    const res = await create("owner-web", { idempotency_key: key });
    expect([res.status, res.body["error"], res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "idempotency_conflict", "idempotency_key_already_used_for_another_payment"]);
    expect(JSON.stringify(res.body)).not.toMatch(/TypeError|Cannot read|undefined|memory_space/);
    expect(await rowCount()).toBe(before);
  });
});

describe("leverandørbindingen: en leverandør knyttet til en annen tenant gir intet eierutkast", () => {
  const rowsOf = async (tenantId: string): Promise<unknown[]> =>
    (await adminPool.query("SELECT payment_intent_id, state, provider, anomaly_flags FROM payment_intents WHERE tenant_id = $1 ORDER BY payment_intent_id", [tenantId])).rows;

  it("stripe, vipps og neonomics knyttet til virksomheten: avvist med egen årsak, ingen rad, virksomhetens egne utkast urørt", async () => {
    await seedIn(TENANT_BIZ, "business");
    const business = await rowsOf(TENANT_BIZ);
    const own = await rowsOf(TENANT);
    Object.assign(providerTenant, { stripe: TENANT_BIZ, vipps: TENANT_BIZ, neonomics: TENANT_BIZ });
    try {
      for (const provider of ["stripe", "vipps", "neonomics"]) {
        const res = await create("owner-web", { provider });
        expect([res.status, res.body["error"], res.body["reason"]], `${provider} ${JSON.stringify(res.body)}`).toEqual([409, "provider_unavailable", "provider_not_bound_to_tenant"]);
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${TENANT_BIZ}|tool_failed|provider_tenant_mismatch`));
      }
    } finally {
      Object.assign(providerTenant, { stripe: TENANT, vipps: null, neonomics: null });
    }
    expect(await rowsOf(TENANT)).toEqual(own);
    expect(await rowsOf(TENANT_BIZ)).toEqual(business);
    expect(providerCalls).toEqual([]);
  });

  it("tjenesten nekter bare når bindingen peker på en ANNEN tenant; uten binding og for fiken nektes ingenting", () => {
    const check = (tenantId: string, provider: "fiken" | "stripe" | "vipps" | "neonomics") => () => finance.assertProviderBoundToTenant(tenantId, provider);
    expect(check(TENANT, "stripe")).not.toThrow();
    expect(check(TENANT_BIZ, "stripe")).toThrow(/^provider_tenant_mismatch:stripe$/);
    for (const [tenantId, provider] of [[TENANT, "vipps"], [TENANT_BIZ, "neonomics"], [TENANT_BIZ, "fiken"]] as const) expect(check(tenantId, provider), provider).not.toThrow();
  });

  it("verktøyveien uten oppgitt leverandør går til fiken (ubundet) og stoppes ikke av en Stripe-binding til en annen tenant", async () => {
    Object.assign(providerTenant, { stripe: TENANT_BIZ });
    try {
      const res = await gateway.execute({
        identity: { person_id: OWNER, tenant_id: TENANT, memory_space_id: "business", session_id: "s-web", device_id: "dev-own", channel: "web", auth_strength: "signed" } as IdentityContext,
        tool_id: "finance", action: "create_payment_intent", idempotency_key: `wirefin-default-gw-${++keyCounter}`,
        parameters: {
          tenant_id: TENANT, memory_space: "business", owner_person_id: OWNER, actor_person_id: OWNER, idempotency_key: `wirefin-default-${keyCounter}`,
          purpose: "Syntetisk formål", amount_ore: 12_500, currency: "NOK", vendor_name: "Syntetisk mottaker", account_code: "4000"
        }
      });
      expect([res.ok, res.ok ? (res.data as { provider: string }).provider : res.reason]).toEqual([true, "fiken"]);
    } finally {
      Object.assign(providerTenant, { stripe: TENANT });
    }
  });
});

describe("nødbrems og frys: nektet FØR noe skrives, og virker igjen når den slås av", () => {
  it("global nødbrems og fryst finance-connector gir 403 tool_denied uten rad", async () => {
    const before = await rowCount();
    killSwitch.activate("wirefin-test");
    try {
      const res = await create("owner-web");
      expect([res.status, res.body["error"], res.body["reason"]], JSON.stringify(res.body)).toEqual([403, "tool_denied", "kill_switch_active"]);
    } finally {
      killSwitch.deactivate();
    }
    controls.freezeConnector("finance");
    try {
      const res = await create("owner-web");
      expect([res.status, res.body["error"], res.body["reason"]], JSON.stringify(res.body)).toEqual([403, "tool_denied", "connector_frozen"]);
    } finally {
      controls.unfreezeConnector("finance");
    }
    expect(await rowCount()).toBe(before);
    expect((await create("owner-web")).status).toBe(200);
  });
});

describe("ingen modell-, tale- eller Telegram-vei og ingen direkte utførelse fra ruten", () => {
  it("finance er fortsatt forbudt på modellflaten", () => {
    expect(FORBIDDEN_MODEL_TOOL_IDS).toContain("finance");
  });

  it("kildevakt: web-kanalkravet står etter eier- og step-up-sjekken og før opprettelsen, og ruten kaller aldri gatewayen selv", () => {
    const server = readFileSync(fileURLToPath(new URL("../src/server.ts", import.meta.url)), "utf8");
    const block = server.slice(server.indexOf('url.pathname === "/finance/actions"'), server.indexOf('url.pathname === "/memory/proposals"'));
    const order = ["finance_actions_require_owner", "stepUpDenial(", "finance_create_requires_web_channel", "createOwnerPaymentIntent("].map((s) => block.indexOf(s));
    expect(order.every((i) => i > -1), JSON.stringify(order)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(block).not.toMatch(/gateway\.execute\(/);
  });
});

describe("finansens egen nødbryter stopper INNSENDINGEN, ikke utkastet", () => {
  it("opprettelsen lager kun et utkast (ingenting sendes); preview og request nekter med finance_kill_switch_active til bryteren slås av", async () => {
    await finance.enableKillSwitch(TENANT, OWNER, "wirefin-test");
    try {
      const res = await create("owner-web");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const target = { tool: "finance.submit_payment_intent", payment_intent_id: String(data(res)["payment_intent_id"]) };
      const preview = await fin("owner-web", "preview", target);
      expect(data(preview), JSON.stringify(preview.body)).toMatchObject({ allowed: false, reason: "finance_kill_switch_active" });
      const request = await fin("owner-web", "request", target);
      expect([request.status, request.body["error"]]).toEqual([409, "not_submittable"]);
    } finally {
      await finance.disableKillSwitch(TENANT, OWNER);
    }
    expect(providerCalls).toEqual([]);
  });
});

/** Intensjon opprettet direkte i tjenesten (for oppslag i flere rom og tenanter). */
async function seedIn(tenantId: string, space: MemorySpace): Promise<string> {
  const row = await finance.createPaymentIntent(tenantId, space, {
    idempotency_key: `wirefin-seed-${++keyCounter}-${tenantId}`, purpose: "Syntetisk", amount_ore: 1000, vendor_name: "Syntetisk", account_code: "kategori", provider: "stripe"
  });
  return row.payment_intent_id;
}

describe("hull 3: oppslaget av eierens egen intensjon", () => {
  it("findPaymentIntentSpaces leser kun den oppgitte tenantens rom, og kun de oppgitte rommene", async () => {
    const business = await seedIn(TENANT, "business");
    const personal = await seedIn(TENANT, "personal");
    const guest = await seedIn(TENANT, "guest");
    const foreign = await seedIn(TENANT_B, "business");
    const find = (id: string, spaces: MemorySpace[]) => findPaymentIntentSpaces(appPool, TENANT, id, spaces);
    expect(await find(business, ["business", "personal"])).toEqual(["business"]);
    expect(await find(personal, ["business", "personal"])).toEqual(["personal"]);
    expect(await find(guest, ["business", "personal"])).toEqual([]);
    expect(await find(business, ["personal"])).toEqual([]);
    expect(await find(foreign, ["business", "personal"])).toEqual([]);
    expect(await find("fin-pi-finnes-ikke", ["business", "personal"])).toEqual([]);
    // Dybdeforsvar uten radsikkerhet (admin-poolen omgår RLS): spørringens egne rom- og tenant-filtre holder alene.
    const findRaw = (id: string, spaces: MemorySpace[]) => findPaymentIntentSpaces(adminPool, TENANT, id, spaces);
    expect(await findRaw(business, ["business"])).toEqual(["business"]);
    expect(await findRaw(business, ["personal"])).toEqual([]);
    expect(await findRaw(foreign, ["business", "personal"])).toEqual([]);
  });

  const ownerIdentity = (over: Partial<IdentityContext> = {}): IdentityContext => ({
    person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "s-chat", device_id: "dev-own", channel: "web", auth_strength: "signed", ...over
  } as IdentityContext);

  const recorded = (found: readonly MemorySpace[] | Error) => {
    const calls: Array<{ tenantId: string; id: string; spaces: readonly MemorySpace[] }> = [];
    const resolve = createOwnerIntentTargetResolver({
      owner: { tenant_id: TENANT, person_id: OWNER },
      findSpaces: async (tenantId, id, spaces) => {
        calls.push({ tenantId, id, spaces });
        if (found instanceof Error) throw found;
        return found;
      }
    });
    return { calls, resolve };
  };
  const params = { tenant_id: TENANT, memory_space: "personal", payment_intent_id: "fin-pi-x", amount_ore: 5 };

  it("de fem handlingene mot en eksisterende intensjon er dekket, og ingen andre", () => {
    expect([...OWNER_INTENT_TARGET_TOOLS].sort()).toEqual([
      "finance_neonomics.refresh_payment_state", "finance_stripe.request_refund", "finance_vipps.cancel_payment", "finance_vipps.request_capture", "finance_vipps.request_refund"
    ]);
  });

  it("eieren med step-up får intensjonens rom inn i parameterne; søket går i øktens rom + business + personal, i eierens tenant", async () => {
    const { calls, resolve } = recorded(["business"]);
    await expect(resolve("finance_stripe.request_refund", { ...params }, ownerIdentity())).resolves.toEqual({ ok: true, parameters: { ...params, memory_space: "business" } });
    expect(calls).toEqual([{ tenantId: TENANT, id: "fin-pi-x", spaces: ["personal", "business"] }]);
    const project = recorded(["project"]);
    await project.resolve("finance_vipps.request_capture", { ...params }, ownerIdentity({ memory_space_id: "project" }));
    expect(project.calls[0]?.spaces).toEqual(["project", "business", "personal"]);
    // en klientoppgitt memory_space i parameterne utvider aldri søket
    const spoofed = recorded(["business"]);
    await spoofed.resolve("finance_stripe.request_refund", { ...params, memory_space: "guest" }, ownerIdentity());
    expect(spoofed.calls[0]?.spaces).toEqual(["personal", "business"]);
  });

  it.each([
    ["uten signert økt", ownerIdentity({ auth_strength: "active" })],
    ["fra Telegram", ownerIdentity({ channel: "telegram" })],
    ["fra tale", ownerIdentity({ channel: "voice" })],
    ["en annen person", ownerIdentity({ person_id: GUEST })],
    ["en annen tenant", ownerIdentity({ tenant_id: TENANT_B })],
    ["en delegert", ownerIdentity({ delegation_id: "deleg-x" } as Partial<IdentityContext>)],
    ["uten identitet", undefined],
    ["fra gjesterommet", ownerIdentity({ memory_space_id: "guest" })],
    ["fra delt rom", ownerIdentity({ memory_space_id: "shared" })],
    ["fra helserommet", ownerIdentity({ memory_space_id: "health" })]
  ] as const)("%s: uendret oppførsel og INGEN oppslag", async (_name, identity) => {
    const { calls, resolve } = recorded(["business"]);
    await expect(resolve("finance_stripe.request_refund", { ...params }, identity)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("andre verktøy og manglende id rører ingenting; ukjent, flertydig og utilgjengelig oppslag nekter", async () => {
    const other = recorded(["business"]);
    await expect(other.resolve("finance.submit_payment_intent", { ...params }, ownerIdentity())).resolves.toBeUndefined();
    await expect(other.resolve("finance_stripe.request_refund", { tenant_id: TENANT }, ownerIdentity())).resolves.toBeUndefined();
    expect(other.calls).toEqual([]);
    await expect(recorded([]).resolve("finance_stripe.request_refund", { ...params }, ownerIdentity())).resolves.toEqual({ ok: false, reason: "OWNER_PAYMENT_TARGET_NOT_FOUND" });
    await expect(recorded(["business", "personal"]).resolve("finance_stripe.request_refund", { ...params }, ownerIdentity())).resolves.toEqual({ ok: false, reason: "OWNER_PAYMENT_TARGET_AMBIGUOUS" });
    await expect(recorded(new Error("db nede")).resolve("finance_stripe.request_refund", { ...params }, ownerIdentity())).resolves.toEqual({ ok: false, reason: "OWNER_PAYMENT_TARGET_UNAVAILABLE" });
  });

  const chat = (identity: IdentityContext, extra: Partial<MeshToolGuards> = {}) => {
    const store = new ConfirmationStore(appPool);
    const surface = chatReadTierMeshTools(gateway.list(), [{ tool_id: "finance_stripe", action: "request_refund" }], "act");
    const resolve = createOwnerIntentTargetResolver({ owner: { tenant_id: TENANT, person_id: OWNER }, findSpaces: (t, id, s) => findPaymentIntentSpaces(appPool, t, id, s) });
    return new MeshToolExecutor(gateway, identity, 20_000, surface, undefined, { manifest: buildToolManifest(gateway.list()), confirmations: store, resolveTarget: resolve, ...extra });
  };
  const call = (executor: MeshToolExecutor, id: string) => executor.execute(
    { tool_call_id: `call-${++keyCounter}`, tool_name: "finance_stripe__request_refund", arguments: { idempotency_key: `wirefin-chat-${keyCounter}`, payment_intent_id: id, amount_ore: 100 }, provider: "local", model: "m" },
    { tenant_id: TENANT, idempotency_key: `wirefin-exec-${keyCounter}` }
  );
  const storedParameters = async (confirmationId: unknown): Promise<Json> =>
    (await adminPool.query("SELECT parameters FROM action_confirmations WHERE confirmation_id = $1", [confirmationId])).rows[0]?.parameters as Json;
  const pendingCount = async (): Promise<number> => (await adminPool.query("SELECT count(*)::int AS n FROM action_confirmations")).rows[0].n as number;

  it("chattens refusjon fra en personal-økt: kortet bindes til business-rommet der intensjonen ligger", async () => {
    const id = await seedIn(TENANT, "business");
    const result = await call(chat(ownerIdentity()), id);
    const output = result.output as Json;
    expect(output["confirmation_required"], JSON.stringify(output)).toBe(true);
    expect(await storedParameters(output["confirmation_id"])).toMatchObject({ payment_intent_id: id, memory_space: "business", tenant_id: TENANT });
  });

  it("ukjent og fremmed id: ingen bekreftelse opprettes, og meldingen sier det", async () => {
    const foreign = await seedIn(TENANT_B, "business");
    for (const id of ["fin-pi-finnes-ikke", foreign]) {
      const before = await pendingCount();
      const result = await call(chat(ownerIdentity()), id);
      expect(result.error_category, JSON.stringify(result.output)).toBe("OWNER_PAYMENT_TARGET_NOT_FOUND");
      expect(String((result.output as Json)["message"])).toContain("ingen bekreftelse er laget");
      expect(await pendingCount()).toBe(before);
    }
  });

  it("uten step-up (tale) og i en delegert jobb: oppslaget brukes ikke - rommet er øktens", async () => {
    const id = await seedIn(TENANT, "business");
    for (const executor of [chat(ownerIdentity({ channel: "voice" })), chat(ownerIdentity(), { jobContract: { job_id: "job-wirefin", allowed_tools: ["finance_stripe.request_refund"] } as never })]) {
      const result = await call(executor, id);
      const output = result.output as Json;
      expect(output["confirmation_required"], JSON.stringify(output)).toBe(true);
      expect(await storedParameters(output["confirmation_id"])).toMatchObject({ memory_space: "personal" });
    }
  });
});

describe("hull 2: de daglige finansjobbene tar eierens tenant - og bare den", () => {
  it("withOwnerFinanceTenant legger til eieren én gang, aldri andre, og uten eier er listen uendret", () => {
    expect(withOwnerFinanceTenant(["a", "b"])).toEqual(["a", "b"]);
    expect(withOwnerFinanceTenant(["a"], "")).toEqual(["a"]);
    expect(withOwnerFinanceTenant(["a", "b"], "eier")).toEqual(["eier", "a", "b"]);
    expect(withOwnerFinanceTenant(["a", "eier"], "eier")).toEqual(["a", "eier"]);
  });

  /** Tjeneste-stubb: husker hvilken tenant hver metode kalles for (første argument), og feiler så sveipet bokfører og går videre. */
  const stub = (seen: Set<string>) => new Proxy({}, { get: (_t, name) => name === "then" ? undefined : async (tenantId: string) => { seen.add(tenantId); throw new Error("stub"); } }) as never;
  const sweeps: ReadonlyArray<readonly [string, (seen: Set<string>, options?: FinanceSweepOptions) => Promise<unknown>]> = [
    ["stripe", (seen, o) => runStripePaymentSyncForAllTenants(appPool, stub(seen), undefined, o)],
    ["vipps", (seen, o) => runVippsPaymentSyncForAllTenants(appPool, stub(seen), undefined, o)],
    ["neonomics", (seen, o) => runNeonomicsSweepForAllTenants(appPool, stub(seen), stub(seen), undefined, o)],
    ["wallester", (seen, o) => runWallesterSweepForAllTenants(appPool, stub(seen), undefined, o)],
    ["spend", (seen, o) => runFinanceSpendIntegritySweepForAllTenants(appPool, stub(seen), undefined, o)],
    ["reconcile", (seen, o) => runFinanceReconciliationForAllTenants(appPool, stub(seen), undefined, o)]
  ];

  it.each(sweeps)("%s: uten valget kun bedriftstenanter; med eierens tenant også eieren, aldri en annen persontenant", async (_name, run) => {
    const without = new Set<string>();
    await run(without);
    expect([...without]).toEqual([TENANT_BIZ]);
    const withOwner = new Set<string>();
    await run(withOwner, { ownerFinanceTenantId: TENANT });
    expect([...withOwner].sort()).toEqual([TENANT, TENANT_BIZ].sort());
  });
});

describe("hull 2: Fiken-delen av avstemmingen følger ikke med til eierens tenant", () => {
  it("bedriftens bilag gir ingen funn hos eieren, eierens rader gir ingen hos bedriften, og de eksisterende veiene er uendret", async () => {
    const biz = await finance.createPaymentIntent(TENANT_BIZ, "business", {
      idempotency_key: `wirefin-biz-fiken-${++keyCounter}`, purpose: "Syntetisk formål", amount_ore: 12_500, currency: "NOK", vendor_name: "Syntetisk mottaker", account_code: "6540", provider: "fiken"
    });
    await adminPool.query("UPDATE payment_intents SET state = 'provider_acknowledged', provider_ref = '4711', submitted_at = now() WHERE payment_intent_id = $1", [biz.payment_intent_id]);
    await seedIn(TENANT, "business");
    // Én Fiken-fake for alle tenanter (legitimasjonen er global): ett bilag, bedriftens.
    const entry = { journalEntryId: "4711", description: fikenPostingDescription("Syntetisk formål", biz.payment_intent_id), date: "2026-01-02", debitTotalOre: 12_500 };
    const recon = new FinanceReconciliationService(appPool, { fiken: { listPostings: async () => ({ entries: [entry], complete: true }) } });
    const fikenFindings = async (): Promise<unknown[]> => (await adminPool.query("SELECT tenant_id, kind FROM finance_reconciliation_findings WHERE kind LIKE 'fiken%'")).rows;

    const withOwner = await runFinanceReconciliationForAllTenants(appPool, recon, undefined, { ownerFinanceTenantId: TENANT });
    expect([withOwner[TENANT]?.checks["fiken"], withOwner[TENANT_BIZ]?.checks["fiken"]]).toEqual(["skipped_no_tenant_binding", "ok"]);
    const without = await runFinanceReconciliationForAllTenants(appPool, recon);
    expect([without[TENANT], without[TENANT_BIZ]?.checks["fiken"]]).toEqual([undefined, "ok"]);
    // Er eiertenanten selv en bedrift, avstemmes den som før.
    const businessOwner = await runFinanceReconciliationForAllTenants(appPool, recon, undefined, { ownerFinanceTenantId: TENANT_BIZ });
    expect(businessOwner[TENANT_BIZ]?.checks["fiken"]).toBe("ok");
    expect(await fikenFindings()).toEqual([]);

    // Motprøve: uten sperren ville eiertenanten fått bedriftens bilag som ukjent.
    expect((await recon.reconcileFinance(TENANT, "business", "manual")).checks["fiken"]).toBe("ok");
    expect(await fikenFindings()).toEqual([{ tenant_id: TENANT, kind: "fiken_posting_unlinked" }]);
  });
});

describe("kobling i main.ts (kildevakt): flagget leses kun fra det gatede miljøet og styrer alle tre veiene", () => {
  const main = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");

  it("eiervalget er flaggstyrt, og alle seks finansjobbene får det som siste argument", () => {
    expect(main).toContain("const financeOwnerPayments = financeOwnerPaymentsEnabled(stepUpGate.env);");
    expect(main).toContain("const financeSweepOptions = financeOwnerPayments ? { ownerFinanceTenantId: owner.tenant_id } : {};");
    for (const fn of [
      "runFinanceSpendIntegritySweepForAllTenants", "runStripePaymentSyncForAllTenants", "runVippsPaymentSyncForAllTenants",
      "runNeonomicsSweepForAllTenants", "runWallesterSweepForAllTenants", "runFinanceReconciliationForAllTenants"
    ]) expect(main, fn).toMatch(new RegExp(`${fn}\\(pool, [A-Za-z]+(, [A-Za-z]+)?, failures, financeSweepOptions\\)`));
  });

  it("opprettelsesruten og chatoppslaget får flagget: utelatt ved AV", () => {
    expect(main).toContain("    financeOwnerPayments,\n");
    expect(main).toContain("const resolveOwnerIntentTarget = financeOwnerPayments\n");
    expect(main).toContain("...(resolveOwnerIntentTarget ? { resolveTarget: resolveOwnerIntentTarget } : {})");
  });
});
