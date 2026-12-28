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
  CloudflareTransport, ControlTargetHttpError, GithubApiError, GithubTransport, InfisicalTransport, ToolGateway, cloudControlToolDefinitions, mutationServerErrorStatus,
  type ClassDNotification, type ClassDNotifier, type ToolDefinition, type ToolTransport
} from "../src/index.ts";

/**
 * WP-SECFIX12 R1: HTTP 5xx på en IKKE-IDEMPOTENT klasse C/D-mutasjon sier ikke om leverandøren utførte den. Raden var `failed`, så samme nøkkel sendte mutasjonen en gang til. Nå: `outcome_unknown:http_<status>`,
 * ledger `unverified`, blokkert replay og klasse D-varsel `unknown`. Feil fra FORLESINGER (før mutasjonen er sendt), 4xx og klasse A er uendret. WP-SECFIX32: klasse B uten idempotens følger C/D, og idempotente definisjoner melder ukjent utfall (raden er `failed`).
 * Ekte gateway + policy + embedded Postgres.
 */
const identity: IdentityContext = {
  person_id: "person-owner", tenant_id: "tenant-sf12", memory_space_id: "personal", session_id: "sess-sf12", device_id: "dev-pc", channel: "api", auth_strength: "active"
};
/** Enhetssignert økt: Cloudflare-skrivehandlingene har `step_up_required`. */
const signed: IdentityContext = { ...identity, auth_strength: "signed" };
const secrets = { name: "t", get: async () => "fake-token-for-test" };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let policy: PolicyGateway;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12r1-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf12r1 LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf12r1");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-sf12','SF12','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-sf12');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12r1", password: "pw2" });
  policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-sf12"] }
  });
}, 240_000);

afterEach(() => { vi.unstubAllGlobals(); });

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

function def(overrides: Partial<ToolDefinition> & { tool_id: string }, transport: ToolTransport): ToolDefinition {
  return {
    action: "send", description: "test", input_schema: anySchema, capability_class: "C", scopes: [], reversible: false, rollback_procedure: "manuell",
    idempotent_external: false, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "SF12_TOKEN", output_trust: "internal", transport, ...overrides
  };
}

function collectingNotifier(): { notifier: ClassDNotifier; sent: ClassDNotification[] } {
  const sent: ClassDNotification[] = [];
  return { sent, notifier: { ready: () => true, notify: async (n) => { sent.push(n); } } };
}

/** Transport som «sender» (teller) og så feiler med den oppgitte feilen - som en POST der leverandøren svarte med en feil. */
function failing(makeError: () => unknown): { transport: ToolTransport; sends: () => number } {
  let sends = 0;
  return { transport: { invoke: async () => { sends += 1; throw makeError(); } }, sends: () => sends };
}

async function ledger(key: string): Promise<{ status: string; postcondition_reason: string | null } | undefined> {
  return (await adminPool.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as { status: string; postcondition_reason: string | null } | undefined;
}

async function failureAudit(toolId: string): Promise<{ reason: string | null; payload: Record<string, unknown> } | undefined> {
  return (await adminPool.query("SELECT reason, payload FROM audit_events WHERE type = 'tool.failed' AND tool_id = $1 ORDER BY audit_id DESC LIMIT 1", [toolId])).rows[0] as { reason: string | null; payload: Record<string, unknown> } | undefined;
}

let seq = 0;
async function runTwice(opts: { error: () => unknown; cls?: "B" | "C" | "D"; idem?: boolean; notifier?: ClassDNotifier }) {
  const f = failing(opts.error);
  const toolId = `sf12-${(seq += 1)}`;
  const key = `k-${toolId}`;
  const cls = opts.cls ?? "C";
  const g = new ToolGateway(appPool, policy, secrets, undefined, undefined, opts.notifier ? { classDPipeline: { enforce: true, notifier: opts.notifier } } : undefined);
  g.register(def({ tool_id: toolId, capability_class: cls, idempotent_external: opts.idem ?? false, ...(cls === "D" ? { class_d_profile: "outbound_message" as const } : {}) }, f.transport));
  const request = { identity, tool_id: toolId, action: "send", parameters: {}, idempotency_key: key };
  const first = await g.execute(request);
  const row = await ledger(key);
  const audit = await failureAudit(toolId);
  const health = g.health.get(toolId);
  const replay = await g.execute(request);
  return { first, replay, sends: f.sends(), row, rowAfter: await ledger(key), audit, health, toolId, key };
}

const vendor503 = (): Error => new Error("github_api_error_503:Service Unavailable");

describe("R1 gateway-flyt: 5xx på en ikke-idempotent klasse C/D-mutasjon er UKJENT utfall", () => {
  it.each([
    ["ren Error (kode i meldingen)", vendor503, 503],
    ["GithubApiError (strukturert status)", () => new GithubApiError("github_api_error_500:Server Error", 500, false), 500],
    ["ControlTargetHttpError (strukturert status)", () => new ControlTargetHttpError("infisical_error_502:bad gateway", 502, false), 502],
    ["kode uten kolon", () => new Error("cloudflare_error_504"), 504],
    ["vert etter koden (MCP)", () => new Error("mcp_zapier_http_error_599:mcp.example.test"), 599]
  ] as const)("%s: unverified, outcome_unknown:http_<status>, ett sendeforsøk, replay blokkert", async (_label, error, status) => {
    const r = await runTwice({ error });
    expect(r.first).toEqual({ ok: false, reason: `tool_failed:outcome_unknown:http_${status}` });
    expect(r.row).toEqual({ status: "unverified", postcondition_reason: "postcondition_unverified:tool_timeout_outcome_unknown" });
    expect(r.audit?.reason).toBe(`outcome_unknown:http_${status}`);
    expect(r.audit?.payload["outcome_unknown"]).toBe(true);
    expect(r.health?.state).toBe("unavailable");
    expect(r.replay).toEqual({ ok: false, reason: "postcondition_unverified:tool_timeout_outcome_unknown" });
    expect(r.sends).toBe(1);
    expect(r.rowAfter).toEqual(r.row);
  });

  it("klasse D: eier-varselet får utfallet `unknown`, én gang, med nøkkelen", async () => {
    const n = collectingNotifier();
    const r = await runTwice({ error: vendor503, cls: "D", notifier: n.notifier });
    expect(r.first.ok).toBe(false);
    expect(r.row?.status).toBe("unverified");
    expect(n.sent.map((s) => [s.outcome, s.idempotency_key])).toEqual([["unknown", r.key]]);
    expect(r.sends).toBe(1);
  });

  it("idempotent definisjon (WP-SECFIX32): svaret sier ukjent utfall, men raden er `failed` og samme nøkkel kan kjøres igjen", async () => {
    const r = await runTwice({ idem: true, error: vendor503 });
    expect(r.first.ok === false && r.first.reason).toBe("tool_failed:outcome_unknown:http_503");
    expect(r.row?.status).toBe("failed");
    expect(r.sends).toBe(2);
  });

  it("klasse B uten idempotens (WP-SECFIX32): ukjent utfall, raden er `unverified` og samme nøkkel sendes ikke på nytt", async () => {
    const r = await runTwice({ cls: "B", error: vendor503 });
    expect(r.first.ok === false && r.first.reason).toBe("tool_failed:outcome_unknown:http_503");
    expect(r.row?.status).toBe("unverified");
    expect(r.sends).toBe(1);
  });

  it.each([
    ["422", {}, () => new Error("github_api_error_422:Validation Failed")],
    ["429", {}, () => new Error("github_api_error_429:rate limit")],
    ["404", {}, () => new GithubApiError("github_api_error_404:Not Found", 404, false)],
    ["innlogging feilet før sending (google)", {}, () => new Error("google_auth_failed_503:OAUTH_SERVER_ERROR")],
    ["innlogging feilet før sending (infisical)", {}, () => new Error("infisical_login_failed_503")],
    ["token-henting feilet (strukturert status)", {}, () => Object.assign(new Error("vipps_access_token_failed_503:x"), { httpStatus: 503 })]
  ] as const)("uendret (%s): failed, samme nøkkel kan prøves på nytt", async (_label, opts, error) => {
    const r = await runTwice({ ...opts, error });
    expect(r.first.ok).toBe(false);
    expect(r.first.ok === false && r.first.reason.startsWith("tool_failed:")).toBe(true);
    expect(r.first.ok === false && r.first.reason.includes("outcome_unknown")).toBe(false);
    expect(r.row?.status).toBe("failed");
    expect(r.sends).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Forlesinger: en 5xx FØR mutasjonen er sendt er ikke et ukjent utfall
// ---------------------------------------------------------------------------------------------------------------------

const ZONE = "a".repeat(32);
const ACCOUNT = "b".repeat(32);
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const unavailable = (): Response => json({ success: false, errors: [{ code: 10000, message: "unavailable" }] }, 503);

/** Falsk Cloudflare: listingen av DNS-postene feiler fra og med kall nr. `failListFrom`, POST feiler hvis `failPost`. En akseptert POST vises i neste listing (etterbetingelsen leses der). */
function cloudflareWorld(opts: { failListFrom?: number | undefined; failPost?: boolean }) {
  let lists = 0;
  let posts = 0;
  const records: unknown[] = [];
  const fetchStub = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname === `/client/v4/zones/${ZONE}`) return json({ success: true, result: { id: ZONE, name: "example.test", account: { id: ACCOUNT } } });
    if (method === "GET" && url.pathname === `/client/v4/zones/${ZONE}/dns_records`) {
      lists += 1;
      if (opts.failListFrom !== undefined && lists >= opts.failListFrom) return unavailable();
      return json({ success: true, result: records, result_info: { page: 1, total_pages: 1 } });
    }
    if (method === "POST" && url.pathname === `/client/v4/zones/${ZONE}/dns_records`) {
      posts += 1;
      if (opts.failPost) return unavailable();
      records.push({ id: "c".repeat(32), type: "A", name: "new.example.test", content: "192.0.2.7", proxied: false, ttl: 1 });
      return json({ success: true, result: records[records.length - 1] });
    }
    throw new Error(`unhandled ${method} ${url.pathname}`);
  };
  vi.stubGlobal("fetch", fetchStub);
  return { opts, posts: () => posts };
}

function cloudflareGateway(action = "create_dns_record"): { gateway: ToolGateway; sent: ClassDNotification[] } {
  const n = collectingNotifier();
  const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier: n.notifier } });
  const transport = new CloudflareTransport({ accountId: async () => ACCOUNT, sleep: async () => undefined });
  for (const d of cloudControlToolDefinitions({ cloudflare: transport }, { cloudflareMutationZones: new Set([ZONE]) })) {
    if (d.tool_id === "cloudflare" && d.action === action) gateway.register(d);
  }
  return { gateway, sent: n.sent };
}

/** Falsk Cloudflare for en WAF-regel: lesingen av entrypoint-rulesettet feiler fra og med kall nr. `failFrom` (kall 1 er gatewayens preflight, kall 2 transportens egen forlesing). */
function wafWorld(failFrom: number) {
  let reads = 0;
  let posts = 0;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname === `/client/v4/zones/${ZONE}`) return json({ success: true, result: { id: ZONE, name: "example.test", account: { id: ACCOUNT } } });
    if (method === "GET" && url.pathname === `/client/v4/zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`) {
      reads += 1;
      return reads >= failFrom ? unavailable() : json({ success: true, result: { id: "d".repeat(32), name: "default", phase: "http_request_firewall_custom", rules: [] } });
    }
    if (method === "POST") posts += 1;
    throw new Error(`unhandled ${method} ${url.pathname}`);
  });
  return { posts: () => posts };
}

const dnsRequest = (key: string) => ({ identity: signed, tool_id: "cloudflare", action: "create_dns_record", parameters: { zone_id: ZONE, type: "A", name: "new.example.test", content: "192.0.2.7" }, idempotency_key: key });

describe("R1 med ekte CloudflareTransport: 5xx i forlesingen er `failed` (ingenting sendt), 5xx på POST er ukjent", () => {
  it("forlesingen i createDnsRecord svarer 503: ingen POST, `failed`, samme nøkkel virker når leverandøren er oppe igjen", async () => {
    // Liste-kall 1 er gatewayens preflight (find_dns_records); fra kall 2 (transportens egen forlesing) svarer leverandøren 503.
    const world = cloudflareWorld({ failListFrom: 2 });
    const { gateway } = cloudflareGateway();
    const first = await gateway.execute(dnsRequest("k-sf12-preread"));
    expect(first.ok).toBe(false);
    expect(first.ok === false && first.reason.startsWith("tool_failed:cloudflare_error_503")).toBe(true);
    expect(world.posts()).toBe(0);
    expect((await ledger("k-sf12-preread"))?.status).toBe("failed");
    world.opts.failListFrom = undefined;
    const again = await gateway.execute(dnsRequest("k-sf12-preread"));
    expect(again).toMatchObject({ ok: true, external_id: "c".repeat(32) });
    expect(world.posts()).toBe(1);
  });

  it("forlesingen av rulesettet i createWafRule svarer 503: ingen POST, `failed` (ikke ukjent)", async () => {
    const world = wafWorld(2);
    const { gateway } = cloudflareGateway("create_waf_rule");
    const result = await gateway.execute({
      identity: signed, tool_id: "cloudflare", action: "create_waf_rule",
      parameters: { zone_id: ZONE, phase: "http_request_firewall_custom", action: "block", expression: "(ip.src eq 192.0.2.7)" }, idempotency_key: "k-sf12-waf-preread"
    });
    expect(result.ok === false && result.reason.startsWith("tool_failed:cloudflare_error_503")).toBe(true);
    expect(world.posts()).toBe(0);
    expect((await ledger("k-sf12-waf-preread"))?.status).toBe("failed");
  });

  it("POST svarer 503: unverified, outcome_unknown:http_503, varsel `unknown`, ingen ny POST med samme nøkkel", async () => {
    const world = cloudflareWorld({ failPost: true });
    const { gateway, sent } = cloudflareGateway();
    const first = await gateway.execute(dnsRequest("k-sf12-post"));
    expect(first.ok === false && first.reason).toBe("tool_failed:outcome_unknown:http_503");
    expect((await ledger("k-sf12-post"))?.status).toBe("unverified");
    expect(sent.map((s) => s.outcome)).toEqual(["unknown"]);
    const replay = await gateway.execute(dnsRequest("k-sf12-post"));
    expect(replay.ok).toBe(false);
    expect(world.posts()).toBe(1);
  });
});

describe("R1: hvilke transportfeil som regnes som 5xx på selve mutasjonen", () => {
  const thrown = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
    } catch (err) {
      return err;
    }
    throw new Error("kallet skulle ha feilet");
  };

  it.each([
    ["503 i kodedelen", new Error("github_api_error_503:x"), 503],
    ["500 uten tekst", new Error("gce_api_error_500"), 500],
    ["strukturert status", new ControlTargetHttpError("x", 503, false), 503],
    ["status i cause-kjeden", new Error("wrapped", { cause: new GithubApiError("github_api_error_502:x", 502, false) }), 502],
    ["strukturert 404 vinner over teksten", Object.assign(new Error("drive_not_found_a_error_503"), { httpStatus: 404 }), null],
    ["4xx", new Error("github_api_error_499:x"), null],
    ["600 er ikke 5xx", new Error("github_api_error_600:x"), null],
    ["3 siffer bare i koden før kolon", new Error("comms:_error_503"), null],
    ["innlogging", new Error("google_auth_failed_503:x"), null],
    ["token", Object.assign(new Error("fiken_token_failed_503:x"), { httpStatus: 503 }), null],
    ["ingen status", new Error("connection refused"), null],
    ["kastet streng", "github_api_error_503", null]
  ] as const)("%s", (_label, error, expected) => {
    expect(mutationServerErrorStatus(error)).toBe(expected);
  });

  it("infisical rotate_secrets: 503 i forlesingen regnes ikke (ingen POST), 503 på POST regnes", async () => {
    const calls: string[] = [];
    let failGet = true;
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === "/api/v1/auth/universal-auth/login") return json({ accessToken: "fake-access-token", expiresIn: 3600 });
      if (method === "GET") return failGet ? json({ message: "unavailable" }, 503) : json({ secretRotations: [{ id: "11111111-1111-1111-1111-111111111111", type: "postgres-credentials", name: "r" }] });
      return json({ message: "unavailable" }, 503);
    });
    const transport = new InfisicalTransport({
      baseUrl: async () => "https://vault.example.test", clientId: async () => "client-id", projectId: async () => "project-1", environment: async () => "dev", sleep: async () => undefined
    });
    const params = { rotation_id: "11111111-1111-1111-1111-111111111111" };
    const preRead = await thrown(() => transport.invoke("rotate_secrets", params, "fake-client-secret"));
    expect(mutationServerErrorStatus(preRead)).toBeNull();
    expect(calls.filter((c) => c.startsWith("POST /api/v2/"))).toEqual([]);
    failGet = false;
    const post = await thrown(() => transport.invoke("rotate_secrets", params, "fake-client-secret"));
    expect(mutationServerErrorStatus(post)).toBe(503);
    expect(calls.filter((c) => c.startsWith("POST /api/v2/"))).toHaveLength(1);
  });

  it("github merge_pr: etter 405 er PUT-en avvist, så en 5xx i ny lesing regnes ikke; 5xx på selve PUT-en regnes", async () => {
    let putStatus = 405;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit): Promise<Response> => {
      if ((init?.method ?? "GET") === "PUT") return json({ message: "Pull Request is not mergeable" }, putStatus);
      return json({ message: "Server Error" }, 503);
    });
    const transport = new GithubTransport();
    const params = { repo: "example-org/example-repo", pr_number: "1" };
    const recheck = await thrown(() => transport.invoke("merge_pr", params, "fake-token-for-test"));
    expect(recheck).toBeInstanceOf(GithubApiError);
    expect(mutationServerErrorStatus(recheck)).toBeNull();
    putStatus = 503;
    const put = await thrown(() => transport.invoke("merge_pr", params, "fake-token-for-test"));
    expect(mutationServerErrorStatus(put)).toBe(503);
  });
});
