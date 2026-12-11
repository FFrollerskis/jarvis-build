import { describe, expect, it } from "vitest";
import { ConnectionInvalidator, type ConnectionInvalidationTarget } from "@jarvis/core";
import { InfisicalMachineIdentityProvider, StaticIdentityCredentialSource } from "@jarvis/tool-gateway";
import { CONNECTOR_HEALTH_CACHE_SINK, GITHUB_TOKEN_CACHE_SINK, IDENTITY_CACHE_SINK, OAUTH_TOKEN_CACHE_SINK, connectorHealthCacheSink, githubTokenCacheSink, identityCacheSink, oauthTokenCacheSink, sinksForCaches } from "../src/connections-sinks.ts";

/**
 * WP-MC6a (K5 pkt. 3): cache-sinkene api og worker kobler til invalideringen. Hver sink er et tynt, idempotent adapter mot en cache som finnes i prosessen, og ser aldri en verdi. Her mot fakes og den ekte identitetsleverandøren (uten nettverk: ingen bufrede tokens å fjerne,
 * men anropet og scopet er riktig); selve fjerningen av bufrede tokens og løpet mot et pågående innloggingsforsøk er bevist i tool-gateway (`wpmc6a-identity-invalidation`).
 */
const target = (over: Partial<ConnectionInvalidationTarget> = {}): ConnectionInvalidationTarget => ({
  tenant_id: "tenant-a", connection_id: "conn_" + "a".repeat(26), environment: "prod", connector_id: "slack", mode: "organization_owned", to_status: "revoked", reason: "leak", tool_ids: ["slack"], secret_ref_id: null, ...over
});

describe("A0: sinknavnene er en lukket, pinnet liste (de står i revisjon og logg)", () => {
  it("navnene er nøyaktig disse, og de brukes av hver sin sink", () => {
    expect([IDENTITY_CACHE_SINK, OAUTH_TOKEN_CACHE_SINK, CONNECTOR_HEALTH_CACHE_SINK, GITHUB_TOKEN_CACHE_SINK]).toEqual(["identity_cache", "oauth_token_cache", "connector_health_cache", "github_token_cache"]);
    expect(identityCacheSink({ invalidateTenant: () => 0 }).name).toBe("identity_cache");
    expect(oauthTokenCacheSink(() => 0).name).toBe("oauth_token_cache");
    expect(connectorHealthCacheSink(new Map()).name).toBe("connector_health_cache");
    expect(githubTokenCacheSink({ invalidate: () => undefined }).name).toBe("github_token_cache");
  });
});

describe("A: hver sink", () => {
  it("identity_cache: tenant og miljø (hele tenanten når miljøet er ukjent), uten returverdi", () => {
    const calls: unknown[][] = [];
    const sink = identityCacheSink({ invalidateTenant: (...args: [string, string?]) => { calls.push(args); return 3; } });
    expect(sink.name).toBe(IDENTITY_CACHE_SINK);
    expect(sink.invalidate(target())).toBeUndefined();
    sink.invalidate(target({ environment: null, connector_id: null }));
    expect(calls).toEqual([["tenant-a", "prod"], ["tenant-a"]]);
  });

  it("identity_cache mot den ekte leverandøren: kallet er trygt uten bufrede tokens og kaster aldri", () => {
    const provider = new InfisicalMachineIdentityProvider({ baseUrl: "http://infisical:8080" }, new StaticIdentityCredentialSource(new Map()));
    const sink = identityCacheSink(provider);
    expect(() => sink.invalidate(target())).not.toThrow();
    expect(() => sink.invalidate(target({ environment: null }))).not.toThrow();
    expect(provider.cacheSizes()).toEqual({ tokens: 0, negative: 0 });
  });

  it("oauth_token_cache: kjører den prosessbrede invalideringen hver gang (idempotent), uavhengig av målet", () => {
    let calls = 0;
    const sink = oauthTokenCacheSink(() => { calls += 1; return 7; });
    expect(sink.name).toBe(OAUTH_TOKEN_CACHE_SINK);
    sink.invalidate(target());
    sink.invalidate(target({ connector_id: null }));
    expect(calls).toBe(2);
  });

  it("connector_health_cache: kjente verktøy-id-er slettes enkeltvis; ingen kjente (en rad som ikke lot seg tolke) tømmer HELE kartet (aldri smalere)", () => {
    const health = new Map<string, { state: string }>([["slack", { state: "healthy" }], ["email", { state: "healthy" }], ["calendar", { state: "degraded" }]]);
    const sink = connectorHealthCacheSink(health);
    expect(sink.name).toBe(CONNECTOR_HEALTH_CACHE_SINK);
    sink.invalidate(target({ tool_ids: ["slack"] }));
    expect([...health.keys()].sort()).toEqual(["calendar", "email"]);
    sink.invalidate(target({ tool_ids: ["not_there"] }));
    expect(health.size).toBe(2);
    sink.invalidate(target({ tool_ids: [], connector_id: null }));
    expect(health.size).toBe(0);
    sink.invalidate(target({ tool_ids: [] }));
    expect(health.size).toBe(0);
  });

  it("github_token_cache: kun for github (eller en ukjent connector); andre connectorer rører den ikke", () => {
    let calls = 0;
    const sink = githubTokenCacheSink({ invalidate: () => { calls += 1; } });
    expect(sink.name).toBe(GITHUB_TOKEN_CACHE_SINK);
    sink.invalidate(target({ connector_id: "slack" }));
    expect(calls).toBe(0);
    sink.invalidate(target({ connector_id: "github" }));
    sink.invalidate(target({ connector_id: null }));
    expect(calls).toBe(2);
  });
});

describe("B: sinksForCaches og invalidatoren", () => {
  it("kun cachene prosessen har får en sink, i fast rekkefølge, med lukkede navn", () => {
    expect(sinksForCaches({}).map((s) => s.name)).toEqual([]);
    expect(sinksForCaches({ health: new Map(), oauth: () => 0 }).map((s) => s.name)).toEqual([OAUTH_TOKEN_CACHE_SINK, CONNECTOR_HEALTH_CACHE_SINK]);
    expect(sinksForCaches({ identity: { invalidateTenant: () => 0 }, oauth: () => 0, health: new Map(), github: { invalidate: () => undefined } }).map((s) => s.name)).toEqual([IDENTITY_CACHE_SINK, OAUTH_TOKEN_CACHE_SINK, CONNECTOR_HEALTH_CACHE_SINK, GITHUB_TOKEN_CACHE_SINK]);
    expect(sinksForCaches({ github: undefined, identity: undefined, health: undefined, oauth: undefined })).toEqual([]);
  });

  it("alle sinkene kjøres av invalidatoren: en som kaster gjør resultatet DELVIS (aldri et stille ok), og de andre kjøres likevel", async () => {
    const health = new Map<string, { state: string }>([["slack", { state: "healthy" }]]);
    let oauthCalls = 0;
    const sinks = sinksForCaches({
      health, oauth: () => { oauthCalls += 1; }, github: { invalidate: () => { throw new Error("cache_down"); } }, identity: { invalidateTenant: () => 1 }
    });
    const report = await new ConnectionInvalidator(sinks).run(target({ connector_id: "github", tool_ids: ["slack"] }));
    expect(report).toEqual({
      sinks: [{ sink: IDENTITY_CACHE_SINK, outcome: "ok" }, { sink: OAUTH_TOKEN_CACHE_SINK, outcome: "ok" }, { sink: CONNECTOR_HEALTH_CACHE_SINK, outcome: "ok" }, { sink: GITHUB_TOKEN_CACHE_SINK, outcome: "failed" }], complete: false
    });
    expect(oauthCalls).toBe(1);
    expect(health.size).toBe(0);
    const clean = await new ConnectionInvalidator(sinksForCaches({ health, oauth: () => undefined })).run(target());
    expect(clean.complete).toBe(true);
    // idempotent: samme mål to ganger gir samme resultat
    expect(await new ConnectionInvalidator(sinksForCaches({ health, oauth: () => undefined })).run(target())).toEqual(clean);
  });

  it("ingen sink ser en verdi: målet har kun id-er, koder og navn (en peker til secret_ref, aldri credential, lokator eller token), og sinkene returnerer ingenting", () => {
    const t = target({ secret_ref_id: "sref_" + "a".repeat(26) });
    expect(Object.keys(t).sort()).toEqual(["connection_id", "connector_id", "environment", "mode", "reason", "secret_ref_id", "tenant_id", "to_status", "tool_ids"]);
    expect(JSON.stringify(t).replace(/"secret_ref_id":"[^"]*"/, "")).not.toMatch(/token|secret|password|bearer|locator|credential/i);
    const returns = sinksForCaches({ identity: { invalidateTenant: () => 5 }, oauth: () => 6, health: new Map(), github: { invalidate: () => undefined } }).map((s) => s.invalidate(t));
    expect(returns).toEqual([undefined, undefined, undefined, undefined]);
  });
});
