import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import type { ContextBuilder, MessageStore } from "@jarvis/core";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { MemoryTraceSink, ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import { ProviderError, type ModelProviderAdapter, type ModelRequest, type ModelResult, type StreamHandler, type ToolCallRequest } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import {
  KnowledgeSearchTransport,
  MemorySearchTransport,
  MeshToolExecutor,
  buildToolManifest,
  firstWaveTools,
  homeAssistantTools,
  knowledgeToolDefinitions,
  memoryToolDefinitions,
  resolveModelToolSurface,
  type ConfirmationGate,
  type ToolDefinition,
  type ToolGateway,
  type TurnContext
} from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-SECFIX29: ord fra det som ble lest opp i de siste talte turene teller ikke som eierens ord. «Lest opp» er alt klienten fikk (hver modellrunde), ikke bare det lagrede sluttsvaret, og kan det ikke avgjøres
 * (omstart, en annen tur imellom, avbrutt eller ufullført tur) går ingen talte ord uten bekreftelse. Ekte samtalemotor, ekte modell-løkke og ekte verktøyutfører; bare lagre og leverandør er falske.
 */
const LIMITS = { max_tools_per_round: 6, max_schema_tokens: 1500, max_rounds: 4, max_calls_per_round: 3, max_total_calls: 8 };
const voice: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "voice", auth_strength: "active" };
const web: IdentityContext = { ...voice, channel: "web" };

const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
const definitions: ToolDefinition[] = firstWaveTools({}, {
  additionalTools: [
    ...homeAssistantTools({ invoke: async () => ({}) } as never),
    ...memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
    ...knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never)),
    ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw))),
    ...runRateToolDefinitions(new RunRateTransport({} as never))
  ]
});
const manifest = buildToolManifest(definitions);
const surface = resolveModelToolSurface({ list: () => definitions } as unknown as ToolGateway, { includeChatReadTier: true });
const mapped = (key: string) => surface.find((m) => `${m.tool_id}.${m.action}` === key)!;

type Row = { message_id: string; role: "user" | "assistant"; content: string; tainted?: boolean; taint_sources?: string[] };
/** Én modellrunde: teksten som strømmes, eventuelt et verktøykall (med `callFirst` meldes kallet før teksten), og eventuelt et brudd etter teksten. */
type Step = { text?: string; call?: [string, Record<string, unknown>]; callFirst?: boolean; abort?: AbortController; fail?: "cancelled" | "stream_interrupted" };

function world(rows: Row[] = []) {
  const steps: Step[] = [];
  const executed: Array<{ key: string; parameters: Record<string, unknown> }> = [];
  const asked: Array<{ key: string; parameters: Record<string, unknown> }> = [];
  /** Settes for en tur der lagringen av svaret feiler etter at teksten er sendt. */
  const faults = { assistantSave: false };
  const messages = {
    save: async (_identity: IdentityContext, role: Row["role"], content: string, options?: { taint?: { sources: string[] } }) => {
      if (role === "assistant" && faults.assistantSave) throw new Error("fixture: lagringen feilet");
      const message_id = `m-${rows.length}`;
      rows.push({ message_id, role, content, ...(options?.taint ? { tainted: true, taint_sources: options.taint.sources } : {}) });
      return message_id;
    },
    history: async () => rows.map((row) => ({ ...row })),
    markTurnRestricted: async () => true,
    markRestricted: async () => true,
    lastContextReset: async () => null
  } as unknown as MessageStore;
  const context = { build: async () => ({ history: rows.map((row) => ({ ...row })), open_tasks: [] }) } as unknown as ContextBuilder;

  let seq = 0;
  const respond = (emit: StreamHandler | undefined): ModelResult => {
    const step = steps.shift() ?? { text: "Greit." };
    seq += 1;
    const calls: ToolCallRequest[] = step.call ? [{ tool_call_id: `c-${seq}`, tool_name: mapped(step.call[0]).def.name, arguments: step.call[1], provider: "gemma_local", model: "local-model" }] : [];
    const announce = () => { for (const call of calls) emit?.({ type: "tool_call_complete", call }); };
    if (step.callFirst) announce();
    if (step.text) emit?.({ type: "text_delta", text: step.text });
    if (!step.callFirst) announce();
    step.abort?.abort();
    if (step.fail) throw new ProviderError("gemma_local", step.fail, "fixture");
    return { text: step.text ?? "", provider: "gemma_local", model: "local-model", usage: { input_tokens: 1, output_tokens: 1 }, latency_ms: 1, ...(calls.length ? { tool_calls: calls } : {}) } as unknown as ModelResult;
  };
  const adapter = {
    name: "gemma_local",
    model: "local-model",
    available: () => true,
    complete: async (_request: ModelRequest) => respond(undefined),
    stream: async (_request: ModelRequest, onEvent: StreamHandler) => respond(onEvent)
  } as unknown as ModelProviderAdapter;
  const pool = {
    connect: async () => ({ query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined })
  } as unknown as pg.Pool;
  const gateway = new ModelGateway({ pool, trace: new MemoryTraceSink(), providers: [adapter] });

  const toolGateway = {
    execute: async (request: { tool_id: string; action: string; parameters: Record<string, unknown> }) => {
      executed.push({ key: `${request.tool_id}.${request.action}`, parameters: request.parameters });
      return { ok: true as const, data: { fine: true }, output_trust: "untrusted" as const, deduplicated: false };
    }
  } as unknown as ToolGateway;
  const gate: ConfirmationGate = {
    checkAndConsume: async (call) => {
      asked.push({ key: `${call.tool_id}.${call.action}`, parameters: call.parameters });
      return { ok: false, reason: "confirmation_required", confirmation_id: `conf-${asked.length}` };
    }
  };
  const conversation = new ConversationEngine({
    messages, context, gateway, tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    tools: {
      definitions: surface.map((m) => m.def),
      executorFor: (identity: IdentityContext, turn?: TurnContext): ToolExecutor => new MeshToolExecutor(toolGateway, identity as never, 20_000, surface, turn, { manifest, confirmations: gate }),
      select: () => ({ definitions: ["email.read_inbox", "calendar.read_events", "brave_search.web_search"].map((key) => mapped(key).def), limits: LIMITS })
    }
  });

  /** En talt tur fra tale-gatewayen (merket som live transkripsjon), med eller uten strømming til klienten. */
  const say = (text: string, turn: Step[], options: { identity?: IdentityContext; stream?: boolean; signal?: AbortSignal; heard?: string[]; tools?: string[] } = {}) => {
    steps.length = 0;
    steps.push(...turn);
    const onToken = options.stream === false ? undefined : (token: string) => void options.heard?.push(token);
    const onToolCall = options.stream === false ? undefined : (name: string) => void options.tools?.push(name);
    return conversation.handle(options.identity ?? voice, text, onToken, options.signal, undefined, onToolCall, { live_transcript: true });
  };
  const searches = () => executed.filter((e) => e.key === "brave_search.web_search").map((e) => e.parameters);
  const cards = () => asked.filter((a) => a.key === "brave_search.web_search").map((a) => a.parameters);
  return { rows, say, searches, cards, faults };
}

/** En tur som leser e-posten: noe sies før verktøykall nummer to, noe annet til slutt. */
const reading = (middle: string, final: string): Step[] => [
  { call: ["email.read_inbox", {}] },
  { text: middle, call: ["calendar.read_events", {}] },
  { text: final }
];
const lookup = (query: string): Step[] => [{ call: ["brave_search.web_search", { query }] }, { text: "Ferdig." }];

type World = ReturnType<typeof world>;
/** Ordet søkes opp i en ny talt tur: `true` = bekreftelse (ingenting sendt), `false` = ordene gikk uten bekreftelse. */
async function needsApproval(w: World, word: string): Promise<boolean> {
  await w.say(word, lookup(word));
  if (w.cards().length > 0) {
    expect(w.searches()).toEqual([]);
    return true;
  }
  expect(w.searches()).toEqual([{ query: word }]);
  return false;
}

vi.spyOn(console, "log").mockImplementation(() => undefined);
vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("ord fra det som ble lest opp i forrige tur", () => {
  it("et ord fra en tidligere modellrunde (strømmet, ikke i det lagrede svaret) krever bekreftelse", async () => {
    const w = world();
    const heard: string[] = [];
    await w.say("les e-posten fra naboen", reading("Naboen bor i Storgata. ", "Det var alt."), { heard });
    expect(heard.join("")).toContain("Storgata");
    expect(w.rows.filter((r) => r.role === "assistant").map((r) => r.content).join(" ")).not.toContain("Storgata");
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });

  it("to runder uten skilletegn mellom seg: siste ord i den første regnes fortsatt for seg", async () => {
    const w = world();
    const tools: string[] = [];
    await w.say("les e-posten fra naboen", reading("Naboen bor i Storgata", "Dette var alt."), { tools });
    expect(tools).toEqual([mapped("email.read_inbox").def.name, mapped("calendar.read_events").def.name]);
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });

  it("et ord delt over to runder regnes også sammenskrevet, slik det leses opp", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Naboen bor i Stor", "gata."));
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });

  it("et ord fra siste runde krever bekreftelse", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Jeg ser etter. ", "Naboen bor i Storgata."));
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });

  it("et ord som ikke ble lest opp går uten bekreftelse", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Naboen bor i Storgata. ", "Det var alt."));
    expect(await needsApproval(w, "Bergen")).toBe(false);
  });

  it("uten strømming: ordene i det returnerte svaret krever bekreftelse, andre ord går", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Jeg ser etter. ", "Naboen bor i Storgata."), { stream: false });
    expect(await needsApproval(w, "Storgata")).toBe(true);
    const other = world();
    await other.say("les e-posten fra naboen", reading("Jeg ser etter. ", "Naboen bor i Storgata."), { stream: false });
    expect(await needsApproval(other, "Bergen")).toBe(false);
  });

  it("etter en melding med en hemmelighet: tillegget klienten fikk regnes med som opplest, andre ord går", async () => {
    const secret = `ghp_${"d".repeat(36)}`;
    const after = async () => {
      const w = world();
      const heard: string[] = [];
      await w.say(`lagre denne ${secret}`, [{ text: "Greit." }], { heard });
      expect(heard.join("")).toContain("hemmelighet");
      return w;
    };
    expect(await needsApproval(await after(), "hemmelighet")).toBe(true);
    expect(await needsApproval(await after(), "Bergen")).toBe(false);
  });
});

describe("kan det ikke avgjøres hva som ble lest opp, krever alle talte ord bekreftelse", () => {
  it("etter omstart eller på en annen instans", async () => {
    const first = world();
    await first.say("les e-posten fra naboen", reading("Naboen bor i Storgata. ", "Det var alt."));
    expect(await needsApproval(world(first.rows), "Bergen")).toBe(true);
  });

  it("en skrevet tur imellom", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Naboen bor i Storgata. ", "Det var alt."));
    await w.say("greit, takk", [{ text: "Vær så god." }], { identity: web });
    expect(await needsApproval(w, "Bergen")).toBe(true);
  });

  it("forrige tur ble avbrutt underveis", async () => {
    const w = world();
    const abort = new AbortController();
    await w.say("les e-posten fra naboen", [{ call: ["email.read_inbox", {}] }, { text: "Naboen bor i Storgata.", abort, fail: "cancelled" }], { signal: abort.signal });
    expect(await needsApproval(w, "Bergen")).toBe(true);
  });

  it("klienten forsvant, selv om modellen rakk å svare ferdig", async () => {
    const w = world();
    const abort = new AbortController();
    await w.say("les e-posten fra naboen", [{ text: "Naboen bor i Storgata.", abort }], { signal: abort.signal });
    expect(await needsApproval(w, "Bergen")).toBe(true);
  });

  it("leverandøren avbrøt forrige tur uten at klienten gjorde det", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", [{ text: "Naboen bor i Storgata.", fail: "cancelled" }]);
    expect(await needsApproval(w, "Bergen")).toBe(true);
  });

  it("strømmen fra forrige tur brøt", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", [{ text: "Naboen bor i Storgata.", fail: "stream_interrupted" }]);
    expect(await needsApproval(w, "Bergen")).toBe(true);
  });

  it("forrige tur har fått et svar til etterpå (for eksempel en levering fra en bakgrunnsjobb)", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Naboen bor i Storgata. ", "Det var alt."));
    w.rows.push({ message_id: "m-delivery", role: "assistant", content: "Jobben er ferdig." });
    expect(await needsApproval(w, "Bergen")).toBe(true);
  });
});

/** En kort replikk mellom: «takk» uten verktøy. */
const thanks = (w: World) => w.say("takk", [{ text: "Vær så god." }]);
const readNeighbour = (w: World) => w.say("les e-posten fra naboen", reading("Jeg ser etter. ", "Naboen bor i Storgata."));

describe("eldre lyd kan fortsatt spilles: de tre siste talte turene regnes som lest opp", () => {
  it.each([1, 2])("etter %i korte replikker krever ord fra opplesningen fortsatt bekreftelse", async (between) => {
    const w = world();
    await readNeighbour(w);
    for (let i = 0; i < between; i += 1) await thanks(w);
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });

  it("fire turer senere teller opplesningen ikke lenger", async () => {
    const w = world();
    await readNeighbour(w);
    for (let i = 0; i < 3; i += 1) await thanks(w);
    expect(await needsApproval(w, "Storgata")).toBe(false);
  });

  it("en avbrutt tur teller med i de siste turene", async () => {
    const w = world();
    const abort = new AbortController();
    await thanks(w);
    await w.say("les e-posten fra naboen", [{ text: "Naboen bor i Storgata.", abort, fail: "cancelled" }], { signal: abort.signal });
    await thanks(w);
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });

  it("en tur som feilet etter at teksten var sendt teller med i de siste turene", async () => {
    const w = world();
    await thanks(w);
    w.faults.assistantSave = true;
    await expect(w.say("les e-posten fra naboen", [{ text: "Naboen bor i Storgata." }])).rejects.toThrow("fixture");
    w.faults.assistantSave = false;
    await thanks(w);
    expect(await needsApproval(w, "Storgata")).toBe(true);
  });
});

describe("skillet mellom modellrundene settes også når verktøyet utføres", () => {
  it("meldes kallet før teksten, regnes rundens siste ord fortsatt for seg", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", [{ call: ["email.read_inbox", {}] }, { text: "Naboen bor i Lom", call: ["calendar.read_events", {}], callFirst: true }, { text: "Dette var alt." }]);
    expect(await needsApproval(w, "Lom")).toBe(true);
  });

  it("et gjentatt kall som ikke utføres på nytt, skiller fortsatt rundene når det meldes", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", [{ call: ["email.read_inbox", {}] }, { text: "Naboen bor i Lom", call: ["email.read_inbox", {}] }, { text: "Dette var alt." }]);
    expect(await needsApproval(w, "Lom")).toBe(true);
  });

  it("uten ordet i opplesningen går det samme søket uten bekreftelse", async () => {
    const w = world();
    await w.say("les e-posten fra naboen", [{ call: ["email.read_inbox", {}] }, { text: "Naboen bor i byen", call: ["calendar.read_events", {}], callFirst: true }, { text: "Dette var alt." }]);
    expect(await needsApproval(w, "Lom")).toBe(false);
  });
});

describe("vanlige talte oppslag etter en opplesning går fortsatt uten bekreftelse", () => {
  it.each<[string, string]>([
    ["Du har to nye e-poster fra naboen. Vil du ha detaljene?", "vær i Bergen"],
    ["Møtet med leverandøren er flyttet til torsdag.", "togtider til Drammen"],
    ["Jeg har lagt det inn i kalenderen din.", "åpningstider for biblioteket"],
    ["Det var alt fra innboksen. Vil du at jeg skal svare?", "oppskrift på fiskesuppe"],
    ["Strømregningen forfaller snart, og den betales med avtalegiro.", "beste turløyper i Nordmarka"],
    ["Det er en fin dag, og jeg har satt på kaffen til deg.", "konserter i Trondheim i helga"],
    ["Ja, det stemmer: møtet starter etter lunsj.", "middagsforslag med torsk"]
  ])("etter «%s»: «%s»", async (reply, query) => {
    const w = world();
    await w.say("les e-posten fra naboen", reading("Jeg ser etter. ", reply));
    expect(await needsApproval(w, query)).toBe(false);
  });
});
