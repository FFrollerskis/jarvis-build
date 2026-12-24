import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { GithubTransport, ToolGateway, type ToolDefinition, type ToolResult } from "@jarvis/tool-gateway";
import { GITHUB_MANIFEST } from "../../src/manifests/github.ts";
import { adapterKindOf } from "../../src/contract/provenance.ts";
import {
  RealTransportRefusedError, classifyGatewayFailure, createFakeConnector, createGithubWorld, createObservations, createRealTransportBridge, productionShapeProblems, runConnectorContract, scaleDefinitions,
  type GithubWorld, type OwnerControlsPort, type ProviderWorld, type RealTransportBridgeConfig, type WorldRequest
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
    expect(await refusal({ ...baseConfig(), gateway: null as never })).toBe("gateway_not_real");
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

  it("en åpen eller utvidet klasseliste gjør ikke et objekt som bare ligner til en produksjonstransport (listen over tillatte klasser er fast)", async () => {
    const config = baseConfig();
    const lookalike = { invoke: async () => ({ data: {} }) };
    const definitions = config.definitions.map((d) => ({ ...d, transport: lookalike }) as ToolDefinition);
    const gateway = stubGateway(definitions);
    for (const transportClasses of [[Object], [GithubTransport, Object]]) {
      expect(await refusal({ ...config, definitions, gateway, transportClasses })).toBe("transport_class_not_allowed");
    }
    expect(await refusal({ ...config, definitions, gateway })).toMatch(/^transport_not_production:/);
  });

  it("en subklasse av den tillatte transportklassen, eller et objekt som utgir seg for den, er ikke produksjonstransporten", async () => {
    const config = baseConfig();
    class WrappedTransport extends GithubTransport {}
    const impostors: object[] = [new WrappedTransport(), { constructor: GithubTransport, invoke: async () => ({ data: {} }) }];
    for (const transport of impostors) {
      const definitions = config.definitions.map((d) => (d.action === "read_issues" ? ({ ...d, transport } as ToolDefinition) : d));
      expect(await refusal({ ...config, definitions, gateway: stubGateway(definitions) })).toBe("transport_not_production:github.read_issues");
    }
  });

  it("en ToolGateway-subklasse (som kan overstyre execute) og en gateway som utgir seg for ToolGateway er ikke en ekte gateway", async () => {
    const config = baseConfig();
    class CannedGateway extends ToolGateway {
      override async execute(): Promise<ToolResult> { return { ok: true, data: { canned: true } } as unknown as ToolResult; }
    }
    const subclass = new CannedGateway({} as never, {} as never, { name: "stub", get: async () => null });
    for (const d of config.definitions) subclass.register(d);
    expect(await refusal({ ...config, gateway: subclass })).toBe("gateway_not_real");
    Object.defineProperty(subclass, "constructor", { value: ToolGateway });
    expect(subclass.constructor).toBe(ToolGateway);
    expect(await refusal({ ...config, gateway: subclass })).toBe("gateway_not_real");
  });

  const canned = async (): Promise<{ data: JsonValue }> => ({ data: {} });
  const cannedExecute = async (): Promise<ToolResult> => ({ ok: true, data: { canned: true } }) as unknown as ToolResult;

  it.each<[string, () => object]>([
    ["en Proxy rundt den ekte transporten", () => new Proxy(new GithubTransport(), {})],
    ["en Proxy som bytter ut invoke", () => new Proxy(new GithubTransport(), { get: (target, key, receiver) => (key === "invoke" ? canned : Reflect.get(target, key, receiver)) })],
    ["en Object.create-instans med egen invoke", () => Object.create(GithubTransport.prototype, { invoke: { value: canned } }) as object],
    ["en ekte instans med overstyrt invoke", () => Object.assign(new GithubTransport(), { invoke: canned })]
  ])("%s er ikke produksjonstransporten", async (_label, make) => {
    const config = baseConfig();
    const transport = make();
    const definitions = config.definitions.map((d) => (d.action === "read_issues" ? ({ ...d, transport } as ToolDefinition) : d));
    expect(await refusal({ ...config, definitions, gateway: stubGateway(definitions) })).toBe("transport_not_production:github.read_issues");
  });

  it.each<[string, (real: ToolGateway) => object]>([
    ["en Proxy rundt den ekte gatewayen", (real) => new Proxy(real, {})],
    ["en Object.create-instans med egen execute og get", (real) => Object.create(ToolGateway.prototype, { execute: { value: cannedExecute }, get: { value: real.get.bind(real) } }) as object],
    ["en ekte instans med overstyrt execute", (real) => Object.assign(real, { execute: cannedExecute })],
    ["en ekte instans med overstyrt get", (real) => Object.assign(real, { get: ToolGateway.prototype.get.bind(real) })],
    ["en ekte instans med overstyrt intern metode", (real) => Object.assign(real, { setHealth: () => undefined })]
  ])("%s er ikke en ekte gateway", async (_label, make) => {
    const config = baseConfig();
    const gateway = make(stubGateway(config.definitions)) as ToolGateway;
    expect(await refusal({ ...config, gateway })).toBe("gateway_not_real");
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

  it("kopier, proxyer og prototype-avledede objekter av en merket adapter er aldri merket, og en fake som påstår `real_transport` får ingen bevis", async () => {
    const adapter = (await createRealTransportBridge(baseConfig())).adapter;
    expect(adapterKindOf(adapter)).toBe("real_transport");
    const prototype = Object.getPrototypeOf(adapter) as object;
    const copies: object[] = [
      { ...adapter }, Object.assign({}, adapter), Object.create(adapter) as object, new Proxy(adapter, {}), Object.setPrototypeOf({ ...adapter }, prototype) as object,
      Object.create(prototype, Object.getOwnPropertyDescriptors(adapter)) as object, Object.fromEntries(Object.entries(adapter).filter(([, value]) => typeof value !== "function"))
    ];
    for (const [index, copy] of copies.entries()) expect(adapterKindOf(copy), `kopi ${index}`).toBe("fake_from_manifest");
    const fake = createFakeConnector({ manifest: GITHUB_MANIFEST });
    const report = await runConnectorContract(GITHUB_MANIFEST, { ...fake, adapter_kind: "real_transport" } as never);
    expect(report.adapter_kind).toBe("fake_from_manifest");
    expect(report.acceptance.items.filter((item) => item.status === "proven").map((item) => item.id)).toEqual([]);
  });

  it("kittets nullstilling av feil (`injectFault(null)`) gjenskaper forbrukte eksempelmål; å SETTE en feil gjør det ikke", async () => {
    const config = baseConfig();
    const original = config.world;
    let provisions = 0;
    const world: ProviderWorld = { ...original, provision: () => { provisions += 1; original.provision(); } };
    const bridge = await createRealTransportBridge({ ...config, world });
    const start = provisions;
    bridge.adapter.injectFault({ kind: "network" });
    expect(provisions).toBe(start);
    bridge.adapter.injectFault(null);
    expect(provisions).toBe(start + 1);
  });

  it("avvikene fra produksjon settes sammen i fast rekkefølge: skalerte felt, så verdenens egne, så oppskriftens (ingen utelates, ingen legges til)", async () => {
    const withWorld = (deviations: readonly string[]): RealTransportBridgeConfig => {
      const config = baseConfig();
      return { ...config, world: { ...config.world, deviations } };
    };
    const scaled = (await createRealTransportBridge(withWorld([]))).deviations;
    expect(scaled).toHaveLength(2);
    expect(scaled[0]).toContain("timeout_ms skalert");
    expect(scaled[1]).toContain("rate_limit_per_minute hevet");
    // Verdenens egne avvik kommer rett etter de skalerte feltene, oppskriftens sist.
    expect((await createRealTransportBridge(withWorld(["verden: a", "verden: b"]))).deviations).toEqual([...scaled, "verden: a", "verden: b"]);
    expect((await createRealTransportBridge({ ...withWorld([]), recipeDeviations: ["oppskrift: c"] })).deviations).toEqual([...scaled, "oppskrift: c"]);
    expect((await createRealTransportBridge({ ...withWorld(["verden: a"]), recipeDeviations: ["oppskrift: c", "oppskrift: d"] })).deviations).toEqual([...scaled, "verden: a", "oppskrift: c", "oppskrift: d"]);
    // En verden som ikke oppgir noe selv (feltet er valgfritt) gir bare de skalerte feltene.
    const bare = baseConfig();
    const world: ProviderWorld = { ...bare.world };
    Reflect.deleteProperty(world, "deviations");
    expect((await createRealTransportBridge({ ...bare, world })).deviations).toEqual(scaled);
    // Den falske GitHub-verdenen oppgir sitt eget avvik.
    const github = (await createRealTransportBridge(baseConfig())).deviations;
    expect(github).toHaveLength(3);
    expect(github[2]).toContain("verden (github)");
  });
});

describe("feiloversettelsen fra gateway-årsak til kittets feilvokabular (ren funksjon, hver gren)", () => {
  const as = (reason: string, ctx: { ledgerStatus?: string | null; read?: boolean } = {}): string => {
    const e = classifyGatewayFailure(reason, { ledgerStatus: ctx.ledgerStatus ?? null, read: ctx.read ?? false });
    return `${e.category}/${e.code}/${e.retryable ? "retry" : "ikke-retry"}`;
  };

  it("gatewayens egne avslag og tilstander får hver sin kategori, og bare rate_limited er retry-bar", () => {
    const table: Array<[string, string]> = [
      ["idempotency_key_required", "invalid_input/idempotency_key_required/ikke-retry"],
      ["class_d_idempotency_key_required", "invalid_input/idempotency_key_required/ikke-retry"],
      ["idempotency_key_reuse_mismatch", "conflict/idempotency_key_reuse_mismatch/ikke-retry"],
      ["idempotency_key_invalid:x", "invalid_input/idempotency_key_invalid/ikke-retry"],
      ["request_digest_invalid", "invalid_input/request_digest_invalid/ikke-retry"],
      ["invalid_parameters:repo", "invalid_input/invalid_parameters/ikke-retry"],
      ["connector_frozen", "paused/connector_frozen/ikke-retry"],
      ["connection_unavailable", "paused/connection_unavailable/ikke-retry"],
      ["connection_paused", "paused/connection_unavailable/ikke-retry"],
      ["rate_limited", "rate_limit/rate_limited/retry"],
      ["Rate_Limited", "rate_limit/rate_limited/retry"],
      ["class_d_pipeline_incomplete", "policy/class_d_pipeline_incomplete/ikke-retry"],
      ["class_c_preflight_missing", "policy/class_c_preflight_missing/ikke-retry"],
      ["credential_revoked", "authority/credential_revoked/ikke-retry"],
      ["scope_mismatch:admin", "authority/scope_mismatch_admin/ikke-retry"],
      ["postcondition_unverified:x", "other/postcondition_unverified/ikke-retry"],
      ["preflight_target_not_found", "other/preflight_failed/ikke-retry"],
      ["something_else:x", "other/something_else_x/ikke-retry"],
      ["", "other/other/ikke-retry"]
    ];
    for (const [reason, want] of table) expect(as(reason), reason).toBe(want);
  });

  it("ukjent utfall er aldri retry-bart (tidsavbrudd gir kategorien timeout, alt annet network), uavhengig av ledger-status", () => {
    for (const ctx of [{ ledgerStatus: "failed", read: true }, { ledgerStatus: null, read: false }] as const) {
      expect(as("tool_failed:tool_timeout", ctx)).toBe("timeout/outcome_unknown/ikke-retry");
      expect(as("postcondition_unverified:tool_timeout_outcome_unknown", ctx)).toBe("timeout/outcome_unknown/ikke-retry");
      expect(as("execution_in_flight_or_outcome_unknown", ctx)).toBe("network/outcome_unknown/ikke-retry");
      expect(as("tool_failed:outcome_unknown:transport_network", ctx)).toBe("network/outcome_unknown/ikke-retry");
    }
  });

  it("feil fra leverandøren (`tool_failed:`) klassifiseres etter innholdet, og retry avgjøres av ledger-status og om kallet var en lesing", () => {
    expect(as("tool_failed:github_http_401")).toBe("auth/tool_failed/ikke-retry");
    expect(as("tool_failed:github_http_403 forbidden")).toBe("auth/tool_failed/ikke-retry");
    expect(as("tool_failed:github_http_429")).toBe("rate_limit/tool_failed/retry");
    expect(as("tool_failed:github_http_404")).toBe("not_found/tool_failed/ikke-retry");
    expect(as("tool_failed:github_http_422")).toBe("invalid_input/tool_failed/ikke-retry");
    expect(as("tool_failed:weird")).toBe("other/tool_failed/ikke-retry");
    for (const [body, category] of [["request timeout", "timeout"], ["github_http_503", "network"]] as const) {
      expect(as(`tool_failed:${body}`, { ledgerStatus: "failed" })).toBe(`${category}/tool_failed/retry`);
      expect(as(`tool_failed:${body}`, { ledgerStatus: null, read: true })).toBe(`${category}/tool_failed/retry`);
      expect(as(`tool_failed:${body}`, { ledgerStatus: "unverified", read: false })).toBe(`${category}/tool_failed/ikke-retry`);
    }
  });

  it("meldingen er gatewayens årsak uredigert (original skrivemåte), kuttet til 500 tegn", () => {
    const e = classifyGatewayFailure("Rate_Limited", { ledgerStatus: null, read: false });
    expect(e.message).toBe("Rate_Limited");
    expect(classifyGatewayFailure("x".repeat(600), { ledgerStatus: null, read: false }).message).toHaveLength(500);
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

  it("gatewayens step-up gjelder gjennom broen: en økt uten enhetssignatur får ikke slette en gren (ingen leverandørkall, ingen effekt), lesing virker, og en signert økt får slette", async () => {
    // Listen er festet: får en ny handling step-up, må det vurderes bevisst (oppskriften kjører alle identiteter signert, så kontrakten alene ville ikke merke det).
    for (const mode of ["default", "strictest"] as const) {
      expect(githubRecipe().definitions(mode).filter((d) => d.step_up_required === true).map((d) => `${d.tool_id}.${d.action}`)).toEqual(["github.delete_branch"]);
    }
    const weak = await buildBridge(db, { ...githubRecipe(), authStrength: "active" }, "default");
    const remove = { action: "github.delete_branch", parameters: weak.bridge.adapter.sampleParameters("github.delete_branch"), identity: identities.owner, idempotency_key: "safety-stepup-1" };
    expect((await weak.bridge.adapter.invoke(READ)).ok).toBe(true);
    const before = weak.bridge.adapter.snapshot();
    expect(await weak.bridge.adapter.invoke(remove)).toMatchObject({ ok: false, error: { category: "authority", code: "step_up_required_signed_device_session" } });
    expect(weak.bridge.callLog().at(-1)?.provider_requests).toBe(0);
    expect(weak.bridge.adapter.effects("github.delete_branch")).toBe(0);
    expect(weak.bridge.adapter.snapshot()).toEqual(before);

    const signed = await buildBridge(db, githubRecipe(), "default");
    expect((await signed.bridge.adapter.invoke({ ...remove, idempotency_key: "safety-stepup-2" })).ok).toBe(true);
    expect(signed.bridge.adapter.effects("github.delete_branch")).toBe(1);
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
