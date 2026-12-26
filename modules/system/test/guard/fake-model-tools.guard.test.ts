import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/**
 * Modell-fakens verktøykall (SYS2a): formen er den `LocalOpenAiCompatibleAdapter` (packages/provider-adapters/src/local-llm.ts) sender og leser:
 * forespørsel `tools: [{ type: "function", function: { name, ... } }]`, verktøyresultat som `role: "tool"` med `tool_call_id`, svar med
 * `message.tool_calls` (uten strøm) eller `delta.tool_calls` med `index` (med strøm) og `finish_reason: "tool_calls"`.
 */
let world: FakeWorld;
let vendors: WorldVendors;

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
beforeEach(() => {
  vendors.model.reset();
});

const post = (body: Record<string, unknown>) =>
  fetch(`${world.url}/model/gemma-local/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gemma-local", max_tokens: 64, ...body }) });
const tools = [
  { type: "function", function: { name: "read_recent_email", description: "les e-post", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "calendar__list_events", description: "les kalender", parameters: { type: "object", properties: {} } } }
];
const user = [{ role: "user", content: "hva står i innboksen" }];

describe("modell-fake: verktøykall uten strøm", () => {
  it("svarer med message.tool_calls (id, type, navn, JSON-argumenter), content null og finish_reason tool_calls", async () => {
    vendors.model.script({ kind: "tool_calls", calls: [{ name: "read_recent_email", arguments: { max: 10 } }] });
    const res = await post({ messages: user, tools });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: { message: { role: string; content: string | null; tool_calls: { id: string; type: string; function: { name: string; arguments: string } }[] }; finish_reason: string }[]; usage: { total_tokens: number } };
    const choice = body.choices[0];
    expect(choice?.finish_reason).toBe("tool_calls");
    expect(choice?.message.content).toBeNull();
    expect(choice?.message.tool_calls).toHaveLength(1);
    expect(choice?.message.tool_calls[0]).toMatchObject({ type: "function", function: { name: "read_recent_email" } });
    expect(JSON.parse(choice?.message.tool_calls[0]?.function.arguments as string)).toEqual({ max: 10 });
    expect(choice?.message.tool_calls[0]?.id).toMatch(/^call-sys-\d+-0$/);
    expect(body.usage.total_tokens).toBeGreaterThan(0);
  });

  it("loggfører tilbudte verktøynavn og beholder verktøykall og verktøyresultat i meldingene (det modellen faktisk fikk se)", async () => {
    vendors.model.script({ kind: "tool_calls", calls: [{ name: "read_recent_email", id: "call-x" }], text: "jeg slår opp" }, { kind: "reply", text: "ferdig" });
    const first = await post({ messages: user, tools });
    const message = ((await first.json()) as { choices: { message: { content: string; tool_calls: { id: string }[] } }[] }).choices[0]?.message;
    expect(message?.content).toBe("jeg slår opp");
    expect(message?.tool_calls[0]?.id).toBe("call-x");
    await post({
      messages: [
        ...user,
        { role: "assistant", content: null, tool_calls: [{ id: "call-x", type: "function", function: { name: "read_recent_email", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call-x", content: "Resultat fra verktøyet" }
      ],
      tools
    });
    const [a, b] = vendors.model.calls;
    expect(a?.tools).toEqual(["read_recent_email", "calendar__list_events"]);
    expect(a?.messages).toEqual([{ role: "user", content: "hva står i innboksen" }]);
    expect(b?.messages[1]).toMatchObject({ role: "assistant", content: null, toolCalls: [{ id: "call-x", name: "read_recent_email", arguments: "{}" }] });
    expect(b?.messages[2]).toMatchObject({ role: "tool", toolCallId: "call-x", content: "Resultat fra verktøyet" });
  });

  it("uten tools i forespørselen er listen over tilbudte verktøy tom", async () => {
    await post({ messages: user });
    expect(vendors.model.calls[0]?.tools).toEqual([]);
  });
});

describe("modell-fake: svar som gjentar det modellen fikk", () => {
  it("`echoLines` legger til de mottatte linjene som nevner en av strengene, og ingen andre; uten dem er svaret uendret", async () => {
    vendors.model.script({ kind: "reply", text: "Ok.", echoLines: ["kaffe"] }, { kind: "reply", text: "Ok." });
    const messages = [{ role: "system", content: "- te om morgenen\n- kaffe om kvelden" }, { role: "user", content: "hva drikker jeg" }];
    const content = async (): Promise<string> => ((await (await post({ messages })).json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content as string;
    expect(await content()).toBe("Ok.\n- kaffe om kvelden");
    expect(await content()).toBe("Ok.");
  });
});

describe("modell-fake: verktøykall med SSE-strøm", () => {
  const frames = async (res: Response) =>
    (await res.text())
      .split("\n\n")
      .filter((f) => f.startsWith("data: ") && !f.includes("[DONE]"))
      .map((f) => JSON.parse(f.slice(6)) as { choices: { delta?: { content?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason: string | null }[]; usage?: unknown });

  it("strømmer navn først og argumentene i eget delta, per index, så finish_reason tool_calls, usage og [DONE]", async () => {
    vendors.model.script({ kind: "tool_calls", calls: [{ name: "read_recent_email", arguments: { max: 3 } }, { name: "calendar__list_events", arguments: {} }] });
    const res = await post({ messages: user, tools, stream: true, stream_options: { include_usage: true } });
    const raw = await res.clone().text();
    expect(raw.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const parsed = await frames(res);
    const pending = new Map<number, { id?: string; name: string; args: string }>();
    for (const frame of parsed) {
      for (const tc of frame.choices[0]?.delta?.tool_calls ?? []) {
        const entry = pending.get(tc.index) ?? { name: "", args: "" };
        pending.set(tc.index, entry);
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.args += tc.function.arguments;
      }
    }
    // Samme sammenstilling som adapterens stream(): navnet bygges av alle `name`-biter, argumentene av alle `arguments`-biter.
    expect([...pending.values()].map((p) => p.name)).toEqual(["read_recent_email", "calendar__list_events"]);
    expect(JSON.parse(pending.get(0)?.args as string)).toEqual({ max: 3 });
    expect(JSON.parse(pending.get(1)?.args as string)).toEqual({});
    expect(parsed.some((f) => f.choices[0]?.finish_reason === "tool_calls")).toBe(true);
    expect(parsed.at(-1)?.usage).toBeDefined();
  });

  it("sender valgfri tekst som content-delta før verktøykallene", async () => {
    vendors.model.script({ kind: "tool_calls", text: "et øyeblikk", calls: [{ name: "read_recent_email" }] });
    const parsed = await frames(await post({ messages: user, tools, stream: true }));
    const firstToolFrame = parsed.findIndex((f) => (f.choices[0]?.delta?.tool_calls ?? []).length > 0);
    const textFrame = parsed.findIndex((f) => f.choices[0]?.delta?.content === "et øyeblikk");
    expect(textFrame).toBeGreaterThanOrEqual(0);
    expect(textFrame).toBeLessThan(firstToolFrame);
  });
});
