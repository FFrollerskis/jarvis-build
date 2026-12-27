import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { AI_ENDPOINT_HOST_RE, type AiEgressCheck, type AiEgressFacts, type AiProviderRegistryRow, type ProviderVerificationRow } from "@jarvis/contracts";
import { AiEgressGate, type AiEgressAuditRecord, type AiEgressFactsReader } from "@jarvis/core";
import { ProviderError, egressHostOf, type ModelProviderAdapter, type ModelRequest, type ModelResult, type StreamEvent } from "@jarvis/provider-adapters";
import { EgressDeniedError, MemoryTraceSink, ModelGateway, type AttemptFailure, type GatewayOptions, type ToolExecutor } from "../src/index.ts";

/**
 * WP-MC6b (K3, K4): AI-grensen i en ekte `ModelGateway` (ekte port + ekte evaluator; fake fakta, fake adaptere, ingen nettverk). Det sentrale beviset: i `enforce` nås adapteren ALDRI for et nektet kall - verken med complete,
 * stream, verktøyrunder, critic eller jobbreléet - og uten `aiEgress` er gatewayen uendret.
 */
const MODELS: Record<string, string> = { gemma_local: "gemma-local", local_llm: "local-model", anthropic: "claude-sonnet-5-5", openai: "gpt-5", kimi: "kimi-k3" };
const REQUEST: ModelRequest = { messages: [{ role: "user", content: "syntetisk innhold" }] };
const base = { tenant_id: "t1", purpose: "CHAT" as const, sensitivity: "PRIVATE" as const, request: REQUEST };

function fakePool(): pg.Pool {
  const client = {
    query: async (sql: string) => (typeof sql === "string" && sql.includes("cost_events") && sql.includes("SELECT") ? { rows: [{ spent: 0, calls: 0 }] } : { rows: [] }),
    release: () => undefined
  };
  return { connect: async () => client, query: client.query } as unknown as pg.Pool;
}

const registryRow = (provider_id: string, verified: boolean, hosts: string[]): AiProviderRegistryRow => ({
  provider_id, service: "llm", registry_version: 1, locality: "external", max_data_class: "S2", verification_status: verified ? "VERIFIED" : "NOT_VERIFIED", verification_expires_at: null, enabled: true, endpoint_hosts: hosts
});
const passed = (tenant: string, provider: string): ProviderVerificationRow => ({
  verification_id: "pver_" + "a".repeat(26), tenant_id: tenant, provider, kind: "legal", status: "passed", evidence_ref: "doc:1", blocks: ["ai_data_egress"], verified_at: "2026-01-01T00:00:00.000Z",
  expires_at: null, created_by: "system:test", created_at: "2026-01-01T00:00:00.000Z", status_changed_at: "2026-01-01T00:00:00.000Z"
});

class Facts implements AiEgressFactsReader {
  verified = new Set<string>();
  denied = new Set<string>();
  /** Godkjent i registeret, men organisasjonen har ingen provider-verifisering (skiller S1 fra S2). */
  registryOnly = new Set<string>();
  unreadable = false;
  /** Fakta som får evaluatoren til å kaste (ødelagte rader). */
  corrupt = false;
  seen: Array<{ provider_id: string; service: string }> = [];
  async facts(q: { tenant_id: string; provider_id: string; service: AiEgressCheck["service"] }): Promise<AiEgressFacts> {
    if (this.unreadable) throw new Error("db");
    this.seen.push({ provider_id: q.provider_id, service: q.service });
    const local = q.provider_id === "local_llm" || q.provider_id === "gemma_local";
    const verified = this.verified.has(q.provider_id);
    return {
      registry: local ? null : registryRow(q.provider_id, verified || this.registryOnly.has(q.provider_id), q.provider_id === "kimi" ? ["api.moonshot.ai"] : []),
      subprocessors: this.corrupt ? (null as never) : [],
      org_policy: this.denied.has(q.provider_id) ? [{ policy_version: 1, provider_id: q.provider_id, decision: "deny", max_data_class: null }] : [],
      verification_rows: verified ? [passed(q.tenant_id, q.provider_id)] : []
    };
  }
}

let facts: Facts;
let audit: AiEgressAuditRecord[];
const gateOf = (mode: "observe" | "enforce") => new AiEgressGate({ mode, reader: facts, audit: { record: async (_s, r) => void audit.push(r) }, log: () => undefined });

const calls: string[] = [];
function adapter(name: string, over: Partial<ModelProviderAdapter> = {}, text = `svar fra ${name}`): ModelProviderAdapter {
  const result = (): ModelResult => ({ text, usage: { input_tokens: 5, output_tokens: 5 }, provider: name, model: MODELS[name] ?? "m", finish_reason: "stop" });
  return {
    name, model: MODELS[name] ?? "m", available: () => true,
    complete: async () => { calls.push(name); return result(); },
    stream: async (_req, onEvent: (e: StreamEvent) => void) => {
      calls.push(name);
      const r = result();
      onEvent({ type: "start", provider: name, model: r.model, generation_id: "g" });
      onEvent({ type: "text_delta", text: r.text });
      onEvent({ type: "usage", usage: r.usage });
      onEvent({ type: "finish", finish_reason: "stop" });
      return r;
    },
    ...over
  };
}

const gatewayWith = (providers: ModelProviderAdapter[], mode: "off" | "observe" | "enforce", extra: Partial<GatewayOptions> = {}) =>
  new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers, ...(mode === "off" ? {} : { aiEgress: gateOf(mode) }), ...extra });
const chain = (...names: string[]) => ({ providerPreference: names, preferenceFailover: true });

beforeEach(() => {
  facts = new Facts();
  audit = [];
  calls.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("flagg av (ingen port)", () => {
  it("uten aiEgress spørres ingenting, og skyen kalles som før", async () => {
    const gateway = gatewayWith([adapter("anthropic")], "off");
    expect((await gateway.complete({ ...base })).provider).toBe("anthropic");
    expect(calls).toEqual(["anthropic"]);
    expect(facts.seen).toEqual([]);
  });
});

describe("enforce", () => {
  it("uverifisert sky + lokal reserve i kjeden: skyadapteren røres aldri, den lokale svarer, og nektingen meldes uten helsestraff", async () => {
    const gateway = gatewayWith([adapter("anthropic"), adapter("local_llm")], "enforce");
    const failures: AttemptFailure[] = [];
    const out = await gateway.complete({ ...base, ...chain("anthropic", "local_llm"), onAttemptFailed: (f) => failures.push(f) });
    expect(out.provider).toBe("local_llm");
    expect(calls).toEqual(["local_llm"]);
    expect(failures).toEqual([{ provider: "anthropic", kind: "egress_denied" }]);
    expect(audit.map((a) => [a.type, a.reason, a.payload["provider_id"]])).toEqual([["ai_egress.denied", "provider_terms_not_approved", "anthropic"]]);
    expect(gateway.health.details("anthropic", true).failures).toBe(0);
  });

  it.each(["complete", "stream"] as const)("kun skyleverandører (%s): EgressDeniedError, og ingen adapter kalles", async (path) => {
    const events: StreamEvent[] = [];
    const gateway = gatewayWith([adapter("anthropic"), adapter("openai")], "enforce");
    const run = path === "complete" ? gateway.complete(base) : gateway.stream(base, (e) => events.push(e));
    const err = await run.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(EgressDeniedError);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as EgressDeniedError).kind).toBe("not_configured");
    expect((err as EgressDeniedError).egress_reason).toBe("provider_terms_not_approved");
    expect(calls).toEqual([]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([]);
  });

  it.each(["complete", "stream"] as const)("eksplisitt valgt leverandør (%s) nektes før ruting, med grunnen i feilen", async (path) => {
    const gateway = gatewayWith([adapter("anthropic"), adapter("local_llm")], "enforce");
    const input = { ...base, provider: "anthropic" };
    const err = await (path === "complete" ? gateway.complete(input) : gateway.stream(input, () => undefined)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(EgressDeniedError);
    expect((err as Error).message).toBe("anthropic_egress_denied:provider_terms_not_approved");
    expect(calls).toEqual([]);
    expect(audit.map((a) => a.type)).toEqual(["ai_egress.denied"]); // ett nei = én revisjonsrad
  });

  it("fakta som får evaluatoren til å kaste, nekter også (egress_unavailable)", async () => {
    facts.verified.add("anthropic");
    facts.corrupt = true;
    const gateway = gatewayWith([adapter("anthropic")], "enforce");
    await expect(gateway.complete(base)).rejects.toMatchObject({ egress_reason: "egress_unavailable" });
    expect(calls).toEqual([]);
  });

  it("jobbreléet sender udeklarert innhold (S2): registergodkjenning uten organisasjonens verifisering er ikke nok", async () => {
    facts.registryOnly.add("anthropic");
    const relay = adapter("anthropic", { relayMessages: async () => new Response("{}"), redactVendorText: (t: string) => t } as never);
    const gateway = gatewayWith([relay], "enforce");
    const job = { tenant_id: "t1", task_id: "task-3", session_id: "s-1", budget_ore: 10_000, max_calls: 5, daily_cap_ore: 0 };
    expect(await gateway.planJobModel(job, "claude-sonnet-5-5", { brakeActive: async () => false })).toEqual({ ok: false, reason: "ai_egress_denied" });
    expect(audit.map((a) => a.reason)).toEqual(["org_verification_missing"]);
  });

  it("verifisert leverandør: kallet går, og porten spurte om nøyaktig den", async () => {
    facts.verified.add("anthropic");
    const gateway = gatewayWith([adapter("anthropic")], "enforce");
    expect((await gateway.complete(base)).text).toBe("svar fra anthropic");
    expect(calls).toEqual(["anthropic"]);
    expect(facts.seen).toEqual([{ provider_id: "anthropic", service: "llm" }]);
    expect(audit).toEqual([]);
  });

  it("org-nekt stopper også en verifisert leverandør, og fakta som ikke kan leses nekter (fail closed)", async () => {
    facts.verified.add("anthropic");
    facts.denied.add("anthropic");
    const gateway = gatewayWith([adapter("anthropic")], "enforce");
    await expect(gateway.complete({ ...base, sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" })).rejects.toMatchObject({ egress_reason: "org_policy_deny" });
    facts.denied.clear();
    facts.unreadable = true;
    await expect(gateway.complete(base)).rejects.toMatchObject({ egress_reason: "egress_unavailable" });
    expect(calls).toEqual([]);
  });

  it("begrenset innhold velger aldri sky uansett porten (den gamle sensitivitetsporten står uendret)", async () => {
    facts.verified.add("anthropic");
    const gateway = gatewayWith([adapter("anthropic")], "enforce");
    await expect(gateway.complete({ ...base, sensitivity: "SECRET_RESTRICTED" })).rejects.toThrow(/SECRET_RESTRICTED|local_model|no_eligible/i);
    expect(calls).toEqual([]);
  });

  it("strømming: reserven til lokal melder fallback og ingen tekst fra den nektede", async () => {
    const events: StreamEvent[] = [];
    const gateway = gatewayWith([adapter("anthropic"), adapter("local_llm")], "enforce");
    const out = await gateway.stream({ ...base, ...chain("anthropic", "local_llm") }, (e) => events.push(e));
    expect(out.provider).toBe("local_llm");
    expect(calls).toEqual(["local_llm"]);
    expect(events.filter((e) => e.type === "fallback")).toEqual([{ type: "fallback", from: "anthropic", to: "local_llm", reason: "not_configured" }]);
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text)).toEqual(["svar fra local_llm"]);
  });

  it("hver verktøyrunde spørres: en policy som endres mellom rundene stopper runde to før den sendes", async () => {
    facts.verified.add("anthropic");
    let round = 0;
    const toolAdapter = adapter("anthropic", {
      complete: async (request): Promise<ModelResult> => {
        calls.push("anthropic");
        round += 1;
        const last = request.tool_exchanges?.length ?? 0;
        return last === 0
          ? { text: "", usage: { input_tokens: 1, output_tokens: 1 }, provider: "anthropic", model: MODELS["anthropic"]!, finish_reason: "tool_calls", tool_calls: [{ tool_call_id: "c1", tool_name: "ping", arguments: {}, provider: "anthropic", model: MODELS["anthropic"]! }] }
          : { text: "ferdig", usage: { input_tokens: 1, output_tokens: 1 }, provider: "anthropic", model: MODELS["anthropic"]!, finish_reason: "stop" };
      }
    });
    const gateway = gatewayWith([toolAdapter], "enforce");
    const executor: ToolExecutor = {
      execute: async (call) => {
        facts.denied.add("anthropic"); // eieren nekter leverandøren midt i turen
        return { tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id: "exec-1", success: true, output: "pong", at: "2026-01-01T00:00:00.000Z" };
      }
    };
    const run = gateway.completeWithTools({ ...base, provider: "anthropic" }, { tools: [{ name: "ping", description: "ping", input_schema: { type: "object", properties: {} } }], executor });
    await expect(run).rejects.toMatchObject({ egress_reason: "org_policy_deny" });
    expect(round).toBe(1);
  });

  it("criticen er et eget kall ut av huset og nektes selv om hovedsvaret var lokalt", async () => {
    const gateway = gatewayWith([adapter("anthropic"), adapter("local_llm")], "enforce");
    const out = await gateway.complete({ ...base, provider: "local_llm", critic: true });
    expect(out.provider).toBe("local_llm");
    expect(calls.filter((c) => c === "anthropic")).toEqual([]);
    expect(facts.seen.map((s) => s.provider_id)).toContain("anthropic");
  });

  it("Kimi med overstyrt vert som ikke står i registeret nektes; registrert vert går", async () => {
    facts.verified.add("kimi");
    const denied = gatewayWith([adapter("kimi", { endpointHost: "kimi.proxy.example" })], "enforce");
    await expect(denied.complete(base)).rejects.toMatchObject({ egress_reason: "endpoint_not_registered" });
    expect(calls).toEqual([]);
    const ok = gatewayWith([adapter("kimi", { endpointHost: "api.moonshot.ai" })], "enforce");
    expect((await ok.complete(base)).provider).toBe("kimi");
  });

  it("jobbreléet: planlegging og kall nektes (403 ai_egress_denied) og leverandøren nås aldri", async () => {
    const relayCalls: unknown[] = [];
    const relay = adapter("anthropic", { relayMessages: async (r: unknown) => { relayCalls.push(r); return new Response("{}"); }, redactVendorText: (t: string) => t } as never);
    const gateway = gatewayWith([relay], "enforce");
    const job = { tenant_id: "t1", task_id: "task-1", session_id: "s-1", budget_ore: 10_000, max_calls: 5, daily_cap_ore: 0 };
    const guards = { brakeActive: async () => false };
    expect(await gateway.planJobModel(job, "claude-sonnet-5-5", guards)).toEqual({ ok: false, reason: "ai_egress_denied" });
    const reply = await gateway.relayJobCall(job, "claude-sonnet-5-5", { request: { body: {}, model: "claude-sonnet-5-5", maxTokens: 100, stream: false, estimatedInputTokens: 1 }, signal: new AbortController().signal }, guards);
    expect(reply).toMatchObject({ kind: "refused", status: 403, reason: "ai_egress_denied" });
    expect(relayCalls).toEqual([]);
    expect(audit.map((a) => [a.surface, a.type])).toEqual([["job_relay", "ai_egress.denied"], ["job_relay", "ai_egress.denied"]]);
  });

  it("jobbreléet for en verifisert leverandør planlegger som før", async () => {
    facts.verified.add("anthropic");
    const relay = adapter("anthropic", { relayMessages: async () => new Response("{}"), redactVendorText: (t: string) => t } as never);
    const gateway = gatewayWith([relay], "enforce");
    const job = { tenant_id: "t1", task_id: "task-2", session_id: "s-1", budget_ore: 10_000, max_calls: 5, daily_cap_ore: 0 };
    expect(await gateway.planJobModel(job, "claude-sonnet-5-5", { brakeActive: async () => false })).toEqual({ ok: true, model: "claude-sonnet-5-5" });
  });
});

describe("sky-modellnavn hos en lokal leverandør", () => {
  it.each([
    ["adapterens modell", "gemma3:27b-cloud"],
    ["adapterens modell", "glm-4.6:cloud"],
    ["adapterens modell", "Modell-CLOUD"],
    ["modellen i selve kallet", "qwen3-coder:480b-cloud"]
  ])("%s %s regnes som ekstern: nektes i enforce, og adapteren kalles aldri", async (where, model) => {
    const inCall = where === "modellen i selve kallet";
    const gateway = gatewayWith([adapter("local_llm", inCall ? {} : { model })], "enforce");
    await expect(gateway.complete({ ...base, ...chain("local_llm"), ...(inCall ? { request: { ...REQUEST, model } } : {}) })).rejects.toBeInstanceOf(EgressDeniedError);
    expect(calls).toEqual([]);
  });

  it("vanlige lokale modellnavn går som før, også når «cloud» bare står inne i navnet", async () => {
    for (const model of ["gemma3:4b", "cloudberry-7b", "cloud-vision"]) {
      const gateway = gatewayWith([adapter("local_llm", { model })], "enforce");
      await expect(gateway.complete({ ...base, ...chain("local_llm") }), model).resolves.toMatchObject({ provider: "local_llm" });
    }
  });
});

describe("observe", () => {
  it("endrer ingenting: skyen kalles, men «ville nektet» revideres", async () => {
    const gateway = gatewayWith([adapter("anthropic")], "observe");
    expect((await gateway.complete(base)).text).toBe("svar fra anthropic");
    expect(calls).toEqual(["anthropic"]);
    expect(audit.map((a) => [a.type, a.reason])).toEqual([["ai_egress.would_deny", "provider_terms_not_approved"]]);
  });

  it.each(["complete", "stream"] as const)("eksplisitt valgt leverandør (%s): kallet går og «ville nektet» revideres nøyaktig én gang", async (path) => {
    const gateway = gatewayWith([adapter("anthropic")], "observe");
    const input = { ...base, provider: "anthropic" };
    const out = await (path === "complete" ? gateway.complete(input) : gateway.stream(input, () => undefined));
    expect(out.provider).toBe("anthropic");
    expect(calls).toEqual(["anthropic"]);
    expect(audit.map((a) => a.type)).toEqual(["ai_egress.would_deny"]);
  });
});

describe("egressHostOf", () => {
  it("kun https gir en vert; alt annet gir en verdi som aldri kan stå i registeret (ikke et gyldig vertsnavn)", () => {
    expect(egressHostOf("https://API.Moonshot.AI/v1")).toBe("api.moonshot.ai");
    expect(egressHostOf("http://api.moonshot.ai")).toBe("insecure_transport");
    expect(egressHostOf("ikke en url")).toBe("unreadable_endpoint");
    for (const sentinel of ["insecure_transport", "unreadable_endpoint"]) expect(AI_ENDPOINT_HOST_RE.test(sentinel), sentinel).toBe(false);
  });
});
