import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { ChannelSessionAuthority, ContextBuilder, IdentityService, MessageStore, SessionGrantService, SessionService } from "@jarvis/core";
import { MemoryTraceSink, type ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import type { PolicyGateway } from "@jarvis/policy";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { READ_ALOUD_LIMITS, ReadAloudMemory, type TurnContext } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-SECFIX29: eierens tale i gjeldende tur når porten for utgående oppslag gjennom et eget felt (`spoken_lookup`), satt av samtalemotoren kun når tale-gatewayen har merket meldingen som live
 * transkripsjon (`live_transcript`). Feltet rører aldri `user_message`, minnet eller historikken. Porten selv er testet i `secfix29-read-egress.test.ts`; hva som regnes som lest opp i forrige tur, gjennom
 * en ekte modell-løkke, i `secfix29-read-aloud.test.ts`.
 */
const LIMITS = { max_tools_per_round: 6, max_schema_tokens: 1500, max_rounds: 3, max_calls_per_round: 3, max_total_calls: 5 };
const def = { name: "brave_search__web_search", description: "x", input_schema: { type: "object", properties: {}, additionalProperties: false } };
const voice: IdentityContext = { person_id: "p1", tenant_id: "t1", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "voice", auth_strength: "active" };
const SAID = "finn pizzasteder i Bergen";

type Row = { message_id: string; role: "user" | "assistant"; content: string };

/** Samtalemotoren med falske lagre (radene ligger i minnet) og en modell som ikke kaller verktøy og svarer med `answers` i rekkefølge; turen som gis til executoren tas opp. */
function engine(prior: ReadonlyArray<Omit<Row, "message_id">>, answers: string[] = []) {
  const rows: Row[] = prior.map((row, i) => ({ message_id: `m-${i}`, ...row }));
  const messages = {
    save: async (_identity: IdentityContext, role: Row["role"], content: string) => {
      const message_id = `m-${rows.length}`;
      rows.push({ message_id, role, content });
      return message_id;
    },
    history: async () => rows.map((row) => ({ ...row })),
    markTurnRestricted: async () => true,
    markRestricted: async () => true
  } as unknown as MessageStore;
  const context = { build: async () => ({ history: rows.map((row) => ({ ...row })), open_tasks: [] }) } as unknown as ContextBuilder;
  const gateway = {
    completeWithTools: async () => ({ text: answers.shift() ?? "svar", usage: { input_tokens: 1, output_tokens: 1 }, provider: "x", model: "m" })
  } as unknown as ModelGateway;
  const turns: TurnContext[] = [];
  const conversation = new ConversationEngine({
    messages, context, gateway, tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    tools: {
      definitions: [def],
      executorFor: (_identity: IdentityContext, turn?: TurnContext) => {
        turns.push(turn!);
        return { execute: async () => { throw new Error("ikke brukt"); } } as unknown as ToolExecutor;
      },
      select: () => ({ definitions: [def], limits: LIMITS })
    }
  });
  const handle = (identity: IdentityContext, text: string, live: boolean) => conversation.handle(identity, text, undefined, undefined, undefined, undefined, ...(live ? [{ live_transcript: true as const }] : []));
  return { conversation, turns, rows, handle };
}

/** `previous` kjøres først som en talt tur i samme motor (det samtalen har lest opp); deretter prøves `text`. */
async function turnFor(identity: IdentityContext, text: string, prior: ReadonlyArray<Omit<Row, "message_id">>, live: boolean, previous?: string): Promise<TurnContext> {
  const { turns, handle } = engine(prior, previous === undefined ? [] : ["Nytt svar om gamma."]);
  if (previous !== undefined) await handle(voice, previous, true);
  turns.length = 0;
  await handle(identity, text, live);
  expect(turns).toHaveLength(1);
  return turns[0]!;
}

const EARLIER: ReadonlyArray<Omit<Row, "message_id">> = [
  { role: "user", content: "hva skjer" },
  { role: "assistant", content: "Gammelt svar om alfa." },
  { role: "user", content: "les e-posten" },
  { role: "assistant", content: "Nytt svar om beta." }
];

describe("samtalemotoren: eierens tale i gjeldende tur", () => {
  it("live transkripsjon i en talt tur: transkripsjonen og KUN det de siste talte turene sendte settes i det egne feltet, og user_message forblir tom", async () => {
    const turn = await turnFor(voice, SAID, EARLIER, true, "les e-posten igjen");
    expect(turn.spoken_lookup?.transcript).toBe(SAID);
    expect(turn.spoken_lookup?.last_reply).toContain("Nytt svar om gamma.");
    expect(turn.spoken_lookup?.last_reply).not.toMatch(/alfa|beta/u);
    expect(turn.user_message).toBe("");
    expect(turn.message_origin).toBe("spoken");
  });

  it("første tur i samtalen: ingen tidligere svar", async () => {
    expect((await turnFor(voice, SAID, [], true)).spoken_lookup).toEqual({ transcript: SAID, last_reply: "" });
  });

  it("uten merking fra gatewayen (avspilling eller ekkovakten av) settes ingenting", async () => {
    expect((await turnFor(voice, SAID, EARLIER, false, "les e-posten igjen")).spoken_lookup).toBeUndefined();
  });

  it("merking på en skrevet melding settes aldri", async () => {
    const turn = await turnFor({ ...voice, channel: "web" }, SAID, EARLIER, true, "les e-posten igjen");
    expect(turn.message_origin).toBe("owner_typed");
    expect(turn.spoken_lookup).toBeUndefined();
  });

  it("forrige melding uten svar (avbrutt eller pågående): det opplest kan ikke avgjøres, så ingenting settes", async () => {
    const { turns, rows, handle } = engine(EARLIER);
    await handle(voice, "les e-posten igjen", true);
    rows.push({ message_id: `m-${rows.length}`, role: "user", content: "og i morgen?" });
    turns.length = 0;
    await handle(voice, SAID, true);
    expect(turns[0]!.spoken_lookup).toBeUndefined();
  });

  it("en melding med en hemmelighet gir ikke talefelt", async () => {
    const secret = `ghp_${"d".repeat(36)}`;
    expect((await turnFor(voice, `søk etter ${secret}`, EARLIER, true, "les e-posten igjen")).spoken_lookup).toBeUndefined();
  });
});

describe("ReadAloudMemory", () => {
  const who = { tenant_id: "t1", person_id: "p1", session_id: "s1" };
  const rows = (...roles: string[]) => roles.map((role, i) => ({ message_id: `r${i}`, role }));
  const twoTurns = rows("user", "assistant", "user");

  it("gir det som ble husket for forrige brukermelding; ingen rader før gir tom tekst", () => {
    const memory = new ReadAloudMemory();
    memory.remember(who, "r0", "lest opp");
    expect(memory.heardBefore(who, twoTurns, "r2")).toBe("lest opp");
    expect(memory.heardBefore(who, rows("user"), "r0")).toBe("");
  });

  it("kan ikke avgjøres for en ukjent rad, en annen brukerrad, uten nøyaktig ett svar, uten forrige brukermelding eller i en annen samtale", () => {
    const memory = new ReadAloudMemory();
    memory.remember(who, "r0", "lest opp");
    expect(memory.heardBefore(who, twoTurns, "finnes-ikke")).toBeUndefined();
    expect(memory.heardBefore(who, rows("user", "assistant", "user", "assistant", "user"), "r4")).toBeUndefined();
    expect(memory.heardBefore(who, rows("user", "user"), "r1")).toBeUndefined();
    expect(memory.heardBefore(who, rows("user", "assistant", "assistant", "user"), "r3")).toBeUndefined();
    expect(memory.heardBefore(who, rows("assistant", "user"), "r1")).toBeUndefined();
    for (const other of [{ ...who, tenant_id: "t2" }, { ...who, person_id: "p2" }, { ...who, session_id: "s2" }]) expect(memory.heardBefore(other, twoTurns, "r2")).toBeUndefined();
  });

  it("en for lang tekst huskes ikke, heller ikke den forrige", () => {
    const memory = new ReadAloudMemory();
    memory.remember(who, "r0", "x".repeat(READ_ALOUD_LIMITS.chars));
    expect(memory.heardBefore(who, twoTurns, "r2")).toHaveLength(READ_ALOUD_LIMITS.chars);
    memory.remember(who, "r0", "x".repeat(READ_ALOUD_LIMITS.chars + 1));
    expect(memory.heardBefore(who, twoTurns, "r2")).toBeUndefined();
  });

  it("antallet samtaler er avgrenset, og den som sist ble brukt faller ut sist", () => {
    const memory = new ReadAloudMemory();
    const other = (i: number) => ({ ...who, session_id: `annen-${i}` });
    memory.remember(who, "r0", "lest opp");
    for (let i = 0; i < READ_ALOUD_LIMITS.conversations - 1; i += 1) memory.remember(other(i), "r0", "x");
    expect(memory.heardBefore(who, twoTurns, "r2")).toBe("lest opp");
    memory.remember(who, "r0", "lest opp igjen");
    memory.remember(other(READ_ALOUD_LIMITS.conversations), "r0", "x");
    expect(memory.heardBefore(who, twoTurns, "r2")).toContain("lest opp igjen");
    expect(memory.heardBefore(other(0), twoTurns, "r2")).toBeUndefined();
  });

  it("de tre siste turene i samtalen regnes sammen, og bindingen gjelder den siste", () => {
    const memory = new ReadAloudMemory();
    expect(READ_ALOUD_LIMITS.turns).toBe(3);
    ["første", "andre", "tredje", "fjerde"].forEach((text, i) => memory.remember(who, `u${i}`, text));
    const after = (row: string) => memory.heardBefore(who, [{ message_id: row, role: "user" }, { message_id: "a", role: "assistant" }, { message_id: "nå", role: "user" }], "nå");
    // hver tur for seg: det siste ordet i en tur limes aldri til det første i neste
    expect(after("u3")!.split("\n")).toEqual(["andre", "tredje", "fjerde"]);
    expect(after("u2")).toBeUndefined();
  });

  it("en ufullført siste tur gir ukjent, men teksten dens regnes med når en senere tur er fullført", () => {
    const memory = new ReadAloudMemory();
    memory.remember(who, "r0", "halvt svar", false);
    expect(memory.heardBefore(who, twoTurns, "r2")).toBeUndefined();
    memory.remember(who, "r2", "helt svar");
    const heard = memory.heardBefore(who, rows("user", "assistant", "user", "assistant", "user"), "r4")!;
    expect(heard).toContain("halvt svar");
    expect(heard).toContain("helt svar");
  });

  it("er en av de tre siste turene for lang til å huskes, er det ukjent til den ikke lenger teller med", () => {
    const memory = new ReadAloudMemory();
    memory.remember(who, "r0", "x".repeat(READ_ALOUD_LIMITS.chars + 1));
    for (const text of ["en", "to"]) {
      memory.remember(who, "r0", text);
      expect(memory.heardBefore(who, twoTurns, "r2")).toBeUndefined();
    }
    memory.remember(who, "r0", "tre");
    expect(memory.heardBefore(who, twoTurns, "r2")).toContain("tre");
  });
});

describe("/chat: live_transcript", () => {
  let server: ReturnType<typeof createApiServer>;
  let baseUrl: string;
  const calls: unknown[][] = [];

  beforeAll(async () => {
    const grants = {
      verify: async () => ({ ok: true, grant: { tenant_id: "t1", person_id: "p1", device_id: "d1", session_id: "s1", memory_space: "personal", channel: "voice", auth_strength: "signed", expires_at_ms: Date.now() + 60_000 } })
    } as unknown as SessionGrantService;
    const identity = { resolveIdentity: async (input: Record<string, unknown>) => ({ ok: true, identity: { ...input } }) } as unknown as IdentityService;
    const conversation = { handle: async (...args: unknown[]) => { calls.push(args); return { reply: "ok", routed: "fast" }; } } as unknown as ConversationEngine;
    server = createApiServer({
      identity, sessions: {} as unknown as SessionService, conversation, policy: {} as unknown as PolicyGateway,
      worker: {} as unknown as InProcessWorker, channelAuthority: {} as unknown as ChannelSessionAuthority, grants
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = async (accept: string, extra: Record<string, unknown>) => {
    calls.length = 0;
    const res = await fetch(`${baseUrl}/chat`, { method: "POST", headers: { "content-type": "application/json", accept }, body: JSON.stringify({ grant_token: "g", message: "hei", ...extra }) });
    await res.text();
    return res;
  };

  describe.each(["text/event-stream", "application/json"])("%s", (accept) => {
    it.each<[string, Record<string, unknown>, unknown]>([
      ["true", { live_transcript: true }, { live_transcript: true }],
      ["teksten «true»", { live_transcript: "true" }, undefined],
      ["tallet 1", { live_transcript: 1 }, undefined],
      ["false", { live_transcript: false }, undefined],
      ["utelatt", {}, undefined]
    ])("live_transcript %s", async (_label, extra, expected) => {
      expect((await post(accept, extra)).status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]![6]).toEqual(expected);
    });
  });

  it("ukjente felter avvises fortsatt", async () => {
    expect((await post("application/json", { live_transcripts: true })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
