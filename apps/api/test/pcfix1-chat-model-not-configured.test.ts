import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { ContextBuilder, MessageStore, type ChannelSessionAuthority, type IdentityService, type SessionGrantService, type SessionService } from "@jarvis/core";
import { IncompleteCouncilError, LocalModelUnavailableError, MemoryTraceSink, ModelGateway, NoEligibleProviderError } from "@jarvis/model-gateway";
import type { PolicyGateway } from "@jarvis/policy";
import { AnthropicAdapter, GeminiAdapter, GemmaHostedAdapter, LocalOpenAiCompatibleAdapter, OllamaAdapter, OpenAiAdapter, type ModelProviderAdapter } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * PCFIX1 (funnet i Docker-generalprøven): på en ny installasjon uten noen modell (ingen nøkkel, ingen lokal URL) ga `POST /chat` 500 `internal_error`.
 * Nå får eieren 503 `model_not_configured` med en forklaring - uten leverandørnavn eller intern feiltekst. Alt annet er uendret (500).
 */
const fakePool = (): pg.Pool => {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }], rowCount: 1 } : { rows: [], rowCount: 0 }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
};

/** Alle adaptere konstruert med tom nøkkel/URL (`""` leser aldri miljøet), som en installasjon uten modell. */
const emptyProviders = (): ModelProviderAdapter[] => [
  new OpenAiAdapter(""), new AnthropicAdapter(""), new GeminiAdapter(""), new GemmaHostedAdapter(""), new LocalOpenAiCompatibleAdapter(""), new OllamaAdapter("")
];

const engine = (providers: ModelProviderAdapter[]): ConversationEngine =>
  new ConversationEngine({
    messages: new MessageStore(fakePool()), context: new ContextBuilder(fakePool()),
    gateway: new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers }),
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink()
  });

const servers: Array<ReturnType<typeof createApiServer>> = [];

async function serve(conversation: ConversationEngine): Promise<string> {
  const grants = {
    verify: async () => ({ ok: true, grant: { tenant_id: "t-pcfix1", person_id: "p1", device_id: "d1", session_id: "s1", memory_space: "personal", channel: "web", auth_strength: "signed", expires_at_ms: Date.now() + 60_000 } })
  } as unknown as SessionGrantService;
  const identity = { resolveIdentity: async (input: Record<string, unknown>) => ({ ok: true, identity: { ...input, memory_space_id: "personal" } }) } as unknown as IdentityService;
  const server = createApiServer({
    identity, grants, conversation,
    sessions: {} as unknown as SessionService, policy: {} as unknown as PolicyGateway, worker: {} as unknown as InProcessWorker, channelAuthority: {} as unknown as ChannelSessionAuthority
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ask = (base: string, accept?: string): Promise<Response> =>
  fetch(`${base}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(accept ? { accept } : {}) },
    body: JSON.stringify({ grant_token: "irrelevant-in-this-fake", message: "Hei, hva heter du?" })
  });

const INTERNAL = /no_eligible|provider_preference|anthropic|openai|gemini|gemma|ollama|local_llm|internal_error/i;

beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe("POST /chat uten konfigurert modell", () => {
  it("JSON: 503 model_not_configured med forklaring, uten leverandørnavn eller intern feiltekst", async () => {
    const res = await ask(await serve(engine(emptyProviders())));
    const text = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(text)).toMatchObject({ error: "model_not_configured", request_id: expect.stringMatching(/^req_/) });
    expect((JSON.parse(text) as { message: string }).message).toMatch(/Ingen språkmodell/);
    expect(text).not.toMatch(INTERNAL);
  });

  it("SSE: error-event med kode og forklaring, ingen done og ingen intern tekst", async () => {
    const res = await ask(await serve(engine(emptyProviders())), "text/event-stream");
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain("event: error");
    expect(text).toContain("model_not_configured");
    expect(text).toContain("Ingen språkmodell");
    expect(text).not.toContain("event: done");
    expect(text).not.toMatch(INTERNAL);
  });

  it("en modell ER satt opp, men kan ikke brukes for turen: uendret 500 (ikke feilmeldt som «ikke satt opp»)", async () => {
    const conversation = {
      handle: async () => { throw new NoEligibleProviderError("ingen konfigurert provider dekker []"); },
      hasConfiguredModel: () => true
    } as unknown as ConversationEngine;
    const base = await serve(conversation);
    const json = await ask(base);
    expect(json.status).toBe(500);
    expect(await json.json()).toMatchObject({ error: "internal_error" });
    expect(await (await ask(base, "text/event-stream")).text()).toContain("Noe gikk galt under generering");
  });

  it("ruterens «kun lokal»-avslag uten noen modell gir samme 503", async () => {
    const conversation = { handle: async () => { throw new LocalModelUnavailableError(); }, hasConfiguredModel: () => false } as unknown as ConversationEngine;
    const res = await ask(await serve(conversation));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "model_not_configured" });
  });

  it("AI-rådet uten noen modell gir samme 503 (JSON og SSE); med en modell satt opp er svaret uendret 500", async () => {
    const council = (configured: boolean): ConversationEngine =>
      ({ handle: async () => { throw new IncompleteCouncilError([{ provider: "*", reason: "no_member_responded" }]); }, hasConfiguredModel: () => configured } as unknown as ConversationEngine);
    const missing = await serve(council(false));
    const json = await ask(missing);
    const text = await json.text();
    expect(json.status).toBe(503);
    expect(JSON.parse(text)).toMatchObject({ error: "model_not_configured" });
    expect(text).not.toMatch(INTERNAL);
    expect(await (await ask(missing, "text/event-stream")).text()).toContain("model_not_configured");
    expect((await ask(await serve(council(true)))).status).toBe(500);
  });

  it("en annen feil maskeres ikke selv om ingen modell er satt opp", async () => {
    const conversation = { handle: async () => { throw new Error("database_down"); }, hasConfiguredModel: () => false } as unknown as ConversationEngine;
    const res = await ask(await serve(conversation));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "internal_error" });
  });

  it("hasConfiguredModel: usant uten nøkkel/URL, sant med én (uten nettverkskall)", () => {
    expect(engine(emptyProviders()).hasConfiguredModel()).toBe(false);
    expect(engine([...emptyProviders(), new AnthropicAdapter("k")]).hasConfiguredModel()).toBe(true);
    expect(engine([new OllamaAdapter("http://127.0.0.1:1")]).hasConfiguredModel()).toBe(true);
  });
});
