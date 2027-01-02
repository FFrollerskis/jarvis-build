import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { ModelProviderAdapter, ModelResult } from "@jarvis/provider-adapters";
import { DEFAULT_PRICING, MemoryTraceSink, ModelGateway, type CompleteInput } from "../src/index.ts";

/**
 * Rådgiveren (D-399) velger MODELL innenfor ruterens primære leverandør; leverandørvalget (følsomhet, betalte modeller, helse og egenskaper) er allerede gjort av ruteren.
 * Gatewayen fester dette selv: et råd om en annen leverandør brukes ikke, uansett hva rådgivningen svarer.
 */
vi.mock("../src/routing-advisor.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/routing-advisor.ts")>();
  // Rådet peker her ALLTID på en annen leverandør enn ruterens.
  return { ...original, selectModelForTier: () => ({ provider: "anthropic", model: "claude-sonnet-5", tier: "fast", downgraded: false }) };
});

function fakePool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client, query: client.query } as unknown as pg.Pool;
}

function recording(name: string, model: string, calls: string[]): ModelProviderAdapter {
  return {
    name, model, available: () => true,
    complete: async (): Promise<ModelResult> => {
      calls.push(name);
      return { text: "ok", provider: name, model, usage: { input_tokens: 1, output_tokens: 1 }, latency_ms: 1 } as unknown as ModelResult;
    }
  } as unknown as ModelProviderAdapter;
}

async function run(input: Pick<CompleteInput, "sensitivity" | "paid_models_allowed" | "purpose">): Promise<{ calls: string[]; provider: string }> {
  const calls: string[] = [];
  const gateway = new ModelGateway({
    pool: fakePool(), trace: new MemoryTraceSink(), providers: [recording("gemma_local", "gemma", calls), recording("anthropic", "claude-sonnet-5", calls)],
    pricing: DEFAULT_PRICING, advisorMode: "active"
  });
  const result = await gateway.complete({ tenant_id: "t", request: { messages: [{ role: "user", content: "fiktiv testtekst" }] }, ...input });
  return { calls, provider: result.provider };
}

describe("rådgiveren kan ikke bytte leverandør", () => {
  it("innhold som kun kan gå lokalt blir lokalt, selv om rådet peker på en skyleverandør", async () => {
    await expect(run({ sensitivity: "SECRET_RESTRICTED", purpose: "CHAT" })).resolves.toEqual({ calls: ["gemma_local"], provider: "gemma_local" });
  });

  it("uten betalte modeller blir den lokale leverandøren brukt, selv om rådet peker på en annen", async () => {
    await expect(run({ paid_models_allowed: false, purpose: "CHAT" })).resolves.toEqual({ calls: ["gemma_local"], provider: "gemma_local" });
  });
});
