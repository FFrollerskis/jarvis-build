import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract, JsonValue } from "@jarvis/contracts";
import {
  createOrgRuntime, createOrgRuntimeGate, createPool, inOrgRuntime, installOrgRuntime, runMigrations,
  type OrgFactsReader, type OrgRuntime, type OrgRuntimeEgress, type OrgRuntimeGate, type OrgRuntimeGateRequest, type OrgRuntimeGateVerdict
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";

/**
 * WP-MC9 del b (HF3 MC-9): `ToolGatewayOptions.orgRuntime` mot ekte Postgres, ekte planlegger og ekte kontekst (`installOrgRuntime` + `inOrgRuntime`, som sveipene):
 *  A. porten UTELATT (flagg AV) = main: identitet for en annen tenant enn iterasjonens kjører som før, ingen `org_runtime`-rader.
 *  B. `enforce`: identitet for en annen tenant enn konteksten nektes `org_runtime_scope_mismatch` FØR parametervalidering, policy og transport, med `tool.denied` i IDENTITETENS tenant; samme tenant tillates. En ekstern org i owner_tenants nektes også uten
 *     kontekst, også for ren lesing (`org_runtime_external_owner_tenant`); eierskap som ikke kan leses = `org_runtime_unavailable`; en port som kaster = avslag.
 *  C. `observe`: utfallet er uendret, `org_runtime.would_deny` står i revisjonen (`ALLOW`, koden enforce ville gitt, sveipnavnet).
 *  D. unntak: sikkerhetsbryterne og selvgjenopprettingen spør aldri porten. Porten får identitet, verktøy, handling, klasse og jobbkontrakt.
 */
class RecordingTransport implements ToolTransport {
  calls: string[] = [];
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push(action);
    return { data: { action } };
  }
}
const transport = new RecordingTransport();

function def(tool_id: string, action: string, capability_class: ToolDefinition["capability_class"]): ToolDefinition {
  return {
    tool_id, action, description: "test",
    input_schema: { safeParse: (v: unknown) => ((v as { bad?: boolean }).bad === true ? { success: false } : { success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
    capability_class, scopes: [], reversible: true, rollback_procedure: "manuell rutine", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "", output_trust: "internal", transport
  } as ToolDefinition;
}

const OWNER = "person-mc9-gate-owner";
const A = "tenant-mc9-a";
const B = "tenant-mc9-b";
const X = "tenant-mc9-x"; // ekstern, står (feilaktig) i owner_tenants
const identityFor = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: "sess-mc9-gate", device_id: "dev-pc", channel: "api", auth_strength: "active" });

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
let policyCalls = 0;
let release: (() => void) | undefined;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc9-gate-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc9_gate LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc9_gate");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const [tenant, relation] of [[A, "owner_controlled"], [B, "owner_controlled"], [X, "external"]] as const) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, relation]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc9_gate", password: "pw2" });
  const real = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [A, B, X] } });
  policy = new Proxy(real, { get(target, prop, receiver) {
    if (prop === "authorize") return (...args: Parameters<PolicyGateway["authorize"]>) => { policyCalls += 1; return target.authorize(...args); };
    return Reflect.get(target, prop, receiver) as unknown;
  } });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(() => {
  release?.();
  release = undefined;
});

function runtimeFor(mode: "observe" | "enforce", facts?: OrgFactsReader): OrgRuntime & OrgRuntimeEgress {
  const runtime = createOrgRuntime({ pool: app, mode, environment: "dev", ownerTenants: [A, B, X], connectionsMode: "off", log: () => undefined, signals: { emit: () => undefined }, ...(facts !== undefined ? { facts } : {}) });
  release = installOrgRuntime(runtime);
  return runtime;
}

function gatewayWith(gate: OrgRuntimeGate | undefined): ToolGateway {
  const gw = new ToolGateway(app, policy, { name: "t", get: async () => "cred" }, undefined, undefined, gate === undefined ? {} : { orgRuntime: gate });
  for (const [tool, action, cls] of [["thing", "read", "A"], ["thing", "write", "B"], ["owner_controls", "activate_kill_switch", "D"], ["executive", "restore_credential", "C"]] as const) gw.register(def(tool, action, cls));
  return gw;
}

const run = (gw: ToolGateway, tenant: string, action = "read", tool = "thing", parameters: Record<string, JsonValue> = {}) => gw.execute({ identity: identityFor(tenant), tool_id: tool, action, parameters });
/** Kjør `fn` som et sveip for `tenant`: ekte planlegger-avgjørelse og ekte kontekst. */
const inSweep = async <T>(tenant: string, fn: () => Promise<T>): Promise<T> => {
  const out = await inOrgRuntime("memory-profile-sweep", tenant, fn);
  if (!out.ran) throw new Error(`ekskludert: ${out.code}`);
  return out.value;
};
const rows = async (tenant: string, type: string) => (await admin.query("SELECT type, decision, reason, tool_id, action, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY at", [tenant, type])).rows as Array<{ type: string; decision: string; reason: string; tool_id: string; action: string; payload: Record<string, unknown> }>;
const orgRuntimeRows = async (): Promise<number> => Number((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type LIKE 'org_runtime.%' OR reason LIKE 'org_runtime_%'")).rows[0].n);

describe("A: porten utelatt (flagg AV) = main", () => {
  it("identitet for en annen tenant enn iterasjonens kjører uendret, og ingen org_runtime-rader skrives", async () => {
    runtimeFor("enforce");
    const gw = gatewayWith(undefined);
    const before = await orgRuntimeRows();
    expect((await inSweep(A, () => run(gw, B))).ok).toBe(true);
    expect(await orgRuntimeRows()).toBe(before);
  });
});

describe("B: enforce", () => {
  it("identitet for tenant B inne i A sin iterasjon nektes før parametre, policy og transport; tool.denied i B (identiteten), ikke i A; samme tenant tillates", async () => {
    const gw = gatewayWith(createOrgRuntimeGate(runtimeFor("enforce")));
    const calls = transport.calls.length;
    const policyBefore = policyCalls;
    const denied = await inSweep(A, () => run(gw, B, "write", "thing", { bad: true }));
    expect(denied).toMatchObject({ ok: false, reason: "org_runtime_scope_mismatch" });
    expect(transport.calls.length).toBe(calls);
    expect(policyCalls).toBe(policyBefore);
    expect((await rows(B, "tool.denied")).filter((r) => r.reason === "org_runtime_scope_mismatch")).toEqual([expect.objectContaining({ decision: "DENY", tool_id: "thing", action: "write" })]);
    expect((await rows(A, "tool.denied")).filter((r) => r.reason === "org_runtime_scope_mismatch")).toEqual([]);
    expect((await inSweep(A, () => run(gw, A, "write"))).ok).toBe(true);
    expect((await inSweep(B, () => run(gw, B))).ok).toBe(true);
    expect(await inSweep(B, () => run(gw, A))).toMatchObject({ ok: false, reason: "org_runtime_scope_mismatch" });
  });

  it("jobbkontraktens identitetsavslag går foran porten, og porten går etter ukjent verktøy", async () => {
    const gw = gatewayWith(createOrgRuntimeGate(runtimeFor("enforce")));
    const contract = { owner_person_id: OWNER, tenant_id: A, allowed_tools: ["thing.read"], allowed_memory_spaces: ["business"] } as unknown as JobContract;
    expect(await inSweep(B, () => gw.execute({ identity: identityFor(B), tool_id: "thing", action: "read", parameters: {}, jobContract: contract }))).toMatchObject({ reason: "job_identity_mismatch" });
    expect(await inSweep(A, () => run(gw, B, "missing"))).toMatchObject({ reason: "unknown_tool" });
  });

  it("en ekstern org i owner_tenants nektes også uten kontekst og også for ren lesing; en eierkontrollert tenant utenfor kontekst er uendret", async () => {
    const gw = gatewayWith(createOrgRuntimeGate(runtimeFor("enforce")));
    const calls = transport.calls.length;
    expect(await run(gw, X)).toMatchObject({ ok: false, reason: "org_runtime_external_owner_tenant" });
    expect(transport.calls.length).toBe(calls);
    expect((await run(gw, B)).ok).toBe(true);
    expect((await rows(X, "tool.denied")).map((r) => r.reason)).toContain("org_runtime_external_owner_tenant");
  });

  it("eierskap som ikke kan leses nektes org_runtime_unavailable; en port som kaster nektes med samme kode", async () => {
    const unreadable: OrgFactsReader = { readOrg: async () => { throw new Error("nede"); }, readExternalOwnerTenants: async () => { throw new Error("nede"); }, readConnections: async () => { throw new Error("nede"); } };
    const gw = gatewayWith(createOrgRuntimeGate(runtimeFor("enforce", unreadable)));
    expect(await run(gw, B)).toMatchObject({ ok: false, reason: "org_runtime_unavailable" });
    const broken: OrgRuntimeGate = { mode: "enforce", check: async () => { throw new Error("feil i porten"); } };
    expect(await run(gatewayWith(broken), B)).toMatchObject({ ok: false, reason: "org_runtime_unavailable" });
    const brokenObserve: OrgRuntimeGate = { mode: "observe", check: async () => { throw new Error("feil i porten"); } };
    const before = (await rows(B, "org_runtime.would_deny")).length;
    expect((await run(gatewayWith(brokenObserve), B)).ok).toBe(true);
    expect((await rows(B, "org_runtime.would_deny")).slice(before)).toEqual([expect.objectContaining({ decision: "ALLOW", reason: "org_runtime_unavailable" })]);
  });
});

describe("C: observe endrer aldri utfallet, men sier hva enforce ville gjort", () => {
  it("mismatch og ekstern tenant: kallet lykkes og org_runtime.would_deny (ALLOW, koden, sveipnavnet) står i identitetens tenant; ingen DENY-rader", async () => {
    const gw = gatewayWith(createOrgRuntimeGate(runtimeFor("observe")));
    const calls = transport.calls.length;
    const denials = (await rows(B, "tool.denied")).length;
    const before = (await rows(B, "org_runtime.would_deny")).length;
    expect((await inSweep(A, () => run(gw, B, "write"))).ok).toBe(true);
    expect(transport.calls.length).toBe(calls + 1);
    expect((await rows(B, "org_runtime.would_deny")).slice(before)).toEqual([
      expect.objectContaining({ decision: "ALLOW", reason: "org_runtime_scope_mismatch", tool_id: "thing", action: "write", payload: expect.objectContaining({ mode: "observe", would_deny: true, sweep: "memory-profile-sweep" }) })
    ]);
    expect((await run(gw, X)).ok).toBe(true);
    expect((await rows(X, "org_runtime.would_deny")).map((r) => r.reason)).toContain("org_runtime_external_owner_tenant");
    expect((await rows(B, "tool.denied")).length).toBe(denials);
  });
});

describe("D: unntak og porten sine inndata", () => {
  it("sikkerhetsbryteren og selvgjenopprettingen spør aldri porten; et vanlig kall får identitet, verktøy, handling, klasse og jobbkontrakt", async () => {
    const seen: OrgRuntimeGateRequest[] = [];
    const spy: OrgRuntimeGate = { mode: "enforce", check: async (r): Promise<OrgRuntimeGateVerdict> => { seen.push(r); return { kind: "deny", code: "org_runtime_scope_mismatch" }; } };
    const gw = gatewayWith(spy);
    expect(await run(gw, B, "activate_kill_switch", "owner_controls")).not.toMatchObject({ reason: "org_runtime_scope_mismatch" });
    expect(await run(gw, B, "restore_credential", "executive")).not.toMatchObject({ reason: "org_runtime_scope_mismatch" });
    expect(seen).toEqual([]);
    const contract = { owner_person_id: OWNER, tenant_id: B, allowed_tools: ["thing.write"], allowed_memory_spaces: ["business"] } as unknown as JobContract;
    await gw.execute({ identity: identityFor(B), tool_id: "thing", action: "write", parameters: {}, jobContract: contract });
    expect(seen).toEqual([{ identity: identityFor(B), tool_id: "thing", action: "write", capability_class: "B", job_contract: contract }]);
  });
});
