/* eslint-disable @typescript-eslint/no-explicit-any -- HTTP-assertions leser dypt i ikke-typet JSON (svar-konvolutter). */
import { mkdtemp, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { createAdSpendCapPort } from "@jarvis/finance";
import { GrowthWriteJournal, createGrowthWriteTransports, growthOpIndex, growthWriteConfigFromEnv, growthWriteSpecs, growthWriteToolDefinitions } from "@jarvis/growth";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type SecretProvider } from "@jarvis/tool-gateway";
import { putPayoutCap } from "../../../modules/finance/test/payout-cap-fixture.ts";
import { CID, FakeGoogleAds } from "../../../modules/growth/test/support/fake-vendors.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX34 (D-497): hele veien for en annonsebudsjettøkning - `/growth/mutate` over HTTP, ekte ToolGateway, den EKTE utbetalingsgrensen (`createAdSpendCapPort`, samme kobling som `main.ts`) og ekte Postgres som
 * NOSUPERUSER/NOBYPASSRLS; kun leverandøren er falsk. To organisasjoner. Testdoblene er de samme tre som i `wpd3-growth-mutate-e2e` (grant-oppslag, identitet, eierport).
 */
const A = "tenant-sf34-flow-a";
const B = "tenant-sf34-flow-b";
const OWNER = "person-sf34-flow-owner";

const grant = (tenant: string, session: string) => ({ person_id: OWNER, tenant_id: tenant, memory_space: "business", session_id: session, device_id: "dev-sf34", channel: "web", auth_strength: "signed" });
const GRANTS: Record<string, ReturnType<typeof grant>> = { a: grant(A, "s-a"), b: grant(B, "s-b") };

let stopPg: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let url = "";
let close: (() => Promise<void>) | undefined;
const vendor = new FakeGoogleAds();
let keySeq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf34-flow-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopPg = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf34_flow LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf34_flow");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}', 'SF34 A', 'business'), ('${B}', 'SF34 B', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${A}'), ('${OWNER}', '${B}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf34_flow", password: "pw2" });
  await vendor.start();

  const config = growthWriteConfigFromEnv({ JARVIS_GROWTH_WRITE_PLATFORMS: "google_ads", JARVIS_GROWTH_WRITE_TARGETS: "google_ads:123-456-7890" });
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [A, B] } });
  const secrets: SecretProvider = { name: "fake", get: async () => "fake-refresh-token-for-test" };
  const gateway = new ToolGateway(appPool, policy, secrets, controls, undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [A, B], internalRefs: new Set() }
  });
  const transports = createGrowthWriteTransports(config, {
    readSecret: async (ref) => (ref === "JARVIS_GOOGLE_ADS_DEVELOPER_TOKEN" ? "fake-developer-token" : null), env: {}, googleAccessToken: async () => "fake-access-token",
    sleep: async () => undefined, financeKillSwitch: async () => false, spendCap: createAdSpendCapPort(appPool), baseUrls: { google_ads: vendor.baseUrl }
  });
  for (const def of growthWriteToolDefinitions(config, transports)) gateway.register({ ...def, rate_limit_per_minute: 10_000 });
  const deps = {
    grants: { verify: async (token: string) => (GRANTS[token] ? { ok: true, grant: GRANTS[token] } : { ok: false, reason: "grant_invalid" }) },
    identity: {
      resolveIdentity: async (i: Record<string, string>) => ({
        ok: true,
        identity: { person_id: i["person_id"], tenant_id: i["tenant_id"], memory_space_id: i["memory_space"], session_id: i["session_id"], device_id: i["device_id"], channel: i["channel"], auth_strength: i["auth_strength"] }
      })
    },
    incidents: { pool: appPool },
    ownerGate: (identity: { person_id: string }) => identity.person_id === OWNER,
    growthWrites: { executor: { pool: appPool, gateway, journal: new GrowthWriteJournal(appPool), index: growthOpIndex(growthWriteSpecs(config)) }, writes: true, experiments: false }
  } as unknown as ApiDeps;
  const server = createApiServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
}, 240_000);

afterAll(async () => {
  await close?.();
  await vendor.stop();
  await appPool?.end();
  await adminPool?.end();
  await stopPg?.();
}, 120_000);

beforeEach(async () => {
  vendor.reset();
  vendor.seed();
  // To egne kampanjer med hver sitt budsjett (101: 500 kr, 104: 500 kr).
  vendor.budgets.set("14", { id: "14", micros: 500_000_000, shared: false });
  vendor.campaigns.set("104", { id: "104", name: "Vinterkampanje", status: "ENABLED", budgetId: "14" });
  vendor.mutateDestroyAfterApply = false;
  vendor.mutateStatus = undefined;
  // Reservasjonene nullstilles; grensene er append-only (nyeste versjon gjelder), så hver test setter sin egen.
  await adminPool.query("DELETE FROM finance_payout_cap_reservations");
});

type Json = Record<string, any>;
const post = async (body: unknown): Promise<{ status: number; body: Json }> => {
  const res = await fetch(`${url}/growth/mutate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Json };
};
const budget = async (who: "a" | "b", campaign: "101" | "104", amountOre: number, key = `sf34-flow-${(keySeq += 1)}-${campaign}`): Promise<Json> => {
  const res = await post({ grant_token: who, provider: "google_ads", action: "set_campaign_budget", parameters: { customer_id: CID, campaign_id: campaign, amount_ore: amountOre }, idempotency_key: key });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body["execution"] as Json;
};
const reservations = async (tenant: string): Promise<Array<{ state: string; day: string; month: string; subject_id: string }>> =>
  (await adminPool.query("SELECT state, day_minor::text AS day, month_minor::text AS month, subject_id FROM finance_payout_cap_reservations WHERE tenant_id = $1 ORDER BY seq", [tenant])).rows;
const micros = (id: "11" | "14"): number => vendor.budgets.get(id)!.micros;
const mutations = (): number => vendor.mutations(vendor.isMutation).length;
/** Ny, stram dagsgrense for tenanten (nyeste versjon gjelder). */
const cap = (tenant: string, hard: number, currency = "NOK") => putPayoutCap(adminPool, tenant, { hard, currency });

describe("koblingen i produksjon", () => {
  it("main.ts gir skrivetransportene den ekte utbetalingsgrensen (ellers nektes enhver økning, og ingenting annet fanger det)", async () => {
    const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
    const call = main.slice(main.indexOf("createGrowthWriteTransports(growthWriteConfig, {"), main.indexOf("const growthExperimentRegistry"));
    expect(call).toContain("spendCap: createAdSpendCapPort(pool)");
  });
});

describe("økning av et dagsbudsjett holdes i utbetalingsgrensen", () => {
  it("uten aktiv grense nektes økningen før leverandøren - og revideres uten beløp; senking går", async () => {
    const res = await budget("a", "101", 60_000);
    expect(res).toMatchObject({ outcome: "FAILED" });
    expect(String(res["reason"])).toContain("payout_cap_missing");
    expect(mutations()).toBe(0);
    expect(micros("11")).toBe(500_000_000);
    expect(res["write"].status).toBe("failed");
    const audit = (await adminPool.query("SELECT payload, tool_id, action FROM audit_events WHERE tenant_id = $1 AND type = 'finance.payout_cap_denied'", [A])).rows as Array<{ payload: Json; tool_id: string; action: string }>;
    expect(audit.at(-1)).toMatchObject({ tool_id: "growth_googleads", action: "set_campaign_budget" });
    expect(JSON.stringify(audit.at(-1)!.payload)).not.toMatch(/60000|10000|50000/);
    expect(await reservations(A)).toEqual([]);
    expect(await budget("a", "101", 40_000)).toMatchObject({ outcome: "SUCCESS" });
    expect(micros("11")).toBe(400_000_000);
    expect(await reservations(A)).toEqual([]);
  });

  it("innenfor: utført og bekreftet med døgn- og månedsøkning; over: nektet; senking frigir ingenting, lik grense er lov", async () => {
    await cap(A, 15_000);
    expect(await budget("a", "101", 60_000)).toMatchObject({ outcome: "SUCCESS" });
    expect(await reservations(A)).toEqual([{ state: "confirmed", day: "10000", month: "310000", subject_id: `googleads:${CID}:campaign:101:budget` }]);
    const over = await budget("a", "101", 70_000);
    expect(over).toMatchObject({ outcome: "FAILED" });
    expect(String(over["reason"])).toContain("payout_cap_exceeded");
    expect(micros("11")).toBe(600_000_000);
    expect(await budget("a", "101", 40_000)).toMatchObject({ outcome: "SUCCESS" });
    expect(await budget("a", "101", 45_000)).toMatchObject({ outcome: "SUCCESS" });
    expect((await reservations(A)).map((r) => [r.state, r.day])).toEqual([["confirmed", "10000"], ["confirmed", "5000"]]);
    expect(String((await budget("a", "101", 45_001))["reason"])).toContain("payout_cap_exceeded");
  });

  it("ukjent utfall beholder reservasjonen; samme nøkkel sender ikke på nytt og teller ikke to ganger", async () => {
    await cap(A, 15_000);
    vendor.mutateDestroyAfterApply = true;
    const first = await budget("a", "101", 60_000, "sf34-unknown-1");
    expect(first).toMatchObject({ outcome: "UNKNOWN" });
    expect((await reservations(A)).map((r) => r.state)).toEqual(["unknown"]);
    vendor.mutateDestroyAfterApply = false;
    expect(await budget("a", "101", 60_000, "sf34-unknown-1")).toMatchObject({ outcome: "UNKNOWN", replayed: true });
    expect(mutations()).toBe(1);
    expect(await reservations(A)).toHaveLength(1);
    expect(String((await budget("a", "104", 60_000))["reason"])).toContain("payout_cap_exceeded"); // det ukjente teller
  });

  it("entydig avslag fra leverandøren frigir reservasjonen", async () => {
    await cap(A, 15_000);
    vendor.mutateStatus = 400;
    expect(await budget("a", "101", 60_000)).toMatchObject({ outcome: "FAILED" });
    expect((await reservations(A)).map((r) => r.state)).toEqual(["released"]);
    vendor.mutateStatus = undefined;
    expect(await budget("a", "104", 60_000)).toMatchObject({ outcome: "SUCCESS" });
  });

  it("to samtidige økninger mot samme tak: nøyaktig én går gjennom", async () => {
    await cap(A, 15_000);
    const results = await Promise.all([budget("a", "101", 60_000), budget("a", "104", 60_000)]);
    expect(results.map((r) => r["outcome"]).sort()).toEqual(["FAILED", "SUCCESS"]);
    expect(mutations()).toBe(1);
    expect((await reservations(A)).map((r) => r.state)).toEqual(["confirmed"]);
  });

  it("to organisasjoner: den enes grense og forbruk angår aldri den andre", async () => {
    await cap(A, 15_000);
    expect(await budget("a", "101", 60_000)).toMatchObject({ outcome: "SUCCESS" });
    await cap(B, 1);
    expect(String((await budget("b", "104", 60_000))["reason"])).toContain("payout_cap_exceeded");
    await cap(B, 10_000);
    expect(await budget("b", "104", 60_000)).toMatchObject({ outcome: "SUCCESS" });
    expect(await reservations(A)).toHaveLength(1);
    expect(await reservations(B)).toHaveLength(1);
    expect(String((await budget("a", "104", 70_000))["reason"])).toContain("payout_cap_exceeded"); // A har kun 5 000 igjen
  });
});
