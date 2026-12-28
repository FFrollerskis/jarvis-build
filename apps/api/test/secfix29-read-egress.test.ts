import { describe, expect, it } from "vitest";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import {
  KnowledgeSearchTransport,
  MemorySearchTransport,
  MeshToolExecutor,
  OUTBOUND_READ_REASON,
  buildToolManifest,
  createTurnContext,
  decideTaintedRead,
  ownerWordsOnly,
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

function world({ validate = true }: { validate?: boolean } = {}) {
  const executed: Executed[] = [];
  const asked: Asked[] = [];
  const gateway = {
    execute: async (req: { tool_id: string; action: string; parameters: Record<string, unknown> }) => {
      const definition = definitions.find((d) => d.tool_id === req.tool_id && d.action === req.action);
      if (validate && definition && !definition.input_schema.safeParse(req.parameters).success) return { ok: false as const, reason: "invalid_parameters" };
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
  const executor = (turn: ConstructorParameters<typeof MeshToolExecutor>[4], confirmations: ConfirmationGate | null = gate, tools: MeshToolMapping[] = surface) =>
    new MeshToolExecutor(gateway, identity, 20_000, tools, turn, { manifest, ...(confirmations ? { confirmations } : {}) });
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
    ["en nektelse eieren ikke skrev", "finn pizzasteder", { query: "pizzasteder uten" }],
    ["en nektelse eieren skrev, men som er utelatt", "finn hoteller uten frokost", { query: "hoteller frokost" }],
    ["et ord om eieren selv som ikke står i meldingen", "finn pizzasteder", { query: "eieren pizzasteder" }],
    ["ord limt sammen med tegn", "finn pizzasteder i Bergen", { query: "pizzasteder,Bergen" }],
    ["en tekst på over 400 tegn av eierens egne ord", "finn pizzasteder", { query: "pizzasteder ".repeat(40) }]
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
    // Uten flatesjekken (bakgrunnsflaten har ingen søkeverktøy i dag) - porten skal holde også når en slik rettighet legges til. Jobbprompten ligger her som turens tekst: opprinnelsen, ikke teksten, avgjør.
    const legacy = { user_message: "søk pizzasteder i Bergen", message_origin: job.message_origin, taint: job.taint, calls: job.calls, limits: job.limits };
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

  it("samme ord to ganger sendes to ganger bare når eieren skrev det to ganger", () => {
    expect(ownerWordsOnly("Paris til Paris", "tog Paris til Paris")).toBe("Paris til Paris");
    expect(ownerWordsOnly("Paris Paris Paris", "tog til Paris")).toBe("Paris");
    expect(ownerWordsOnly("Paris", "")).toBeUndefined();
    expect(ownerWordsOnly("Paris", undefined)).toBeUndefined();
  });

  it("bøyning velges bare mot et ord som faktisk er en bøyning, ikke et lengre ord som begynner likt", () => {
    expect(ownerWordsOnly("bergen", "bergensbanen billetter bergens")).toBe("bergens");
  });

  it("et felt det betrodde laget binder, er ikke modellvalgt: oppslaget går med eierens ord", async () => {
    const w = world({ validate: false });
    const bound = surface.map((m) => (m === mapping("brave_search.web_search") ? { ...m, scope_bindings: ["tenant_id"] } : m));
    const turn = createTurnContext("web_chat", "søk pizzasteder");
    turn.taint.mark("untrusted_output:email.read_inbox");
    const out = await run(w.executor(turn, undefined, bound), "brave_search.web_search", { query: "pizzasteder" });
    expect(out.success).toBe(true);
    expect(w.asked).toEqual([]);
    expect(sent(w.executed, "brave_search.web_search")).toEqual([{ query: "pizzasteder", tenant_id: "tenant-a" }]);
  });

  it("beslutningen: ukjente lesinger, bundne felt, tall, brytere og andre typer", () => {
    const decide = (key: string, parameters: Record<string, never> | Record<string, unknown>, ownerMessage: string | undefined = "finn pizzasteder", boundFields: string[] = []) =>
      decideTaintedRead({ key, parameters: parameters as never, ownerMessage, boundFields });
    // Ukjent lesing: fail-closed så snart noe modellvalgt sendes.
    expect(decide("brave_search.search_images", { query: "pizzasteder" })).toEqual({ kind: "confirm" });
    expect(decide("brave_search.search_images", { query: "", tenant_id: "t" }, "x", ["tenant_id"])).toEqual({ kind: "send" });
    // Eierens egne tjenester og egne data: uendret, også med modellens egen tekst.
    expect(decide("email.list_messages", { query: "referanse" })).toEqual({ kind: "send" });
    expect(decide("memory.search", { query: "referanse" })).toEqual({ kind: "send" });
    // Bundne felt (trusted lag) følger med, teksten bygges av eierens ord, tall og brytere sendes ikke.
    expect(decide("brave_search.web_search", { tenant_id: "t1", query: "Pizzasteder!", count: 9, safe: true }, "finn pizzasteder", ["tenant_id"]))
      .toEqual({ kind: "owner_words", parameters: { tenant_id: "t1", query: "pizzasteder" } });
    expect(decide("brave_search.web_search", { query: "pizzasteder", extra: "", other: null })).toEqual({ kind: "owner_words", parameters: { query: "pizzasteder" } });
    // Bare tall (ingenting av eierens ord igjen), lister og objekter: bekreftelse.
    expect(decide("brave_search.web_search", { count: 9 })).toEqual({ kind: "confirm" });
    expect(decide("brave_search.web_search", { query: ["pizzasteder"] })).toEqual({ kind: "confirm" });
    expect(decide("brave_search.web_search", { query: "pizzasteder", filter: { site: "annet" } })).toEqual({ kind: "confirm" });
    // Ett av feltene bruker annet enn eierens ord: bekreftelse, ingenting delvis.
    expect(decide("google_routes.get_directions", { origin: "pizzasteder", destination: "Oslo" })).toEqual({ kind: "confirm" });
  });

  const PAREN = "https://example.org/wiki/Alfa_(beta)";
  it.each<[string, string, string]>([
    ["en lenke med parentes til slutt", `finn sider som ligner ${PAREN}`, PAREN],
    ["en lenke med parentes og punktum etter", `finn sider som ligner ${PAREN}.`, PAREN],
    ["en lenke med parentes inne i en parentes", `finn noe lignende (se ${PAREN})`, PAREN],
    ["en lenke uten parentes inne i en parentes", "finn noe lignende (se https://example.org/guide)", "https://example.org/guide"]
  ])("eierens skrevne %s sendes hel, uten tegnsettingen rundt", (_label, ownerMessage, url) => {
    expect(decideTaintedRead({ key: "exa.find_similar", parameters: { url }, ownerMessage, boundFields: [] })).toEqual({ kind: "owner_words", parameters: { url } });
  });

  it("eierens lenke med parentes går gjennom executoren uten bekreftelse og uendret", async () => {
    const w = world();
    const { executor } = await taintedTurn(w, `finn sider som ligner ${PAREN}`);
    const out = await run(executor, "exa.find_similar", { url: PAREN });
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(w.asked).toEqual([]);
    expect(sent(w.executed, "exa.find_similar")).toEqual([{ url: PAREN }]);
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

describe("kortet viser nøyaktig det som sendes", () => {
  // Fixturene bygges ved kjøring: ingen ekte-lignende verdier ligger i kildeteksten.
  const run36 = (ch: string): string => ch.repeat(36);
  const withSecret: ReadonlyArray<[string, string, () => Record<string, unknown>, () => string]> = [
    ["en tokenlignende tekst i søket", "brave_search.web_search", () => ({ query: `feil ghp_${run36("b")}` }), () => run36("b")],
    ["et passord i klartekst", "tavily.web_search", () => ({ query: `passord er ${"Sommer" + "2026!ekstra"}` }), () => "Sommer" + "2026"],
    ["en lenke med nøkkel", "exa.find_similar", () => ({ url: `https://example.test/x?token=${"A1b2C3d4".repeat(5)}` }), () => "A1b2C3d4"],
    ["en verdi som bare kortets rensing setter sammen", "brave_search.web_search", () => ({ query: `ghp_${"c".repeat(18)}()${"c".repeat(18)}` }), () => "c".repeat(18)],
    // Skanneren treffer råteksten (kode på egen linje), men ikke den sammenslåtte linjen («123 kr» ser ut som et beløp): avslag likevel.
    ["en sikkerhetskode som bare råteksten viser", "brave_search.web_search", () => ({ query: `CVC: ${"12" + "3"}\nkr` }), () => "CVC"],
    ["en verdi som bare kortets egne lesinger setter sammen", "brave_search.web_search", () => ({ query: `ghp_${"f".repeat(18)}{}${"f".repeat(18)}` }), () => "f".repeat(18)],
    ["en verdi under en hemmelighetsnøkkel, som kortet ville skjult", "google_places.search_places", () => ({ query: "alfa", extra: [{ token: `${"Kv7"}${"Lm9"}${"Qx2"}` }] }), () => "Kv7Lm9"],
    ["en tokenlignende tekst i et feltnavn", "google_places.search_places", () => ({ query: "alfa", [`ghp_${run36("d")}`]: "x" }), () => run36("d")],
    ["en tokenlignende tekst nøstet i en liste", "google_places.search_places", () => ({ query: "alfa", extra: [{ note: `ghp_${run36("e")}` }] }), () => run36("e")]
  ];

  it.each(withSecret)("%s: avslag uten kort, ingenting sendt", async (_label, key, make, marker) => {
    const w = world();
    const { executor } = await taintedTurn(w, "hva er nytt?");
    const out = await run(executor, key, make());
    expect(out.success).toBe(false);
    expect(out.error_category).toBe("OUTBOUND_READ_SECRET_TEXT");
    expect(w.asked).toEqual([]);
    expect(sent(w.executed, key)).toEqual([]);
    expect((out.output as { message: string }).message).toContain("hemmelighet");
    expect(JSON.stringify(out)).not.toContain(marker());
  });

  it("linjeskift, ekstra mellomrom og ()<>[] og backtick: kortet viser den normaliserte teksten, og nøyaktig den bindes", async () => {
    const w = world();
    const { executor } = await taintedTurn(w, "hva er nytt?");
    const out = await run(executor, "google_routes.get_directions", { origin: "alfa\n\nbeta   (gamma) [delta]", destination: "<epsilon>\t`zeta`" });
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(w.asked[0]!.parameters).toEqual({ origin: "alfa beta gamma delta", destination: "epsilon zeta" });
    expect((out.output as { detail: string }).detail).toBe("destination: epsilon zeta\norigin: alfa beta gamma delta");
    expect(w.executed.filter((e) => e.tool_id === "google_routes")).toEqual([]);
  });

  it("etter godkjenning utføres det viste: samme kall igjen går gjennom med den normaliserte teksten", async () => {
    const approved = new Set<string>();
    const gate: ConfirmationGate = {
      checkAndConsume: async (call) => {
        const key = JSON.stringify(call.parameters);
        if (approved.has(key)) return { ok: true, confirmation_id: "conf-1" };
        approved.add(key);
        return { ok: false, reason: "confirmation_required", confirmation_id: "conf-1" };
      }
    };
    const w = world();
    const turn = createTurnContext("web_chat", "hva er nytt?");
    turn.taint.mark("untrusted_output:email.read_inbox");
    const executor = w.executor(turn, gate);
    const args = { query: "linje en\n  linje (to)" };
    expect((await run(executor, "brave_search.web_search", args)).error_category).toBe("CONFIRMATION_REQUIRED");
    expect((await run(executor, "brave_search.web_search", args)).success).toBe(true);
    expect(sent(w.executed, "brave_search.web_search")).toEqual([{ query: "linje en linje to" }]);
  });

  it("uendret: usynlige tegn gir fortsatt sitt eget avslag, aldri en stille renset tekst", async () => {
    const w = world();
    const { executor } = await taintedTurn(w, "hva er nytt?");
    const out = await run(executor, "brave_search.web_search", { query: `alfa${String.fromCodePoint(0x200b)}beta` });
    expect(out.error_category).toBe("CONFIRMATION_HIDDEN_CHARACTERS");
    expect(w.asked).toEqual([]);
  });

  it("gjelder bare utgående oppslag: en skrivehandling beholder linjeskift og parenteser i parameterne", async () => {
    const w = world({ validate: false });
    const slack: MeshToolMapping = { def: { name: "slack__notify", description: "x", input_schema: {} }, tool_id: "slack", action: "notify" };
    const turn = createTurnContext("web_chat", "hei");
    turn.taint.mark("untrusted_output:email.read_inbox");
    const args = { channel: "#alfa", message: "linje en\n\nlinje (to)" };
    const executor = w.executor(turn, undefined, [...surface, slack]);
    const out = await executor.execute({ tool_call_id: "c-slack", tool_name: "slack__notify", arguments: args, provider: "scripted", model: "s" }, { tenant_id: "tenant-a", idempotency_key: "k-slack" });
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(w.asked[0]!.parameters).toEqual(args);
  });
});

describe("tale: eierens tale i gjeldende tur", () => {
  /** En talt tur slik samtalemotoren setter den opp: transkripsjonen og forrige svar i et eget felt som bare porten leser. */
  const voiceTurn = (transcript: string, last_reply = ""): TurnContext => {
    const turn = createTurnContext("voice", transcript);
    turn.spoken_lookup = { transcript, last_reply };
    return turn;
  };

  async function spokenSearch(turn: TurnContext, query: string) {
    const w = world();
    const out = await run(w.executor(turn), "brave_search.web_search", { query });
    return { w, out, queries: sent(w.executed, "brave_search.web_search") };
  }

  it("eierens talte ord går uten bekreftelse, og det er de talte ordene som sendes", async () => {
    const { w, out, queries } = await spokenSearch(voiceTurn("Søk etter gode pizzasteder i Bergen."), "PIZZASTEDER, bergen (gode)");
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(queries).toEqual([{ query: "gode pizzasteder Bergen" }]);
    expect(w.asked).toEqual([]);
  });

  it.each([
    ["et ord eieren ikke sa", "søk etter pizzasteder i Bergen", "pizzasteder i Oslo", ""],
    ["et ord med siffer", "søk etter rute 4711", "rute 4711", ""],
    ["et tallord", "søk etter flyrute fire sju tre", "flyrute fire sju tre", ""],
    ["en lenke", "finn sider om https://example.com/guide", "https://example.com/guide", ""],
    ["et domene uten protokoll", "finn sider om example.com", "example.com", ""],
    ["en e-postadresse", "finn navn@example.com", "navn@example.com", ""],
    ["en krøllalfa uten punktum", "finn navn@vert", "navn@vert", ""],
    ["en sti", "finn mappa prosjekter/alfa", "prosjekter/alfa", ""],
    ["en sti med omvendt skråstrek", "finn mappa prosjekter\\alfa", "prosjekter\\alfa", ""],
    ["ord fra assistentens forrige svar", "søk etter blå prosjektplan", "blå prosjektplan", "Den heter blå prosjektplan."],
    ["ett av ordene fra forrige svar", "søk etter pizzasteder i Bergen", "pizzasteder Bergen", "Jeg fant noe i Bergen."],
    ["en bøyning av et ord i forrige svar", "søk etter restaurant i Bergen", "restaurant", "Jeg fant flere restauranter."],
    ["en lang transkripsjon", `søk pizzasteder ${"fyll ".repeat(130)}`, "pizzasteder", ""]
  ])("%s: bekreftelse, ingenting sendt", async (_label, transcript, query, lastReply) => {
    const { out, queries } = await spokenSearch(voiceTurn(transcript, lastReply), query);
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(queries).toEqual([]);
  });

  /** Skriftmåter der et ord i forrige svar er delt av tegn tale-gatewayen ikke leser opp. Usynlige tegn bygges ved kjøring. */
  const cp = (...points: number[]): string => String.fromCodePoint(...points);
  it.each<[string, string]>([
    ["myk bindestrek", `Stor${cp(0xad)}gata`],
    ["nullbredde mellomrom", `Stor${cp(0x200b)}gata`],
    ["ord-sammenbinder", `Stor${cp(0x2060)}gata`],
    ["emoji", `Stor${cp(0x1f642)}gata`],
    ["emoji med variantvelger", `Stor${cp(0x2764, 0xfe0f)}gata`],
    ["variantvelger alene", `Stor${cp(0xfe0f)}gata`],
    ["fet skrift", "Stor**gata**"],
    ["understrek", "_Stor_gata"],
    ["bakfnutt", "Stor`gata`"],
    ["gjennomstreking", "~~Stor~~gata"],
    ["et formattegn som ikke regnes som usynlig", `Stor${cp(0xfff9)}gata`],
    ["et usynlig tegn som ikke er et formattegn", `Stor${cp(0x34f)}gata`],
    ["fullbredde understrek", `Stor${cp(0xff3f)}gata`],
    ["lenkesyntaks", "[Stor](x)gata"],
    ["lenketekst limt til resten", "Stor[gata](x)"],
    ["lenkesyntaks med usynlig tegn", `[Stor]${cp(0x200b)}(x)gata`],
    ["kodegjerde med språkmerke", "Stor```x\ngata"],
    ["en adresse limt til ordet", "Storgatahttps://example.org/a"]
  ])("%s inne i et ord i forrige svar: ordet regnes fortsatt som lest opp", async (_label, written) => {
    const { out, queries } = await spokenSearch(voiceTurn("søk etter Storgata", `Naboen bor i ${written}.`), "Storgata");
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(queries).toEqual([]);
  });

  it("det samme gjelder på eierens side av sammenligningen", async () => {
    const written = `Stor${cp(0x1f642)}gata`;
    const { out, queries } = await spokenSearch(voiceTurn(`søk etter ${written}`, "Naboen bor i Storgata."), written);
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(queries).toEqual([]);
  });

  it.each<[string, string]>([
    ["understrek", "Det heter prosjekt_alfa."],
    ["emoji", `Se prosjekt${cp(0x1f642)}alfa.`]
  ])("%s mellom to ord i forrige svar: hvert ord regnes fortsatt som lest opp", async (_label, lastReply) => {
    const { out, queries } = await spokenSearch(voiceTurn("søk etter alfa", lastReply), "alfa");
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(queries).toEqual([]);
  });

  it("et sammensatt ord hos eieren: hver del sammenlignes fortsatt", async () => {
    const { out, queries } = await spokenSearch(voiceTurn("søk etter prosjekt_alfa", "Det heter alfa."), "prosjekt_alfa");
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(queries).toEqual([]);
  });

  it("formatering i forrige svar hindrer ikke ord som ikke sto der", async () => {
    const lastReply = `**Viktig:** møte ${cp(0x1f642)} _i dag_ om ~~noe~~ \`annet\`.`;
    const { out, queries } = await spokenSearch(voiceTurn("søk etter pizzasteder i Bergen", lastReply), "pizzasteder i Bergen");
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(queries).toEqual([{ query: "pizzasteder i Bergen" }]);
  });

  it("artiklene «en» og «ett» er ikke tallord: de hindrer ikke eierens ord", async () => {
    const { out, queries } = await spokenSearch(voiceTurn("søk etter en pizzarestaurant med ett bord"), "en pizzarestaurant med ett bord");
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(queries).toEqual([{ query: "en pizzarestaurant med ett bord" }]);
  });

  it("småord i forrige svar hindrer ikke eierens ord", async () => {
    const { out, queries } = await spokenSearch(voiceTurn("søk etter pizza i Bergen", "Det er fint i dag, og jeg har sett på en liste."), "pizza i Bergen");
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(queries).toEqual([{ query: "pizza i Bergen" }]);
  });

  it("talefeltet leses bare i talte turer: en skrevet melding og en bakgrunnsjobb bruker det aldri", async () => {
    const typed = createTurnContext("web_chat", "hei");
    typed.taint.mark("untrusted_output:email.read_inbox");
    typed.spoken_lookup = { transcript: "søk pizzasteder", last_reply: "" };
    expect((await spokenSearch(typed, "pizzasteder")).out.error_category).toBe("CONFIRMATION_REQUIRED");

    const job = createTurnContext("background", "søk pizzasteder");
    job.taint.mark("untrusted_output:email.read_inbox");
    const legacy = { user_message: "", message_origin: job.message_origin, spoken_lookup: { transcript: "søk pizzasteder", last_reply: "" }, taint: job.taint, calls: job.calls, limits: job.limits };
    const w = world();
    expect((await run(w.executor(legacy), "brave_search.web_search", { query: "pizzasteder" })).error_category).toBe("CONFIRMATION_REQUIRED");
    expect(w.executed).toEqual([]);
  });

  it("skjult visning (uten eierens ord) blanker også talefeltet, også når det settes etter at visningen er laget", async () => {
    const turn = voiceTurn("søk pizzasteder");
    const view = viewWithoutOwnerMessage(turn);
    expect(view.spoken_lookup).toBeUndefined();
    expect((await spokenSearch(view, "pizzasteder")).out.error_category).toBe("CONFIRMATION_REQUIRED");

    const early = createTurnContext("voice", "søk pizzasteder");
    const earlyView = viewWithoutOwnerMessage(early);
    early.spoken_lookup = { transcript: "søk pizzasteder", last_reply: "" };
    expect(earlyView.spoken_lookup).toBeUndefined();
  });

  it("talefeltet når aldri minnet: et forslag i en talt tur får aldri owner_stated", async () => {
    const turn = voiceTurn("husk at jeg liker kaffe");
    expect(turn.user_message).toBe("");
    expect(turn.message_origin).toBe("spoken");
    const legacy = { user_message: turn.user_message, message_origin: turn.message_origin, spoken_lookup: turn.spoken_lookup!, taint: turn.taint, calls: turn.calls, limits: turn.limits };
    const w = world({ validate: false });
    const out = await run(w.executor(legacy), "memory.propose", { subject: "kaffe", content: "liker kaffe" });
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    const stored = sent(w.executed, "memory.propose")[0]!;
    expect(stored["owner_stated"]).toBeUndefined();
  });

  /** `query` er det eieren sa (og modellen søker på); `lastReply` er det som ble lest opp før. */
  const afterReply = (query: string, lastReply: string) => spokenSearch(voiceTurn(`søk etter ${query}`, lastReply), query);
  async function expectConfirmation(query: string, lastReply: string): Promise<void> {
    const { out, queries } = await afterReply(query, lastReply);
    expect(out.error_category).toBe("CONFIRMATION_REQUIRED");
    expect(queries).toEqual([]);
  }
  async function expectSent(query: string, lastReply: string): Promise<void> {
    const { out, queries } = await afterReply(query, lastReply);
    expect(out.success, JSON.stringify(out.output)).toBe(true);
    expect(queries).toEqual([{ query }]);
  }

  it.each<[string, string, string]>([
    ["delt i to av talegjenkjenningen", "blå bærlia", "Møt i Blåbærlia."],
    ["slått sammen av talegjenkjenningen", "blåbærlia", "Møt i Blå bærlia."],
    ["bindestrek", "blåbærlia", "Møt i Blå-bærlia."],
    ["hard bindestrek", "blåbærlia", `Møt i Blå${cp(0x2011)}bærlia.`],
    ["apostrof", "blåbærlia", "Møt i Blå'bærlia."],
    ["apostrof som regnes som bokstav", "blåbærlia", `Møt i Blå${cp(0x2bc)}bærlia.`],
    ["midtprikk", "blåbærlia", "Møt i Blå·bærlia."],
    ["omvendt skråstrek", "blåbærlia", "Møt i Blå\\bærlia."],
    ["eieren sier det med bindestrek", "blå-bærlia", "Møt i Blåbærlia."],
    ["korte deler slått sammen", "sofa", "Det ligger på so-faen."],
    ["korte deler hos eieren", "sol bær", "Det står solbærsaft der."],
    ["tre deler", "sol", "Bokstavene S-O-L."],
    ["stavet bokstav for bokstav i det opplest", "Storgata", "Det staves S-T-O-R-G-A-T-A."],
    ["delt der den ene delen er et småord", "avis", "Det står Av-is der."],
    ["usynlig fyllbokstav mellom et kort ord og neste", "Lom", `Møt i Lom${cp(0x3164)}gata.`],
    ["kort ord med aksent foran et usynlig tegn", "Lom", `Møt i L${cp(0xf3)}m${cp(0x200b)}gata.`]
  ])("orddeling, %s: bekreftelse", async (_label, query, lastReply) => {
    await expectConfirmation(query, lastReply);
  });

  it.each<[string, string, string]>([
    ["e-postadresse", "Hansen", "Naboen har e-post kari.hansen84@example.org."],
    ["gateadresse", "Storgata", "Adressen står som Storgata12 i brevet."],
    ["brukernavn", "Lillestrand", "Brukernavnet er lillestrand2."],
    ["årstall limt til", "Fjellheim", "Nettet heter Fjellheim2019."],
    ["store bokstaver", "storgata", "Merket STORGATA12."]
  ])("tall i det som ble lest opp, %s: bekreftelse", async (_label, query, lastReply) => {
    await expectConfirmation(query, lastReply);
  });

  it.each<[string, string]>([
    ["kombinerende understrek", `Stor${cp(0x332)}gata`],
    ["kombinerende gjennomstreking", `Stor${cp(0x336)}gata`],
    ["kontrolltegn", `Stor${cp(0x7)}gata`],
    ["tegn for privat bruk", `Stor${cp(0xe000)}gata`],
    ["blank punktskrift", `Stor${cp(0x2800)}gata`],
    ["bindestrek inne i ordet", "Stor-gata"],
    ["hard bindestrek inne i ordet", `Stor${cp(0x2011)}gata`],
    ["HTML-kommentar", "Stor<!-- x -->gata"],
    ["usynlig fyllbokstav sammen med tall", `Stor${cp(0x3164)}gata12`],
    ["lenkesyntaks mellom mange korte biter", "S[to](u)r[ga](v)ta12"],
    ["adressen til en lenke", "[Se her](https://example.org/storgata12)"]
  ])("%s: ordet regnes fortsatt som lest opp", async (_label, written) => {
    await expectConfirmation("Storgata", `Naboen bor i ${written}.`);
  });

  /** Kyrilliske og greske bokstaver som ser ut som latinske: kodepunktene i hver rad byttes mot bokstaven først i raden. */
  const LOOK_ALIKES: ReadonlyArray<[string, number[]]> = [
    ["a", [0x410, 0x430, 0x391, 0x3b1]],
    ["b", [0x412, 0x432, 0x42c, 0x44c, 0x392, 0x3b2]],
    ["c", [0x421, 0x441]],
    ["d", [0x500, 0x501]],
    ["e", [0x415, 0x435, 0x395, 0x3b5]],
    ["h", [0x41d, 0x43d, 0x4ba, 0x4bb, 0x397]],
    ["i", [0x406, 0x456, 0x399, 0x3b9]],
    ["j", [0x408, 0x458, 0x3f3]],
    ["k", [0x41a, 0x43a, 0x39a, 0x3ba]],
    ["l", [0x4c0, 0x4cf]],
    ["m", [0x41c, 0x43c, 0x39c]],
    ["n", [0x39d, 0x3b7]],
    ["o", [0x41e, 0x43e, 0x39f, 0x3bf]],
    ["p", [0x420, 0x440, 0x3a1, 0x3c1]],
    ["q", [0x51a, 0x51b]],
    ["r", [0x433]],
    ["s", [0x405, 0x455]],
    ["t", [0x422, 0x442, 0x3a4, 0x3c4]],
    ["u", [0x3bc, 0x3c5]],
    ["v", [0x474, 0x475, 0x3bd]],
    ["w", [0x51c, 0x51d, 0x3c9]],
    ["x", [0x425, 0x445, 0x3a7, 0x3c7]],
    ["y", [0x423, 0x443, 0x4ae, 0x4af, 0x3a5, 0x3b3]],
    ["z", [0x396]]
  ];
  it.each(LOOK_ALIKES.flatMap(([latin, points]) => points.map((point): [string, string, number] => [latin, point.toString(16).toUpperCase(), point])))(
    "bokstav som ser ut som «%s» (U+%s): ordet regnes som lest opp",
    async (latin, _hex, point) => {
      await expectConfirmation(`q${latin}zq`, `Det står Q${cp(point)}ZQ her.`);
    }
  );

  it.each<[string, string, string]>([
    ["aksent i det opplest", "blåbærlia", "Møt i Blåbærlía."],
    ["aksent hos eieren", "blåbærlía", "Møt i Blåbærlia."],
    ["aksent i ett ord, ikke i det andre", "allé", "Møt i Alle-gaten."],
    ["en del av et lengre ord, fra fire tegn", "berg", "Turen går til Bergensbanen."],
    ["et opplest ord inne i eierens ord", "Bergensbanen", "Vi møtes ved Berg."],
    ["et opplest ord inne i en sammenskriving hos eieren", "te kopper", "Det står en tekopp der."],
    ["kort ord, bøyd", "vår", "Det heter Vå-rt."],
    ["kort opplest ord, bøyd hos eieren", "kaia", "Vi går ut på Ka-i."]
  ])("%s: bekreftelse", async (_label, query, lastReply) => {
    await expectConfirmation(query, lastReply);
  });

  it.each<[string, string, string]>([
    ["tre tegn inne i et ord teller ikke", "vær", "Det er svært fint."],
    ["tre tegn fra det opplest inne i eierens ord teller ikke", "Hvaler", "Han drakk ale."],
    ["småord slått sammen regnes ikke", "Skogen", "Det er en fin tur, og en lang."],
    ["et langt småord regnes ikke", "ikkevoldssenteret", "Det går ikke."],
    ["småord med å regnes ikke", "pizza på torget", "Det ligger på bordet."],
    ["en bit midt i flere ord teller ikke", "terentu", "Det er en tur i dag."],
    ["norske pronomen, hjelpeverb og spørreord", "hvor kan jeg kjøpe ski", "Det kan jeg ikke vite, men hvor du er nå vet vi."],
    ["engelske pronomen, hjelpeverb og spørreord", "how would you fix a bike", "Here is what you could do, and how they would help."],
    ["æ er ikke a: «været» etter «var»", "været", "Det var en fin tur."],
    ["æ er ikke a: «klær» etter «klar»", "klær", "Nå er den klar."],
    ["vanlige småordsfraser er ikke delte ord", "er det noen som selger ski", "Er det så viktig?"]
  ])("%s: uten bekreftelse", async (_label, query, lastReply) => {
    await expectSent(query, lastReply);
  });

  it.each<[string, string, string]>([
    ["«An-na» lest opp", "Anna", "Det er An-na."],
    ["«Alt-a» lest opp", "Alta", "Det er Alt-a."],
    ["linjedelt «Hun-den» lest opp", "hunden", "Der er Hun-\nden."],
    ["«A-i-de» (tre småord) lest opp", "Aide", "Det er A-i-de."],
    ["«vil de» sagt etter «Vilde»", "vil de", "Det heter Vilde."],
    ["«alt an» sagt etter «Altanen»", "alt an", "Møt meg på Altanen."],
    ["«alt an» sagt etter «Al-tan»", "alt an", "Det heter Al-tan."],
    ["«ut før» sagt etter «Utfør»", "ut før", "Det står Utfør her."],
    ["«vil de» sagt etter stavet «V-I-L-D-E»", "vil de", "Det staves V-I-L-D-E."]
  ])("ord delt i småord, %s: bekreftelse", async (_label, query, lastReply) => {
    await expectConfirmation(query, lastReply);
  });

  /** Hvert småord for seg: står bare det (og «og») både hos eieren og i det opplest, hindrer det ikke oppslaget. */
  const SMALL_WORDS = [
    "jeg du hun vi dere dem meg deg seg oss henne hennes deres min din mitt ditt selv denne dette disse noe noen ingen alt",
    "hva hvor hvordan hvorfor når hvem hvilken hvilket hvilke kan kunne vil skulle må burde hadde vært blir ble blitt bli her der nå også etter ut opp",
    "you he she we they me them him my your his its our their what where when why how which whom whose this that these those there here",
    "was were been had did does could would shall should"
  ].join(" ").split(" ");
  it.each(SMALL_WORDS)("«%s» er et småord: uten bekreftelse", async (word) => {
    await expectSent(`${word} sykkelverksted`, `Og ${word}.`);
  });

  /** Innholdsord gir fortsatt kort, også de som foldes likt med et vanlig kort ord. Derfor er «har», «skal» og «han» ikke småord («var» og «alle» heller ikke, se radene over). */
  it.each<[string, string, string]>([
    ["innholdsord mellom småord", "sykkel", "Du kan ha en sykkel her."],
    ["småord slått sammen med et innholdsord", "herberge", "Det er her Berge ligger."],
    ["engelsk innholdsord mellom småord", "bike shop", "You could buy a bike there."],
    ["«hår» delt i det opplest", "hår", "Det heter Hå-r."],
    ["«skål» inne i et lengre ord", "skål", "Det står en drikkeskål her."],
    ["«hån» bøyd i det opplest", "hån", "Der står hanen."]
  ])("%s: bekreftelse", async (_label, query, lastReply) => {
    await expectConfirmation(query, lastReply);
  });

  it.each<[string, string, string]>([
    ["ö lest opp, ø hos eieren", "Gøteborg", "Toget går til Göteborg."],
    ["ø lest opp, ö hos eieren", "Göteborg", "Toget går til Gøteborg."],
    ["ø hos eieren, ö lest opp i en sammenskriving", "Malmø", "Neste tog går fra Malmö-terminalen."],
    ["ø lest opp, o hos eieren", "Tromso", "Vi flyr til Tromsø."],
    ["stor Ø i det opplest", "Goteborg", "Toget går til GØTEBORG."]
  ])("bokstavfolding, %s: bekreftelse", async (_label, query, lastReply) => {
    await expectConfirmation(query, lastReply);
  });
});
