/**
 * WP-EV4: tre valgfrie kallkontroller i ModelGateway (alle uvirksomme når feltet utelates):
 *  - `pin_model`: nøyaktig den modellen det ble bedt om, ellers ingenting (verken rådgiveren eller Claude-kreditten bytter modell);
 *  - `rate_bucket`: en egen, strengere delgrense inne i den felles per-tenant-grensen;
 *  - `before_dispatch`: siste ord rett før leverandøren kontaktes.
 */
import { describe, expect, it } from "vitest";
import { ProviderError, type ModelRequest, type ModelResult } from "@jarvis/provider-adapters";
import { ClaudeBudgetBlockedError, ClaudeBudgetEnforcer, DEFAULT_PRICING, MemoryTraceSink, ModelGateway, claudeBudgetConfigFromEnv, type CatalogModel, type CompleteInput, type PricingTable } from "../src/index.ts";
import { FakeDb, HAIKU, MID, REQ, SPENT, adapter, build } from "./support/claude-budget-fakes.ts";

const evalCall = (extra: Partial<CompleteInput> = {}): CompleteInput => ({ tenant_id: "t1", task_id: "eval:run:task:1", purpose: "BACKGROUND", provider: "anthropic", request: REQ, ...extra });
const localCall = (extra: Partial<CompleteInput> = {}): CompleteInput => ({ tenant_id: "t1", provider: "gemma_local", request: REQ, ...extra });

describe("pin_model", () => {
  it("Claude-kreditten nedgraderer aldri et pinnet kall: ingenting sendes, ingen kostrad, avslaget er AI-grensens", async () => {
    const pinned = build();
    pinned.db.spend.set("t1", SPENT.ahead);
    await expect(pinned.gateway.complete(evalCall({ pin_model: true }))).rejects.toBeInstanceOf(ClaudeBudgetBlockedError);
    expect(pinned.anthropic.calls).toHaveLength(0);
    expect(pinned.db.costRows).toHaveLength(0);
    // Kontroll: det samme kallet uten pinning nedgraderes (uendret atferd).
    const free = build();
    free.db.spend.set("t1", SPENT.ahead);
    expect((await free.gateway.complete(evalCall())).model).not.toBe("claude-sonnet-5-5");
    expect(free.anthropic.calls).toHaveLength(1);
  });

  it("nedgraderes til adapterens standard, er det også et modellbytte: et pinnet ikke-standard modellkall sendes ikke", async () => {
    const make = () => {
      const db = new FakeDb();
      db.spend.set("t1", SPENT.ahead);
      const config = claudeBudgetConfigFromEnv({ JARVIS_CLAUDE_BUDGET_USD: "100" })!;
      const claude = adapter("anthropic", HAIKU);
      const claudeBudget = new ClaudeBudgetEnforcer({ config, pool: db.pool(), trace: new MemoryTraceSink(), actor_person_id: "owner-1", now: () => MID });
      return { claude, gateway: new ModelGateway({ pool: db.pool(), trace: new MemoryTraceSink(), providers: [claude], claudeBudget }) };
    };
    const call = evalCall({ pin_model: true, request: { ...REQ, model: "claude-sonnet-5-5" } });
    const pinned = make();
    await expect(pinned.gateway.complete(call)).rejects.toBeInstanceOf(ClaudeBudgetBlockedError);
    expect(pinned.claude.calls).toHaveLength(0);
    // Kontroll: uten pinning nedgraderes det samme kallet til standardmodellen.
    const free = make();
    await free.gateway.complete({ ...call, pin_model: false });
    expect(free.claude.calls.map((c) => c.model)).toEqual([HAIKU]);
    // Kontroll: et pinnet kall på den billigste modellen er ikke noe bytte og sendes.
    const cheap = make();
    await cheap.gateway.complete(evalCall({ pin_model: true, request: { ...REQ, model: HAIKU } }));
    expect(cheap.claude.calls.map((c) => c.model)).toEqual([HAIKU]);
  });

  it("uten nedgradering går et pinnet kall gjennom uendret", async () => {
    const t = build();
    t.db.spend.set("t1", SPENT.on_pace);
    const result = await t.gateway.complete(evalCall({ pin_model: true }));
    expect(result.model).toBe("claude-sonnet-5-5");
    expect(t.anthropic.calls).toHaveLength(1);
  });

  it("rådgiveren bytter ikke modell for et pinnet kall", async () => {
    const catalog: CatalogModel[] = [
      { provider: "anthropic", model: "claude-haiku-4-5-20251001", tier: "fast", cost_class: 1 },
      { provider: "anthropic", model: "claude-sonnet-5", tier: "standard", cost_class: 3 }
    ];
    const pricing: PricingTable = { ...DEFAULT_PRICING, rates: { ...DEFAULT_PRICING.rates, "anthropic:claude-haiku-4-5-20251001": { input_per_1k_ore: 1, output_per_1k_ore: 5, pricing_mode: "PAID" }, "anthropic:claude-sonnet-5": { input_per_1k_ore: 1, output_per_1k_ore: 5, pricing_mode: "PAID" } } };
    const claude = adapter("anthropic", "claude-sonnet-5");
    const gateway = new ModelGateway({ pool: new FakeDb().pool(), trace: new MemoryTraceSink(), providers: [claude], catalog, pricing, advisorMode: "active" });
    const ask: CompleteInput = { tenant_id: "t1", purpose: "QUICK_CLASSIFICATION", provider: "anthropic", request: { messages: [{ role: "user", content: "Hva er 2+2?" }] } };
    await gateway.complete({ ...ask, pin_model: true });
    await gateway.complete(ask);
    expect(claude.calls.map((c) => c.model)).toEqual([undefined, "claude-haiku-4-5-20251001"]);
  });
});

describe("rate_bucket", () => {
  const make = (maxCallsPerMinute: number) => {
    const local = adapter("gemma_local", "gemma-local");
    return { local, gateway: new ModelGateway({ pool: new FakeDb().pool(), trace: new MemoryTraceSink(), providers: [local], maxCallsPerMinute }) };
  };

  it("bøtten får høyst halve grensen, og resten er alltid ledig for andre kall", async () => {
    const { gateway, local } = make(4);
    await gateway.complete(localCall({ rate_bucket: "eval" }));
    await gateway.complete(localCall({ rate_bucket: "eval" }));
    await expect(gateway.complete(localCall({ rate_bucket: "eval" }))).rejects.toThrow(/^rate_limited/);
    // Et avslag i bøtten teller ikke i den felles grensen.
    await gateway.complete(localCall());
    await gateway.complete(localCall());
    await expect(gateway.complete(localCall())).rejects.toThrow(/^rate_limited/);
    expect(local.calls).toHaveLength(4);
    // En annen tenant og en annen bøtte er upåvirket.
    await gateway.complete(localCall({ tenant_id: "t2", rate_bucket: "eval" }));
  });

  it("bøttens kall teller også i den felles grensen, og delgrensen er alltid minst ett kall", async () => {
    const { gateway } = make(2);
    await gateway.complete(localCall({ rate_bucket: "eval" }));
    await gateway.complete(localCall());
    await expect(gateway.complete(localCall())).rejects.toThrow(/^rate_limited/);
    const single = make(1);
    await single.gateway.complete(localCall({ rate_bucket: "eval" }));
    await expect(single.gateway.complete(localCall({ rate_bucket: "eval" }))).rejects.toThrow(/^rate_limited/);
  });
});

describe("before_dispatch", () => {
  const stop = new Error("stopp nå");
  const refuseOn = (n: number) => {
    let seen = 0;
    return { count: () => seen, hook: async (): Promise<void> => { seen += 1; if (seen === n) throw stop; } };
  };

  it("et avslag sender ingenting, når kalleren som det er og regnes ikke som leverandørfeil", async () => {
    const t = build();
    const gate = refuseOn(1);
    await expect(t.gateway.complete(evalCall({ before_dispatch: gate.hook }))).rejects.toBe(stop);
    expect(t.anthropic.calls).toHaveLength(0);
    expect(t.db.failedRows).toHaveLength(0);
    expect(t.db.costRows).toHaveLength(0);
  });

  it("sjekkes rett før HVERT leverandørkall, også et nytt forsøk etter en forbigående feil", async () => {
    const flaky = adapter("gemma_local", "gemma-local", { fail: new ProviderError("gemma_local", "server", "nede") });
    const db = new FakeDb();
    const gateway = new ModelGateway({ pool: db.pool(), trace: new MemoryTraceSink(), providers: [flaky] });
    const gate = refuseOn(2);
    await expect(gateway.complete(localCall({ before_dispatch: gate.hook }))).rejects.toBe(stop);
    expect(flaky.calls).toHaveLength(1);
    expect(gate.count()).toBe(2);
  });

  it("sjekkes også før et forstørret nytt forsøk etter et avkortet svar, og avslaget blir ikke en leverandørfeil", async () => {
    // Kall 1 og 2 er avkortede (uten brukbar tekst), kall 3 er godt.
    const truncating = adapter("gemma_local", "gemma-local", { script: (_r: ModelRequest, call: number): Partial<ModelResult> => (call <= 2 ? { text: "", finish_reason: "length" } : {}) });
    const db = new FakeDb();
    const gateway = new ModelGateway({ pool: db.pool(), trace: new MemoryTraceSink(), providers: [truncating] });
    const gate = refuseOn(2);
    await expect(gateway.complete(localCall({ before_dispatch: gate.hook }))).rejects.toBe(stop);
    expect(truncating.calls).toHaveLength(1);
    expect(db.failedRows).toHaveLength(0);
    // Kontroll: uten avslag kjøres det forstørrede forsøket.
    await gateway.complete(localCall({ before_dispatch: async () => undefined }));
    expect(truncating.calls).toHaveLength(3);
  });
});
