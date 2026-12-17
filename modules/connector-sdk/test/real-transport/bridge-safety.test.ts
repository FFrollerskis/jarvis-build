import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { ToolGateway, type ToolDefinition } from "@jarvis/tool-gateway";
import { GITHUB_MANIFEST } from "../../src/manifests/github.ts";
import { adapterKindOf } from "../../src/contract/provenance.ts";
import {
  RealTransportRefusedError, createFakeConnector, createGithubWorld, createObservations, createRealTransportBridge, productionShapeProblems, scaleDefinitions,
  type GithubWorld, type OwnerControlsPort, type RealTransportBridgeConfig, type WorldRequest
} from "../../src/testing.ts";
import { githubRecipe } from "./github-recipe.ts";
import { OWNER, buildBridge, identities, startBridgeDatabase, toIdentityContext, type BridgeDatabase } from "./support.ts";

/**
 * WP-I2a: broens EGEN sikkerhet (ikke kontraktsresultatet): den nekter alt som ikke er en produksjonstransport bak en ekte gateway, den merker aldri en fake, den lar aldri en forespørsel nå ekte nett, den gjenoppretter global `fetch`,
 * og alt går gjennom den ekte gatewayen (broen har ingen egen gateway-logikk). Nektelsene trenger ingen database; resten kjører mot embedded Postgres.
 */

const CANARY = "canary-i2a-0123456789abcdef";
const noControls: OwnerControlsPort = {
  freezeConnectorDurable: async () => undefined, unfreezeConnectorDurable: async () => undefined, revokeCredentialDurable: async () => undefined, restoreCredentialDurable: async () => undefined
};

function stubGateway(definitions: readonly ToolDefinition[]): ToolGateway {
  const gateway = new ToolGateway({} as never, {} as never, { name: "stub", get: async () => null });
  for (const d of definitions) gateway.register(d);
  return gateway;
}

function baseConfig(): RealTransportBridgeConfig {
  const recipe = githubRecipe();
  const definitions = scaleDefinitions(recipe.definitions("default"), { timeoutMs: 1_000, ratePerMinute: 1_000_000 });
  return {
    manifest: recipe.manifest, gateway: stubGateway(definitions), definitions, transportClasses: recipe.transportClasses, world: recipe.world,
    sql: { query: async () => ({ rows: [{ n: 0 }] }) }, controls: noControls, ownerPersonId: OWNER, credentialRef: recipe.credentialRef, credentialCanary: CANARY, identities,
    toIdentityContext, sampleParameters: recipe.sampleParameters, observations: createObservations(), classCExtensions: false, modeLabel: "default"
  };
}

const refusal = async (config: RealTransportBridgeConfig): Promise<string> => {
  try { await createRealTransportBridge(config); } catch (e) { return e instanceof RealTransportRefusedError ? e.code : `annen feil: ${String(e)}`; }
  return "ikke nektet";
};

describe("broen nekter alt som ikke er en produksjonstransport bak en ekte gateway", () => {
  it("referanse: en gyldig konfigurasjon bygges (så nektelsene under skyldes avviket, ikke oppsettet)", async () => {
    const bridge = await createRealTransportBridge(baseConfig());
    expect(bridge.adapter.adapter_kind).toBe("real_transport");
    expect(adapterKindOf(bridge.adapter)).toBe("real_transport");
  });

  it("en gateway som ikke er en ekte ToolGateway", async () => {
    expect(await refusal({ ...baseConfig(), gateway: { execute: async () => ({ ok: true }) } as unknown as ToolGateway })).toBe("gateway_not_real");
  });

  it("en for kort kanarifugl, ingen transportklasser og en verden uten verter", async () => {
    expect(await refusal({ ...baseConfig(), credentialCanary: "short" })).toBe("canary_too_short");
    expect(await refusal({ ...baseConfig(), transportClasses: [] })).toBe("no_transport_classes");
    expect(await refusal({ ...baseConfig(), world: { ...createGithubWorld(), hosts: [] } })).toBe("world_without_hosts");
  });

  it("en definisjon som avviker fra produksjonsfabrikken (risikoklasse, scopes, preflight eller feltet er borte)", async () => {
    const config = baseConfig();
    const tampered: Array<(d: ToolDefinition) => ToolDefinition> = [
      (d) => ({ ...d, capability_class: "A" }),
      (d) => ({ ...d, scopes: [...d.scopes, "admin:everything"] }),
      (d) => ({ ...d, preflight_action: undefined } as unknown as ToolDefinition),
      (d) => ({ ...d, reversible: !d.reversible })
    ];
    for (const change of tampered) {
      const definitions = config.definitions.map((d) => (d.action === "merge_pr" ? change(d) : d));
      expect(await refusal({ ...config, definitions, gateway: stubGateway(definitions) })).toBe("definition_not_production:github.merge_pr");
    }
    expect(productionShapeProblems(config.definitions)).toEqual([]);
    expect(productionShapeProblems([{ ...config.definitions[0]!, tool_id: "no_such_tool" }])).toHaveLength(1);
  });

  it("en transport som ikke er den ekte (en annen klasse eller et objekt som bare ligner)", async () => {
    const config = baseConfig();
    const lookalike = { invoke: async () => ({ data: {} }) };
    const definitions = config.definitions.map((d) => (d.action === "read_issues" ? ({ ...d, transport: lookalike } as ToolDefinition) : d));
    expect(await refusal({ ...config, definitions, gateway: stubGateway(definitions) })).toBe("transport_not_production:github.read_issues");
  });

  it("definisjoner som ikke er registrert i gatewayen (identitet), og handlinger uten definisjon eller eksempelparametre", async () => {
    const config = baseConfig();
    expect(await refusal({ ...config, gateway: stubGateway([]) })).toMatch(/^definition_not_registered:/);
    const copies = config.definitions.map((d) => ({ ...d }));
    expect(await refusal({ ...config, definitions: copies })).toMatch(/^definition_not_registered:/);
    const fewer = config.definitions.filter((d) => d.action !== "read_issues");
    expect(await refusal({ ...config, definitions: fewer, gateway: stubGateway(fewer) })).toBe("action_not_registered:github.read_issues");
    const rest = Object.fromEntries(Object.entries(config.sampleParameters).filter(([key]) => key !== "github.read_issues"));
    expect(await refusal({ ...config, sampleParameters: rest })).toBe("sample_parameters_missing:github.read_issues");
  });

  it("proveniens: en fake er aldri merket, og en kopi av en merket adapter er ikke merket", async () => {
    const fake = createFakeConnector({ manifest: GITHUB_MANIFEST });
    expect(adapterKindOf(fake)).toBe("fake_from_manifest");
    expect(adapterKindOf({ ...fake, adapter_kind: "real_transport" })).toBe("fake_from_manifest");
    const bridge = await createRealTransportBridge(baseConfig());
    expect(adapterKindOf(bridge.adapter)).toBe("real_transport");
    expect(adapterKindOf({ ...bridge.adapter })).toBe("fake_from_manifest");
    expect(adapterKindOf(Object.create(bridge.adapter) as object)).toBe("fake_from_manifest");
  });
});

describe("broen mot embedded Postgres: avlytting, gjenoppretting og at alt går gjennom den ekte gatewayen", () => {
  let db: BridgeDatabase;
  beforeAll(async () => { db = await startBridgeDatabase(); }, 300_000);
  afterAll(async () => { await db?.stop(); }, 120_000);

  const READ = { action: "github.read_repo_meta", parameters: { repo: createGithubWorld().fixtures.repo } as Record<string, JsonValue>, identity: identities.owner };

  function recordingWorld(overrides: { hosts?: string[] } = {}): { world: GithubWorld; seen: WorldRequest[]; fetchDuring: Array<typeof fetch> } {
    const inner = createGithubWorld();
    const seen: WorldRequest[] = [];
    const fetchDuring: Array<typeof fetch> = [];
    const world: GithubWorld = { ...inner, ...(overrides.hosts !== undefined ? { hosts: overrides.hosts } : {}), handle: (request) => { seen.push(request); fetchDuring.push(globalThis.fetch); return inner.handle(request); } };
    return { world, seen, fetchDuring };
  }

  it("global fetch er byttet KUN mens et kall pågår og gjenopprettet etterpå (også etter en feil); credentialen når leverandøren kun maskert", async () => {
    const sentinel = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", sentinel);
    try {
      const { world, seen, fetchDuring } = recordingWorld();
      const { bridge } = await buildBridge(db, githubRecipe(world), "default");
      expect(globalThis.fetch).toBe(sentinel);
      const ok = await bridge.adapter.invoke(READ);
      expect(ok.ok).toBe(true);
      expect(globalThis.fetch).toBe(sentinel);
      expect(fetchDuring.length).toBeGreaterThan(0);
      expect(fetchDuring.every((f) => f !== sentinel)).toBe(true);
      const bad = await bridge.adapter.invoke({ ...READ, parameters: {} });
      expect(bad.ok).toBe(false);
      expect(globalThis.fetch).toBe(sentinel);
      expect(seen.every((r) => r.headers["authorization"] === "***")).toBe(true);
      expect(bridge.requestLog().every((r) => r.credential_in_header)).toBe(true);
      expect(sentinel).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("en vert uten registrert falsk server er et brudd og et mislykket kall, og den ekte fetch brukes aldri", async () => {
    const sentinel = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", sentinel);
    try {
      const { world, seen } = recordingWorld({ hosts: ["unregistered-vendor.example.test"] });
      const { bridge } = await buildBridge(db, githubRecipe(world), "default");
      const result = await bridge.adapter.invoke(READ);
      expect(result.ok).toBe(false);
      expect(bridge.violations().length).toBeGreaterThan(0);
      expect(bridge.violations()[0]).toBe("GET api.github.com");
      expect(seen).toHaveLength(0);
      expect(bridge.requestLog().every((r) => r.status === null)).toBe(true);
      expect(sentinel).not.toHaveBeenCalled();
      expect(globalThis.fetch).toBe(sentinel);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ethvert kall går gjennom den ekte gatewayens execute (ingen snarvei), med identiteten, nøkkelen og parametrene kittet ga", async () => {
    const { bridge, gateway } = await buildBridge(db, githubRecipe(), "default");
    const spy = vi.spyOn(gateway, "execute");
    await bridge.adapter.invoke(READ);
    await bridge.adapter.invoke({ action: "github.comment_on_issue", parameters: { repo: createGithubWorld().fixtures.repo, issue_number: "3", body: "x" }, identity: identities.owner, idempotency_key: "safety-key-1" });
    await bridge.adapter.invoke({ ...READ, identity: identities.foreign_tenant });
    expect(spy).toHaveBeenCalledTimes(3);
    const [read, write, foreign] = spy.mock.calls.map((c) => c[0]);
    expect(read).toMatchObject({ tool_id: "github", action: "read_repo_meta" });
    expect(read?.idempotency_key).toBeUndefined();
    expect(write).toMatchObject({ tool_id: "github", action: "comment_on_issue", idempotency_key: "safety-key-1" });
    expect(foreign?.identity.tenant_id).toBe(identities.foreign_tenant.tenant_id);
    expect(bridge.callLog().map((c) => c.ok)).toEqual([true, true, false]);
    expect(bridge.callLog()[2]?.provider_requests).toBe(0);
  });

  it("gatewayens egne avslag oversettes uten å bli svekket: samme nøkkel to ganger gir ett leverandørkall og et deduplisert svar", async () => {
    const { bridge } = await buildBridge(db, githubRecipe(), "default");
    const call = { action: "github.comment_on_issue", parameters: { repo: createGithubWorld().fixtures.repo, issue_number: "3", body: "same key" }, identity: identities.owner, idempotency_key: "safety-key-2" };
    const first = await bridge.adapter.invoke(call);
    const second = await bridge.adapter.invoke(call);
    expect(first.ok && !first.deduplicated).toBe(true);
    expect(second.ok && second.deduplicated).toBe(true);
    expect(bridge.adapter.effects("github.comment_on_issue")).toBe(1);
  });
});
