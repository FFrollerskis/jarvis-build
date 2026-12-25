import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { ModelProviderAdapter, ModelResult, ToolResultMessage } from "@jarvis/provider-adapters";
import type { DataSensitivity } from "@jarvis/contracts";
import { MemoryTraceSink, ModelGateway, type ToolExecutor } from "../src/index.ts";

/**
 * WP-SECFIX13: `sensitivityFloor` i verktøyløkken kan bare HEVE nivået. Et oppgitt nivå som er strengere enn gulvet beholdes i hver runde; uten gulv er nivået uendret.
 */
function fakePool(): pg.Pool {
  const client = { query: async (sql: string) => (sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

const TOOLS = [{ name: "github__list_pull_requests", description: "x", input_schema: { type: "object", properties: {} } }];

/** Lokal modell: første runde ber om ett verktøykall, andre svarer med tekst. */
function localModel(): ModelProviderAdapter {
  return {
    name: "gemma_local", model: "gemma3", available: () => true,
    complete: async (req) => {
      const base = { usage: { input_tokens: 1, output_tokens: 1 }, provider: "gemma_local", model: "gemma3" };
      if (req.tool_exchanges === undefined) return { ...base, text: "", finish_reason: "tool_calls", tool_calls: [{ tool_call_id: "c1", tool_name: TOOLS[0]!.name, arguments: {}, provider: "gemma_local", model: "gemma3" }] } as ModelResult;
      return { ...base, text: "ferdig", finish_reason: "stop" } as ModelResult;
    }
  };
}

const executor: ToolExecutor = {
  execute: async (call): Promise<ToolResultMessage> => ({ tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id: "e1", success: true, at: new Date().toISOString(), output: { items: [] } })
};

/** Nivået hver runde faktisk ble kjørt med (`completeWithTools` kaller `complete` per runde). */
async function roundLevels(stated: DataSensitivity | undefined, floor: DataSensitivity | undefined): Promise<Array<DataSensitivity | undefined>> {
  const gateway = new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers: [localModel()] });
  const rounds = vi.spyOn(gateway, "complete");
  await gateway.completeWithTools(
    { tenant_id: "t1", purpose: "BACKGROUND", ...(stated !== undefined ? { sensitivity: stated } : {}), request: { messages: [{ role: "user", content: "list åpne PR-er" }] } },
    { tools: TOOLS, executor, ...(floor !== undefined ? { sensitivityFloor: () => floor } : {}) }
  );
  return rounds.mock.calls.map(([input]) => input.sensitivity);
}

describe("verktøyløkkens nivågulv hever aldri nedover", () => {
  it.each<[string, DataSensitivity | undefined, DataSensitivity | undefined, DataSensitivity | undefined]>([
    ["strengere enn gulvet: forretningskonfidensielt", "BUSINESS_CONFIDENTIAL", "PRIVATE", "BUSINESS_CONFIDENTIAL"],
    ["strengere enn gulvet: kun lokalt", "SECRET_RESTRICTED", "PRIVATE", "SECRET_RESTRICTED"],
    ["løsere enn gulvet", "PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "PRIVATE"],
    ["uten oppgitt nivå", undefined, "PRIVATE", "PRIVATE"],
    ["uten gulv", "BUSINESS_CONFIDENTIAL", undefined, "BUSINESS_CONFIDENTIAL"],
    ["uten gulv og uten nivå", undefined, undefined, undefined]
  ])("%s", async (_name, stated, floor, expected) => {
    expect(await roundLevels(stated, floor)).toEqual([expected, expected]);
  });
});
