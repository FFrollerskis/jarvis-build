import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { JobContract } from "@jarvis/contracts";
import { MemoryTraceSink, ModelGateway, NoEligibleProviderError, type ToolExecutor } from "@jarvis/model-gateway";
import { ProviderError, type ModelProviderAdapter, type ModelRequest, type ModelResult, type ToolCallRequest, type ToolResultMessage } from "@jarvis/provider-adapters";
import type { ClaimedTask, JobContext } from "@jarvis/tasks";
import type { MeshToolMapping } from "@jarvis/tool-gateway";
import { executiveHandler } from "../src/executive.ts";

/**
 * WP-SECFIX5b: jobbens sensitivitetsnivå er det høyeste av det kontrakten oppgir og det innholdet (prompt, tittel, minnerom) klassifiseres til, på ALLE ruter og modellvalg. En innsendt jobb uten `sensitivity` må ikke
 * dermed regnes som fri til sky og betalte modeller. Ekte `ModelGateway` med skriptede adaptere: det adapteren faktisk mottar er det eneste som forlater maskinen. Den lokale modellen slås av i nedetidstestene, for da
 * er sky-ruten det eneste alternativet til å feile.
 */

function fakePool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

type Recording = ModelProviderAdapter & { requests: ModelRequest[] };

/** Svarer med tekst; med verktøy i requesten ber den først om ett kall, så den får se resultatet i runde 2. */
function recording(name: string, model: string, up: boolean): Recording {
  const requests: ModelRequest[] = [];
  const next = (req: ModelRequest): ModelResult => {
    requests.push(JSON.parse(JSON.stringify(req)) as ModelRequest);
    const usage = { input_tokens: 1, output_tokens: 1 };
    if (req.tools !== undefined && req.tool_exchanges === undefined) {
      const call: ToolCallRequest = { tool_call_id: "c1", tool_name: "read_calendar_today", arguments: {}, provider: name, model };
      return { text: "", provider: name, model, tool_calls: [call], usage, latency_ms: 1 } as unknown as ModelResult;
    }
    return { text: "Ferdig.", provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  return { name, model, requests, available: () => up, complete: async (req: ModelRequest) => next(req), stream: async (req: ModelRequest) => next(req) } as unknown as Recording;
}

const TOOLS: MeshToolMapping[] = [
  { def: { name: "read_calendar_today", description: "Les kalender", input_schema: { type: "object", properties: {}, required: [], additionalProperties: false } }, tool_id: "calendar", action: "read_events" } as unknown as MeshToolMapping
];
const executor: ToolExecutor = {
  async execute(c): Promise<ToolResultMessage> {
    return { tool_call_id: c.tool_call_id, tool_name: c.tool_name, execution_id: "e", success: true, output: { events: ["standup 09:00"] }, at: new Date().toISOString() };
  }
};
const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

function job(data: Record<string, unknown>, extra: { goal?: string; spaces?: string[] } = {}): ClaimedTask {
  return {
    task_id: "task-sens-1", tenant_id: "tenant-personal", attempts: 1, checkpoint: null,
    contract: {
      goal: extra.goal ?? "Rapport", owner_person_id: "person-tobias", tenant_id: "tenant-personal", allowed_memory_spaces: extra.spaces ?? [], allowed_tools: ["calendar"],
      input: { data: { purpose: "REASON", ...data }, trust_level: "internal", provenance: "api" }
    } as unknown as JobContract
  };
}

let logSpy: ReturnType<typeof vi.spyOn> | undefined;
let errorSpy: ReturnType<typeof vi.spyOn> | undefined;
afterEach(() => { logSpy?.mockRestore(); errorSpy?.mockRestore(); logSpy = undefined; errorSpy = undefined; });

interface Setup { localUp?: boolean; route?: { provider: string; model: string } | null; tool?: ToolExecutor }

function setup({ localUp = true, route = null, tool = executor }: Setup = {}) {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const cloud = recording("anthropic", "claude-sonnet-5-5", true);
  const local = recording("gemma_local", "llama3.1:8b", localUp);
  const gateway = new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers: [cloud, local] });
  const completeSpy = vi.spyOn(gateway, "complete");
  const handler = executiveHandler({ gateway, tools: { all: TOOLS, executorFor: () => tool }, toolTurnRoute: route });
  return { cloud, local, handler, completeInputs: () => completeSpy.mock.calls.map((c) => c[0]) };
}

const HEALTH = "Jeg har diabetes og må få oppfølgingsplanen oppsummert.";
const DEBT = "Jeg har 400 000 kr i gjeld og har fått inkassovarsel. Lag en plan.";
const BENIGN = "Oppsummer en oppskrift på pannekaker.";
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };

/** [navn, jobb] - alle er lokal-only, med og uten verktøy. */
const SENSITIVE: ReadonlyArray<[string, ClaimedTask]> = [
  ["helse i prompten", job({ prompt: HEALTH })],
  ["gjeld i prompten", job({ prompt: DEBT })],
  ["helse kun i tittelen", job({ prompt: BENIGN }, { goal: "Spørsmål om diabetesen min" })],
  ["helse-rommet, ufarlig tekst", job({ prompt: BENIGN }, { spaces: ["health"] })],
  ["innhold som liste av deler", job({ prompt: [{ type: "text", text: HEALTH }] })],
  ["oppgitt nivå lavere enn innholdet", job({ prompt: HEALTH, sensitivity: "PRIVATE" })],
  ["oppgitt nivå lavt, gjeld i teksten", job({ prompt: DEBT, sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" })],
  ["oppgitt nivå ulesbart", job({ prompt: BENIGN, sensitivity: "hemmelig" })],
  ["helse i prompten, med verktøy", job({ prompt: HEALTH, tools: true })],
  ["gjeld i prompten, med verktøy", job({ prompt: DEBT, tools: true })],
  ["helse kun i tittelen, med verktøy", job({ prompt: BENIGN, tools: true }, { goal: "Spørsmål om diabetesen min" })]
];

describe("WP-SECFIX5b: en jobb klassifiseres - ingen rute går forbi klassifiseringen", () => {
  it.each(SENSITIVE)("%s: kun lokal modell", async (_name, task) => {
    const { cloud, local, handler } = setup();
    await handler(task, ctx);
    expect(cloud.requests).toEqual([]);
    expect(local.requests.length).toBeGreaterThan(0);
  });

  it.each(SENSITIVE)("%s: den lokale modellen nede = jobben feiler, sky får ingenting", async (_name, task) => {
    const { cloud, handler } = setup({ localUp: false });
    await expect(handler(task, ctx)).rejects.toBeInstanceOf(NoEligibleProviderError);
    expect(cloud.requests).toEqual([]);
  });

  it("delegert jobb med skyrute og oppgitt PRIVATE: helse i teksten holder den lokal, også når den lokale modellen er nede", async () => {
    const task = job({ prompt: HEALTH, tools: true, sensitivity: "PRIVATE", delegated_from_chat: true, cloud_tool_turns_allowed: true });
    const up = setup({ route: ROUTE });
    const result = await up.handler(task, ctx);
    expect(up.cloud.requests).toEqual([]);
    expect(result["route"]).toBeUndefined();
    const down = setup({ route: ROUTE, localUp: false });
    await expect(down.handler(task, ctx)).rejects.toBeInstanceOf(NoEligibleProviderError);
    expect(down.cloud.requests).toEqual([]);
  });

  it("delegert jobb med skyrute og oppgitt PRIVATE, ufarlig tekst: uendret - skyruten brukes", async () => {
    const { cloud, handler } = setup({ route: ROUTE });
    const result = await handler(job({ prompt: "Hva skjer i kalenderen?", tools: true, sensitivity: "PRIVATE", delegated_from_chat: true, cloud_tool_turns_allowed: true }), ctx);
    expect(cloud.requests.length).toBeGreaterThan(0);
    expect(result["route"]).toBe("cloud");
  });

  it("ufarlig jobb uten oppgitt nivå: uendret - fortsatt udefinert (ikke «PUBLIC»), og skyen kan brukes når den lokale er nede", async () => {
    const up = setup();
    await up.handler(job({ prompt: BENIGN }), ctx);
    expect(up.completeInputs()[0]).not.toHaveProperty("sensitivity");
    const down = setup({ localUp: false });
    await down.handler(job({ prompt: BENIGN }), ctx);
    expect(down.cloud.requests).toHaveLength(1);
  });

  it("oppgitt nivå senkes aldri: SECRET_RESTRICTED med ufarlig tekst går aldri til sky", async () => {
    const { cloud, handler } = setup({ localUp: false });
    await expect(handler(job({ prompt: BENIGN, sensitivity: "SECRET_RESTRICTED" }), ctx)).rejects.toBeInstanceOf(NoEligibleProviderError);
    expect(cloud.requests).toEqual([]);
  });

  it("forretningsrommet hever en ufarlig jobb (myk preferanse for lokal modell, ingen lås)", async () => {
    const { handler, completeInputs } = setup();
    await handler(job({ prompt: BENIGN }, { spaces: ["business"] }), ctx);
    expect(completeInputs()[0]?.sensitivity).toBe("BUSINESS_CONFIDENTIAL");
  });

  it("delegert jobb med skyrute: ord i tittelen som velger et finansverktøy holder den lokal, også når prompten er nøytral", async () => {
    const { cloud, handler } = setup({ route: ROUTE });
    const task = job({ prompt: "Hva skjer i kalenderen?", tools: true, sensitivity: "PRIVATE", delegated_from_chat: true, cloud_tool_turns_allowed: true }, { goal: "Abonnementene mine" });
    const result = await handler(task, ctx);
    expect(result["route"]).toBeUndefined();
    expect(cloud.requests).toEqual([]);
  });

  it("delegert jobb uten oppgitt nivå: skyruten brukes fortsatt ikke (et klassifisert nivå erstatter ikke det kontrakten må oppgi)", async () => {
    const { cloud, handler } = setup({ route: ROUTE });
    const result = await handler(job({ prompt: "Hva skjer i kalenderen?", tools: true, delegated_from_chat: true, cloud_tool_turns_allowed: true }), ctx);
    expect(result["route"]).toBeUndefined();
    expect(cloud.requests).toEqual([]);
  });

  it("binærdata i en bildedel klassifiseres ikke som tekst", async () => {
    const { handler, completeInputs } = setup();
    await handler(job({ prompt: [{ type: "text", text: BENIGN }, { type: "image", media_type: "image/png", data: "aGVp+diabetes+aGVp" }] }), ctx);
    expect(completeInputs()[0]).not.toHaveProperty("sensitivity");
  });
});

/** Et minnesøk-resultat (formen `MemoryRetriever.search()` gir) med ett treff på det oppgitte nivået. */
const memoryResult = (sensitivity: "normal" | "special"): ToolExecutor => ({
  async execute(c): Promise<ToolResultMessage> {
    const item = { memory_item_id: "m1", kind: "item", subject: "tobias.noe", content: "Liker å gå på ski", type: "semantic", space: "personal", sensitivity };
    return { tool_call_id: c.tool_call_id, tool_name: c.tool_name, execution_id: "e", success: true, output: [item], at: new Date().toISOString(), source: "memory.search", trust: "internal" };
  }
});

describe("WP-SECFIX5b: svaret merkes med nivået til dataene det bygger på", () => {
  const TOOL_JOB = { prompt: "Hva skjer i kalenderen?", tools: true, sensitivity: "PRIVATE" };

  it("effektivt nivå SECRET_RESTRICTED: resultatet merkes, også når modellens svar ikke nevner noe", async () => {
    const { handler } = setup();
    expect((await handler(job({ prompt: HEALTH }), ctx))["restricted"]).toBe(true);
    expect((await handler(job({ prompt: HEALTH, tools: true }), ctx))["restricted"]).toBe(true);
  });

  it("ufarlig jobb: resultatet har ikke feltet (uendret form)", async () => {
    const { handler } = setup({ tool: memoryResult("normal") });
    expect(await handler(job({ prompt: BENIGN }), ctx)).not.toHaveProperty("restricted");
    expect(await handler(job(TOOL_JOB), ctx)).not.toHaveProperty("restricted");
  });

  it("lokal runde som leser et særlig sensitivt minne: resultatet merkes", async () => {
    const { handler } = setup({ tool: memoryResult("special") });
    expect((await handler(job(TOOL_JOB), ctx))["restricted"]).toBe(true);
  });

  it("lokal reserve etter at skyruten feilet: et særlig sensitivt minne i reserven merker resultatet", async () => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = recording("anthropic", "claude-sonnet-5-5", true);
    const fail = async (): Promise<never> => { throw new ProviderError("anthropic", "timeout", "nede"); };
    Object.assign(down, { complete: fail, stream: fail });
    const local = recording("gemma_local", "llama3.1:8b", true);
    const gateway = new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers: [down, local] });
    const handler = executiveHandler({ gateway, tools: { all: TOOLS, executorFor: () => memoryResult("special") }, toolTurnRoute: ROUTE });
    const result = await handler(job({ ...TOOL_JOB, delegated_from_chat: true, cloud_tool_turns_allowed: true }), ctx);
    expect(result["route"]).toBe("local_fallback");
    expect(result["restricted"]).toBe(true);
  });

  it("standardruten betjent av en skymodell: treffet holdes tilbake, så svaret bygger ikke på det og merkes ikke", async () => {
    const { handler, cloud } = setup({ localUp: false, tool: memoryResult("special") });
    const result = await handler(job(TOOL_JOB), ctx);
    expect(cloud.requests.length).toBeGreaterThan(0);
    expect(String(result["text"])).toContain("holdt tilbake");
    expect(result).not.toHaveProperty("restricted");
  });

  it("skyruten: treffet holdes tilbake fra skymodellen, så svaret bygger ikke på det og merkes ikke", async () => {
    const { handler, cloud } = setup({ route: ROUTE, tool: memoryResult("special") });
    const result = await handler(job({ ...TOOL_JOB, delegated_from_chat: true, cloud_tool_turns_allowed: true }), ctx);
    expect(result["route"]).toBe("cloud");
    expect(cloud.requests.length).toBeGreaterThan(0);
    expect(String(result["text"])).toContain("holdt tilbake");
    expect(result).not.toHaveProperty("restricted");
  });
});
