import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { AiCouncil, BudgetExceededError, ClaudeBudgetBlockedError, IncompleteCouncilError, type CompleteInput, type ModelGateway } from "../src/index.ts";

/**
 * PCFIX2: hvorfor et rådsmedlem ikke svarte logges (én `console.warn` per medlem, skannet og avkortet - aldri rå leverandørtekst), og et budsjettstopp følger med `IncompleteCouncilError` så kalleren kan si det i stedet for «ingen svar».
 */
function fakePool(): pg.Pool {
  const client = { query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined };
  return { connect: async () => client, query: client.query } as unknown as pg.Pool;
}

const answer = JSON.stringify({ conclusion: "ja", reasoning_summary: "fordi", assumptions: [], evidence_provenance: [], risks: [], confidence: 70, unresolved_questions: [] });
const synthesis = JSON.stringify({ decision: "ja", supporting_models: ["ok"], dissenting_models: [], risk_summary: "lav", confidence: 70 });

/** Feiler for hvert medlem i `failures`; `ok` svarer på alt. */
function gateway(failures: Record<string, unknown>): ModelGateway {
  return {
    complete: async (input: CompleteInput) => {
      const provider = input.provider ?? "syntese";
      if (provider in failures) throw failures[provider];
      return { text: provider === "syntese" ? synthesis : answer, usage: { input_tokens: 1, output_tokens: 1 }, provider, model: "m", latency_ms: 1 };
    }
  } as unknown as ModelGateway;
}

const run = (failures: Record<string, unknown>, members: string[], extra: Record<string, unknown> = {}) =>
  new AiCouncil(gateway(failures), fakePool()).run({ tenant_id: "t-pcfix2", decision_context: "spørsmål", members, ...extra } as Parameters<AiCouncil["run"]>[0]);

const claude = (): ClaudeBudgetBlockedError => new ClaudeBudgetBlockedError("exhausted", "exhausted" as never, "essential" as never, "exhausted_closed", null, Date.UTC(2026, 11, 31));
/** Bygges sammensatt ved kjøring (ikke en nøkkel i kildekoden). */
const fakeKey = ["sk", "ant", "api03", "A".repeat(48)].join("-");

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

const lines = (): Array<Record<string, unknown>> => warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l["msg"] === "council_member_failed");

describe("årsaken per rådsmedlem logges", () => {
  it("én linje per medlem som ikke svarte: leverandør og skannet, avkortet årsak - ingen linje for dem som svarte", async () => {
    const failures = {
      alfa: new Error(`401 invalid x-api-key ${fakeKey}\nBearer ${"b".repeat(40)} ${"z".repeat(400)}`),
      beta: new Error("timeout")
    };
    const result = await run(failures, ["alfa", "beta", "ok"]);
    expect(result.consensus_status).toBeDefined();
    const logged = lines();
    expect(logged.map((l) => l["provider"])).toEqual(["alfa", "beta"]);
    expect(logged[1]).toEqual({ msg: "council_member_failed", council_id: result.council_id, provider: "beta", round: 1, error: "timeout" });
    const first = String(logged[0]!["error"]);
    expect(first).toContain("401 invalid x-api-key");
    expect(first).not.toContain(fakeKey);
    expect(first).not.toContain("b".repeat(40));
    expect(first).not.toContain("\n");
    expect(first.length).toBeLessThanOrEqual(160);
  });

  it("også når ingen svarte: linjene skrives før IncompleteCouncilError kastes, og feilen bærer den skannede årsaken (aldri nøkkelen)", async () => {
    const failures = { alfa: new Error(`nei ${fakeKey}`), beta: "en ren streng" };
    const err = await run(failures, ["alfa", "beta"]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteCouncilError);
    expect(lines().map((l) => l["provider"])).toEqual(["alfa", "beta"]);
    const council = err as IncompleteCouncilError;
    expect(JSON.stringify(council.unavailable)).not.toContain(fakeKey);
    expect(council.message).not.toContain(fakeKey);
    expect(council.unavailable).toContainEqual({ provider: "beta", reason: "en ren streng" });
    expect(council.budgetStop).toBeUndefined();
  });

  it("også et medlem som feiler senere (kritikk i runde 2, revisjon i runde 3) logges med runden - og blir med i rådet", async () => {
    const lateFailures = {
      complete: async (input: CompleteInput) => {
        const provider = input.provider ?? "syntese";
        const system = input.request.system ?? "";
        if (provider === "alfa" && system.includes("Du får de andre")) throw new Error(`503 overloaded ${fakeKey}`);
        if (provider === "alfa" && system.includes("Du får kritikk")) throw new BudgetExceededError("hard_blocked", 999);
        const both = JSON.stringify({ decision: "ja", supporting_models: ["alfa", "ok"], dissenting_models: [], risk_summary: "lav", confidence: 70 });
        return { text: provider === "syntese" ? both : answer, usage: { input_tokens: 1, output_tokens: 1 }, provider, model: "m", latency_ms: 1 };
      }
    } as unknown as ModelGateway;
    const result = await new AiCouncil(lateFailures, fakePool()).run({ tenant_id: "t-pcfix2", decision_context: "spørsmål", members: ["alfa", "ok"] } as Parameters<AiCouncil["run"]>[0]);
    expect(result.supporting_models).toEqual(["alfa", "ok"]);
    const logged = lines();
    expect(logged.map((l) => [l["provider"], l["round"]])).toEqual([["alfa", 2], ["alfa", 3]]);
    expect(String(logged[0]!["error"])).toContain("503 overloaded");
    expect(JSON.stringify(logged)).not.toContain(fakeKey);
    expect(JSON.stringify(logged)).not.toContain("999");
  });
});

describe("systemets leverandørnavn vinner over navnet i modellens svar", () => {
  it("et medlem kan ikke gi seg et annet navn i runde 1 eller 3: syntesen kjenner det, og loggen har bare systemets navn", async () => {
    const injected = `injisert-${fakeKey}`;
    const claiming = JSON.stringify({ ...JSON.parse(answer) as object, provider: injected });
    const stub = {
      complete: async (input: CompleteInput) => {
        const provider = input.provider ?? "syntese";
        const system = input.request.system ?? "";
        if (provider === "alfa" && system.includes("Du får de andre")) throw new Error("503 overloaded");
        const both = JSON.stringify({ decision: "ja", supporting_models: ["alfa", "ok"], dissenting_models: [], risk_summary: "lav", confidence: 70 });
        return { text: provider === "syntese" ? both : claiming, usage: { input_tokens: 1, output_tokens: 1 }, provider, model: "m", latency_ms: 1 };
      }
    } as unknown as ModelGateway;
    const result = await new AiCouncil(stub, fakePool()).run({ tenant_id: "t-pcfix2", decision_context: "spørsmål", members: ["alfa", "ok"] } as Parameters<AiCouncil["run"]>[0]);
    expect(result.supporting_models).toEqual(["alfa", "ok"]);
    expect(lines().map((l) => [l["provider"], l["round"]])).toEqual([["alfa", 2]]);
    expect(JSON.stringify(result)).not.toContain("injisert");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("injisert");
  });
});

describe("budsjettstopp følger med IncompleteCouncilError", () => {
  it("månedsbudsjettet går foran Claude-kreditten, uansett rekkefølge", async () => {
    for (const members of [["alfa", "beta"], ["beta", "alfa"]]) {
      const err = await run({ alfa: claude(), beta: new BudgetExceededError("hard_blocked", 999) }, members).then(() => undefined, (e: unknown) => e) as IncompleteCouncilError;
      expect(err.budgetStop, members.join()).toBeInstanceOf(BudgetExceededError);
    }
  });

  it("kun Claude-kreditten: den bæres videre", async () => {
    const err = await run({ alfa: claude(), beta: new Error("x") }, ["alfa", "beta"]).then(() => undefined, (e: unknown) => e) as IncompleteCouncilError;
    expect(err.budgetStop).toBeInstanceOf(ClaudeBudgetBlockedError);
  });

  it("krever alle fem (requireAllFive): også da bæres budsjettstoppet", async () => {
    const err = await run({ alfa: new BudgetExceededError("needs_approval", 1) }, ["alfa", "ok"], { requireAllFive: true }).then(() => undefined, (e: unknown) => e) as IncompleteCouncilError;
    expect(err).toBeInstanceOf(IncompleteCouncilError);
    expect(err.budgetStop).toBeInstanceOf(BudgetExceededError);
    expect(lines().map((l) => l["provider"])).toEqual(["alfa"]);
  });
});
