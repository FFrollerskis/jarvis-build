import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  CloudflareTransport, ToolGateway, cloudControlToolDefinitions,
  type ClassDNotification, type ClassDNotifier, type ToolDefinition, type ToolTransport
} from "../src/index.ts";

/**
 * WP-SECFIX12 R3: klasse D-forhåndssjekkens målkontroll finner ikke målet når handlingen SELV har slettet det, så en gjentatt nøkkel ble avvist før ledgeret kunne svare med det lagrede utfallet.
 * Fritaket gjelder bare når ledgeret har en rad for eksakt samme organisasjon, verktøy, handling, nøkkel og forespørsel (digest): da svares det fra ledgeret uten ny mutasjon. Alt annet avvises som før,
 * policy og nødbryter kjøres først, og ingen utførelse skjer uten forhåndssjekk. Ekte gateway + policy + embedded Postgres (app-rolle, RLS).
 */
const identity: IdentityContext = {
  person_id: "person-owner", tenant_id: "tenant-sf12d", memory_space_id: "personal", session_id: "sess-sf12d", device_id: "dev-pc", channel: "api", auth_strength: "signed"
};
const secrets = { name: "t", get: async () => "fake-token-for-test" };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12r3-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf12r3 LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf12r3");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-sf12d','SF12D','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-sf12d');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12r3", password: "pw2" });
}, 240_000);

afterEach(() => { vi.unstubAllGlobals(); });

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

function newGateway(killSwitch = new KillSwitch()): { gateway: ToolGateway; sent: ClassDNotification[] } {
  const policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch,
    authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-sf12d"] }
  });
  const sent: ClassDNotification[] = [];
  const notifier: ClassDNotifier = { ready: () => true, notify: async (n) => { sent.push(n); } };
  return { gateway: new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier } }), sent };
}

type Variant = "thrown" | "null" | "listed";

/** En leverandør med slettbare mål. `thrown`: forlesingen svarer 404. `null`: den svarer uten data. `listed`: den svarer med en liste (målsjekken finner ikke id-en i den). */
function world(names: string[], behave: { deleteError?: () => Error; hang?: Promise<void> } = {}) {
  const targets = new Set(names);
  const state = { mutations: 0, deleteError: behave.deleteError, preflightError: undefined as undefined | (() => Error) };
  const transport: ToolTransport = {
    invoke: async (action, parameters) => {
      const name = String(parameters["name"]);
      if (action.startsWith("check_") && state.preflightError) throw state.preflightError();
      if (action === "check_thrown") {
        if (!targets.has(name)) throw new Error("vendor_api_error_404:Not Found");
        return { data: { name, sha: "s1" } };
      }
      if (action === "check_null") return { data: targets.has(name) ? { name, sha: "s1" } : null };
      if (action === "check_listed") return { data: { items: [...targets] } };
      state.mutations += 1;
      if (state.deleteError) {
        const make = state.deleteError;
        throw make();
      }
      targets.delete(name);
      await behave.hang;
      return { external_id: `del-${name}` };
    }
  };
  return { targets, state, transport };
}

const items = (s: JsonValue): string[] => (s as { items: string[] }).items;

function deletion(toolId: string, variant: Variant, transport: ToolTransport, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    tool_id: toolId, action: "delete", description: "test", input_schema: anySchema, capability_class: "D", scopes: [], reversible: true,
    rollback_procedure: "gjenopprett fra before_state", idempotent_external: false, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "SF12_TOKEN", output_trust: "internal", transport,
    preflight_action: `check_${variant}`, preflight_requires_target: true,
    preflight_validator: (s) => (s === null ? "no_state" : null),
    ...(variant === "listed"
      ? { preflight_target_check: (s: JsonValue, p: Record<string, JsonValue>) => items(s).includes(String(p["name"])), postcondition_predicate: (after: JsonValue, p: Record<string, JsonValue>) => !items(after).includes(String(p["name"])) }
      : { postcondition_target_absent: true }),
    ...extra
  };
}

interface Row { status: string; postcondition_reason: string | null; tool_id: string; action: string; request_digest: string | null }
const ledger = async (key: string): Promise<Row | undefined> =>
  (await adminPool.query("SELECT status, postcondition_reason, tool_id, action, request_digest FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as Row | undefined;
const audits = async (toolId: string, type: string): Promise<number> =>
  Number((await adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tool_id = $1 AND type = $2", [toolId, type])).rows[0]!.n);

const DENIAL: Record<Variant, RegExp> = { thrown: /^preflight_failed:vendor_api_error_404/, null: /^preflight_target_not_found$/, listed: /^preflight_target_not_found$/ };
let seq = 0;

function setup(variant: Variant, names = ["a", "b"], behave: Parameters<typeof world>[1] = {}, extra: Partial<ToolDefinition> = {}) {
  const tool = `sf12d-${variant}-${(seq += 1)}`;
  const w = world(names, behave);
  const { gateway, sent } = newGateway();
  gateway.register(deletion(tool, variant, w.transport, extra));
  const request = (name: string, key?: string) => ({ identity, tool_id: tool, action: "delete", parameters: { name }, ...(key === undefined ? {} : { idempotency_key: key }) });
  return { tool, w, gateway, sent, request, key: `k-${tool}` };
}

describe.each(["thrown", "null", "listed"] as const)("R3: gjentatt nøkkel etter sletting (forlesingen: %s)", (variant) => {
  it("svares fra ledgeren: deduplisert, én mutasjon, ett varsel, raden uendret", async () => {
    const t = setup(variant);
    const first = await t.gateway.execute(t.request("a", t.key));
    expect(first).toMatchObject({ ok: true, external_id: "del-a", deduplicated: false });
    const row = await ledger(t.key);
    expect(row?.status).toBe("succeeded");
    expect(row?.request_digest).toMatch(/^[0-9a-f]{64}$/);
    const replay = await t.gateway.execute(t.request("a", t.key));
    expect(replay).toEqual({ ok: true, external_id: "del-a", output_trust: "internal", deduplicated: true });
    expect(t.w.state.mutations).toBe(1);
    expect(t.sent).toHaveLength(1);
    expect(await audits(t.tool, "tool.deduplicated")).toBe(1);
    expect(await ledger(t.key)).toEqual(row);
  });

  it("uverifisert utfall (5xx på slettingen): replay får det lagrede utfallet, aldri en ny mutasjon", async () => {
    const t = setup(variant);
    const hit = t.w.state;
    hit.deleteError = () => { t.w.targets.delete("a"); return new Error("vendor_api_error_503:x"); };
    expect(await t.gateway.execute(t.request("a", t.key))).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:http_503" });
    expect((await ledger(t.key))?.status).toBe("unverified");
    expect(await t.gateway.execute(t.request("a", t.key))).toEqual({ ok: false, reason: "postcondition_unverified:tool_timeout_outcome_unknown" });
    expect(hit.mutations).toBe(1);
  });

  it("under utførelse (raden er `reserved`): replay får `execution_in_flight_or_outcome_unknown`, ingen ny mutasjon", async () => {
    let release!: () => void;
    const hang = new Promise<void>((resolve) => { release = resolve; });
    const t = setup(variant, ["a"], { hang });
    const running = t.gateway.execute(t.request("a", t.key));
    await vi.waitFor(() => expect(t.w.targets.has("a")).toBe(false), { timeout: 10_000 });
    expect(await t.gateway.execute(t.request("a", t.key))).toEqual({ ok: false, reason: "execution_in_flight_or_outcome_unknown" });
    release();
    expect(await running).toMatchObject({ ok: true });
    expect(t.w.state.mutations).toBe(1);
  });

  it("raden er `failed`: forhåndssjekken gjelder fortsatt (ingen utførelse uten den), og et mål som finnes utføres som før", async () => {
    const t = setup(variant);
    t.w.state.deleteError = () => new Error("vendor_api_error_422:no");
    expect((await t.gateway.execute(t.request("a", t.key))).ok).toBe(false);
    expect((await ledger(t.key))?.status).toBe("failed");
    t.w.state.deleteError = undefined;
    t.w.targets.delete("a"); // fjernet utenom Jarvis
    const replay = await t.gateway.execute(t.request("a", t.key));
    expect(replay.ok === false && replay.reason).toMatch(DENIAL[variant]);
    expect(t.w.state.mutations).toBe(1);
    expect((await ledger(t.key))?.status).toBe("failed");
    t.w.targets.add("a");
    expect(await t.gateway.execute(t.request("a", t.key))).toMatchObject({ ok: true, deduplicated: false });
    expect(t.w.state.mutations).toBe(2);
  });

  it("ingen rad: et mål som ikke finnes avvises som før, uten rad og uten mutasjon", async () => {
    const t = setup(variant, ["b"]);
    const fresh = await t.gateway.execute(t.request("a", t.key));
    expect(fresh.ok === false && fresh.reason).toMatch(DENIAL[variant]);
    expect(await ledger(t.key)).toBeUndefined();
    expect(t.w.state.mutations).toBe(0);
  });

  it("samme nøkkel med en ANNEN forespørsel (eller et annet verktøy) avvises som før", async () => {
    const t = setup(variant);
    await t.gateway.execute(t.request("a", t.key));
    t.w.targets.delete("b");
    const other = await t.gateway.execute(t.request("b", t.key));
    expect(other.ok === false && other.reason).toMatch(DENIAL[variant]);
    const twin = setup(variant, []);
    const foreignTool = await twin.gateway.execute(twin.request("a", t.key));
    expect(foreignTool.ok === false && foreignTool.reason).toMatch(DENIAL[variant]);
    expect(t.w.state.mutations + twin.w.state.mutations).toBe(1);
  });
});

describe("R3: grensene for fritaket", () => {
  const seed = async (tool: string, key: string, digest: string | null, beforeState: JsonValue): Promise<void> => {
    await adminPool.query(
      "INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, before_state, request_digest, external_id) VALUES ('tenant-sf12d', $1, $2, 'delete', 'succeeded', $3, $4, 'x')",
      [key, tool, JSON.stringify(beforeState), digest]
    );
  };
  const realDigest = async (t: ReturnType<typeof setup>): Promise<string> => {
    await t.gateway.execute(t.request("a", `${t.key}-probe`));
    t.w.targets.add("a");
    return (await ledger(`${t.key}-probe`))!.request_digest!;
  };

  it("en rad uten digest (skrevet før denne rettelsen) gir ikke fritak", async () => {
    const t = setup("thrown", []);
    await seed(t.tool, t.key, null, { name: "a" });
    const replay = await t.gateway.execute(t.request("a", t.key));
    expect(replay.ok === false && replay.reason).toMatch(DENIAL.thrown);
  });

  it("en rad uten øyeblikksbilde av målet (eller et der målsjekken ikke holder) gir ikke fritak", async () => {
    const t = setup("listed");
    const digest = await realDigest(t);
    t.w.targets.delete("a");
    await seed(t.tool, `${t.key}-empty`, digest, null);
    await seed(t.tool, `${t.key}-other`, digest, { items: ["b"] });
    await seed(t.tool, `${t.key}-bad`, digest, { unexpected: true });
    await seed(t.tool, `${t.key}-ok`, digest, { items: ["a"] });
    for (const suffix of ["empty", "other", "bad"]) {
      const replay = await t.gateway.execute(t.request("a", `${t.key}-${suffix}`));
      expect(replay.ok === false && replay.reason).toBe("preflight_target_not_found");
    }
    expect(await t.gateway.execute(t.request("a", `${t.key}-ok`))).toMatchObject({ ok: true, deduplicated: true });
  });

  it("en forlesing som feiler av en annen grunn enn «finnes ikke» (503) avvises som før, selv om ledgeren har den samme forespørselen", async () => {
    const t = setup("thrown");
    expect(await t.gateway.execute(t.request("a", t.key))).toMatchObject({ ok: true });
    t.w.state.preflightError = () => new Error("vendor_api_error_503:unavailable");
    expect(await t.gateway.execute(t.request("a", t.key))).toEqual({ ok: false, reason: "preflight_failed:vendor_api_error_503:unavailable" });
    expect(t.w.state.mutations).toBe(1);
  });

  it("uten målsjekk (bare krav om mål) gir en rad uten øyeblikksbilde av målet fortsatt ikke fritak", async () => {
    const t = setup("thrown");
    const digest = await realDigest(t);
    t.w.targets.delete("a");
    await seed(t.tool, `${t.key}-nostate`, digest, null);
    await seed(t.tool, `${t.key}-state`, digest, { name: "a" });
    const replay = await t.gateway.execute(t.request("a", `${t.key}-nostate`));
    expect(replay.ok === false && replay.reason).toMatch(DENIAL.thrown);
    expect(await t.gateway.execute(t.request("a", `${t.key}-state`))).toMatchObject({ ok: true, deduplicated: true });
  });

  it("en målsjekk uten krav om mål (bare `preflight_target_check`) har samme fritak", async () => {
    const t = setup("listed", ["a"], {}, { preflight_requires_target: false });
    expect(await t.gateway.execute(t.request("a", t.key))).toMatchObject({ ok: true });
    expect(await t.gateway.execute(t.request("a", t.key))).toMatchObject({ ok: true, deduplicated: true });
    expect(t.w.state.mutations).toBe(1);
  });

  it("nødbryteren kjøres FØR ledgeren: et ferdig utfall gis ikke ut mens den er slått inn", async () => {
    const killSwitch = new KillSwitch();
    const w = world(["a"]);
    const { gateway } = newGateway(killSwitch);
    const tool = `sf12d-kill-${(seq += 1)}`;
    gateway.register(deletion(tool, "thrown", w.transport));
    const request = { identity, tool_id: tool, action: "delete", parameters: { name: "a" }, idempotency_key: `k-${tool}` };
    expect(await gateway.execute(request)).toMatchObject({ ok: true });
    killSwitch.activate("test");
    const replay = await gateway.execute(request);
    expect(replay.ok).toBe(false);
    expect(replay.ok === false && replay.reason).toMatch(/kill/);
    expect(w.state.mutations).toBe(1);
  });

  it("uten målkontroll (verken krav om mål eller målsjekk) er oppførselen uendret og ingen digest skrives", async () => {
    const t = setup("thrown", ["a"], {}, { preflight_requires_target: false });
    await t.gateway.execute(t.request("a", t.key));
    expect((await ledger(t.key))?.request_digest).toBeNull();
    const replay = await t.gateway.execute(t.request("a", t.key));
    expect(replay.ok === false && replay.reason).toMatch(DENIAL.thrown);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// De ekte Cloudflare-definisjonene og -transporten
// ---------------------------------------------------------------------------------------------------------------------

const ZONE = "a".repeat(32);
const ACCOUNT = "b".repeat(32);
const RECORD = "c".repeat(32);
const RULE = "d".repeat(32);
const RULESET = "e".repeat(32);
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gone = (): Response => json({ success: false, errors: [{ code: 81044, message: "Record does not exist." }] }, 404);

function cloudflare() {
  const record = { id: RECORD, type: "A", name: "old.example.test", content: "192.0.2.1", proxied: false, ttl: 1 };
  const rule = { id: RULE, action: "block", expression: "(ip.src eq 192.0.2.9)", description: "syntetisk", enabled: true, version: "1" };
  const state = { record: true, rule: true, deletes: 0 };
  const ruleset = () => ({ id: RULESET, name: "custom", phase: "http_request_firewall_custom", version: "3", rules: state.rule ? [rule] : [] });
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const base = `/client/v4/zones/${ZONE}`;
    if (method === "GET" && url.pathname === base) return json({ success: true, result: { id: ZONE, name: "example.test", account: { id: ACCOUNT } } });
    if (url.pathname === `${base}/dns_records/${RECORD}`) {
      if (method === "GET") return state.record ? json({ success: true, result: record }) : gone();
      if (method === "DELETE") { state.deletes += 1; state.record = false; return json({ success: true, result: { id: RECORD } }); }
    }
    if (method === "GET" && url.pathname === `${base}/rulesets/phases/http_request_firewall_custom/entrypoint`) return json({ success: true, result: ruleset() });
    if (method === "DELETE" && url.pathname === `${base}/rulesets/${RULESET}/rules/${RULE}`) { state.deletes += 1; state.rule = false; return json({ success: true, result: ruleset() }); }
    throw new Error(`unhandled ${method} ${url.pathname}`);
  });
  const { gateway, sent } = newGateway();
  const transport = new CloudflareTransport({ accountId: async () => ACCOUNT, sleep: async () => undefined });
  for (const d of cloudControlToolDefinitions({ cloudflare: transport }, { cloudflareMutationZones: new Set([ZONE]) })) if (d.tool_id === "cloudflare") gateway.register(d);
  return { state, gateway, sent };
}

describe("R3 med de ekte Cloudflare-slettingene", () => {
  it.each([
    ["delete_dns_record", { zone_id: ZONE, record_id: RECORD }],
    ["delete_waf_rule", { zone_id: ZONE, phase: "http_request_firewall_custom", rule_id: RULE }]
  ] as const)("%s: replay svares fra ledgeren, én DELETE", async (action, parameters) => {
    const t = cloudflare();
    const request = { identity, tool_id: "cloudflare", action, parameters, idempotency_key: `k-cf-${action}` };
    expect(await t.gateway.execute(request)).toMatchObject({ ok: true, deduplicated: false });
    const replay = await t.gateway.execute(request);
    expect(replay).toMatchObject({ ok: true, deduplicated: true });
    expect(t.state.deletes).toBe(1);
    expect(t.sent).toHaveLength(1);
  });
});
