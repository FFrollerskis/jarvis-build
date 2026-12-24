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
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { MeshToolExecutor, ToolGateway, allMeshTools, explainToolFailure, jobIdentityFor, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import { productionDefinitions } from "./support/production-registry.ts";
import { SF6_OWNER_PERSON, SF6_OWNER_TENANT, startRig, type Rig } from "./support/secfix6-harness.ts";

/**
 * WP-SECFIX6 (R1 og R15): lesinger som gjengir EIERENS opplysninger (kontrolloverflate, delegasjon, integrasjonsoversikt, kapabilitet, diagnose, tjenestemål, evolusjon, AI-mesh, kontrolltilstand, connector-test)
 * og eierens kostnadsoversikt og vedlikeholdsregister (WP-VIS1: også lesingene) er `owner_only`: den EKTE `ToolGateway` med eier-bindingen aktiv (som i produksjon) nekter alle andre enn den autentiserte eieren, uansett inngang.
 *  A. Gateway: de tretten definisjonene (fra de reelle produksjonsfabrikkene) nekter medlem, delegat og eier-lignende identitet i en annen tenant uten å kalle transporten; eieren slipper gjennom.
 *  B. Kallerens EGEN attention-kø virker fortsatt for et medlem (de nøstede lesingene går som kalleren).
 *  C. Ruten `/executive/query` svarer 403 `tool_denied` med årsaken `owner_only` for medlemmet og 200 for eieren.
 *  D. Chat-flaten (den ekte `MeshToolExecutor`) gir ÉN fast, ærlig avvisning som ikke inviterer til nytt forsøk.
 *  E. Bakgrunnsjobber: workeren kjører verktøykall som den som sendte jobben inn (`jobIdentityFor`), så en jobb fra et medlem får `owner_only` for kapabilitetsstatus og en jobb fra eieren får svar.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
const OTHER_TENANT = "tenant-sf6-elsewhere";
const MEMBER = "person-sf6-member";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf6-reads-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const conn = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...conn, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf6reads LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf6reads");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${SF6_OWNER_TENANT}','SF6OWN','person'), ('${OTHER_TENANT}','SF6ELSE','person');
    INSERT INTO people (person_id, display_name) VALUES ('${SF6_OWNER_PERSON}','Eier'), ('${MEMBER}','Medlem');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${SF6_OWNER_PERSON}','${SF6_OWNER_TENANT}'), ('${MEMBER}','${SF6_OWNER_TENANT}'), ('${SF6_OWNER_PERSON}','${OTHER_TENANT}');
  `);
  appPool = new pg.Pool({ ...conn, user: "jarvis_sf6reads", password: "pw2" });
  appPool.on("error", () => undefined);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const base: IdentityContext = {
  person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, memory_space_id: "personal", session_id: "sess-sf6-reads",
  device_id: "jarvis-web", channel: "web", auth_strength: "active"
};
const owner: IdentityContext = base;
const member: IdentityContext = { ...base, person_id: MEMBER };
const delegated: IdentityContext = { ...base, delegation_id: "deleg-sf6-reads" };
const elsewhere: IdentityContext = { ...base, tenant_id: OTHER_TENANT };

interface Call { tool: string; action: string; context: ToolInvocationContext | undefined }

/** Nøkkel-/svardata for de nøstede lesingene attention-køen gjør (alle klasse A). Alt annet svarer en tom, nøytral rad. */
const DATA: Record<string, JsonValue> = {
  "situations.get_queue": [],
  "situations.get_pause_state": { paused: [] },
  "situations.list_autonomy_policies": [],
  "situations.get_notification_policy": null
};

/** De tretten definisjonene som skal være eier-kun (R1 + R15 + WP-VIS1), med gyldige parametre. */
const OWNER_ONLY_CASES: ReadonlyArray<{ tool: string; action: string; parameters: Record<string, JsonValue> }> = [
  { tool: "executive", action: "get_control_surface_status", parameters: {} },
  { tool: "executive", action: "get_delegation_board", parameters: {} },
  { tool: "executive", action: "get_connector_status", parameters: {} },
  { tool: "executive", action: "get_capability_status", parameters: {} },
  { tool: "executive", action: "get_self_diagnosis", parameters: {} },
  { tool: "executive", action: "get_slo_report", parameters: {} },
  { tool: "executive", action: "get_evolution_report", parameters: {} },
  { tool: "executive", action: "get_ai_mesh_status", parameters: {} },
  { tool: "owner_controls", action: "get_control_state", parameters: {} },
  { tool: "owner_controls", action: "test_connector", parameters: { connector_id: "github" } },
  { tool: "run_rate", action: "get_cost_overview", parameters: {} },
  { tool: "run_rate", action: "list_connector_maintenance", parameters: {} },
  { tool: "run_rate", action: "record_connector_maintenance", parameters: { connector_id: "github", event_kind: "incident", minutes: 5, reason: "nøytral test" } }
];

/** Gatewayen med eier-binding akkurat som `main.ts` setter den, og de reelle produksjonsdefinisjonene bak opptakstransporter (ingenting når en leverandør). Kun attention-handlingene er ekte. */
function rig(): { gateway: ToolGateway; calls: Call[]; transportCalls: (tool: string, action: string) => Call[] } {
  const calls: Call[] = [];
  const recorder = (tool: string): ToolTransport => ({
    async invoke(action, _p, _c, context) {
      calls.push({ tool, action, context });
      return { data: DATA[`${tool}.${action}`] ?? { rows: [], note: "SF6-RESULTAT" } };
    }
  });
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(appPool), killSwitch: new KillSwitch(),
    authority: { owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT] }
  });
  const gateway = new ToolGateway(appPool, policy, { name: "test", async get() { return "secret"; } }, undefined, undefined, {
    credentialBinding: { owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT], internalRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF]) }
  });
  const real = new Set(["get_attention_queue", "get_attention_item"]);
  for (const def of productionDefinitions()) {
    if (def.tool_id === "executive" && real.has(def.action)) continue;
    gateway.register({ ...def, transport: recorder(def.tool_id) });
  }
  for (const def of executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(gateway)))) {
    if (def.tool_id === "executive" && real.has(def.action)) gateway.register(def);
  }
  return { gateway, calls, transportCalls: (tool, action) => calls.filter((c) => c.tool === tool && c.action === action) };
}

const run = (gateway: ToolGateway, identity: IdentityContext, tool_id: string, action: string, parameters: Record<string, JsonValue>) =>
  gateway.execute({ identity, tool_id, action, parameters, idempotency_key: `k-${randomUUID()}` });

describe("A: eierens opplysninger er eier-kun i den ekte gatewayen", () => {
  it("medlem i samme tenant, delegert identitet og eier-lignende identitet i en annen tenant nektes `owner_only`, og transporten kalles aldri", async () => {
    const { gateway, calls } = rig();
    for (const c of OWNER_ONLY_CASES) {
      for (const [label, who] of [["medlem", member], ["delegert", delegated], ["annen tenant", elsewhere]] as const) {
        expect(await run(gateway, who, c.tool, c.action, c.parameters), `${c.tool}.${c.action} som ${label}`).toEqual({ ok: false, reason: "owner_only" });
      }
    }
    expect(calls, "ingen transport er nådd").toEqual([]);
  });

  it("den autentiserte eieren slipper gjennom, og transporten kalles nøyaktig én gang per handling", async () => {
    const { gateway, transportCalls } = rig();
    for (const c of OWNER_ONLY_CASES) {
      const r = await run(gateway, owner, c.tool, c.action, c.parameters);
      expect(r.ok, `${c.tool}.${c.action}`).toBe(true);
      expect(transportCalls(c.tool, c.action), `${c.tool}.${c.action}`).toHaveLength(1);
    }
  });
});

describe("B: kallerens EGEN attention-kø virker fortsatt for et medlem", () => {
  it("`executive.get_attention_queue` og `get_attention_item` slipper gjennom, og de nøstede lesingene går som medlemmet", async () => {
    const { gateway, transportCalls } = rig();
    const queue = await run(gateway, member, "executive", "get_attention_queue", {});
    expect(queue.ok).toBe(true);
    for (const action of ["get_queue", "get_pause_state", "list_autonomy_policies", "get_notification_policy"]) {
      const seen = transportCalls("situations", action);
      expect(seen, action).toHaveLength(1);
      expect(seen[0]?.context?.identity.person_id, action).toBe(MEMBER);
      expect(seen[0]?.context?.identity.tenant_id, action).toBe(SF6_OWNER_TENANT);
    }
  });
});

describe("C: /executive/query", () => {
  let route: Rig;
  let gateway: ToolGateway;
  beforeAll(async () => {
    gateway = rig().gateway;
    route = await startRig({ executive: { gateway } });
  });
  afterAll(async () => { await route?.close(); });

  const query = (token: string, action: string) => route.post("/executive/query", { grant_token: token, action, parameters: {} });

  it("de tre eier-lesingene gir 403 `tool_denied` med `owner_only` for et medlem, også med signert økt", async () => {
    for (const action of ["get_control_surface_status", "get_delegation_board", "get_connector_status"]) {
      for (const token of ["member-signed", "member-active"]) {
        const r = await query(token, action);
        expect(r.status, `${action} ${token}`).toBe(403);
        expect(r.body, `${action} ${token}`).toMatchObject({ error: "tool_denied", reason: "owner_only" });
      }
    }
  });

  it("eieren får svar (200) fra de samme lesingene, og et medlem får sin egen attention-kø", async () => {
    for (const action of ["get_control_surface_status", "get_delegation_board", "get_connector_status"]) {
      const r = await query("owner-signed", action);
      expect(r.status, `${action}: ${JSON.stringify(r.body)}`).toBe(200);
      expect(r.body["ok"], action).toBe(true);
    }
    const own = await query("member-signed", "get_attention_queue");
    expect(own.status).toBe(200);
    expect(own.body["ok"]).toBe(true);
  });
});

describe("D: chat-flaten gir én fast, ærlig avvisning", () => {
  it("`explainToolFailure(owner_only)` er en fast melding uten verktøynavn og uten oppfordring til nytt forsøk", () => {
    const a = explainToolFailure("owner_only", { tool_id: "executive", action: "get_connector_status" });
    const b = explainToolFailure("owner_only", { tool_id: "owner_controls", action: "get_control_state" });
    expect(a).toEqual(b);
    expect(a.retry).toBe("never");
    expect(a.message).toContain("eierens egne opplysninger");
    expect(a.message).toContain("ikke en feil");
    expect(a.message).not.toMatch(/executive|owner_controls|connector_status|control_state/);
  });

  it("den ekte MeshToolExecutor: medlemmet får `owner_only` med den faste meldingen, eieren får svar", async () => {
    const { gateway } = rig();
    const mesh = allMeshTools(gateway);
    const names = mesh.map((m) => m.def.name).filter((n) => /executive__get_(connector_status|control_surface_status|delegation_board)$/.test(n));
    expect(names.length).toBe(3);
    const call = (who: IdentityContext, tool_name: string) =>
      new MeshToolExecutor(gateway, who, 20_000, mesh).execute(
        { tool_call_id: `c-${randomUUID()}`, tool_name, arguments: {}, provider: "gemma_local", model: "gemma3:4b" },
        { tenant_id: who.tenant_id, idempotency_key: `k-${randomUUID()}` }
      );
    for (const tool_name of names) {
      const denied = await call(member, tool_name);
      expect(denied.success, tool_name).toBe(false);
      expect(denied.error_category, tool_name).toBe("owner_only");
      expect(denied.output, tool_name).toMatchObject({ retry: "never", message: explainToolFailure("owner_only").message });
      expect((await call(owner, tool_name)).success, tool_name).toBe(true);
    }
  });
});

describe("E: bakgrunnsjobber kjører som den som sendte dem inn", () => {
  const jobAs = (person: string): IdentityContext =>
    jobIdentityFor(base, { owner_person_id: person, tenant_id: SF6_OWNER_TENANT, task_id: `task-sf6-${randomUUID()}`, allowed_memory_spaces: ["project"] });

  it("`executive.get_capability_status` (bakgrunnsflatens ene lesing) nektes for en jobb fra et medlem og slipper gjennom for en jobb fra eieren", async () => {
    const { gateway, transportCalls } = rig();
    expect(await run(gateway, jobAs(MEMBER), "executive", "get_capability_status", {})).toEqual({ ok: false, reason: "owner_only" });
    expect(transportCalls("executive", "get_capability_status")).toHaveLength(0);
    const own = await run(gateway, jobAs(SF6_OWNER_PERSON), "executive", "get_capability_status", {});
    expect(own.ok).toBe(true);
    expect(transportCalls("executive", "get_capability_status")).toHaveLength(1);
  });
});
