import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  ToolGateway, createClassCPipeline, isUnrecordedOutcomeReason, listLedgerQueue, sweepLedgerTenant,
  type ClassCAdapter, type ToolDefinition, type ToolTransport
} from "../src/index.ts";
import { keylessBlockWindowMinutes, keylessFingerprint } from "../src/ledger-trail.ts";
import { resolveNow } from "./support/ledger-tag.ts";

/**
 * WP-SECFIX25: en skrivende handling (klasse B, C, D) får aldri effekt uten at et holdbart spor finnes FØR den, med eller uten idempotensnøkkel, og en lik skriving utføres ikke mens forrige forsøk mangler et ført utfall (uten avstemming: innenfor vinduet).
 * Feilene settes inn i databasen (triggere styrt av `test_faults`), så ingen test venter på tid.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
const killSwitch = new KillSwitch();
const TENANT = "tenant-s25";
const OTHER_TENANT = "tenant-s25-b";
const OWNER = "person-owner-s25";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-s25", device_id: "dev-s25", channel: "api", auth_strength: "active" };
const stepped: IdentityContext = { ...identity, channel: "web", auth_strength: "signed" };
const ownerGate = (who: IdentityContext): boolean => who.person_id === OWNER;
const secrets = { name: "t", get: async () => "cred" };
const passthrough = z.object({}).passthrough() as unknown as z.ZodType<Record<string, JsonValue>>;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-s25-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s25 LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_s25");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','S25','person'), ('${OTHER_TENANT}','S25B','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
    CREATE TABLE test_faults (kind text PRIMARY KEY);
    GRANT SELECT ON test_faults TO jarvis_app;
    CREATE FUNCTION test_fault_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.test_faults WHERE kind IN ('audit', 'audit:' || NEW.type, 'audit:' || NEW.type || ':' || coalesce(NEW.tool_id, ''))) THEN RAISE EXCEPTION 'injected_audit_fault'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_fault_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fault_audit();
    CREATE FUNCTION test_fault_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.test_faults WHERE kind = 'ledger:' || lower(TG_OP)) THEN RAISE EXCEPTION 'injected_ledger_fault'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER zz_test_fault_ledger BEFORE INSERT OR UPDATE ON tool_executions FOR EACH ROW EXECUTE FUNCTION test_fault_ledger();
  `);
  app = createPool({ ...base, user: "jarvis_s25", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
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
  vi.restoreAllMocks();
});

const fault = async (kind: string): Promise<void> => { await admin.query("INSERT INTO test_faults (kind) VALUES ($1) ON CONFLICT DO NOTHING", [kind]); };
const heal = async (): Promise<void> => { await admin.query("DELETE FROM test_faults"); };

interface Row {
  idempotency_key: string; tool_id: string; status: string; postcondition_reason: string | null; external_id: string | null; keyless_fingerprint: string | null;
  actor_person_id: string | null; actor_session_id: string | null; actor_kind: string | null; task_id: string | null; trace_id: string | null;
}
const rows = async (tool?: string): Promise<Row[]> =>
  (await admin.query("SELECT * FROM tool_executions WHERE tenant_id = $1 AND ($2::text IS NULL OR tool_id = $2) ORDER BY executed_at, idempotency_key", [TENANT, tool ?? null])).rows as Row[];
const auditCount = async (type: string, tool: string): Promise<number> =>
  Number((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = $2 AND tool_id = $3", [TENANT, type, tool])).rows[0]!.n);

/** Leverandør-etterlikning. `seen` = ledger-radene slik de sto DA effekten skjedde; `gate` holder kallet åpent til testen slipper det; `throws` kastes i stedet for et svar. */
class Provider implements ToolTransport {
  effects = 0;
  seen: Row[] = [];
  gate: Promise<void> | undefined;
  entered: (() => void) | undefined;
  throws: Error | undefined;
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight" || action === "read_state") return { data: { ok: true, v: 1 } };
    this.effects += 1;
    this.seen = await rows();
    this.entered?.();
    await this.gate;
    if (this.throws !== undefined) throw this.throws;
    return { external_id: `ext-${this.effects}` };
  }
}

function def(tool: string, capabilityClass: "A" | "B" | "C" | "D", transport: ToolTransport, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    tool_id: tool, action: "mutate", description: "test", input_schema: passthrough, capability_class: capabilityClass, scopes: [], reversible: true, rollback_procedure: "sjekk hos leverandøren", idempotent_external: false,
    timeout_ms: 60_000, rate_limit_per_minute: 100_000, credential_ref: "S25_TOKEN", output_trust: "internal", transport,
    ...(capabilityClass === "D" ? { preflight_action: "preflight", preflight_requires_target: true, postcondition_predicate: () => true } : {}),
    ...extra
  } as ToolDefinition;
}
/** Klasse D med pipeline (påkrevd nøkkel) eller uten (nøkkelfri klasse D finnes bare uten pipelinen og for nødbryterne). */
function gateway(defs: ToolDefinition[], options: { classD?: boolean; controls?: OwnerControls; extra?: Record<string, unknown> } = {}): ToolGateway {
  const g = new ToolGateway(app, policy, secrets, options.controls, undefined, {
    ...(options.classD === true ? { classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } } } : {}),
    ...(options.extra ?? {})
  } as never);
  for (const d of defs) g.register(d);
  return g;
}
const run = (g: ToolGateway, tool: string, parameters: Record<string, JsonValue> = { a: 1 }, key?: string, who: IdentityContext = identity, action = "mutate", more: { task_id?: string; trace_id?: string } = {}) =>
  g.execute({ identity: who, tool_id: tool, action, parameters, ...(key !== undefined ? { idempotency_key: key } : {}), ...more });
const resolve = (g: ToolGateway, key: string, resolution: "executed" | "not_executed") =>
  resolveNow(admin, { pool: app, gateway: g, ownerGate }, stepped, { idempotency_key: key, resolution, provider_checked: true });

const VARIANTS = [
  { name: "B med nøkkel", cls: "B", keyed: true },
  { name: "B uten nøkkel", cls: "B", keyed: false },
  { name: "C med nøkkel", cls: "C", keyed: true },
  { name: "C uten nøkkel", cls: "C", keyed: false },
  { name: "D med nøkkel (pipeline)", cls: "D", keyed: true },
  { name: "D uten nøkkel (uten pipeline)", cls: "D", keyed: false }
] as const;

describe.each(VARIANTS)("klasse $name", ({ cls, keyed }) => {
  const tool = `s25-${cls.toLowerCase()}${keyed ? "k" : "n"}`;
  const make = (transport: ToolTransport) => gateway([def(tool, cls, transport)], { classD: cls === "D" && keyed });
  const key = (): string | undefined => (keyed ? `k-${randomUUID()}` : undefined);

  it("sporet finnes og sier hvem DA effekten skjer, og utfallet føres på raden", async () => {
    const p = new Provider();
    const k = key();
    const result = await run(make(p), tool, { a: 1 }, k, identity, "mutate", { task_id: "task-s25", trace_id: "trace-s25" });
    expect(result).toMatchObject({ ok: true, deduplicated: false });
    expect(p.seen).toHaveLength(1);
    expect(p.seen[0]).toMatchObject({ status: "reserved", actor_person_id: OWNER, actor_session_id: "sess-s25", actor_kind: "person", task_id: "task-s25", trace_id: "trace-s25" });
    expect(p.seen[0]!.keyless_fingerprint === null).toBe(keyed);
    expect(p.seen[0]!.idempotency_key.startsWith("keyless:")).toBe(!keyed);
    // Avtrykket finnes bare mens raden kan blokkere: det fjernes når utfallet er ført.
    expect(await rows(tool)).toMatchObject([{ status: "succeeded", external_id: "ext-1", actor_person_id: OWNER, keyless_fingerprint: null }]);
    expect(await auditCount("tool.executed", tool)).toBeGreaterThan(0);
  });

  it("kan sporet ikke skrives, skjer ingen effekt", async () => {
    const p = new Provider();
    await fault("ledger:insert");
    await expect(run(make(p), tool, { a: 2 }, key())).rejects.toThrow(/injected_ledger_fault/);
    expect(p.effects).toBe(0);
    expect(await rows(tool)).toEqual([]);
  });

  it.each(["audit:tool.executed", "ledger:update"])("feiler etterføringen (%s): ubekreftet, sporet blir stående, gjentak utfører ikke, eierens avgjørelse åpner", async (kind) => {
    const p = new Provider();
    const g = make(p);
    const k = key();
    const executedBefore = await auditCount("tool.executed", tool);
    const inFlightBefore = await auditCount("tool.execution_in_flight", tool);
    await fault(kind);
    expect(await run(g, tool, { a: 3 }, k)).toEqual({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    expect(p.effects).toBe(1);
    const [left] = await rows(tool);
    expect(left).toMatchObject({ status: "reserved", actor_person_id: OWNER });
    expect(left!.keyless_fingerprint === null, "en blokkerende rad uten kallers nøkkel beholder avtrykket").toBe(keyed);
    expect(await auditCount("tool.executed", tool), "ingen rad om en bekreftet utførelse").toBe(executedBefore);

    await heal();
    expect(await run(g, tool, { a: 3 }, k)).toEqual({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(p.effects).toBe(1);
    expect(await auditCount("tool.execution_in_flight", tool)).toBe(inFlightBefore + 1);
    expect(await rows(tool)).toHaveLength(1);

    // Reservasjonen er ung: først når den er eldre enn gulvet, kan eieren avgjøre den (en rad som kan være under utførelse avgjøres aldri).
    await admin.query("UPDATE tool_executions SET executed_at = now() - interval '2 hours' WHERE idempotency_key = $1", [left!.idempotency_key]);
    const queue = await listLedgerQueue(app, TENANT, g);
    expect(queue.entries.map((e) => e.idempotency_key)).toContain(left!.idempotency_key);
    expect(await resolve(g, left!.idempotency_key, "not_executed")).toMatchObject({ ok: true, to_status: "failed" });
    expect((await rows(tool))[0]!.keyless_fingerprint, "avgjort rad beholder ikke avtrykket").toBeNull();
    expect(await run(g, tool, { a: 3 }, k)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("en leverandørfeil (ingen effekt) blokkerer ikke et nytt forsøk", async () => {
    const p = new Provider();
    const g = make(p);
    const k = key();
    p.throws = new Error("vendor_said_no");
    expect(await run(g, tool, { a: 4 }, k)).toMatchObject({ ok: false, reason: "tool_failed:vendor_said_no" });
    p.throws = undefined;
    expect(await run(g, tool, { a: 4 }, k)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("ukjent utfall (leverandøren vet ikke) blokkerer en lik skriving uten ny effekt (nøkkelfri: når eieren kan avklare det)", async () => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "on");
    const p = new Provider();
    const g = make(p);
    const k = key();
    p.throws = new Error("outcome_unknown:transport_reset");
    expect(await run(g, tool, { a: 5 }, k)).toMatchObject({ ok: false, reason: "tool_failed:outcome_unknown:transport_reset" });
    p.throws = undefined;
    expect(await run(g, tool, { a: 5 }, k)).toMatchObject({ ok: false, reason: "postcondition_unverified:tool_timeout_outcome_unknown" });
    expect(p.effects).toBe(1);
  });
});

describe("en lik skriving uten nøkkel", () => {
  it("mens den første kjører: ingen ny effekt; en annen skriving går; etterpå er en lik skriving en ny skriving", async () => {
    const p = new Provider();
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    p.gate = new Promise<void>((r) => { release = r; });
    p.entered = entered;
    const g = gateway([def("s25-par", "B", p)]);
    const first = run(g, "s25-par", { n: 1 });
    await inside;
    expect(await run(g, "s25-par", { n: 1 })).toEqual({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(p.effects).toBe(1);
    p.entered = undefined;
    release();
    p.gate = undefined;
    expect(await first).toMatchObject({ ok: true });
    expect(await run(g, "s25-par", { n: 1 })).toMatchObject({ ok: true });
    expect(await run(g, "s25-par", { n: 2 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(3);
  });

  it("et annet parameter, en annen handling eller person er en annen skriving", async () => {
    const p = new Provider();
    const g = gateway([def("s25-diff", "B", p), def("s25-diff", "B", p, { action: "other" })]);
    await fault("audit:tool.executed");
    await run(g, "s25-diff", { n: 1 });
    await heal();
    expect(await run(g, "s25-diff", { n: 1 })).toMatchObject({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(await run(g, "s25-diff", { n: 2 })).toMatchObject({ ok: true });
    expect(await run(g, "s25-diff", { n: 1 }, undefined, identity, "other")).toMatchObject({ ok: true });
    expect(p.effects).toBe(3);
  });

  it("idempotent hos leverandøren: et FØRT, ubekreftet utfall kan gjentas; uten ført utfall (spor tapt) blokkeres det likevel", async () => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "on");
    const p = new Provider();
    let mismatch = true;
    const g = gateway([def("s25-idem", "D", p, { idempotent_external: true, postcondition_predicate: () => !mismatch })]);
    expect(await run(g, "s25-idem", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect((await rows("s25-idem")).map((r) => r.status)).toEqual(["unverified"]);
    mismatch = false;
    expect(await run(g, "s25-idem", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);

    await fault("audit:tool.executed");
    expect(await run(g, "s25-idem", { n: 2 })).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
    expect(await run(g, "s25-idem", { n: 2 })).toMatchObject({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(p.effects).toBe(3);
  });

  it("ikke idempotent: et ført, ubekreftet utfall gir det lagrede svaret i stedet for en ny effekt, til eieren har avgjort", async () => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "on");
    const p = new Provider();
    const g = gateway([def("s25-unsafe", "D", p, { postcondition_predicate: () => false })]);
    expect(await run(g, "s25-unsafe", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(await run(g, "s25-unsafe", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(1);
    expect(await auditCount("tool.postcondition_unverified", "s25-unsafe")).toBe(2);

    // Sveipet gjør raden til `needs_resolution`: fortsatt blokkert.
    await admin.query("UPDATE tool_executions SET executed_at = now() - interval '3 days' WHERE tool_id = 's25-unsafe'");
    await sweepLedgerTenant(app, TENANT, { reservedTtlMinutes: 60, unverifiedTtlHours: 24 });
    const [row] = await rows("s25-unsafe");
    expect(row!.status).toBe("needs_resolution");
    expect(await run(g, "s25-unsafe", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(1);
    expect(await resolve(g, row!.idempotency_key, "not_executed")).toMatchObject({ ok: true });
    expect(await run(g, "s25-unsafe", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(2);
  });

  it("uten avstemming (WP-SECFIX32): et ført, ubekreftet utfall sperrer en ikke-idempotent skriving til eieren har avgjort; idempotent kan kjøres igjen; tapt spor sperrer", async () => {
    const p = new Provider();
    const g = gateway([def("s25-off", "D", p, { postcondition_predicate: () => false }), def("s25-offidem", "D", p, { postcondition_predicate: () => false, idempotent_external: true })]);
    expect(await run(g, "s25-off", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(await run(g, "s25-off", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(1);
    expect(await resolve(g, (await rows("s25-off"))[0]!.idempotency_key, "not_executed")).toMatchObject({ ok: true });
    expect(await run(g, "s25-off", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(2);
    expect(await run(g, "s25-offidem", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(await run(g, "s25-offidem", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(4);

    await fault("audit:tool.postcondition_unverified");
    expect(await run(g, "s25-off", { n: 2 })).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
    expect(await run(g, "s25-off", { n: 2 })).toMatchObject({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(p.effects).toBe(5);
  });

  it("avviser tilkoblingsporten etter reservasjonen, frigis raden", async () => {
    const p = new Provider();
    let deny = true;
    const toolId = "s25-conn";
    const adapter: ClassCAdapter = {
      key: `${toolId}.mutate`, validate: () => null,
      before: { reads: () => [{ id: "s", action: "read_state", parameters: {} }], judge: () => ({ block: null }), snapshot: () => ({ state: { v: 1 }, context: {} }) },
      after: { reads: () => [{ id: "s", action: "read_state", parameters: {} }], snapshot: () => ({ state: { v: 2 }, context: {} }) },
      expect: () => [], rollback: () => ({ kind: "compensating_action", steps: [], note: "manuelt" })
    };
    const reservedNow = async (): Promise<boolean> => (await rows("s25-conn")).some((r) => r.status === "reserved");
    const connections = { mode: "enforce" as const, evaluate: async () => (deny && (await reservedNow()) ? { kind: "deny" as const, reason: "connection_unavailable" as const } : { kind: "legacy" as const }) };
    const g = gateway([def("s25-conn", "A", p, { action: "read_state", idempotent_external: true }), def("s25-conn", "C", p, { idempotent_external: true })], { extra: { connections, classCPipeline: createClassCPipeline({ mode: "observe", adapters: [adapter] }) } });
    expect(await run(g, "s25-conn", { n: 1 })).toMatchObject({ ok: false, reason: "connection_unavailable" });
    expect(p.effects).toBe(0);
    expect((await rows("s25-conn")).map((r) => [r.status, r.postcondition_reason])).toEqual([["failed", "recheck_connection_unavailable"]]);
    deny = false;
    expect(await run(g, "s25-conn", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(1);
  });

  it("parametre definisjonen utelater fra digesten regnes ikke, et parameter som heter idempotency_key regnes", async () => {
    const p = new Provider();
    const g = gateway([def("s25-ex", "C", p, { digest_exclude_parameters: ["at"] })]);
    await fault("audit:tool.executed");
    await run(g, "s25-ex", { n: 1, at: "a", idempotency_key: "intent-1" });
    await heal();
    expect(await run(g, "s25-ex", { n: 1, at: "b", idempotency_key: "intent-1" })).toMatchObject({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(await run(g, "s25-ex", { n: 1, at: "a", idempotency_key: "intent-2" })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("en idempotent handling med domenets egen nøkkel blant parametrene behandles som nøklet: samtidige og gjentatte kall går til domenet", async () => {
    const p = new Provider();
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    p.gate = new Promise<void>((r) => { release = r; });
    p.entered = entered;
    const g = gateway([def("s25-domain", "B", p, { idempotent_external: true })]);
    const params = { n: 1, idempotency_key: "intent-domain-1" };
    const first = run(g, "s25-domain", params);
    await inside;
    p.entered = undefined;
    const second = run(g, "s25-domain", params);
    release();
    p.gate = undefined;
    expect(await Promise.all([first, second])).toMatchObject([{ ok: true }, { ok: true }]);

    await fault("audit:tool.executed");
    expect(await run(g, "s25-domain", params)).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
    expect(await run(g, "s25-domain", params)).toMatchObject({ ok: true });
    expect(p.effects).toBe(4);
    expect((await rows("s25-domain")).map((r) => r.keyless_fingerprint)).toEqual([null, null, null, null]);
  });

  it("sikkerhetsbrytere blokkeres aldri av et tidligere forsøk", async () => {
    const p = new Provider();
    const g = gateway([def("executive", "B", p, { action: "activate_kill_switch" })]);
    const press = () => run(g, "executive", {}, undefined, identity, "activate_kill_switch");
    await fault("audit:tool.executed");
    expect(await press()).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
    expect(await press()).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
    expect((await rows("executive")).map((r) => r.keyless_fingerprint)).toEqual([null, null]);
  });

  it("feiler den levende kontrollen før leverandørkallet (avslag eller unntak), frigis raden", async () => {
    const p = new Provider();
    const controls = new OwnerControls(killSwitch);
    const toolId = "s25-live";
    const adapter: ClassCAdapter = {
      key: `${toolId}.mutate`, validate: () => null,
      before: { reads: () => [{ id: "s", action: "read_state", parameters: {} }], judge: () => ({ block: null }), snapshot: () => ({ state: { v: 1 }, context: {} }) },
      after: { reads: () => [{ id: "s", action: "read_state", parameters: {} }], snapshot: () => ({ state: { v: 2 }, context: {} }) },
      expect: () => [], rollback: () => ({ kind: "compensating_action", steps: [], note: "manuelt" })
    };
    const g = gateway([def("s25-live", "A", p, { action: "read_state", idempotent_external: true }), def("s25-live", "C", p, { idempotent_external: true })], { controls, extra: { classCPipeline: createClassCPipeline({ mode: "observe", adapters: [adapter] }) } });
    const reservedNow = async (): Promise<boolean> => (await rows("s25-live")).some((r) => r.status === "reserved");
    let mode: "deny" | "throw" | "off" = "deny";
    vi.spyOn(killSwitch, "isActiveDurable").mockImplementation(async () => {
      if (mode === "off" || !(await reservedNow())) return false;
      if (mode === "throw") throw new Error("control_read_failed");
      return true;
    });
    expect(await run(g, "s25-live", { n: 1 })).toMatchObject({ ok: false, reason: "kill_switch_active" });
    mode = "throw";
    await expect(run(g, "s25-live", { n: 1 })).rejects.toThrow("control_read_failed");
    expect(p.effects).toBe(0);
    expect((await rows("s25-live")).map((r) => [r.status, r.postcondition_reason])).toEqual([["failed", "recheck_kill_switch_active"], ["failed", "pre_invoke_error"]]);
    mode = "off";
    expect(await run(g, "s25-live", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(1);
  });

  it("med avstemmingen på: et kall sveipet bort fra reservasjonen gir ubekreftet og blokkerer til eieren har avgjort", async () => {
    const p = new Provider();
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "on");
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    p.gate = new Promise<void>((r) => { release = r; });
    p.entered = entered;
    const g = gateway([def("s25-sweep", "B", p, { idempotent_external: true })]);
    const first = run(g, "s25-sweep", { n: 1 });
    await inside;
    await admin.query("UPDATE tool_executions SET executed_at = now() - interval '2 hours' WHERE tool_id = 's25-sweep'");
    await sweepLedgerTenant(app, TENANT, { reservedTtlMinutes: 60, unverifiedTtlHours: 24 });
    release();
    expect(await first).toEqual({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    p.gate = undefined;
    p.entered = undefined;
    expect((await rows("s25-sweep")).map((r) => r.status)).toEqual(["unknown_outcome"]);
    const lost = await admin.query("SELECT payload FROM audit_events WHERE type = 'tool.ledger_finalize_lost' AND tool_id = 's25-sweep'");
    // Reservasjonen uten kallers nøkkel bindes til sitt eget tidsstempel på samme måte som en nøklet.
    expect(lost.rows.map((r) => (r as { payload: Record<string, unknown> }).payload)).toMatchObject([{ reservation_bound: true, stored_status: "unknown_outcome" }]);
    expect(await run(g, "s25-sweep", { n: 1 })).toMatchObject({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    const denied = await admin.query("SELECT payload FROM audit_events WHERE type = 'tool.execution_in_flight' AND tool_id = 's25-sweep'");
    expect(denied.rows.map((r) => (r as { payload: { status?: unknown } }).payload.status)).toEqual(["unknown_outcome"]);
    const [row] = await rows("s25-sweep");
    expect(await resolve(g, row!.idempotency_key, "executed")).toMatchObject({ ok: true, to_status: "succeeded" });
    expect(await run(g, "s25-sweep", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("er hele revisjonsjournalen død, utføres ingenting på nytt (gjentaket kan ikke besvares uten spor og avvises)", async () => {
    const p = new Provider();
    const g = gateway([def("s25-dead", "C", p)]);
    await fault("audit");
    expect(await run(g, "s25-dead", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await expect(run(g, "s25-dead", { n: 1 })).rejects.toThrow(/injected_audit_fault/);
    expect(p.effects).toBe(1);
  });

  it("klasse A (lesing) får ingen rad og ingen ny atferd", async () => {
    const p = new Provider();
    const g = gateway([def("s25-read", "A", p)]);
    await fault("audit:tool.executed");
    expect(await run(g, "s25-read", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
    expect(await run(g, "s25-read", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
    expect(await rows("s25-read")).toEqual([]);
  });

  it("tidsavbrudd uten ferdigstilt spor er ubekreftet for en skriving, men `tool_failed:` for en lesing", async () => {
    for (const [tool, cls, expected] of [["s25-tw", "B", "postcondition_unverified:ledger_finalize_failed"], ["s25-tr", "A", "tool_failed:tool_timeout"]] as const) {
      const p = new Provider();
      p.gate = new Promise<void>(() => undefined);
      const g = gateway([def(tool, cls, p, { timeout_ms: 30 })]);
      await fault("audit:tool.failed");
      expect(await run(g, tool, { n: 1 })).toEqual({ ok: false, reason: expected });
      await heal();
    }
  });
});

describe("sperren etter en uavklart skriving får aldri stå uten eierens vei ut", () => {
  /** Alle radene til verktøyet får denne alderen (administrator: kun tid, ikke status eller avtrykk). */
  const age = (tool: string, interval: string): Promise<unknown> =>
    admin.query("UPDATE tool_executions SET executed_at = now() - $3::interval WHERE tenant_id = $1 AND tool_id = $2", [TENANT, tool, interval]);
  /** Kallet lykkes hos leverandøren, men sporet ferdigstilles ikke: raden blir `reserved`. */
  const lose = async (g: ToolGateway, tool: string, parameters: Record<string, JsonValue>): Promise<void> => {
    await fault("audit:tool.executed");
    expect(await run(g, tool, parameters)).toEqual({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
  };
  const refused = { ok: false, reason: "execution_in_flight_or_outcome_unknown" };

  // WP-SECFIX32: tidsvinduet slipper bare sperren for en IDEMPOTENT handling; en ikke-idempotent står til eieren har avgjort den (køen er alltid montert).
  it("uten avstemming: en ikke-idempotent sperre slippes aldri av tiden - eieren avklarer i køen, og da går den", async () => {
    const p = new Provider();
    const g = gateway([def("s25-hold", "B", p)]);
    await lose(g, "s25-hold", { n: 1 });
    await age("s25-hold", "3 days");
    expect(await run(g, "s25-hold", { n: 1 })).toEqual(refused);
    expect(p.effects).toBe(1);
    expect(await auditCount("tool.keyless_block_released", "s25-hold")).toBe(0);
    expect(await resolve(g, (await rows("s25-hold"))[0]!.idempotency_key, "not_executed")).toMatchObject({ ok: true });
    expect(await run(g, "s25-hold", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("uten avstemming (idempotent handling): innenfor vinduet avvises den like skrivingen, også etter omstart; etter vinduet går den, og den gamle raden står urørt", async () => {
    const p = new Provider();
    const restarted = () => gateway([def("s25-win", "B", p, { idempotent_external: true })]);
    await lose(restarted(), "s25-win", { n: 1 });
    await age("s25-win", "9 minutes");
    expect(await run(restarted(), "s25-win", { n: 1 })).toEqual(refused);
    expect(p.effects).toBe(1);
    const released = await auditCount("tool.keyless_block_released", "s25-win");
    await age("s25-win", "11 minutes");
    expect(await run(restarted(), "s25-win", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
    expect(await rows("s25-win")).toMatchObject([
      { status: "reserved", keyless_fingerprint: null, external_id: null, postcondition_reason: null },
      { status: "succeeded", external_id: "ext-2" }
    ]);
    expect(await auditCount("tool.keyless_block_released", "s25-win")).toBe(released + 1);
  });

  it.each([
    { name: "to steg à 340 s (lengste ventetid for bil)", tool: "s25-long-car", timeoutMs: 340_000, window: 13 },
    { name: "to steg à 300 s (vacuum)", tool: "s25-long-vac", timeoutMs: 300_000, window: 11 }
  ])("uten avstemming (idempotent handling): en lang frist forlenger vinduet, $name: eldre enn 10 minutter men yngre enn vinduet avvises, eldre går", async ({ tool, timeoutMs, window }) => {
    const p = new Provider();
    const g = gateway([def(tool, "B", p, { timeout_ms: timeoutMs, idempotent_external: true })]);
    await lose(g, tool, { n: 1 });
    for (const minutes of [10, window - 1]) {
      await age(tool, `${minutes} minutes 30 seconds`);
      expect(await run(g, tool, { n: 1 }), `${minutes} min 30 s`).toEqual(refused);
    }
    expect(p.effects).toBe(1);
    await age(tool, `${window} minutes 30 seconds`);
    expect(await run(g, tool, { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("etter vinduet gir to samtidige like kall fortsatt nøyaktig én effekt (idempotent handling)", async () => {
    const p = new Provider();
    const g = gateway([def("s25-race", "B", p, { idempotent_external: true })]);
    for (let n = 0; n < 3; n += 1) {
      await lose(g, "s25-race", { n });
      await age("s25-race", "11 minutes");
      const before = p.effects;
      let release!: () => void;
      p.gate = new Promise<void>((r) => { release = r; });
      const both = [run(g, "s25-race", { n }), run(g, "s25-race", { n })];
      // Taperen svarer mens vinneren står i leverandørkallet; går begge inn, slipper tidsgrensen dem og tellingen feiler.
      await Promise.race([...both, new Promise((r) => setTimeout(r, 10_000))]);
      release();
      p.gate = undefined;
      const results = await Promise.all(both);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([refused]);
      expect(p.effects).toBe(before + 1);
    }
  });

  it("med avstemmingen på slippes ingenting: eieren avklarer i køen", async () => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "on");
    const p = new Provider();
    const g = gateway([def("s25-on", "B", p)]);
    await lose(g, "s25-on", { n: 1 });
    await age("s25-on", "3 days");
    expect(await run(g, "s25-on", { n: 1 })).toEqual(refused);
    expect(p.effects).toBe(1);
    expect((await rows("s25-on"))[0]!.keyless_fingerprint).not.toBeNull();
    expect(await auditCount("tool.keyless_block_released", "s25-on")).toBe(0);
  });

  it("rader merket mens avstemmingen var på: idempotent slippes når den er av (vinduet), ikke-idempotent står til eieren har avgjort, begge med sin ærlige status", async () => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "on");
    const p = new Provider();
    const g = gateway([def("s25-marked", "D", p, { postcondition_predicate: () => false }), def("s25-swept", "B", p, { idempotent_external: true })]);
    expect(await run(g, "s25-marked", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    await lose(g, "s25-swept", { n: 1 });
    await age("s25-swept", "2 hours");
    await sweepLedgerTenant(app, TENANT, { reservedTtlMinutes: 60, unverifiedTtlHours: 24 });
    expect((await rows("s25-swept")).map((r) => r.status)).toEqual(["unknown_outcome"]);
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", "off");

    await age("s25-marked", "9 minutes");
    await age("s25-swept", "9 minutes");
    expect(await run(g, "s25-marked", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(await run(g, "s25-swept", { n: 1 })).toEqual(refused);
    expect(p.effects).toBe(2);
    await age("s25-marked", "11 minutes");
    await age("s25-swept", "11 minutes");
    expect(await run(g, "s25-marked", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(await run(g, "s25-swept", { n: 1 })).toMatchObject({ ok: true });
    expect(p.effects).toBe(3);
    expect((await rows("s25-marked")).map((r) => [r.status, r.keyless_fingerprint === null])).toEqual([["unverified", false]]);
    expect((await rows("s25-swept")).map((r) => [r.status, r.keyless_fingerprint])).toEqual([["unknown_outcome", null], ["succeeded", null]]);
    expect(await resolve(g, (await rows("s25-marked"))[0]!.idempotency_key, "not_executed")).toMatchObject({ ok: true });
    expect(await run(g, "s25-marked", { n: 1 })).toMatchObject({ ok: false, reason: "postcondition_mismatch" });
    expect(p.effects).toBe(4);
  });

  it.each(["off", "on"])("en ny hemmelighetsverdi sperres aldri, heller ikke rett etter et tapt spor (avstemming %s)", async (flag) => {
    vi.stubEnv("JARVIS_TOOL_LEDGER_RECONCILE", flag);
    const p = new Provider();
    const tool = `s25-secret-${flag}`;
    const g = gateway([def(tool, "C", p, { idempotent_external: true, digest_exclude_parameters: ["value"] })]);
    await lose(g, tool, { ref: "r", value: ["hemmelig", "1"].join("-") });
    expect(await run(g, tool, { ref: "r", value: ["hemmelig", "2"].join("-") })).toMatchObject({ ok: true });
    expect(await run(g, tool, { ref: "r", value: ["hemmelig", "1"].join("-") })).toMatchObject({ ok: true });
    expect(p.effects).toBe(3);
    expect((await rows(tool)).map((r) => r.keyless_fingerprint)).toEqual([null, null, null]);
  });

  it("databasen: appen kan bare fjerne avtrykket, og bare fra en rad eldre enn gulvet på 10 minutter", async () => {
    await lose(gateway([def("s25-guard", "B", new Provider())]), "s25-guard", { n: 1 });
    const [row] = await rows("s25-guard");
    const asApp = (value: string | null) => withTenantTransaction(app, TENANT, (client) =>
      client.query("UPDATE tool_executions SET keyless_fingerprint = $3 WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, row!.idempotency_key, value]));
    await expect(asApp(null)).rejects.toThrow(/tool_executions_fingerprint_immutable/);
    await age("s25-guard", "9 minutes");
    await expect(asApp(null)).rejects.toThrow(/tool_executions_fingerprint_immutable/);
    await age("s25-guard", "11 minutes");
    await expect(asApp("a".repeat(64))).rejects.toThrow(/tool_executions_fingerprint_immutable/);
    expect((await asApp(null)).rowCount).toBe(1);
    expect((await rows("s25-guard"))[0]!.keyless_fingerprint).toBeNull();
  });
});

describe("re-arm, avsender og nøstede kall", () => {
  it("et re-arm stempler den NYE avsenderen", async () => {
    const p = new Provider();
    const g = gateway([def("s25-rearm", "B", p)]);
    p.throws = new Error("vendor_said_no");
    await run(g, "s25-rearm", { n: 1 }, "rearm-1");
    p.throws = undefined;
    await run(g, "s25-rearm", { n: 1 }, "rearm-1", { ...identity, session_id: "sess-second" }, "mutate", { task_id: "task-second" });
    expect(await rows("s25-rearm")).toMatchObject([{ status: "succeeded", actor_session_id: "sess-second", task_id: "task-second", trace_id: null }]);
  });

  it("en system-handling merkes `system`", async () => {
    const p = new Provider();
    const g = gateway([def("s25-sys", "B", p)]);
    await run(g, "s25-sys", { n: 1 }, undefined, { ...identity, person_id: "system" });
    expect(await rows("s25-sys")).toMatchObject([{ actor_person_id: "system", actor_kind: "system" }]);
  });

  /** Et ytre skrivekall hvis transport kaller gatewayen på nytt og kaster det gatewayen svarte, slik de ekte wrapperne gjør (`new Error(reason)`, eller en feil med `.reason`). */
  type NestedMode = "message" | "wrapped" | "reason" | "spaced";
  const nested = (mode: NestedMode, outerClass: "A" | "B" = "B") => {
    const inner = new Provider();
    const outerTransport: ToolTransport = {
      async invoke() {
        const r = await run(g, "s25-inner", { n: 1 });
        if (r.ok) return {};
        if (mode === "reason") throw Object.assign(new Error("denied"), { reason: r.reason });
        // «spaced» er formen support-transporten bruker (`support_reply_not_sent: <grunn>`).
        throw new Error(mode === "wrapped" ? `executive_denied:act:${r.reason}` : mode === "spaced" ? `support_reply_not_sent: ${r.reason}` : r.reason);
      }
    };
    const g: ToolGateway = gateway([def("s25-outer", outerClass, outerTransport), def("s25-inner", "B", inner)]);
    return { g, inner };
  };

  it("en lesende wrapper beholder sin vanlige feil", async () => {
    const { g } = nested("message", "A");
    await fault("audit:tool.executed:s25-inner");
    expect(await run(g, "s25-outer", { n: 1 })).toEqual({ ok: false, reason: "tool_failed:postcondition_unverified:ledger_finalize_failed" });
  });

  it.each(["message", "wrapped", "reason", "spaced"] as const)("nøstet avvist gjentak (%s) gjør det ytre ubekreftet, aldri «feilet»", async (mode) => {
    const { g, inner } = nested(mode);
    await fault("audit:tool.executed:s25-inner");
    expect(await run(g, "s25-inner", { n: 1 })).toEqual({ ok: false, reason: "postcondition_unverified:ledger_finalize_failed" });
    await heal();
    expect(await run(g, "s25-outer", { n: 1 }, `outer-flight-${mode}`)).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:nested_call" });
    expect((await rows("s25-outer")).map((r) => r.status)).toEqual(["unverified"]);
    expect(inner.effects).toBe(1);
  });

  it.each(["message", "wrapped", "reason", "spaced"] as const)("nøstet kall som ikke fikk sporet ferdigstilt (%s) gjør det ytre ubekreftet, aldri «feilet», og utføres ikke på nytt", async (mode) => {
    const { g, inner } = nested(mode);
    await fault("audit:tool.executed:s25-inner");
    const first = await run(g, "s25-outer", { n: 1 }, `outer-${mode}`);
    expect(first).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:nested_call" });
    expect(isUnrecordedOutcomeReason((first as { reason: string }).reason)).toBe(true);
    expect((await rows("s25-outer")).map((r) => r.status)).toEqual(["unverified"]);
    await heal();
    expect(await run(g, "s25-outer", { n: 1 }, `outer-${mode}`)).toMatchObject({ ok: false, reason: "postcondition_unverified:tool_timeout_outcome_unknown" });
    expect(inner.effects).toBe(1);
  });

  it("to nivåer: også det ytterste kallet er ubekreftet, aldri «feilet»", async () => {
    const inner = new Provider();
    const through = (tool: string): ToolTransport => ({ async invoke() { const r = await run(g, tool, { n: 1 }); if (!r.ok) throw new Error(r.reason); return {}; } });
    const g: ToolGateway = gateway([def("s25-two-outer", "B", through("s25-two-mid")), def("s25-two-mid", "B", through("s25-two-inner")), def("s25-two-inner", "B", inner)]);
    await fault("audit:tool.executed:s25-two-inner");
    expect(await run(g, "s25-two-outer", { n: 1 })).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:nested_call" });
    expect((await rows()).map((r) => [r.tool_id, r.status]).sort()).toEqual([["s25-two-inner", "reserved"], ["s25-two-mid", "unverified"], ["s25-two-outer", "unverified"]]);
    expect(inner.effects).toBe(1);
  });

  it("en vanlig nøstet avvisning (ingen effekt) er fortsatt en vanlig feil", async () => {
    const inner = new Provider();
    const outer: ToolTransport = { async invoke() { const r = await run(g, "s25-none", { n: 1 }, undefined, identity, "gone"); if (!r.ok) throw new Error(r.reason); return {}; } };
    const g: ToolGateway = gateway([def("s25-none-outer", "B", outer), def("s25-none", "B", inner)]);
    expect(await run(g, "s25-none-outer", { n: 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/^tool_failed:(?!outcome_unknown)/) });
  });
});

describe("avtrykket og svarkodene", () => {
  const base = { tool_id: "t", action: "a", identity: { tenant_id: TENANT, person_id: OWNER }, parameters: { a: 1, b: "x" } as Record<string, JsonValue> };

  it("er stabilt og skiller verktøy, handling, tenant, person og parametre", () => {
    const fp = keylessFingerprint(base, undefined);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(keylessFingerprint({ ...base, parameters: { b: "x", a: 1 } }, undefined)).toBe(fp);
    for (const other of [
      { ...base, tool_id: "u" }, { ...base, action: "b" }, { ...base, identity: { tenant_id: OTHER_TENANT, person_id: OWNER } }, { ...base, identity: { tenant_id: TENANT, person_id: "p2" } }, { ...base, parameters: { a: 2, b: "x" } }
    ]) expect(keylessFingerprint(other, undefined)).not.toBe(fp);
    expect(keylessFingerprint({ ...base, parameters: { a: 1, b: "x", at: 7 } }, ["at"])).toBe(fp);
  });

  it("parametre som ikke er ren JSON gir et strengere avtrykk, aldri et kast", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    const first = keylessFingerprint({ ...base, parameters: loop as Record<string, JsonValue> }, undefined);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(keylessFingerprint({ ...base, parameters: { big: 1n as unknown as JsonValue } }, undefined)).toBe(first);
  });

  it("vinduet: begge fristene rundet opp til hele minutter pluss ett, aldri under gulvet", () => {
    expect([1, 60_000, 270_000, 270_001, 300_000, 325_000, 340_000, 600_000].map((ms) => keylessBlockWindowMinutes(ms))).toEqual([10, 10, 10, 11, 11, 12, 13, 21]);
  });

  it("sikkerhetsbrytere har ikke avtrykk", () => {
    expect(keylessFingerprint({ ...base, tool_id: "executive", action: "activate_kill_switch" }, undefined)).toBeNull();
    expect(keylessFingerprint({ ...base, tool_id: "situations", action: "pause_all" }, undefined)).toBeNull();
  });

  it("svarkodene for ubekreftet utførelse: tapt spor og avvist gjentak, også pakket av en wrapper, og ingen andre", () => {
    for (const reason of [
      "postcondition_unverified:ledger_finalize_failed", "tool_failed:outcome_unknown:nested_call", "execution_in_flight_or_outcome_unknown",
      "tool_failed:execution_in_flight_or_outcome_unknown", "executive_denied:pause_domain:execution_in_flight_or_outcome_unknown",
      "tool_failed:support_reply_not_sent: postcondition_unverified:ledger_finalize_failed", "tool_failed:support_reply_not_sent: execution_in_flight_or_outcome_unknown"
    ]) expect(isUnrecordedOutcomeReason(reason), reason).toBe(true);
    for (const other of [
      "tool_failed:outcome_unknown:transport_reset", "postcondition_mismatch", "kill_switch_active", "tool_failed:tool_timeout",
      "tool_failed:vendor mentions execution_in_flight_or_outcome_unknown", "execution_in_flight_or_outcome_unknown_not", "tool_failed:outcome_unknown:nested_call_x"
    ]) expect(isUnrecordedOutcomeReason(other), other).toBe(false);
  });
});
