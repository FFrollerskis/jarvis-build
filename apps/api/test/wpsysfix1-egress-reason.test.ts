import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore } from "@jarvis/core";
import { EgressDeniedError, MemoryTraceSink, providerFailureLog, type CompleteInput, type ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import { ProviderError } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";

/**
 * WP-SYSFIX1: reservelinjen i driftsloggen sier HVORFOR skyturen ikke ble kjørt. Nekter AI-grensen, er årsaken `egress_denied` med grunnkoden, aldri `not_configured`. Kun koder i loggen.
 */
const fakePool = (): pg.Pool => {
  const client = { query: async (sql: string) => ({ rows: [], rowCount: typeof sql === "string" && sql.includes("SET turn_restricted") ? 1 : 0 }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
};
const identity: IdentityContext = { person_id: "p1", tenant_id: "t1", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "active" };
const LIMITS = { max_tools_per_round: 8, max_schema_tokens: 1500, max_rounds: 4, max_calls_per_round: 4, max_total_calls: 16 };
const tool = { name: "calendar__read_events", description: "x", input_schema: { type: "object", properties: {}, additionalProperties: false } };

function engine(cloudFailure: () => Error): ConversationEngine {
  const gateway = {
    completeWithTools: async (input: CompleteInput) => {
      if (input.providerPreference?.[0] === "anthropic") throw cloudFailure();
      return { text: "lokalt svar", usage: { input_tokens: 1, output_tokens: 1 }, provider: "gemma_local", model: "m" };
    }
  } as unknown as ModelGateway;
  return new ConversationEngine({
    messages: new MessageStore(fakePool()), context: new ContextBuilder(fakePool()), gateway,
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    toolTurnRoute: { provider: "anthropic", model: "claude-sonnet-5-5" },
    tools: {
      definitions: [tool],
      executorFor: () => ({ execute: async () => { throw new Error("ikke brukt"); } }) as unknown as ToolExecutor,
      select: () => ({ definitions: [tool], limits: LIMITS })
    }
  });
}

async function fallbackLine(failure: () => Error): Promise<Record<string, unknown>> {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await engine(failure).handle(identity, "hva er neste punkt i planen min?");
  const lines = error.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
  return lines.find((line) => line["msg"] === "d431_cloud_tools_failed_fallback_local")!;
}

afterEach(() => vi.restoreAllMocks());

describe("reservelinjens årsak", () => {
  it("nektet av AI-grensen: egress_denied med grunnkoden, ikke «ikke konfigurert»", async () => {
    expect(await fallbackLine(() => new EgressDeniedError("anthropic", "provider_terms_not_approved")))
      .toEqual({ msg: "d431_cloud_tools_failed_fallback_local", kind: "egress_denied", reason: "provider_terms_not_approved" });
  });

  it("en vanlig leverandørfeil er uendret (kun feilklassen)", async () => {
    expect(await fallbackLine(() => new ProviderError("anthropic", "timeout", "anthropic_timeout"))).toEqual({ msg: "d431_cloud_tools_failed_fallback_local", kind: "timeout" });
  });

  it("providerFailureLog gir aldri feilmeldingen, bare koder", () => {
    expect(providerFailureLog(new ProviderError("anthropic", "server", "hemmelig-tekst-fra-leverandøren"))).toEqual({ kind: "server" });
    expect(providerFailureLog(new EgressDeniedError("openai", "egress_unavailable"))).toEqual({ kind: "egress_denied", reason: "egress_unavailable" });
  });
});
