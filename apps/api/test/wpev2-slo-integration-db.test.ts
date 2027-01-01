import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { GrowthWriteJournal, createGrowthWriteTransports, executeGrowthWrite, growthOpIndex, growthWriteConfigFromEnv, growthWriteSpecs, growthWriteToolDefinitions } from "@jarvis/growth";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type SecretProvider } from "@jarvis/tool-gateway";
import { CID, FakeGoogleAds } from "../../../modules/growth/test/support/fake-vendors.ts";
import { createSloReportProvider } from "../src/slo-source.ts";
import { NOW, PERSON, T, T2, ago, startSloDb, type SloDb } from "./support/wpev2-seed.ts";

/** WP-EV2: hva integrasjonsmålet teller. Annonseskrivingen går gjennom den ekte gatewayen mot en falsk leverandør; finansradene er journalrader med faste tidspunkter (injisert klokke). */
let db: SloDb;
const vendor = new FakeGoogleAds();
const HOUR = 3_600_000;

beforeAll(async () => {
  db = await startSloDb("jarvis_ev2x_int");
  await vendor.start();
  vendor.seed();
}, 240_000);

afterAll(async () => {
  await vendor.stop();
  await db?.stop();
}, 120_000);

let rows = 0;
/** Journalrader rett i `tool_executions` (samme kolonner som gatewayen skriver). */
const journal = async (tenant: string, tool_id: string, action: string, status: string, count: number, at: string): Promise<void> => {
  for (let i = 0; i < count; i++)
    await db.admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at) VALUES ($1,$2,$3,$4,$5,$6)", [tenant, `ev2-int-${(rows += 1)}`, tool_id, action, status, at]);
};

const integration = async (tenant: string, now?: () => Date) => {
  const report = await createSloReportProvider(db.app, tenant, { ...(now ? { now } : {}), extended: {} })();
  return report.slos.find((s) => s.id === "integration_success")!;
};

describe("integrasjonsmålet og annonseskriving", () => {
  it("mislykkede annonseskrivinger gjennom gatewayen gir brudd, også når et annet verktøy bare lykkes", async () => {
    const config = growthWriteConfigFromEnv({ JARVIS_GROWTH_WRITE_PLATFORMS: "google_ads", JARVIS_GROWTH_WRITE_TARGETS: "google_ads:123-456-7890" });
    const killSwitch = new KillSwitch();
    const controls = new OwnerControls(killSwitch);
    const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, controls, authority: { owner_person_id: PERSON, owner_tenants: [T] } });
    const secrets: SecretProvider = { name: "fake", get: async () => "fake-refresh-token-for-test" };
    const gateway = new ToolGateway(db.app, policy, secrets, controls, undefined, {
      classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
      credentialBinding: { owner_person_id: PERSON, owner_tenants: [T], internalRefs: new Set() }
    });
    const transports = createGrowthWriteTransports(config, {
      readSecret: async (ref) => (ref === "JARVIS_GOOGLE_ADS_DEVELOPER_TOKEN" ? "fake-developer-token" : null), env: {}, googleAccessToken: async () => "fake-access-token",
      sleep: async () => undefined, financeKillSwitch: async () => false, spendCap: { reserve: async () => null }, baseUrls: { google_ads: vendor.baseUrl }
    });
    for (const def of growthWriteToolDefinitions(config, transports)) gateway.register({ ...def, rate_limit_per_minute: 10_000 });
    const executor = { pool: db.app, gateway, journal: new GrowthWriteJournal(db.app), index: growthOpIndex(growthWriteSpecs(config)) };
    const owner: IdentityContext = { person_id: PERSON, tenant_id: T, memory_space_id: "business", session_id: "sess-ev2-int", device_id: "dev-ev2-int", channel: "api", auth_strength: "signed" };

    vendor.mutateStatus = 400;
    for (let i = 0; i < 8; i++) {
      const result = await executeGrowthWrite(executor, owner, { idempotency_key: `ev2-int-ad-${i}`, provider: "google_ads", action: "set_campaign_budget", parameters: { customer_id: CID, campaign_id: "101", amount_ore: 30_000 + i } });
      expect(result.outcome).not.toBe("executed");
    }
    await journal(T, "calendar", "create_event", "succeeded", 6, new Date(Date.now() - 60_000).toISOString());

    expect(await integration(T)).toMatchObject({ status: "BREACH", subject: "growth_googleads", samples: 8 });
  }, 120_000);
});

describe("Jarvis sin egen hovedbok er ikke en integrasjon", () => {
  it("nødbryter, leverandørregister og betalingsutkast teller verken som feil eller suksess", async () => {
    for (const action of ["enable_kill_switch", "disable_kill_switch", "create_vendor", "bind_vendor_provider", "revoke_vendor_provider_binding", "create_payment_intent"]) await journal(T2, "finance", action, "failed", 2, ago(HOUR));
    await journal(T2, "finance_stripe", "request_refund", "succeeded", 40, ago(HOUR));
    await journal(T2, "calendar", "create_event", "succeeded", 6, ago(HOUR));
    expect(await integration(T2, () => NOW)).toMatchObject({ status: "OK", subject: "calendar", samples: 6 });
  });

  it("betalingen til leverandøren teller fortsatt", async () => {
    await journal(T2, "finance", "submit_payment_intent", "failed", 6, ago(HOUR));
    expect(await integration(T2, () => NOW)).toMatchObject({ status: "BREACH", subject: "finance", samples: 6 });
  });
});
