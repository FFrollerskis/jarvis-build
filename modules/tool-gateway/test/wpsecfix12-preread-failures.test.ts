import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  CloudflareTransport, HomeAssistantCriticalTransport, ToolGateway, cloudControlToolDefinitions, homeCriticalToolDefinitions, parseHomeTargets,
  type ClassDNotification, type ClassDNotifier, type SecretProvider
} from "../src/index.ts";
import { FakeHomeAssistant } from "./support/fake-home-assistant.ts";

/**
 * WP-SECFIX12: en forlesing før mutasjonen som feiler (503 eller brutt forbindelse) er `failed`, aldri «ukjent utfall»: ingen mutasjon er sendt, samme nøkkel kan prøves på nytt og eieren får intet «UTFALL UKJENT»-varsel.
 * Ekte gateway + policy + embedded Postgres.
 */
const TENANT = "tenant-sf12-pre";
const owner: IdentityContext = { person_id: "person-sf12-pre", tenant_id: TENANT, memory_space_id: "home", session_id: "sess-sf12-pre", device_id: "dev-sf12-pre", channel: "api", auth_strength: "signed" };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let ha: FakeHomeAssistant;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12pre-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf12pre LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf12pre");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SF12P','person');
    INSERT INTO people (person_id, display_name) VALUES ('${owner.person_id}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${owner.person_id}','${TENANT}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12pre", password: "pw2" });
  ha = new FakeHomeAssistant();
  await ha.start();
}, 240_000);

beforeEach(() => ha.reset());
afterEach(() => vi.unstubAllGlobals());

afterAll(async () => {
  await ha?.stop();
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

function gatewayWith(notifications: ClassDNotification[]): ToolGateway {
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, controls, authority: { owner_person_id: owner.person_id, owner_tenants: [TENANT] } });
  const secrets: SecretProvider = { name: "fake", get: async (ref) => (ref === "JARVIS_HA_TOKEN" ? ha.token : "fake-token-for-test") };
  const notifier: ClassDNotifier = { ready: () => true, notify: async (n) => { notifications.push(n); } };
  return new ToolGateway(appPool, policy, secrets, controls, undefined, {
    classDPipeline: { enforce: true, notifier }, credentialBinding: { owner_person_id: owner.person_id, owner_tenants: [TENANT], internalRefs: new Set() }
  });
}

const ledger = async (key: string): Promise<string | undefined> => (await adminPool.query("SELECT status FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0]?.status as string | undefined;

describe("kritisk HA-handling: transportens egen forlesing feiler", () => {
  function homeGateway(notifications: ClassDNotification[]): ToolGateway {
    let t = 0;
    const transport = new HomeAssistantCriticalTransport({ baseUrl: async () => ha.baseUrl, settleMs: 5_000, pollMs: 500, now: () => t, sleep: async (ms) => { t += ms; } });
    const gateway = gatewayWith(notifications);
    for (const d of homeCriticalToolDefinitions(transport, { targets: parseHomeTargets("script.leaving,scene.evening"), settleMs: 5_000, pollMs: 500 })) gateway.register(d);
    return gateway;
  }

  it.each([
    ["critical_script", "script.leaving", { expected_last_triggered: null }, { state: "off", attributes: { last_triggered: null } }, 503],
    ["critical_scene", "scene.evening", { expected_last_activated: null }, { state: "unknown" }, 503],
    ["critical_scene", "scene.evening", { expected_last_activated: null }, { state: "unknown" }, 0],
    ["critical_script", "script.leaving", { expected_last_triggered: null }, { state: "off", attributes: { last_triggered: null } }, 0]
  ] as const)("%s (lesefeil %4$s, status %5$s): failed, ingen tjenestekall, intet ukjent-varsel, samme nøkkel virker etterpå", async (action, entity, params, state, status) => {
    ha.set(entity, { ...state });
    // Lesing 1 er gatewayens preflight; lesing 2 er transportens egen forlesing rett før tjenestekallet.
    ha.failStateRead = { entity, at: 2, status };
    const notifications: ClassDNotification[] = [];
    const gateway = homeGateway(notifications);
    const key = `k-sf12pre-${action}-${status}`;
    const request = { identity: owner, tool_id: "home-assistant", action, parameters: { entity, ...params } as Record<string, JsonValue>, idempotency_key: key };
    const first = await gateway.execute(request);
    expect(first.ok).toBe(false);
    expect(first.ok === false && first.reason.startsWith("tool_failed:")).toBe(true);
    expect(first.ok === false && first.reason.includes("outcome_unknown")).toBe(false);
    expect(await ledger(key)).toBe("failed");
    expect(ha.serviceCalls()).toHaveLength(0);
    expect(notifications).toEqual([]);
    const again = await gateway.execute(request);
    expect(again.ok).toBe(true);
    expect(ha.serviceCalls()).toHaveLength(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------

const ZONE = "a".repeat(32);
const ACCOUNT = "b".repeat(32);
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Cloudflare createDnsRecord: sone-oppslaget før POST feiler", () => {
  it("503 på sone-oppslaget (utløpt mellomlager) er failed: ingen POST, samme nøkkel kan prøves på nytt", async () => {
    let clock = 1_000_000;
    let zoneReads = 0;
    let posts = 0;
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname === `/client/v4/zones/${ZONE}`) {
        zoneReads += 1;
        // Kun preflightens oppslag (det første) lykkes; alle senere, også transportens eget rett før POST-en, svarer 503.
        return zoneReads >= 2 ? json({ success: false, errors: [{ code: 10000, message: "unavailable" }] }, 503) : json({ success: true, result: { id: ZONE, name: "example.test", account: { id: ACCOUNT } } });
      }
      if (method === "GET" && url.pathname === `/client/v4/zones/${ZONE}/dns_records`) {
        clock += 3_600_000; // sone-mellomlageret er utløpt før transportens eget oppslag
        return json({ success: true, result: [], result_info: { page: 1, total_pages: 1 } });
      }
      if (method === "POST") posts += 1;
      return json({ success: false, errors: [{ code: 10000, message: "unexpected" }] }, 500);
    });
    const notifications: ClassDNotification[] = [];
    const gateway = gatewayWith(notifications);
    const transport = new CloudflareTransport({ accountId: async () => ACCOUNT, sleep: async () => undefined, now: () => clock });
    for (const d of cloudControlToolDefinitions({ cloudflare: transport }, { cloudflareMutationZones: new Set([ZONE]) })) {
      if (d.tool_id === "cloudflare" && d.action === "create_dns_record") gateway.register(d);
    }
    const requestId = "sf12pre-zone";
    const result = await gateway.execute({ identity: owner, tool_id: "cloudflare", action: "create_dns_record", parameters: { zone_id: ZONE, type: "A", name: "new.example.test", content: "192.0.2.7" }, idempotency_key: requestId });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason.startsWith("tool_failed:cloudflare_error_503")).toBe(true);
    expect(zoneReads).toBeGreaterThanOrEqual(2);
    expect(posts).toBe(0);
    expect(await ledger(requestId)).toBe("failed");
    expect(notifications).toEqual([]);
  }, 60_000);
});
