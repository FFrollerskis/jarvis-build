import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  CloudflareApiError, ControlTargetHttpError, GithubApiError, HomeAssistantCriticalTransport, PolicyDeniedError, ToolGateway, UnsafeOutboundParameterError, UnsafeVendorUrlError,
  type ToolDefinition, type ToolTransport
} from "../src/index.ts";
import { failureHealth } from "../src/failure-health.ts";
import { FakeHomeAssistant } from "./support/fake-home-assistant.ts";

/**
 * WP-SECFIX12 R2: connector-helsen skal degradere for auth (401/403), rate limit (429), nettverk/tidsavbrudd, 5xx og det som ikke lar seg lese. En 4xx-avvisning av selve forespørselen (ikke funnet, ugyldig, konflikt)
 * sier ingenting om tilkoblingen og lar helsen stå. Klassifiseringen bygger på status der feilen bærer den; ellers hele ord. Ekte gateway + policy + embedded Postgres.
 */
const identity: IdentityContext = {
  person_id: "person-owner", tenant_id: "tenant-sf12h", memory_space_id: "personal", session_id: "sess-sf12h", device_id: "dev-pc", channel: "api", auth_strength: "active"
};
const secrets = { name: "t", get: async () => "fake-token-for-test" };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let gateway: ToolGateway;
let nextError: () => unknown = () => new Error("boom");

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
const transport: ToolTransport = {
  invoke: async (action) => {
    if (action === "ok") return { data: { ok: true } };
    throw nextError();
  }
};
const def = (tool_id: string, action: string): ToolDefinition => ({
  tool_id, action, description: "test", input_schema: anySchema, capability_class: "A", scopes: [], reversible: true, rollback_procedure: "ingen",
  idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 6_000, credential_ref: "SF12_TOKEN", output_trust: "internal", transport
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12r2-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf12r2 LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf12r2");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-sf12h','SF12H','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-sf12h');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12r2", password: "pw2" });
  const policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-sf12h"] }
  });
  gateway = new ToolGateway(appPool, policy, secrets);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

let seq = 0;
/** Kjører først et vellykket kall (helsen blir `healthy`), så et kall som feiler med `error`: returnerer helsen etterpå. */
async function healthAfter(error: () => unknown): Promise<{ state: string; detail?: string }> {
  const tool = `sf12h-${(seq += 1)}`;
  gateway.register(def(tool, "ok"));
  gateway.register(def(tool, "fail"));
  await gateway.execute({ identity, tool_id: tool, action: "ok", parameters: {} });
  expect(gateway.health.get(tool)?.state).toBe("healthy");
  nextError = error;
  const result = await gateway.execute({ identity, tool_id: tool, action: "fail", parameters: {} });
  expect(result.ok).toBe(false);
  const health = gateway.health.get(tool)!;
  return { state: health.state, ...(health.detail !== undefined ? { detail: health.detail } : {}) };
}

const net = (code: string): Error => new TypeError("fetch failed", { cause: Object.assign(new Error(`x ${code}`), { code }) });

type Thrown = () => unknown;

describe("R2: hva som degraderer connector-helsen", () => {
  const degrades: Array<[string, string, Thrown]> = [
    ["401", "auth_failed", () => new GithubApiError("github_api_error_401:Bad credentials", 401, false)],
    ["403 uten rate limit-klasse", "auth_failed", () => new GithubApiError("github_api_error_403:Resource not accessible", 403, false, "PERMISSION_403")],
    ["403 primær rate limit", "rate_limited", () => new GithubApiError("github_api_error_403:API rate limit exceeded", 403, false, "PRIMARY_RATE_LIMIT")],
    ["403 sekundær rate limit", "rate_limited", () => new GithubApiError("github_api_error_403:secondary limit", 403, false, "SECONDARY_RATE_LIMIT")],
    ["429", "rate_limited", () => new CloudflareApiError("cloudflare_error_429:rate", 429, false)],
    ["408", "unavailable", () => new Error("vendor_error_408")],
    ["500", "unavailable", () => new ControlTargetHttpError("infisical_error_500:x", 500, false)],
    ["503", "unavailable", () => new Error("github_api_error_503:x")],
    ["503 fra token-endepunktet", "unavailable", () => new Error("google_auth_failed_503:OAUTH_SERVER_ERROR")],
    ["invalid_grant (400) fra token-endepunktet", "auth_failed", () => new Error("google_auth_failed_400:OAUTH_INVALID_GRANT:invalid_grant")],
    ["401 fra innlogging", "auth_failed", () => new Error("infisical_login_failed_401")],
    ["drive 401", "auth_failed", () => new Error("drive_auth_error_401")],
    ["200 uten lesbart svar", "unavailable", () => new CloudflareApiError("cloudflare_invalid_response:non_json", 200, false)],
    ["JSON-parsefeil", "unavailable", () => new SyntaxError("Unexpected token < in JSON at position 0")],
    ["nettverksbrudd (verten inneholder «oauth2»)", "unavailable", () => new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND oauth2.example.test"), { code: "ENOTFOUND" }) })],
    ["tilkobling nullstilt", "unavailable", () => net("ECONNRESET")],
    ["tidsavbrudd", "unavailable", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["utrygg leverandør-URL (feilkonfigurert)", "unavailable", () => new UnsafeVendorUrlError("url_not_plain_http_url")],
    ["kastet streng", "unavailable", () => "github_api_error_404"],
    ["ukjent feil uten status", "unavailable", () => new Error("boom")],
    ["ikke konfigurert", "unavailable", () => new Error("telegram_chat_id_not_configured")],
    ["slack invalid_auth", "auth_failed", () => new Error("slack_error_invalid_auth")],
    ["slack not_authed", "auth_failed", () => new Error("slack_error_not_authed")],
    ["slack ratelimited", "rate_limited", () => new Error("slack_error_ratelimited")],
    ["«author» er ikke «auth»", "unavailable", () => new Error("commit_author_missing")],
    ["«generate» er ikke «rate»", "unavailable", () => new Error("openai_images_generate_failed")],
    // Adapteren oppgir selv hva avslaget tilsvarer (Slack svarer HTTP 200 med en feilkode): `rejectionStatus`.
    ["oppgitt avslag 401", "auth_failed", () => Object.assign(new Error("comms_provider_rejected:slack:token_revoked"), { rejectionStatus: 401 })],
    ["oppgitt avslag 429", "rate_limited", () => Object.assign(new Error("comms_provider_rejected:slack:x"), { rejectionStatus: 429 })],
    ["oppgitt avslag 503", "unavailable", () => Object.assign(new Error("comms_provider_rejected:slack:x"), { rejectionStatus: 503 })],
    ["oppgitt status utenfor 400-599 ses bort fra", "unavailable", () => Object.assign(new Error("comms_provider_rejected:slack:http_200"), { rejectionStatus: 200 })]
  ];
  it.each(degrades)("%s -> %s", async (_label, state, error) => {
    expect((await healthAfter(error)).state).toBe(state);
  });

  const unchanged: Array<[string, Thrown]> = [
    ["404", () => new GithubApiError("github_api_error_404:Not Found", 404, false)],
    ["422", () => new GithubApiError("github_api_error_422:Validation Failed: author is invalid", 422, false)],
    ["400", () => new CloudflareApiError("cloudflare_error_400:bad request", 400, false)],
    ["409", () => new Error("vendor_error_409:conflict")],
    ["drive ikke funnet (melding med id)", () => Object.assign(new Error("drive_not_found_abc123"), { httpStatus: 404 })],
    ["404 der teksten nevner 401 og rate", () => new Error("github_api_error_404:see rate 401 docs")],
    ["ugyldig utgående parameter (avvist før sending)", () => new UnsafeOutboundParameterError("to_invalid_address")],
    // Jarvis' eget policy-avslag er ingen leverandørfeil, også når teksten nevner auth og en 5xx-status.
    ["policy-avslag", () => new PolicyDeniedError("comms_policy_denied:auth_503")],
    ["oppgitt avslag 400 (200 med feilkode)", () => Object.assign(new Error("comms_provider_rejected:slack:channel_not_found"), { rejectionStatus: 400 })]
  ];
  it.each(unchanged)("4xx-avvisning (%s) lar helsen stå uendret (`healthy`)", async (_label, error) => {
    expect((await healthAfter(error)).state).toBe("healthy");
  });
});

/** Home Assistant: et avslag av tjenestekallet bærer HTTP-statusen (ekte transport mot en lokal fake). */
describe("R2: avslag fra Home Assistant", () => {
  const ha = new FakeHomeAssistant();
  beforeAll(async () => { await ha.start(); });
  afterAll(async () => { await ha.stop(); });

  it.each([
    [400, null],
    [404, null],
    [401, "auth_failed"],
    [429, "rate_limited"]
  ] as const)("tjenestekall avvist med %i -> helsevirkning %s", async (status, effect) => {
    ha.reset();
    ha.set("script.leaving", { state: "off", attributes: { last_triggered: null } });
    ha.nextServiceStatus = status;
    const transport = new HomeAssistantCriticalTransport({ baseUrl: async () => ha.baseUrl, settleMs: 100, pollMs: 50, now: () => 0, sleep: async () => undefined });
    const err = await transport.invoke("critical_script", { entity: "script.leaving", expected_last_triggered: null }, ha.token).then(() => null, (e: Error) => e);
    expect(err?.message).toBe(`home_assistant_rejected_${status}`);
    expect(failureHealth(err, err!.message)).toBe(effect);
    expect(ha.serviceCalls()).toHaveLength(1);
  });
});
