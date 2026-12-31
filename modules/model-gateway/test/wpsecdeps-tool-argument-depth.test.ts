import type pg from "pg";
import { describe, expect, it } from "vitest";
import { ScriptedAdapter, type ToolCallRequest, type ToolResultMessage } from "@jarvis/provider-adapters";
import { MAX_TOOL_ARGUMENT_DEPTH, MemoryTraceSink, ModelGateway, validateToolArgs, type ToolExecutor } from "../src/index.ts";

/** WP-SECDEPS: verktøyargumenter fra et modellsvar har samme nestingsgrense som HTTP-kroppene (64), sjekket før noe annet ser dem. */

const fakePool = (): pg.Pool =>
  ({ connect: async () => ({ query: async (sql: string) => ({ rows: sql.includes("FROM cost_events") ? [{ spent: 0 }] : [] }), release: () => undefined }) }) as unknown as pg.Pool;

/** `levels` nivåer av objekter og lister, medregnet argumentobjektet selv. */
function nested(levels: number): Record<string, unknown> {
  let value: unknown = 1;
  for (let i = 0; i < levels - 1; i += 1) value = i % 2 === 0 ? [value] : { a: value };
  return { payload: value };
}

const SCHEMA = { type: "object", properties: { payload: {} }, required: ["payload"], additionalProperties: false };

async function runTurn(...argsList: Record<string, unknown>[]): Promise<{ executed: ToolCallRequest[]; results: ToolResultMessage[]; echoed: ToolCallRequest[] }> {
  const executed: ToolCallRequest[] = [];
  const executor: ToolExecutor = {
    async execute(call, ctx) {
      executed.push(call);
      return { tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id: ctx.idempotency_key, success: true, output: { ok: true }, at: new Date().toISOString() };
    }
  };
  const adapter = new ScriptedAdapter(
    () => "ferdig",
    (req) => (req.tool_exchanges ? [] : argsList.map((args, i) => ({ tool_call_id: `c${i + 1}`, tool_name: "save", arguments: args, provider: "scripted", model: "scripted-1" })))
  );
  const gateway = new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers: [adapter] });
  await gateway.completeWithTools({ tenant_id: "tenant-a", request: { messages: [{ role: "user", content: "test" }] } }, { tools: [{ name: "save", description: "Lagre", input_schema: SCHEMA }], executor });
  const exchange = adapter.calls.find((r) => r.tool_exchanges)?.tool_exchanges?.[0];
  return { executed, results: exchange?.results ?? [], echoed: exchange?.calls ?? [] };
}

describe("nestingsgrensen for verktøyargumenter", () => {
  it("validateToolArgs: 64 nivåer godtas, 65 gir too_deep", () => {
    expect(MAX_TOOL_ARGUMENT_DEPTH).toBe(64);
    expect(validateToolArgs(SCHEMA, nested(64))).toBeNull();
    expect(validateToolArgs(SCHEMA, nested(65))).toBe("too_deep");
    expect(validateToolArgs(SCHEMA, { payload: Array.from({ length: 1000 }, () => ({ a: [1] })) })).toBeNull();
    // Hvert søsken gjennomgås, ikke bare det første eller det siste.
    expect(validateToolArgs(SCHEMA, { payload: [1, nested(64)] })).toBe("too_deep");
    expect(validateToolArgs(SCHEMA, { payload: [nested(64), 1] })).toBe("too_deep");
  });

  it("verktøyløkken utfører ikke et for dypt kall og gir modellen en normalisert feil; et vanlig nestet kall utføres", async () => {
    const deep = await runTurn(nested(20_000));
    expect(deep.executed).toHaveLength(0);
    expect(deep.results.map((r) => [r.success, r.error_category])).toEqual([[false, "INVALID_ARGUMENTS:too_deep"]]);
    // Utvekslingen sendes tilbake til leverandøren og serialiseres der: den må kunne serialiseres.
    expect(() => JSON.stringify(deep.echoed)).not.toThrow();
    expect(deep.echoed.map((c) => c.arguments)).toEqual([{}]);
    const normal = await runTurn(nested(64));
    expect(normal.executed).toHaveLength(1);
    expect(normal.results.map((r) => r.success)).toEqual([true]);
    expect(normal.echoed.map((c) => c.arguments)).toEqual([nested(64)]);
  });

  it("i en blandet runde byttes bare det for dype kallet ut; rekkefølgen og det andre kallet er uendret", async () => {
    const mixed = await runTurn(nested(2), nested(65));
    expect(mixed.executed.map((c) => c.tool_call_id)).toEqual(["c1"]);
    expect(mixed.results.map((r) => [r.tool_call_id, r.success])).toEqual([["c1", true], ["c2", false]]);
    expect(mixed.echoed.map((c) => c.arguments)).toEqual([nested(2), {}]);
  });
});
