import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { EXECUTIVE_OWNER_ONLY_READS, ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type ToolTransport } from "@jarvis/tool-gateway";
import { productionDefinitions } from "./support/production-registry.ts";
import { SF6_OWNER_PERSON, SF6_OWNER_TENANT, startRig, type Rig } from "./support/secfix6-harness.ts";

/**
 * WP-SECFIX6 (R15): `executive.get_value_report` er en EIER-lesing. Rapporten gjengir plattformens bruk per verdiløkke og, når forslagsflagget er på, utledede driftsforslag med begrunnelse; det er ikke avgrenset til kallerens egen identitet, så
 * den følger samme regel som de øvrige lesingene av eierens plattformtilstand (`EXECUTIVE_OWNER_ONLY_READS`): gatewayen (med eier-bindingen som i produksjon) nekter alle andre enn den autentiserte eieren med den ene faste avvisningen `owner_only`,
 * FØR noe leses, uansett inngang (dashbord-ruten `/value/query`, chat, jobb).
 *
 * Testen bruker den EKTE `ExecutiveService.getValueReport` bak den EKTE gatewayen med eier-binding; kun datakildene (målinger og fakta) er stubber, og de teller kall, så «ingenting leses» kan bevises. Databasen er den innebygde Postgres som app-rollen.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
const rigs: Rig[] = [];

const ELSEWHERE_TENANT = "tenant-sf6-elsewhere";
const MEMBER = "person-sf6-member";
const STRANGER = "person-sf6-stranger";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf6-vr-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const conn = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...conn, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf6vr LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf6vr");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${SF6_OWNER_TENANT}','SF6OWN','person'), ('${ELSEWHERE_TENANT}','SF6ELSE','person');
    INSERT INTO people (person_id, display_name) VALUES ('${SF6_OWNER_PERSON}','Eier'), ('${MEMBER}','Medlem'), ('${STRANGER}','Fremmed');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${SF6_OWNER_PERSON}','${SF6_OWNER_TENANT}'), ('${MEMBER}','${SF6_OWNER_TENANT}'), ('${STRANGER}','${ELSEWHERE_TENANT}'), ('${SF6_OWNER_PERSON}','${ELSEWHERE_TENANT}');
  `);
  appPool = new pg.Pool({ ...conn, user: "jarvis_sf6vr", password: "pw2" });
  appPool.on("error", () => undefined);
}, 240_000);

afterAll(async () => {
  for (const rig of rigs) await rig.close();
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const base: IdentityContext = {
  person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, memory_space_id: "personal", session_id: "sess-sf6-vr",
  device_id: "jarvis-web", channel: "web", auth_strength: "active"
};
const OWNER: IdentityContext = base;
const NOT_OWNER: ReadonlyArray<{ who: string; identity: IdentityContext }> = [
  { who: "et medlem i eierens tenant", identity: { ...base, person_id: MEMBER } },
  { who: "en annen person i en annen tenant", identity: { ...base, person_id: STRANGER, tenant_id: ELSEWHERE_TENANT } },
  { who: "eierens person i en annen tenant", identity: { ...base, tenant_id: ELSEWHERE_TENANT } },
  { who: "en delegert økt for eieren", identity: { ...base, delegation_id: "deleg-sf6-vr" } }
];

interface Built { gateway: ToolGateway; reads: { measure: number; facts: number } }

/** Den ekte produksjonsregisteret, men `executive.get_value_report` backes av den ekte `ExecutiveService` (kun datakildene er stubber som teller kall). */
function build(v5ProposalsEnabled: boolean): Built {
  const reads = { measure: 0, facts: 0 };
  const recorder: ToolTransport = { async invoke() { return { data: { rows: [] } as JsonValue }; } };
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(appPool), killSwitch: new KillSwitch(),
    authority: { owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT] }
  });
  const gateway = new ToolGateway(appPool, policy, { name: "test", async get() { return "hemmelig-verdi"; } }, undefined, undefined, {
    credentialBinding: { owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT], internalRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF]) }
  });
  for (const def of productionDefinitions()) {
    if (def.tool_id === "executive" && def.action === "get_value_report") continue;
    gateway.register({ ...def, transport: recorder });
  }
  const service = new ExecutiveService(gateway, {
    value: {
      source: { async measure() { reads.measure += 1; return { windows: null, measurements: [] }; } } as never,
      facts: () => {
        reads.facts += 1;
        return {
          v1_delivery_configured: false,
          v2_push: { enabled: false, channel_configured: false, max_per_day: 0, quiet_hours: "22-07" },
          v5_proposals_enabled: v5ProposalsEnabled,
          ev0: { constitution_verified: true, ledger_ok: true },
          kill_switch_active: false,
          declared_gates: []
        };
      }
    }
  });
  for (const def of executiveToolDefinitions(new ExecutiveTransport(service))) {
    if (def.tool_id === "executive" && def.action === "get_value_report") gateway.register(def);
  }
  return { gateway, reads };
}

const readReport = (gateway: ToolGateway, identity: IdentityContext) =>
  gateway.execute({ identity, tool_id: "executive", action: "get_value_report", parameters: {}, idempotency_key: `k-${randomUUID()}` });

describe("R15: executive.get_value_report er eier-kun", () => {
  it("definisjonen er merket owner_only, og mengden som styrer merkingen har handlingen", () => {
    const def = productionDefinitions().find((d) => d.tool_id === "executive" && d.action === "get_value_report");
    expect(def?.owner_only).toBe(true);
    expect(def?.capability_class).toBe("A");
    expect(EXECUTIVE_OWNER_ONLY_READS.has("get_value_report")).toBe(true);
  });

  for (const v5 of [false, true]) {
    describe(`V5-forslag ${v5 ? "PÅ" : "AV"}`, () => {
      it("eieren får rapporten", async () => {
        const { gateway, reads } = build(v5);
        const result = await readReport(gateway, OWNER);
        expect(result.ok, JSON.stringify(result)).toBe(true);
        const data = (result as { data?: Record<string, unknown> }).data ?? {};
        expect(typeof data["summary_no"]).toBe("string");
        expect(data["builder_loop"]).toBeDefined();
        expect((data["ops_proposals"] as { enabled?: boolean } | undefined)?.enabled).toBe(v5);
        expect(reads.measure).toBe(1);
        expect(reads.facts).toBeGreaterThanOrEqual(1);
      });

      it("alle andre nektes med owner_only, uten innhold og uten at noe leses", async () => {
        const { gateway, reads } = build(v5);
        for (const { who, identity } of NOT_OWNER) {
          const denied = await readReport(gateway, identity);
          expect({ ok: denied.ok, reason: (denied as { reason?: string }).reason }, who).toEqual({ ok: false, reason: "owner_only" });
          expect(denied, who).not.toHaveProperty("data");
          expect(JSON.stringify(denied), who).not.toMatch(/summary_no|builder_loop|ops_proposals/);
        }
        expect(reads, "ingen måling eller fakta lest for noen av de nektede").toEqual({ measure: 0, facts: 0 });
      });
    });
  }

  it("dashbord-ruten /value/query gir eieren rapporten og alle andre 403 tool_denied/owner_only", async () => {
    const { gateway, reads } = build(true);
    const rig = await startRig({ executive: { gateway } });
    rigs.push(rig);
    const owner = await rig.post("/value/query", { grant_token: "owner-signed" });
    expect(owner.status).toBe(200);
    expect((owner.body["data"] as Record<string, unknown> | undefined)?.["summary_no"]).toEqual(expect.any(String));
    expect(reads.measure).toBe(1);
    for (const token of ["member-signed", "elsewhere-signed"]) {
      const denied = await rig.post("/value/query", { grant_token: token });
      expect({ status: denied.status, error: denied.body["error"], reason: denied.body["reason"] }, token).toEqual({ status: 403, error: "tool_denied", reason: "owner_only" });
      expect(denied.body, token).not.toHaveProperty("data");
    }
    expect(reads.measure, "de nektede leste ingenting").toBe(1);
  });
});
