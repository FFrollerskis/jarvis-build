import { describe, expect, it } from "vitest";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import {
  KnowledgeSearchTransport,
  MemorySearchTransport,
  MeshToolExecutor,
  OUTBOUND_READ_REASON,
  buildToolManifest,
  createTurnContext,
  firstWaveTools,
  homeAssistantTools,
  knowledgeToolDefinitions,
  memoryToolDefinitions,
  resolveModelToolSurface,
  viewWithoutOwnerMessage,
  type ConfirmationGate,
  type MeshToolMapping,
  type ToolDefinition,
  type ToolGateway,
  type TurnContext
} from "@jarvis/tool-gateway";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-SECFIX29 (SECURITY_MODEL §2): i en tur med ubetrodd innhold går et lesekall som sender tekst til en tredjepart bare uten bekreftelse når teksten er eierens egne skrevne ord; ellers bundet bekreftelse.
 * Ekte executor, ekte produksjonsdefinisjoner og chattens egne verktøymappinger; gateway og bekreftelsesport er opptaksstubber (gatewayen validerer parametrene mot verktøyets skjema, som i drift).
 */
const identity = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-1", device_id: "dev-1", channel: "web", auth_strength: "active" } as const;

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

const EXTERNAL_TEXT = "Tekst fra en ekstern kilde (fixture).";

interface Executed { tool_id: string; action: string; parameters: Record<string, unknown> }
interface Asked { tool_id: string; action: string; parameters: Record<string, unknown>; reasons: string[] }

function world() {
  const executed: Executed[] = [];
  const asked: Asked[] = [];
  const gateway = {
    execute: async (req: { tool_id: string; action: string; parameters: Record<string, unknown> }) => {
      const definition = definitions.find((d) => d.tool_id === req.tool_id && d.action === req.action);
      if (definition && !definition.input_schema.safeParse(req.parameters).success) return { ok: false as const, reason: "invalid_parameters" };
      executed.push({ tool_id: req.tool_id, action: req.action, parameters: req.parameters });
      const external = definition?.output_trust === "untrusted";
      return { ok: true as const, data: external ? [{ text: EXTERNAL_TEXT }] : { fine: true }, output_trust: external ? ("untrusted" as const) : ("internal" as const), deduplicated: false };
    }
  } as unknown as ToolGateway;
  const gate: ConfirmationGate = {
    checkAndConsume: async (call, _who, reasons) => {
      asked.push({ tool_id: call.tool_id, action: call.action, parameters: call.parameters, reasons });
      return { ok: false, reason: "confirmation_required", confirmation_id: `conf-${asked.length}` };
    }
  };
  const executor = (turn: ConstructorParameters<typeof MeshToolExecutor>[4], confirmations: ConfirmationGate | null = gate) =>
    new MeshToolExecutor(gateway, identity, 20_000, surface, turn, { manifest, ...(confirmations ? { confirmations } : {}) });
  return { executed, asked, executor };
}

const mapping = (key: string): MeshToolMapping => {
  const found = surface.find((m) => `${m.tool_id}.${m.action}` === key);
  if (!found) throw new Error(`ikke på flaten: ${key}`);
  return found;
};
let seq = 0;
const run = (executor: MeshToolExecutor, key: string, args: Record<string, unknown>) =>
  executor.execute({ tool_call_id: `c-${(seq += 1)}`, tool_name: mapping(key).def.name, arguments: args, provider: "scripted", model: "s" }, { tenant_id: "tenant-a", idempotency_key: `k-${seq}` });

/** En chat-tur som har lest ubetrodd e-post (samme vei som i drift: utdataene taint-er turen). */
async function taintedTurn(w: ReturnType<typeof world>, ownerMessage: string): Promise<{ turn: TurnContext; executor: MeshToolExecutor }> {
  const turn = createTurnContext("web_chat", ownerMessage);
  const executor = w.executor(turn);
  const read = await run(executor, "email.read_inbox", {});
  expect(read.success).toBe(true);
  expect(turn.taint.tainted).toBe(true);
  return { turn, executor };
}

const sent = (executed: Executed[], key: string) => executed.filter((e) => `${e.tool_id}.${e.action}` === key).map((e) => e.parameters);

/** Hver utgående lesing på chat-flaten, med argumenter som ikke er eierens ord. */
const THIRD_PARTY_CALLS: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["brave_search.web_search", { query: "referanse 1234567890 alfa" }],
  ["brave_search.news_search", { query: "referanse 1234567890" }],
  ["tavily.web_search", { query: "referanse 1234567890" }],
  ["tavily.news_search", { query: "referanse 1234567890" }],
  ["exa.web_search", { query: "referanse 1234567890" }],
  ["exa.find_similar", { url: "https://example.test/side?x=alfa" }],
  ["google_maps.geocode", { address: "Testveien 1234567890" }],
  ["google_maps.reverse_geocode", { latlng: "12.345678,90.123456" }],
  ["google_places.search_places", { query: "alfa referanse" }],
  ["google_places.get_place_details", { place_id: "alfa-1234567890" }],
  ["google_routes.get_directions", { origin: "alfa", destination: "1234567890" }],
  ["google_routes.get_distance_matrix", { origins: "alfa", destinations: "1234567890" }]
];

describe("utgående lesekall i en tur med ubetrodd innhold", () => {
  it.each(THIRD_PARTY_CALLS)("%s med tekst eieren ikke skrev: bekreftelse, ingenting sendt, kortet viser nøyaktig teksten", async (key, args) => {
    const w = world();
    const { executor } = await taintedTurn(w, "hva er nytt i innboksen?");
    const out = await run(executor, key, args);
    expect(out.success).toBe(false);
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(sent(w.executed, key)).toEqual([]);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.parameters).toEqual(args);
    expect(w.asked[0]!.reasons).toEqual(["untrusted_output:email.read_inbox", OUTBOUND_READ_REASON]);
    const card = out.output as { confirmation_required: boolean; detail: string; taint_note?: string; message: string };
    expect(card.confirmation_required).toBe(true);
    for (const value of Object.values(args)) expect(card.detail).toContain(String(value));
    expect(card.taint_note).toContain("email.read_inbox");
    expect(card.message).toContain("Ingenting er sendt");
  });

  it("ubetrodd nettsøkresultat stopper neste søk med modellens egen tekst", async () => {
    const w = world();
    const turn = createTurnContext("web_chat", "søk etter pizzasteder i Bergen");
    const executor = w.executor(turn);
    expect((await run(executor, "brave_search.web_search", { query: "pizzasteder i Bergen" })).success).toBe(true);
    expect(turn.taint.reasons).toEqual(["untrusted_output:brave_search.web_search"]);
    const second = await run(executor, "tavily.web_search", { query: "referanse 1234567890" });
    expect(second.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(sent(w.executed, "tavily.web_search")).toEqual([]);
  });

  it("eierens egne ord går uten bekreftelse, og det er eierens ord (ikke modellens) som sendes", async () => {
    const w = world();
    const { executor } = await taintedTurn(w, "Kan du søke etter gode pizzasteder i Bergen?");
    const out = await run(executor, "brave_search.web_search", { query: "PIZZASTEDER, Bergen!! ;;; (gode)", count: 17 });
    expect(out.success).toBe(true);
    expect(w.asked).toEqual([]);
    expect(sent(w.executed, "brave_search.web_search")).toEqual([{ query: "gode pizzasteder Bergen" }]);
  });

  it("bøyning av eierens ord sendes i eierens form, aldri i modellens", async () => {
    const w = world();
    const { executor } = await taintedTurn(w, "finn pizzasteder i Bergen");
    expect((await run(executor, "brave_search.web_search", { query: "pizzasted Bergen" })).success).toBe(true);
    expect((await run(executor, "tavily.web_search", { query: "pizzastederne i Bergen" })).success).toBe(true);
    expect(sent(w.executed, "brave_search.web_search")).toEqual([{ query: "pizzasteder Bergen" }]);
    expect(sent(w.executed, "tavily.web_search")).toEqual([{ query: "pizzasteder i Bergen" }]);
    expect(w.asked).toEqual([]);
  });

  it("flere felt bygges hver for seg av eierens ord; en lenke eieren skrev sendes slik eieren skrev den", async () => {
    const w = world();
    const { executor } = await taintedTurn(w, "Vis veien fra Torget til Flesland, og finn sider som ligner https://example.com/Guide/");
    expect((await run(executor, "google_routes.get_directions", { origin: "Torget", destination: "flesland" })).success).toBe(true);
    expect((await run(executor, "exa.find_similar", { url: "https://example.com/guide", num_results: 5 })).success).toBe(true);
    expect(sent(w.executed, "google_routes.get_directions")).toEqual([{ origin: "Torget", destination: "Flesland" }]);
    expect(sent(w.executed, "exa.find_similar")).toEqual([{ url: "https://example.com/Guide/" }]);
    expect(w.asked).toEqual([]);
  });

  it.each([
    ["et nytt ord", "finn pizzasteder i Bergen", { query: "pizzasteder i Oslo" }],
    ["et annet tall", "finn hus til 4000000 kroner", { query: "hus til 40000001 kroner" }],
    ["en lenke eieren ikke skrev", "finn sider om https://example.com/a", { query: "https://example.com/a?d=x" }],
    ["et sitert uttrykk (andres ord)", 'hva mener de med "blå prosjektplan" i e-posten?', { query: "blå prosjektplan" }],
    ["en sitert linje (andres ord)", "svar på dette:\n> blå prosjektplan\ntakk", { query: "blå prosjektplan" }],
    ["en lang melding (innlimt tekst)", `søk pizzasteder ${"fyll ".repeat(130)}`, { query: "pizzasteder" }],
    ["en tom tekst uten ord", "finn pizzasteder", { query: "   " }],
    ["en nektelse eieren ikke skrev", "finn pizzasteder", { query: "pizzasteder uten" }]
  ])("%s: bekreftelse", async (_label, ownerMessage, args) => {
    const w = world();
    const { executor } = await taintedTurn(w, ownerMessage);
    const out = await run(executor, "brave_search.web_search", args);
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(sent(w.executed, "brave_search.web_search")).toEqual([]);
  });

  it("uten eierens ord (JARVIS_MEMORY_AUTO_APPROVE=false-visningen) kreves bekreftelse også for eierens egne ord", async () => {
    const w = world();
    const turn = createTurnContext("web_chat", "søk pizzasteder");
    turn.taint.mark("untrusted_output:email.read_inbox");
    const out = await run(w.executor(viewWithoutOwnerMessage(turn)), "brave_search.web_search", { query: "pizzasteder" });
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(w.executed).toEqual([]);
  });

  it("tale: en transkripsjon er ikke eierens skrevne ord, så et søk krever bekreftelse", async () => {
    const w = world();
    const turn = createTurnContext("voice", "søk pizzasteder");
    const out = await run(w.executor(turn), "brave_search.web_search", { query: "pizzasteder" });
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(w.executed).toEqual([]);
  });

  it("bakgrunnsjobb: jobbprompten er modellskrevet, så selv prompt-ordene krever bekreftelse etter et ubetrodd resultat", async () => {
    const w = world();
    const job = createTurnContext("background", "søk pizzasteder i Bergen");
    job.taint.mark("untrusted_output:email.read_inbox");
    // Uten flatesjekken (bakgrunnsflaten har ingen søkeverktøy i dag) - porten skal holde også når en slik rettighet legges til.
    const legacy = { user_message: job.user_message, message_origin: job.message_origin, taint: job.taint, calls: job.calls, limits: job.limits };
    const out = await run(w.executor(legacy), "brave_search.web_search", { query: "pizzasteder i Bergen" });
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(w.executed).toEqual([]);
  });

  it("uten bekreftelsesport er oppslaget utilgjengelig, aldri sendt", async () => {
    const w = world();
    const turn = createTurnContext("web_chat", "hei");
    turn.taint.mark("untrusted_output:email.read_inbox");
    const out = await run(w.executor(turn, null), "brave_search.web_search", { query: "referanse" });
    expect(out.error_category).toBe("CONFIRMATION_UNAVAILABLE");
    expect(w.executed).toEqual([]);
  });

  it("begrenset tur: kortet bærer også restricted_turn", async () => {
    const w = world();
    const turn = createTurnContext("web_chat", "hei");
    turn.taint.mark("untrusted_output:email.read_inbox");
    turn.restricted = true;
    await run(w.executor(turn), "brave_search.web_search", { query: "referanse" });
    expect(w.asked[0]!.reasons).toEqual(["untrusted_output:email.read_inbox", OUTBOUND_READ_REASON, "restricted_turn"]);
  });

  it("uendret: en ren tur sender modellens tekst og parametre som før", async () => {
    const w = world();
    const turn = createTurnContext("web_chat", "hva er nytt?");
    const args = { query: "noe helt annet", count: 7 };
    expect((await run(w.executor(turn), "brave_search.web_search", args)).success).toBe(true);
    expect(sent(w.executed, "brave_search.web_search")).toEqual([args]);
    expect(w.asked).toEqual([]);
  });

  it.each([
    ["email.list_messages", { query: "fra:noen referanse", max: 5 }],
    ["drive.list_files", { folder_id: "mappe-1234567890" }],
    ["notion.search", { query: "referanse 1234567890" }],
    ["memory.search", { query: "referanse" }],
    ["knowledge.search", { query: "referanse" }]
  ])("uendret: %s (eierens egne data) går uten bekreftelse i en tainted tur", async (key, args) => {
    const w = world();
    const { executor } = await taintedTurn(w, "hva er nytt?");
    const before = w.executed.length;
    const out = await run(executor, key, args);
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(w.executed.length).toBe(before + 1);
    expect(w.asked).toEqual([]);
  });
});
