import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, type StoredMessage } from "@jarvis/core";
import { MemoryTraceSink, type CompleteInput, type ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { resolveModelToolSurface, selectSurfaceTools, type ToolDefinition, type ToolGateway } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { productionDefinitions } from "./support/production-registry.ts";

/**
 * WP-JX4b: finanslåsen (`SECRET_RESTRICTED`, kun lokal modell) skal aldri bli svakere av at sammenslåingsverktøyene tas med. Gjennom den EKTE `ConversationEngine` og produksjonens verktøyflate, med falske
 * lagre og en falsk modell-gateway som bare registrerer rutingen. Hvert forløp har eierens bankspørsmål og bankens svar i samtalen; ruten skal være den samme med flagget PÅ og AV. Syntetiske data.
 */
const fakePool = (): pg.Pool => ({
  connect: async () => ({ query: async (sql: unknown) => ({ rows: [], rowCount: typeof sql === "string" && sql.includes("SET turn_restricted") ? 1 : 0 }), release: () => undefined })
}) as unknown as pg.Pool;
class Rows extends MessageStore {
  constructor(private readonly rows: StoredMessage[]) { super(fakePool()); }
  override async history(): Promise<StoredMessage[]> { return this.rows; }
}
class Context extends ContextBuilder {
  constructor(private readonly rows: StoredMessage[]) { super(fakePool()); }
  override async build() { return { history: this.rows, open_tasks: [] }; }
}
const identity: IdentityContext = { person_id: "p-jx4b-lock", tenant_id: "t-jx4b-lock", memory_space_id: "personal", session_id: "s-jx4b-lock", device_id: "d-jx4b-lock", channel: "web", auth_strength: "active" };

const definitions = productionDefinitions();
const surfaceOf = (list: ToolDefinition[]) => resolveModelToolSurface({ list: () => list } as unknown as ToolGateway, { includeChatReadTier: true, includeChatActTier: true, includeChatDelegateTier: true });
const MERGE_ACTIONS = new Set(["list_duplicate_candidates", "merge_records", "split_merge"]);
const FLAG_ON = surfaceOf(definitions);
const FLAG_OFF = surfaceOf(definitions.filter((d) => !(d.tool_id === "business" && MERGE_ACTIONS.has(d.action))));

const CLOUD_ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const BANK_REPLY = "Du har 45 230 kr tilgjengelig på brukskontoen.";
const OTHER_REPLY = "Her er det du ba om.";
const row = (message_id: string, role: "user" | "assistant", content: string): StoredMessage =>
  ({ message_id, role, content, ...(role === "assistant" ? { connector_data: true } : {}) }) as unknown as StoredMessage;

interface Turn { providerPreference: unknown; bankReplySent: boolean; offered: string[] }

/** Kjører én tur etter `earlier` (eierens meldinger med hvert sitt svar) og forteller hvilken rute modellkallet fikk. */
async function turn(surface: typeof FLAG_ON, earlier: Array<[string, string]>, now: string): Promise<Turn> {
  const rows = [
    ...earlier.flatMap(([question, answer], i) => [row(`q${i}`, "user", question), row(`a${i}`, "assistant", answer)]),
    row("now", "user", now)
  ];
  const calls: CompleteInput[] = [];
  const offered: string[] = [];
  const reply = { text: "svar", usage: { input_tokens: 1, output_tokens: 1 }, provider: "x", model: "m" };
  const engine = new ConversationEngine({
    messages: new Rows(rows), context: new Context(rows),
    gateway: { complete: async () => reply, stream: async () => reply, completeWithTools: async (input: CompleteInput) => { calls.push(input); return reply; } } as unknown as ModelGateway,
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    toolTurnRoute: CLOUD_ROUTE, isOwnerIdentity: () => true,
    tools: {
      definitions: surface.map((m) => m.def),
      executorFor: () => ({ execute: async () => { throw new Error("ikke brukt"); } }) as unknown as ToolExecutor,
      // Samme kobling som `main.ts`: utvalget (og dets lås) går rett inn i turen.
      select: ({ surface: s, text, recent_owner_messages }) => {
        const selection = selectSurfaceTools(s, text, surface, { recent_owner_messages: recent_owner_messages ?? [] });
        if (text === now && offered.length === 0) offered.push(...selection.selected.map((m) => `${m.tool_id}.${m.action}`));
        return { definitions: selection.selected.map((m) => m.def), limits: selection.limits, tool_ids: selection.selected.map((m) => m.tool_id), ...(selection.min_sensitivity ? { min_sensitivity: selection.min_sensitivity } : {}) };
      }
    }
  });
  await engine.handle(identity, now);
  const first = calls[0]!;
  return { providerPreference: first.providerPreference, bankReplySent: JSON.stringify(first.request).includes("45 230"), offered };
}

const bank: [string, string] = ["vis bankbalansen", BANK_REPLY];
const FLOWS: Array<{ name: string; earlier: Array<[string, string]>; now: string; merge: boolean }> = [
  {
    name: "en bar duplikatforespørsel etter flere lesinger i samtalen",
    earlier: [bank, ["vis e-posten", OTHER_REPLY], ["vis filene i Drive", OTHER_REPLY]], now: "Finn duplikatene", merge: true
  },
  {
    name: "en bar duplikatforespørsel etter én melding som ber om flere ting",
    earlier: [["vis bankbalansen og dagens e-post og filene i Drive", BANK_REPLY]], now: "Finn duplikatene", merge: true
  },
  {
    name: "«slå dem sammen» etter en kontaktliste",
    earlier: [["vis bankbalansen, vis e-posten og vis filene i Drive", BANK_REPLY], ["vis kontaktene mine", OTHER_REPLY]], now: "Slå dem sammen", merge: true
  },
  { name: "«slå dem sammen» rett etter en sammenslåingsforespørsel", earlier: [bank, ["slå sammen de to kontaktene", OTHER_REPLY]], now: "Slå dem sammen", merge: true },
  { name: "en formulering som likner en sammenslåing, rett etter bankspørsmålet", earlier: [bank], now: "Slå fast at kunden og firmaet hører sammen", merge: true },
  { name: "et oppfølgingsspørsmål etter en duplikatforespørsel", earlier: [["vis bankbalansen, e-posten og filene i Drive", BANK_REPLY], ["Finn duplikatene", OTHER_REPLY]], now: "Vis mer", merge: false }
];

describe("WP-JX4b: finanslåsen med sammenslåingsverktøyene", () => {
  it.each(FLOWS)("$name: turen går til lokal modell, som uten flagget", async ({ earlier, now, merge }) => {
    const off = await turn(FLAG_OFF, earlier, now);
    const on = await turn(FLAG_ON, earlier, now);
    // Forløpet er relevant: uten flagget er turen låst lokalt, og banksvaret følger med til modellen.
    expect(off.providerPreference).not.toContain("anthropic");
    expect(off.bankReplySent).toBe(true);
    expect(on.bankReplySent).toBe(true);
    expect(on.providerPreference).toEqual(off.providerPreference);
    if (merge) expect(on.offered).toContain("business.merge_records");
  });

  it("uten finanslesing i samtalen går den samme forespørselen til verktøyruten (testen skiller rutene)", async () => {
    const on = await turn(FLAG_ON, [["vis filene i Drive", OTHER_REPLY]], "Finn duplikatene");
    expect(on.providerPreference).toContain("anthropic");
    expect(on.offered).toContain("business.merge_records");
  });
});
