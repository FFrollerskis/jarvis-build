import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  HOME_CRITICAL_DOMAINS, ToolGateway, applyIdempotencyDecisions, carCriticalConfigFromEnv, homeCriticalConfigFromEnv, parseHomeSettleByDomain
} from "@jarvis/tool-gateway";
import { KEYLESS_BLOCK_WINDOW_FLOOR_MINUTES, keylessBlockWindowMinutes } from "../../../modules/tool-gateway/src/ledger-trail.ts";
import { createApiServer } from "../src/server.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";
import { productionDefinitions } from "./support/wpt1-production-definitions.ts";

/**
 * WP-SECFIX25: en hemmelighet eieren bytter, må alltid gå igjennom, også rett etter en skriving uten ferdigstilt spor, og uten avstemmingen (standard) finnes ingen rute for å avklare. Ekte definisjoner,
 * ekte rute, ekte database. Under festes forutsetningene: alle handlinger med utelatt hemmelighet er idempotente hos leverandøren, og vinduet en sperre slippes etter er lengre enn det ett kall kan vare.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const TENANT = "tenant-s25l";
const OWNER = "person-owner-s25l";
const owner: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "business", session_id: "s-l", device_id: "dev-l", channel: "web", auth_strength: "signed" };
const stored = new Map<string, string>();
const secrets = { name: "t", get: async () => "cred", set: async (ref: string, value: string) => { stored.set(ref, value); }, presence: async () => "present" as const, sourceHealth: () => "healthy" as const };
/** Hemmelighetsaktige verdier settes sammen ved kjøring. */
const value = (n: number): string => ["ny", "verdi", String(n)].join("-");

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-s25l-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s25l LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_s25l");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','S25L','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
    CREATE TABLE test_faults (kind text PRIMARY KEY);
    GRANT SELECT ON test_faults TO jarvis_app;
    CREATE FUNCTION test_fault_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.test_faults WHERE kind = 'audit:' || NEW.type) THEN RAISE EXCEPTION 'injected_audit_fault'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_fault_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fault_audit();
  `);
  app = createPool({ ...base, user: "jarvis_s25l", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(async () => {
  await admin.query("DELETE FROM test_faults");
  await admin.query("DELETE FROM tool_executions");
  vi.unstubAllEnvs();
});

async function start(): Promise<{ url: string; close: () => Promise<void> }> {
  const killSwitch = new KillSwitch();
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
  const gateway = new ToolGateway(app, policy, secrets as never, undefined, secrets as never);
  for (const d of applyIdempotencyDecisions(ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, gateway)))) gateway.register(d);
  const server = createApiServer({
    identity: { resolveIdentity: async () => ({ ok: true, identity: owner }) } as never,
    grants: { verify: async () => ({ ok: true, grant: { person_id: owner.person_id, tenant_id: owner.tenant_id, memory_space: owner.memory_space_id, session_id: owner.session_id, device_id: owner.device_id, channel: owner.channel, auth_strength: owner.auth_strength } }) } as never,
    sessions: {} as never, devices: {} as never, channelAuthority: {} as never, policy: {} as never, worker: {} as never, conversation: {} as never,
    executive: { gateway },
    ownerGate: (identity: IdentityContext) => identity.person_id === OWNER,
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 }
  } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

describe("bytte av en tilkoblings hemmelighet etter et tapt spor", () => {
  it.each(["off", "on"])("den nye verdien går igjennom med en gang (avstemming %s)", async (flag) => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", flag);
    const { url, close } = await start();
    const rotate = async (next: string) => {
      const parameters: Record<string, JsonValue> = { connector_id: "slack", credential_ref: "JARVIS_SLACK_BOT_TOKEN", value: next };
      const res = await fetch(`${url}/owner-controls/connector-credentials`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "GRANT", action: "set_connector_credential", parameters }) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    try {
      await admin.query("INSERT INTO test_faults (kind) VALUES ('audit:tool.executed')");
      expect((await rotate(value(1))).status).toBe(409);
      await admin.query("DELETE FROM test_faults");
      expect((await rotate(value(2))).status).toBe(200);
      expect(stored.get("JARVIS_SLACK_BOT_TOKEN")).toBe(value(2));
      const rows = (await admin.query("SELECT status, keyless_fingerprint FROM tool_executions WHERE action = 'set_connector_credential' ORDER BY executed_at")).rows;
      expect(rows).toEqual([{ status: "reserved", keyless_fingerprint: null }, { status: "succeeded", keyless_fingerprint: null }]);
    } finally {
      await close();
    }
  }, 120_000);
});

describe("forutsetningene for reglene, mot produksjonsregisteret", () => {
  it("hver handling med en utelatt hemmelighet er idempotent hos leverandøren (får da aldri avtrykk)", () => {
    const secretWrites = productionDefinitions().filter((d) => (d.digest_exclude_parameters?.length ?? 0) > 0);
    expect(secretWrites.map((d) => `${d.tool_id}.${d.action}`).sort()).toEqual(["owner_controls.set_connector_credential", "vercel.upsert_env"]);
    for (const d of secretWrites) expect(d.idempotent_external, `${d.tool_id}.${d.action}`).toBe(true);
  });

  it("vinduet er lengre enn kall og tilbakelesing til sammen for hver definisjon, også med høyeste ventetid for hjem og bil", () => {
    /** Høyeste ventetid konfigurasjonen godtar: ett millisekund over gir standarden, aldri en stille klemming. */
    const highest = 300_000;
    const perDomain = (ms: number): string => HOME_CRITICAL_DOMAINS.map((d) => `${d}=${ms}`).join(",");
    const home = homeCriticalConfigFromEnv({ JARVIS_PERSONAL_HOME_SETTLE_BY_DOMAIN: perDomain(highest) });
    const car = carCriticalConfigFromEnv({ JARVIS_PERSONAL_CAR_SETTLE_MS: String(highest) });
    expect(home.settleMsByDomain).toEqual(Object.fromEntries(HOME_CRITICAL_DOMAINS.map((d) => [d, highest])));
    expect(car.settleMs).toBe(highest);
    expect(parseHomeSettleByDomain(perDomain(highest + 1))).toEqual({});
    expect(carCriticalConfigFromEnv({ JARVIS_PERSONAL_CAR_SETTLE_MS: String(highest + 1) }).settleMs).toBeLessThan(highest);

    const aboveFloor: string[] = [];
    for (const d of productionClassCUniverse({ home, car })) {
      const window = keylessBlockWindowMinutes(d.timeout_ms);
      expect(window, `${d.tool_id}.${d.action}`).toBeGreaterThanOrEqual(KEYLESS_BLOCK_WINDOW_FLOOR_MINUTES);
      expect(window * 60_000, `${d.tool_id}.${d.action}`).toBeGreaterThan(2 * d.timeout_ms);
      if (window > KEYLESS_BLOCK_WINDOW_FLOOR_MINUTES) aboveFloor.push(`${d.tool_id}.${d.action}`);
    }
    // Vinduet per definisjon har noe å gjøre: bil, hjem og vacuum går forbi gulvet.
    expect(aboveFloor).toEqual(expect.arrayContaining(["car.lock", "home-assistant.critical_script", "postgres_ops.vacuum_analyze"]));
  });
});
