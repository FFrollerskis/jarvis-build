import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { OrgLifecycleService, createOrgWriteGate, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, explainToolFailure, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";

/**
 * WP-MC2 (HF3 MC-2, OS6): `ToolGatewayOptions.orgWriteGate` - en suspendert organisasjon (eller en under avvikling) har ikke skrivetilgang. Mot ekte Postgres og den ekte porten (`createOrgWriteGate`):
 *  A. porten UTELATT (flagg AV) = main: en suspendert organisasjon påvirker ingenting, og porten kalles aldri.
 *  B. porten PÅ: ren lesing (klasse A) slipper alltid gjennom UTEN å spørre porten; klasse B/C/D nektes `org_write_denied:<tilstand>` FØR policy og transport når `writes_allowed` er usann; porten leser LIVE (ingen cache).
 *  C. unntak: sikkerhetsbryterne og selvgjenopprettings-handlingene spør aldri porten (eieren må alltid kunne stoppe og gjenopprette); en tenant uten profil er upåvirket; porten som kaster gir fail-closed nektelse.
 *  D. revisjon og forklaring: hver nektelse har en `tool.denied`-rad med årsaken, og modellens forklaring er presis (ingen «prøv igjen»).
 */
class RecordingTransport implements ToolTransport {
  calls: string[] = [];
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push(action);
    return { data: { action } };
  }
}

function def(tool_id: string, action: string, capability_class: ToolDefinition["capability_class"], transport: ToolTransport): ToolDefinition {
  return {
    tool_id, action, description: "test",
    input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
    capability_class, scopes: [], reversible: capability_class !== "D", rollback_procedure: "manuell rutine",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "", output_trust: "internal", transport
  } as ToolDefinition;
}

const OWNER = "person-mc2-gate-owner";
const STATES = ["active", "suspended", "offboarding", "archived", "delete_pending"] as const;
const T = Object.fromEntries(STATES.map((s) => [s, `tenant-mc2-gate-${s.replace("_", "-")}`])) as Record<(typeof STATES)[number], string>;
const LIVE = "tenant-mc2-gate-live";
const PLAIN = "tenant-mc2-gate-plain";
const identityFor = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: "sess-mc2-gate", device_id: "dev-pc", channel: "api", auth_strength: "active" });

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policyCalls = 0;
let policy: PolicyGateway;
let lifecycle: OrgLifecycleService;
let counter = 0;
const transports = { a: new RecordingTransport(), b: new RecordingTransport(), c: new RecordingTransport(), d: new RecordingTransport(), kill: new RecordingTransport(), restore: new RecordingTransport() };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-gate-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc2_gate LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc2_gate");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  // én tenant per tilstand (satt direkte ved opprettelse), en «live» tenant som flyttes under testen, og en uten profil
  const profiles: Array<[string, string | null]> = [...STATES.map((s): [string, string] => [T[s], s]), [LIVE, "suspended"], [PLAIN, null]];
  for (const [tenant, state] of profiles) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    if (state !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${tenant}`, tenant, OWNER, state]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc2_gate", password: "pw2" });
  const real = new PolicyGateway({
    devices: { approverFor: async () => undefined },
    nonces: { consume: async () => true },
    killSwitch: new KillSwitch(),
    authority: { owner_person_id: OWNER, owner_tenants: [...STATES.map((s) => T[s]), LIVE, PLAIN] }
  });
  // teller policy-kall: en nektelse fra skriveporten skal skje FØR policy
  policy = new Proxy(real, { get(target, prop, receiver) {
    if (prop === "authorize") return (...args: Parameters<PolicyGateway["authorize"]>) => { policyCalls += 1; return target.authorize(...args); };
    return Reflect.get(target, prop, receiver) as unknown;
  } });
  lifecycle = new OrgLifecycleService(admin);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const secrets = { name: "t", get: async () => "cred" };
function gateway(options: ConstructorParameters<typeof ToolGateway>[5]): ToolGateway {
  const gw = new ToolGateway(app, policy, secrets, undefined, undefined, options);
  gw.register(def("mc2gate", "read", "A", transports.a));
  gw.register(def("mc2gate", "write", "B", transports.b));
  gw.register(def("mc2gate", "send", "C", transports.c));
  gw.register(def("mc2gate", "delete", "D", transports.d));
  gw.register(def("owner_controls", "activate_kill_switch", "D", transports.kill));
  gw.register(def("owner_controls", "restore_credential", "B", transports.restore));
  return gw;
}
function spy(): { calls: string[]; gate: ReturnType<typeof createOrgWriteGate> } {
  const real = createOrgWriteGate(app);
  const calls: string[] = [];
  return { calls, gate: async (tenant) => { calls.push(tenant); return real(tenant); } };
}
const call = (gw: ToolGateway, action: string, tenant: string, tool = "mc2gate") => gw.execute({ identity: identityFor(tenant), tool_id: tool, action, parameters: {}, idempotency_key: `mc2-gate-${(counter += 1)}` });
const FACTS = { owner_confirmed: true, connections_revoked: true, export_handled: true, retention_evaluated: true, legal_hold_clear: true };
const move = async (tenant: string, to: string) => {
  const r = await lifecycle.transition({ tenant_id: tenant, to, reason: "test", actor_person_id: OWNER, facts: FACTS });
  expect(r.ok, JSON.stringify(r)).toBe(true);
};
const denialRows = async (tenant: string, reason: string) => (await admin.query("SELECT 1 FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND reason = $2", [tenant, reason])).rowCount;
const clear = () => { for (const t of Object.values(transports)) t.calls = []; policyCalls = 0; };
const ACTIONS = ["read", "write", "send", "delete"];

describe("A: porten utelatt (flagg AV) er main", () => {
  it("en suspendert organisasjon påvirker ingenting: skriving utføres som før", async () => {
    clear();
    const gw = gateway({});
    for (const action of ACTIONS) expect((await call(gw, action, T.suspended)).ok, action).toBe(true);
    expect(transports.b.calls).toEqual(["write"]);
    expect(transports.d.calls).toEqual(["delete"]);
    expect(await denialRows(T.suspended, "org_write_denied:suspended")).toBe(0);
  });
});

describe("B: porten PÅ - skriving nektes når organisasjonen ikke har skrivetilgang", () => {
  it("aktiv: alt virker, og porten spørres kun for klasse B/C/D (aldri for ren lesing) med identitetens tenant", async () => {
    clear();
    const s = spy();
    const gw = gateway({ orgWriteGate: s.gate });
    for (const action of ACTIONS) expect((await call(gw, action, T.active)).ok, action).toBe(true);
    expect(s.calls).toEqual([T.active, T.active, T.active]);
    expect(transports.a.calls).toEqual(["read"]);
    expect(transports.d.calls).toEqual(["delete"]);
  });

  it("suspendert: lesing virker; klasse B, C og D nektes org_write_denied:suspended FØR policy og transport; hver nektelse er revidert", async () => {
    clear();
    const gw = gateway({ orgWriteGate: createOrgWriteGate(app) });
    expect((await call(gw, "read", T.suspended)).ok).toBe(true);
    const denials = [];
    for (const action of ["write", "send", "delete"]) denials.push(await call(gw, action, T.suspended));
    for (const d of denials) expect(d).toEqual({ ok: false, reason: "org_write_denied:suspended" });
    expect(transports.b.calls).toEqual([]);
    expect(transports.c.calls).toEqual([]);
    expect(transports.d.calls).toEqual([]);
    expect(policyCalls, "kun lesingen når policy").toBe(1);
    expect(await denialRows(T.suspended, "org_write_denied:suspended")).toBe(3);
  });

  it("under avvikling (offboarding) nektes skriving på samme måte, med egen årsak; lesing virker", async () => {
    clear();
    const gw = gateway({ orgWriteGate: createOrgWriteGate(app) });
    expect(await call(gw, "write", T.offboarding)).toEqual({ ok: false, reason: "org_write_denied:offboarding" });
    expect(await call(gw, "delete", T.offboarding)).toEqual({ ok: false, reason: "org_write_denied:offboarding" });
    expect((await call(gw, "read", T.offboarding)).ok).toBe(true);
    expect(await denialRows(T.offboarding, "org_write_denied:offboarding")).toBe(2);
  });

  it("porten leser LIVE: en overgang gjelder umiddelbart (suspendert -> aktiv åpner skriving, aktiv -> offboarding stenger den igjen)", async () => {
    clear();
    const gw = gateway({ orgWriteGate: createOrgWriteGate(app) });
    expect(await call(gw, "write", LIVE)).toEqual({ ok: false, reason: "org_write_denied:suspended" });
    await move(LIVE, "active");
    expect((await call(gw, "write", LIVE)).ok).toBe(true);
    await move(LIVE, "offboarding");
    expect(await call(gw, "write", LIVE)).toEqual({ ok: false, reason: "org_write_denied:offboarding" });
    expect((await call(gw, "read", LIVE)).ok).toBe(true);
  });

  it("arkivert og delete_pending nektes også (writes_allowed er kun sann for active)", async () => {
    clear();
    const gw = gateway({ orgWriteGate: createOrgWriteGate(app) });
    expect(await call(gw, "write", T.archived)).toEqual({ ok: false, reason: "org_write_denied:archived" });
    expect(await call(gw, "delete", T.delete_pending)).toEqual({ ok: false, reason: "org_write_denied:delete_pending" });
    expect(transports.b.calls).toEqual([]);
    expect(transports.d.calls).toEqual([]);
  });
});

describe("C: unntak og fail-closed", () => {
  it("sikkerhetsbryteren og selvgjenopprettingen spør ALDRI porten og virker også for en suspendert organisasjon", async () => {
    clear();
    const s = spy();
    const gw = gateway({ orgWriteGate: s.gate });
    expect((await call(gw, "activate_kill_switch", T.suspended, "owner_controls")).ok).toBe(true);
    expect((await call(gw, "restore_credential", T.suspended, "owner_controls")).ok).toBe(true);
    expect(s.calls).toEqual([]);
    expect(transports.kill.calls).toEqual(["activate_kill_switch"]);
    expect(transports.restore.calls).toEqual(["restore_credential"]);
  });

  it("en tenant uten organisasjonsprofil er upåvirket (porten tillater), mens en suspendert tenant ved siden av nektes", async () => {
    clear();
    const gw = gateway({ orgWriteGate: createOrgWriteGate(app) });
    for (const action of ACTIONS) expect((await call(gw, action, PLAIN)).ok, action).toBe(true);
    expect(await call(gw, "write", T.suspended)).toEqual({ ok: false, reason: "org_write_denied:suspended" });
  });

  it("en port som kaster gir en fail-closed nektelse (org_write_gate_unavailable) for skriving; lesing berøres ikke", async () => {
    clear();
    const gw = gateway({ orgWriteGate: async () => { throw new Error("databasen er nede"); } });
    expect(await call(gw, "write", PLAIN)).toEqual({ ok: false, reason: "org_write_gate_unavailable" });
    expect(await call(gw, "delete", PLAIN)).toEqual({ ok: false, reason: "org_write_gate_unavailable" });
    expect((await call(gw, "read", PLAIN)).ok).toBe(true);
    expect(transports.b.calls).toEqual([]);
    expect(await denialRows(PLAIN, "org_write_gate_unavailable")).toBe(2);
  });

  it("den ekte porten feiler lukket når tilstanden ikke kan leses (ødelagt pool)", async () => {
    clear();
    const broken = new pg.Pool({ host: "127.0.0.1", port: 1, user: "x", password: "x", database: "x", connectionTimeoutMillis: 300 });
    broken.on("error", () => undefined);
    const gw = gateway({ orgWriteGate: createOrgWriteGate(broken) });
    expect(await call(gw, "write", PLAIN)).toEqual({ ok: false, reason: "org_write_gate_unavailable" });
    expect((await call(gw, "read", PLAIN)).ok).toBe(true);
    await broken.end().catch(() => undefined);
  });
});

describe("D: modellens forklaring", () => {
  it("org_write_denied og org_write_gate_unavailable forklares presist: lesing virker, ingen retry, ingen personnavn", () => {
    for (const reason of ["org_write_denied:suspended", "org_write_denied:offboarding", "org_write_gate_unavailable"]) {
      const e = explainToolFailure(reason, { tool_id: "mc2gate", action: "write" });
      expect(e.retry, reason).toBe("never");
      expect(e.message, reason).toContain(reason);
      expect(e.message, reason).toMatch(/Lesing virker fortsatt/);
      // forklaringen er generisk («eieren»), aldri et personnavn (navnet bygges ved kjøring: testen skriver det ikke ut i et offentlig repo)
      expect(e.message, reason).not.toContain(["Tob", "ias"].join(""));
    }
  });
});
