import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { FakeTransport, ToolGateway, firstWaveTools } from "@jarvis/tool-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { BusinessService } from "../src/service.ts";
import { OpenLoopService } from "../src/open-loop-service.ts";
import { BusinessEventSyncService } from "../src/business-event-sync.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F1): det samlede kundebildet og listen over forfalte oppfølginger returnerer avsenderens e-postemne (aktivitetens sammendrag) og oppfølgingens tittel. Lesingene MÅ derfor være `untrusted`, ellers
 * taintes ikke turen. Ekte embedded Postgres/RLS; syntetiske data. (Den uavhengige reviewen reproduserte dette med en DB-probe; testen er nå fast.)
 */
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let service: BusinessService;
let openLoops: OpenLoopService;

const TENANT = "tenant-secfix1-overview";
const ACCOUNT = "konto@eksempel.test";
const identity: IdentityContext = { person_id: "system", tenant_id: TENANT, memory_space_id: "business", session_id: "sess-secfix1-overview", device_id: "jarvis-core", channel: "api", auth_strength: "active" };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix1-overview-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopEmbeddedPostgres = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_secfix1_ov_test LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_secfix1_ov_test");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Overview','business');
    INSERT INTO people (person_id, display_name) VALUES ('person-eier','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-eier','${TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-ov-business','${TENANT}','business');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_secfix1_ov_test", password: "pw2" });
  service = new BusinessService(appPool);
  openLoops = new OpenLoopService(appPool);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stopEmbeddedPostgres?.();
}, 120_000);

function syncWith(messages: Array<Record<string, JsonValue>>): BusinessEventSyncService {
  const gateway = new ToolGateway(appPool, new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-eier", owner_tenants: [TENANT] }
  }), { name: "test-static", get: async () => "dummy-credential" });
  for (const tool of firstWaveTools({ email: new FakeTransport(() => ({ data: { messages } })), calendar: new FakeTransport(() => ({ data: { events: [] } })) })) gateway.register(tool);
  return new BusinessEventSyncService(gateway, service, openLoops, ACCOUNT);
}

describe("fiksrunde 1 (F1): lesinger som returnerer ekstern tekst fra business-tabellene er untrusted", () => {
  it("kundebildet returnerer avsenderens emne som aktivitet og definisjonen er `untrusted` (rød før F1: `internal`)", async () => {
    const company = await service.createCompany(TENANT, "business", { name: "Kunde AS" });
    await service.createContact(TENANT, "business", { name: "Kari", email: "kari@kunde.test", company_id: company.company_id });
    const sync = syncWith([{ id: "msg-ov-1", from: "kari@kunde.test", to: ACCOUNT, subject: "Emne fra ekstern avsender", at: "2026-10-01T10:00:00Z" }]);
    const stats = await sync.syncGmailActivities(TENANT, "business", identity);
    expect(stats.recorded).toBe(1);
    const overview = await service.customerOverview(TENANT, "business", company.company_id);
    expect(overview?.recent_activities.map((a) => a.summary).join(" ")).toContain("Emne fra ekstern avsender");

    const defs = firstWaveTools({});
    const overviewDef = defs.find((d) => d.tool_id === "business" && d.action === "get_customer_overview");
    expect(overviewDef?.capability_class).toBe("A");
    expect(overviewDef?.output_trust).toBe("untrusted");
  });

  it("oppfølgingenes tittel (fylt fra avsenderhint/transkript) når modellen via en `untrusted` lesing", async () => {
    const company = await service.createCompany(TENANT, "business", { name: "Kunde to AS" });
    await service.createFollowup(TENANT, "business", { title: "Svar til ekstern avsender", due_at: "2026-09-01T10:00:00Z", company_id: company.company_id });
    const overdue = await service.overdueFollowups(TENANT, "business", "2026-12-01T00:00:00Z");
    expect(overdue.map((f) => f.title)).toContain("Svar til ekstern avsender");
    const defs = firstWaveTools({});
    expect(defs.find((d) => d.tool_id === "business" && d.action === "list_overdue_followups")?.output_trust).toBe("untrusted");
  });
});
