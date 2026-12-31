import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, isUnconfirmedOutcomeReason, listLedgerQueue, type ToolDefinition, type ToolTransport } from "../src/index.ts";
import { resolveNow } from "./support/ledger-tag.ts";

/**
 * WP-SECFIX32: et tidsavbrudd eller et brudd etter at en skriving er sendt er et UKJENT utfall, aldri «ikke utført». Før kallet er det fortsatt «ikke utført». En gjentakelse av en skriving med ukjent utfall utføres ikke
 * automatisk (ikke-idempotent) før eieren har avklart den. Feilene settes inn i leverandør-etterlikningen, så ingen test venter på ekte nettverk.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
const TENANT = "tenant-s32";
const OWNER = "person-owner-s32";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-s32", device_id: "dev-s32", channel: "api", auth_strength: "active" };
const stepped: IdentityContext = { ...identity, channel: "web", auth_strength: "signed" };
const ownerGate = (who: IdentityContext): boolean => who.person_id === OWNER;
const secrets = { name: "t", get: async () => "cred" };
const passthrough = z.object({}).passthrough() as unknown as z.ZodType<Record<string, JsonValue>>;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-s32-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s32 LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_s32");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','S32','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_s32", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(async () => {
  await admin.query("DELETE FROM tool_executions");
  vi.unstubAllEnvs();
});

interface Row { idempotency_key: string; status: string; postcondition_reason: string | null; keyless_fingerprint: string | null }
const rows = async (tool: string): Promise<Row[]> => (await admin.query("SELECT idempotency_key, status, postcondition_reason, keyless_fingerprint FROM tool_executions WHERE tenant_id = $1 AND tool_id = $2 ORDER BY executed_at, idempotency_key", [TENANT, tool])).rows as Row[];
const audits = async (type: string, tool: string): Promise<Array<{ decision: string; reason: string | null; payload: Record<string, unknown> }>> =>
  (await admin.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND tool_id = $3 ORDER BY audit_id", [TENANT, type, tool])).rows as never;

/** Leverandør-etterlikning. `hang` = effekten skjer, men svaret kommer aldri; `throws` = effekten skjer og feilen kastes; `preflightHangs` = lesingen før kallet svarer aldri. */
class Provider implements ToolTransport {
  effects = 0;
  hang = false;
  preflightHangs = false;
  throws: (() => unknown) | undefined;
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight") {
      if (this.preflightHangs) await new Promise(() => undefined);
      return { data: { ok: true } };
    }
    this.effects += 1;
    if (this.hang) await new Promise(() => undefined);
    if (this.throws !== undefined) throw this.throws();
    return { external_id: `ext-${this.effects}` };
  }
}

function def(tool: string, capabilityClass: "A" | "B" | "C" | "D", transport: ToolTransport, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    tool_id: tool, action: "mutate", description: "test", input_schema: passthrough, capability_class: capabilityClass, scopes: [], reversible: true, rollback_procedure: "sjekk hos leverandøren", idempotent_external: false,
    timeout_ms: 40, rate_limit_per_minute: 100_000, credential_ref: "S32_TOKEN", output_trust: "internal", transport,
    ...(capabilityClass === "D" ? { preflight_action: "preflight", preflight_requires_target: true, postcondition_predicate: () => true } : {}),
    ...extra
  } as ToolDefinition;
}
function gateway(defs: ToolDefinition[]): ToolGateway {
  const g = new ToolGateway(app, policy, secrets);
  for (const d of defs) g.register(d);
  return g;
}
const run = (g: ToolGateway, tool: string, parameters: Record<string, JsonValue> = { n: 1 }, key?: string, who: IdentityContext = identity) =>
  g.execute({ identity: who, tool_id: tool, action: "mutate", parameters, ...(key !== undefined ? { idempotency_key: key } : {}) });
const resolve = (g: ToolGateway, key: string, resolution: "executed" | "not_executed") =>
  resolveNow(admin, { pool: app, gateway: g, ownerGate }, stepped, { idempotency_key: key, resolution, provider_checked: true });
const reasonOf = (result: { ok: boolean; reason?: string }): string => result.reason ?? "";
const UNVERIFIED = "postcondition_unverified:tool_timeout_outcome_unknown";

describe.each(["B", "C", "D"] as const)("klasse %s: tidsavbrudd etter at skrivingen er sendt", (cls) => {
  it("svaret og hovedboken sier ukjent utfall, revisjonen merker det (`outcome_unknown`), og en lik skriving uten nøkkel utføres ikke", async () => {
    const p = new Provider();
    p.hang = true;
    const tool = `s32-to-${cls}`;
    const g = gateway([def(tool, cls, p)]);
    const first = await run(g, tool);
    expect(first).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(true);
    const [row] = await rows(tool);
    expect(row).toMatchObject({ status: "unverified", postcondition_reason: UNVERIFIED });
    expect(row!.keyless_fingerprint).not.toBeNull();
    expect((await audits("tool.failed", tool)).at(-1)).toMatchObject({ reason: "tool_timeout", payload: { outcome_unknown: true } });
    p.hang = false;
    expect(await run(g, tool)).toEqual({ ok: false, reason: UNVERIFIED });
    expect(p.effects).toBe(1);
    expect(await rows(tool)).toHaveLength(1);
  });

  it("eieren avklarer i køen, og da kan den samme skrivingen kjøres igjen", async () => {
    const p = new Provider();
    p.hang = true;
    const tool = `s32-res-${cls}`;
    const g = gateway([def(tool, cls, p)]);
    await run(g, tool);
    p.hang = false;
    const queue = await listLedgerQueue(app, TENANT, g);
    expect(queue.entries.map((e) => [e.tool_id, e.status])).toEqual([[tool, "unverified"]]);
    const [row] = await rows(tool);
    expect(await resolve(g, row!.idempotency_key, "not_executed")).toMatchObject({ ok: true, to_status: "failed" });
    expect(await run(g, tool)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });
});

describe("før kallet er sendt er det fortsatt ikke utført", () => {
  it("tidsavbrudd i forhåndssjekken: ikke ukjent utfall, ingen effekt, ingen rad som sperrer", async () => {
    const p = new Provider();
    p.preflightHangs = true;
    const g = gateway([def("s32-pre", "D", p)]);
    const first = await run(g, "s32-pre");
    expect(reasonOf(first)).toMatch(/^preflight_failed:/);
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(false);
    expect(p.effects).toBe(0);
    expect(await rows("s32-pre")).toEqual([]);
  });

  it.each([
    ["tilkobling nektet", () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })],
    ["avvist av leverandøren", () => new Error("vendor_error_422:nope")]
  ])("%s: feilet, ikke ukjent, og samme skriving kan kjøres igjen", async (_label, error) => {
    const p = new Provider();
    p.throws = error;
    const tool = "s32-refused";
    const g = gateway([def(tool, "C", p)]);
    const first = await run(g, tool);
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(false);
    expect((await rows(tool))[0]).toMatchObject({ status: "failed" });
    expect((await audits("tool.failed", tool)).at(-1)).toMatchObject({ decision: "DENY", payload: { outcome_unknown: false } });
    p.throws = undefined;
    expect(await run(g, tool)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });
});

const RESET = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
const VENDOR_503 = () => new Error("vendor_error_503:unavailable");

describe("brudd og 5xx etter at skrivingen er sendt", () => {
  it.each([["B", RESET], ["B", VENDOR_503], ["C", RESET], ["D", VENDOR_503]] as const)("klasse %s uten idempotens: ukjent utfall, raden er unverified og gjentaket utføres ikke", async (cls, error) => {
    const p = new Provider();
    p.throws = error;
    const tool = `s32-after-${cls}-${error === RESET ? "reset" : "503"}`;
    const g = gateway([def(tool, cls, p)]);
    const first = await run(g, tool);
    expect(reasonOf(first)).toMatch(/^tool_failed:outcome_unknown:(transport_reset|http_503)$/);
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(true);
    expect((await rows(tool))[0]).toMatchObject({ status: "unverified" });
    p.throws = undefined;
    expect(await run(g, tool)).toEqual({ ok: false, reason: UNVERIFIED });
    expect(p.effects).toBe(1);
  });

  it.each([RESET, VENDOR_503])("idempotent skriving: utfallet meldes ukjent, men samme nøkkel kan trygt kjøres igjen", async (error) => {
    const p = new Provider();
    p.throws = error;
    const tool = `s32-idem-${error === RESET ? "reset" : "503"}`;
    const g = gateway([def(tool, "C", p, { idempotent_external: true })]);
    const first = await run(g, tool, { n: 1 }, `key-${tool}`);
    expect(reasonOf(first)).toMatch(/^tool_failed:outcome_unknown:/);
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(true);
    expect((await rows(tool))[0]).toMatchObject({ status: "failed", postcondition_reason: expect.stringMatching(/^tool_failed:outcome_unknown:/) });
    expect((await audits("tool.failed", tool)).at(-1)).toMatchObject({ payload: { outcome_unknown: true } });
    p.throws = undefined;
    expect(await run(g, tool, { n: 1 }, `key-${tool}`)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });
});

describe("en skriving uten ført utfall sperrer til eieren har avklart", () => {
  const age = (tool: string, interval: string): Promise<unknown> => admin.query("UPDATE tool_executions SET executed_at = now() - $3::interval WHERE tenant_id = $1 AND tool_id = $2", [TENANT, tool, interval]);

  it("omstart midt i kallet: den like skrivingen utføres ikke, heller ikke etter vinduet; avklart i køen kan den kjøres", async () => {
    const p = new Provider();
    p.hang = true;
    const tool = "s32-restart";
    const first = gateway([def(tool, "C", p, { timeout_ms: 600_000 })]);
    void run(first, tool);
    await vi.waitFor(() => expect(p.effects).toBe(1));
    p.hang = false;
    const restarted = () => gateway([def(tool, "C", p, { timeout_ms: 600_000 })]);
    expect(await run(restarted(), tool)).toEqual({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    await age(tool, "3 days");
    expect(await run(restarted(), tool)).toEqual({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    expect(p.effects).toBe(1);
    const [row] = await rows(tool);
    expect(await resolve(restarted(), row!.idempotency_key, "not_executed")).toMatchObject({ ok: true });
    expect(await run(restarted(), tool)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("en idempotent skriving uten ført utfall slippes etter vinduet som før", async () => {
    const p = new Provider();
    p.hang = true;
    const tool = "s32-restart-idem";
    const g = gateway([def(tool, "C", p, { idempotent_external: true, timeout_ms: 600_000 })]);
    void run(g, tool);
    await vi.waitFor(() => expect(p.effects).toBe(1));
    p.hang = false;
    expect(await run(g, tool)).toEqual({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    await age(tool, "3 days");
    expect(await run(g, tool)).toMatchObject({ ok: true });
    expect(p.effects).toBe(2);
  });

  it("parallelle gjentak etter et ukjent utfall gir ingen ny effekt", async () => {
    const p = new Provider();
    p.hang = true;
    const tool = "s32-parallel";
    const g = gateway([def(tool, "C", p)]);
    await run(g, tool);
    p.hang = false;
    const results = await Promise.all(Array.from({ length: 6 }, () => run(g, tool)));
    expect(results.map(reasonOf)).toEqual(Array.from({ length: 6 }, () => UNVERIFIED));
    expect(p.effects).toBe(1);
  });
});

describe("idempotent hos leverandøren, men hvert kall lager en ny rad (`repeat_effect`)", () => {
  it.each([
    { name: "ny rad", repeat: "new_effect" as const, parameters: { n: 1 }, blocked: true },
    { name: "egen dedup-nøkkel mangler", repeat: { deduped_by: ["ref"] }, parameters: { n: 1 }, blocked: true },
    { name: "egen dedup-nøkkel satt", repeat: { deduped_by: ["ref"] }, parameters: { n: 1, ref: "r-1" }, blocked: false }
  ])("tidsavbrudd, deretter en lik skriving uten nøkkel: $name", async ({ repeat, parameters, blocked }) => {
    const p = new Provider();
    p.hang = true;
    const tool = `s32-repeat-${blocked}-${typeof repeat === "string" ? repeat : "by"}`;
    const g = gateway([def(tool, "B", p, { idempotent_external: true, repeat_effect: repeat })]);
    expect(await run(g, tool, parameters)).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    p.hang = false;
    const second = await run(g, tool, parameters);
    expect(second.ok).toBe(!blocked);
    expect(p.effects).toBe(blocked ? 1 : 2);
  });

  it("et brudd etter sending gir `failed` (samme nøkkel kan kjøres igjen) bare når en gjentakelse er trygg", async () => {
    const p = new Provider();
    p.throws = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    const g = gateway([
      def("s32-repeat-new", "B", p, { idempotent_external: true, repeat_effect: "new_effect" }),
      def("s32-repeat-safe", "B", p, { idempotent_external: true })
    ]);
    await run(g, "s32-repeat-new", { n: 1 }, "k-new");
    await run(g, "s32-repeat-safe", { n: 1 }, "k-safe");
    expect((await rows("s32-repeat-new"))[0]).toMatchObject({ status: "unverified" });
    expect((await rows("s32-repeat-safe"))[0]).toMatchObject({ status: "failed" });
    p.throws = undefined;
    expect(await run(g, "s32-repeat-new", { n: 1 }, "k-new")).toMatchObject({ ok: false });
    expect(await run(g, "s32-repeat-safe", { n: 1 }, "k-safe")).toMatchObject({ ok: true });
    expect(p.effects).toBe(3);
  });
});

describe("et nøstet kall med ukjent utfall gjør det ytre utfallet ukjent", () => {
  it.each([false, true])("ytre skriving (idempotent: %s)", async (idem) => {
    const inner = new Provider();
    inner.hang = true;
    const holder: { g?: ToolGateway } = {};
    const outer: ToolTransport = {
      invoke: async () => {
        const result = await holder.g!.execute({ identity, tool_id: "s32-inner", action: "mutate", parameters: {}, idempotency_key: `inner-${idem}` });
        if (!result.ok) throw new Error(`reply_not_sent: ${result.reason}`);
        return {};
      }
    };
    const tool = `s32-outer-${idem}`;
    const g = gateway([def("s32-inner", "C", inner), def(tool, "C", outer, { idempotent_external: idem, timeout_ms: 5_000 })]);
    holder.g = g;
    const first = await run(g, tool, { n: 1 }, `outer-${idem}`);
    expect(first).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:nested_call" });
    expect((await rows(tool))[0]).toMatchObject({ status: idem ? "failed" : "unverified" });
    expect((await audits("tool.failed", tool)).at(-1)).toMatchObject({ payload: { outcome_unknown: true } });
  });
});
