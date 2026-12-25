import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProviderAdapter, ModelRequest, ModelResult } from "@jarvis/provider-adapters";
import { BudgetExceededError, DEFAULT_PRICING, JsonlTraceSink, ModelGateway, type CatalogModel, type PricingTable, type TraceSink, type TraceSpan } from "../src/index.ts";

/**
 * PCFIX1 (funnet i Docker-generalprøven): sporfilen lå på en skrivebeskyttet sti. Sporskriving er observability: en feil i sinken skal aldri erstatte en
 * budsjettstopp med en filfeil, kaste et modellråd eller stoppe et kall.
 */
const writeError = (): Error => Object.assign(new Error("ENOENT: no such file or directory, open '/app/var/traces.jsonl'"), { code: "ENOENT" });
const failingSink: TraceSink = { record: () => Promise.reject(writeError()) };

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** Månedsforbruket (øre) styres av `spent`; alle andre spørringer svarer tomt. */
function fakePool(spent: number): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

function recordingAnthropic(): { adapter: ModelProviderAdapter; models: Array<string | undefined> } {
  const models: Array<string | undefined> = [];
  const adapter: ModelProviderAdapter = {
    name: "anthropic", model: "claude-sonnet-5", available: () => true,
    complete: async (r: ModelRequest): Promise<ModelResult> => {
      models.push(r.model);
      return { text: "ok", provider: "anthropic", model: r.model ?? "claude-sonnet-5", usage: { input_tokens: 10, output_tokens: 5 }, latency_ms: 1 } as unknown as ModelResult;
    }
  };
  return { adapter, models };
}

const catalog: CatalogModel[] = [
  { provider: "anthropic", model: "claude-haiku-4-5-20251001", tier: "fast", cost_class: 1 },
  { provider: "anthropic", model: "claude-sonnet-5", tier: "standard", cost_class: 3 }
];
const pricing: PricingTable = {
  ...DEFAULT_PRICING,
  rates: {
    ...DEFAULT_PRICING.rates,
    "anthropic:claude-haiku-4-5-20251001": { input_per_1k_ore: 1, output_per_1k_ore: 5, pricing_mode: "PAID" },
    "anthropic:claude-sonnet-5": { input_per_1k_ore: 3, output_per_1k_ore: 15, pricing_mode: "PAID" }
  }
};
const ask = { messages: [{ role: "user" as const, content: "Hva er 2+2?" }] };

describe("ModelGateway: en sporfeil endrer aldri utfallet", () => {
  // Standardgrensene: varsel 1 000 kr, godkjenning 2 000 kr, hardgrense 3 000 kr (øre).
  it.each([["hard_blocked", 400_000], ["needs_approval", 250_000]] as const)("budsjettstopp (%s) er fortsatt BudgetExceededError når sinken feiler, og feilen logges kun med kode", async (level, spent) => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    const { adapter, models } = recordingAnthropic();
    const gw = new ModelGateway({ pool: fakePool(spent), trace: failingSink, providers: [adapter] });
    const call = gw.complete({ tenant_id: "t", purpose: "CHAT", provider: "anthropic", request: ask });
    await expect(call).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(call).rejects.toMatchObject({ level, spent_ore: spent });
    expect(models).toEqual([]);
    expect(logged.join("\n")).toContain("model_trace_failed");
    expect(logged.join("\n")).toContain("ENOENT");
    expect(logged.join("\n")).not.toContain("/app/var");
  });

  it("et råd i active-modus brukes selv om sporet av rådet ikke kan skrives", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { adapter, models } = recordingAnthropic();
    const gw = new ModelGateway({ pool: fakePool(0), trace: failingSink, providers: [adapter], catalog, pricing, advisorMode: "active" });
    const result = await gw.complete({ tenant_id: "t", purpose: "QUICK_CLASSIFICATION", provider: "anthropic", request: ask });
    expect(result.text).toBe("ok");
    expect(models).toEqual(["claude-haiku-4-5-20251001"]); // rådet (billigere modell) slo gjennom
  });
});

const span = (n: number): TraceSpan => ({ trace_id: `t-${n}`, kind: "model_call", name: "x", tenant_id: "tenant", at: "2026-10-04T00:00:00Z", duration_ms: n });

describe("JsonlTraceSink: skrivefeil er ikke fatale", () => {
  it("uskrivbar sti: record() avviser aldri, logger ÉN gang per feilperiode (kun kode, ikke sti) og skriver igjen når stien blir skrivbar", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pcfix1-trace-"));
    dirs.push(dir);
    const blocker = join(dir, "var");
    await writeFile(blocker, "en fil der mappen skulle vært", "utf8"); // mkdir -> ENOTDIR/EEXIST, også som root
    const file = join(blocker, "traces.jsonl");
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    const sink = new JsonlTraceSink(file);
    await expect(sink.record(span(1))).resolves.toBeUndefined();
    await expect(sink.record(span(2))).resolves.toBeUndefined();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("trace_write_failed");
    expect(logged[0]).not.toContain(dir);

    await unlink(blocker);
    await sink.record(span(3));
    expect((await readFile(file, "utf8")).trim().split("\n").map((l) => (JSON.parse(l) as TraceSpan).trace_id)).toEqual(["t-3"]);

    // en ny feilperiode logges på nytt (mappen er borte og erstattet av en fil)
    await rm(blocker, { recursive: true, force: true });
    await writeFile(blocker, "x", "utf8");
    await sink.record(span(4));
    expect(logged).toHaveLength(2);

    // og mappen lages på nytt når det går igjen (ikke husket som «allerede laget»)
    await unlink(blocker);
    await sink.record(span(5));
    expect((await readFile(file, "utf8")).trim().split("\n").map((l) => (JSON.parse(l) as TraceSpan).trace_id)).toEqual(["t-5"]);
  });
});
