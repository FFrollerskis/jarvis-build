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
import { AccessTokenCache, InfisicalTransport, ToolGateway, authenticationStep, explainToolFailure, guardedFetch, isUnconfirmedOutcomeReason, type RefreshedToken, type ToolDefinition, type ToolTransport } from "../src/index.ts";

/**
 * WP-SECFIX32: det som skjer FØR leverandørkallet (token, innlogging) kan aldri ha utført noe: et brudd eller et tidsavbrudd der er ikke et ukjent utfall og sperrer ikke, og kallet til leverandøren sendes aldri etterpå.
 * Feilene settes inn i en etterlikning av det globale `fetch`, så ingen test venter på ekte nettverk.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
const TENANT = "tenant-s32a";
const OWNER = "person-owner-s32a";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-s32a", device_id: "dev-s32a", channel: "api", auth_strength: "active" };
const secrets = { name: "t", get: async () => "cred" };
const passthrough = z.object({}).passthrough() as unknown as z.ZodType<Record<string, JsonValue>>;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-s32a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s32a LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_s32a");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','S32A','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_s32a", password: "pw2" });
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
  vi.unstubAllGlobals();
});

interface Row { idempotency_key: string; status: string; postcondition_reason: string | null }
const rows = async (tool: string): Promise<Row[]> => (await admin.query("SELECT idempotency_key, status, postcondition_reason FROM tool_executions WHERE tenant_id = $1 AND tool_id = $2 ORDER BY executed_at, idempotency_key", [TENANT, tool])).rows as Row[];
const audits = async (type: string, tool: string): Promise<Array<{ decision: string; reason: string | null; payload: Record<string, unknown> }>> =>
  (await admin.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND tool_id = $3 ORDER BY audit_id", [TENANT, type, tool])).rows as never;

const EXCHANGE = "https://auth.example.com/oauth2/token";
const API = "https://api.example.com/v1/things";
type ExchangeMode = "ok" | "reset" | "timeout" | "503" | "hang" | "hang-reset";
const reset = (): Error => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
interface World { exchange: ExchangeMode; api: "ok" | "hang"; posts: number; release: () => void }

/** Etterlikning av leverandøren: `EXCHANGE` er token-endepunktet, `API` selve handlingen. `hang` på token-endepunktet slippes av `release()`. */
function vendorWorld(): World {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const world: World = { exchange: "ok", api: "ok", posts: 0, release };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === EXCHANGE) {
      if (world.exchange === "reset") throw reset();
      if (world.exchange === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (world.exchange === "503") return new Response("{}", { status: 503 });
      if (world.exchange === "hang" || world.exchange === "hang-reset") {
        const fail = world.exchange === "hang-reset";
        await gate;
        if (fail) throw reset();
      }
      return new Response(JSON.stringify({ access_token: "test-access", expires_in: 3600 }), { status: 200 });
    }
    world.posts += 1;
    if (world.api === "hang") await new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error)));
    return new Response(JSON.stringify({ id: `ext-${world.posts}` }), { status: 200 });
  });
  return world;
}

const tokenCache = (): AccessTokenCache => new AccessTokenCache({
  exchange: async (): Promise<RefreshedToken> => {
    const response = await guardedFetch(EXCHANGE, { method: "POST" });
    if (!response.ok) throw new Error(`test_auth_failed_${response.status}`);
    return (await response.json()) as RefreshedToken;
  }
});

const send = async (token: string): Promise<{ external_id: string }> => {
  const response = await guardedFetch(API, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  return { external_id: ((await response.json()) as { id: string }).id };
};

const vendor = (cache: AccessTokenCache): ToolTransport => ({ invoke: async () => send(await cache.get("refresh-1")) });

function def(tool: string, capabilityClass: "B" | "C" | "D", transport: ToolTransport, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    tool_id: tool, action: "mutate", description: "test", input_schema: passthrough, capability_class: capabilityClass, scopes: [], reversible: true, rollback_procedure: "sjekk hos leverandøren", idempotent_external: false,
    timeout_ms: 300, rate_limit_per_minute: 100_000, credential_ref: "S32_TOKEN", output_trust: "internal", transport,
    ...(capabilityClass === "D" ? { preflight_action: "preflight", preflight_requires_target: true, postcondition_predicate: () => true } : {}),
    ...extra
  } as ToolDefinition;
}
function gateway(defs: ToolDefinition[]): ToolGateway {
  const g = new ToolGateway(app, policy, secrets);
  for (const d of defs) g.register(d);
  return g;
}
/** Klasse D leser målet før kallet: den lesingen går ikke mot token-endepunktet. */
const withPreflight = (transport: ToolTransport): ToolTransport => ({ invoke: async (action, ...rest) => (action === "preflight" ? { data: { ok: true } } : transport.invoke(action, ...rest)) });
const run = (g: ToolGateway, tool: string, key?: string) => g.execute({ identity, tool_id: tool, action: "mutate", parameters: { n: 1 }, ...(key !== undefined ? { idempotency_key: key } : {}) });
const reasonOf = (result: { ok: boolean; reason?: string }): string => result.reason ?? "";
const UNVERIFIED = "postcondition_unverified:tool_timeout_outcome_unknown";

describe.each(["B", "C", "D"] as const)("klasse %s: feil i token-hentingen er aldri et ukjent utfall", (cls) => {
  it.each(["reset", "timeout", "503"] as const)("%s: feilet (ikke ukjent), ingenting er sendt, og samme skriving kan kjøres igjen", async (mode) => {
    const world = vendorWorld();
    world.exchange = mode;
    const tool = `s32a-${cls}-${mode}`;
    const g = gateway([def(tool, cls, withPreflight(vendor(tokenCache())))]);
    const first = await run(g, tool);
    expect(first.ok).toBe(false);
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(false);
    expect(reasonOf(first)).toMatch(/^tool_failed:/);
    expect(reasonOf(first)).not.toContain("outcome_unknown");
    expect((await rows(tool))[0]).toMatchObject({ status: "failed" });
    expect((await audits("tool.failed", tool)).at(-1)).toMatchObject({ decision: "DENY", payload: { outcome_unknown: false } });
    expect(world.posts).toBe(0);
    world.exchange = "ok";
    expect(await run(g, tool)).toMatchObject({ ok: true });
    expect(world.posts).toBe(1);
  });

  it("tidsfristen går ut mens token hentes: ikke ukjent, ingenting sendes - heller ikke når token kommer senere", async () => {
    const world = vendorWorld();
    world.exchange = "hang";
    const tool = `s32a-${cls}-hang`;
    const g = gateway([def(tool, cls, withPreflight(vendor(tokenCache())))]);
    const first = await run(g, tool);
    expect(first).toEqual({ ok: false, reason: "tool_failed:login_timeout" });
    expect(isUnconfirmedOutcomeReason(reasonOf(first))).toBe(false);
    expect((await rows(tool))[0]).toMatchObject({ status: "failed" });
    world.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.posts).toBe(0);
    world.exchange = "ok";
    expect(await run(g, tool)).toMatchObject({ ok: true });
    expect(world.posts).toBe(1);
  });
});

it("et innloggingssteg som ikke lytter på avbruddet returnerer aldri etter fristen, så ingen senere forespørsel sendes (heller ikke med eget signal)", async () => {
  const world = vendorWorld();
  let finished: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => { finished = resolve; });
  const tool = "s32a-deaf-auth";
  const g = gateway([def(tool, "C", {
    invoke: async () => {
      await authenticationStep(() => slow);
      const response = await guardedFetch(API, { method: "POST", signal: new AbortController().signal });
      return { external_id: ((await response.json()) as { id: string }).id };
    }
  })]);
  expect(await run(g, tool)).toEqual({ ok: false, reason: "tool_failed:login_timeout" });
  finished();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(world.posts).toBe(0);
});

it("to samtidige kall venter på samme token-henting: begge stopper uten å være ukjente", async () => {
  const world = vendorWorld();
  world.exchange = "hang";
  const tool = "s32a-shared";
  const g = gateway([def(tool, "C", vendor(tokenCache()))]);
  const both = await Promise.all([run(g, tool, "shared-1"), run(g, tool, "shared-2")]);
  expect(both.map((r) => reasonOf(r))).toEqual(["tool_failed:login_timeout", "tool_failed:login_timeout"]);
  world.release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(world.posts).toBe(0);
});

it.each(["den som ikke har sendt venter først", "avsenderen venter først"] as const)("to kall deler en token-henting som brytes (%s): den som har sendt er ukjent og sperres, den andre ikke", async (order) => {
  const world = vendorWorld();
  const cache = tokenCache();
  let proceed: () => void = () => undefined;
  const allowed = new Promise<void>((resolve) => { proceed = resolve; });
  let sent: () => void = () => undefined;
  const posted = new Promise<void>((resolve) => { sent = resolve; });
  const slow = { timeout_ms: 5_000 };
  const g = gateway([
    def("s32a-share-sent", "C", {
      invoke: async () => {
        const first = await send(await cache.get("refresh-1"));
        sent();
        await allowed;
        await cache.get("refresh-2");
        return first;
      }
    }, slow),
    def("s32a-share-nosend", "C", { invoke: async () => send(await cache.get("refresh-2")) }, slow)
  ]);
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
  const sender = run(g, "s32a-share-sent", "share-1");
  await posted;
  world.exchange = "hang-reset";
  let other: ReturnType<typeof run>;
  if (order === "den som ikke har sendt venter først") {
    other = run(g, "s32a-share-nosend", "share-2");
    await settle();
    proceed();
  } else {
    proceed();
    await settle();
    other = run(g, "s32a-share-nosend", "share-2");
  }
  await settle();
  world.release();
  const [withSend, withoutSend] = await Promise.all([sender, other]);
  expect(withSend).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:transport_reset" });
  expect((await rows("s32a-share-sent"))[0]).toMatchObject({ status: "unverified" });
  expect(reasonOf(withoutSend)).toMatch(/^tool_failed:/);
  expect(isUnconfirmedOutcomeReason(reasonOf(withoutSend))).toBe(false);
  expect((await rows("s32a-share-nosend"))[0]).toMatchObject({ status: "failed" });
  expect(world.posts).toBe(1);
});

describe("etter at noe er sendt er utfallet fortsatt ukjent", () => {
  it("skrivingen er sendt og svaret uteblir: ukjent, og en lik skriving sperres", async () => {
    const world = vendorWorld();
    world.api = "hang";
    const tool = "s32a-sent";
    const g = gateway([def(tool, "C", vendor(tokenCache()))]);
    expect(await run(g, tool)).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    expect((await rows(tool))[0]).toMatchObject({ status: "unverified", postcondition_reason: UNVERIFIED });
    expect(await run(g, tool)).toEqual({ ok: false, reason: UNVERIFIED });
    expect(world.posts).toBe(1);
  });

  it("en ny token-henting ETTER at skrivingen er sendt henger: fortsatt ukjent", async () => {
    const world = vendorWorld();
    const cache = tokenCache();
    const tool = "s32a-second-auth";
    const g = gateway([def(tool, "C", {
      invoke: async () => {
        const first = await send(await cache.get("refresh-1"));
        world.exchange = "hang";
        await cache.get("refresh-2");
        return first;
      }
    })]);
    expect(await run(g, tool)).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    expect((await rows(tool))[0]).toMatchObject({ status: "unverified" });
    expect(world.posts).toBe(1);
    world.release();
  });

  it("en token-henting ETTER at skrivingen er sendt brytes: utfallet er ukjent, ikke «feilet»", async () => {
    const world = vendorWorld();
    const cache = tokenCache();
    const tool = "s32a-second-auth-reset";
    const g = gateway([def(tool, "C", {
      invoke: async () => {
        const first = await send(await cache.get("refresh-1"));
        world.exchange = "reset";
        await cache.get("refresh-2");
        return first;
      }
    })]);
    expect(await run(g, tool)).toEqual({ ok: false, reason: "tool_failed:outcome_unknown:transport_reset" });
    expect((await rows(tool))[0]).toMatchObject({ status: "unverified" });
  });

  it("et nøstet kall som bare spiller av et uavklart utfall, og så en hengende token-henting: det ytre er ukjent", async () => {
    const world = vendorWorld();
    const cache = tokenCache();
    const g: ToolGateway = gateway([
      def("s32a-replayed", "C", { invoke: async () => { await new Promise(() => undefined); return {}; } }),
      def("s32a-wrapper", "C", {
        invoke: async () => {
          await g.execute({ identity, tool_id: "s32a-replayed", action: "mutate", parameters: { n: 1 }, idempotency_key: "replayed-1" });
          world.exchange = "hang";
          return send(await cache.get("refresh-1"));
        }
      })
    ]);
    await run(g, "s32a-replayed", "replayed-1");
    expect(await run(g, "s32a-wrapper")).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    expect((await rows("s32a-wrapper"))[0]).toMatchObject({ status: "unverified" });
    world.release();
  });

  it("en nøstet skriving er gjort før token-hentingen henger: det ytre utfallet er fortsatt ukjent", async () => {
    const world = vendorWorld();
    let inner = 0;
    const cache = tokenCache();
    const g: ToolGateway = gateway([
      def("s32a-inner", "B", { invoke: async () => { inner += 1; return { external_id: "inner" }; } }),
      def("s32a-outer", "C", {
        invoke: async () => {
          await g.execute({ identity, tool_id: "s32a-inner", action: "mutate", parameters: { n: 1 }, idempotency_key: "inner-1" });
          world.exchange = "hang";
          return send(await cache.get("refresh-1"));
        }
      })
    ]);
    expect(await run(g, "s32a-outer")).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    expect(inner).toBe(1);
    expect((await rows("s32a-outer"))[0]).toMatchObject({ status: "unverified" });
    world.release();
  });

  it("med JARVIS_TOOL_CALL_ABORT=off fortsetter kallet etter fristen, så utfallet er ukjent", async () => {
    vi.stubEnv("JARVIS_TOOL_CALL_ABORT", "off");
    const world = vendorWorld();
    world.exchange = "hang";
    const tool = "s32a-off";
    const g = gateway([def(tool, "C", vendor(tokenCache()))]);
    expect(await run(g, tool)).toEqual({ ok: false, reason: "tool_failed:tool_timeout" });
    expect((await rows(tool))[0]).toMatchObject({ status: "unverified" });
    world.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.posts).toBe(1);
  });
});

it("Infisical-rotasjonen: innloggingen henger, ingenting er sendt, ikke ukjent", async () => {
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.includes("/universal-auth/login")) await new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error)));
    posts.push(url);
    return new Response("{}", { status: 200 });
  });
  const inf = new InfisicalTransport({ baseUrl: async () => "https://vault.example.com", clientId: async () => "client-x", projectId: async () => "proj-1", environment: async () => "dev" });
  const tool = "s32a-infisical";
  const g = gateway([def(tool, "C", { invoke: async (_action, parameters, credential) => inf.invoke("rotate_secrets", parameters, credential) })]);
  const result = await g.execute({ identity, tool_id: tool, action: "mutate", parameters: { rotation_id: "11111111-2222-4333-8444-555555555555" } });
  expect(result).toEqual({ ok: false, reason: "tool_failed:login_timeout" });
  expect(posts).toEqual([]);
});

it("forklaringen til modellen: ingenting ble sendt, og det kan prøves igjen senere", () => {
  const explained = explainToolFailure("tool_failed:login_timeout", { tool_id: "google_calendar", action: "create_event" });
  expect(explained.message).toContain("ingenting ble sendt");
  expect(explained.retry).toBe("later");
  expect(explained.outcome).toBeUndefined();
});
