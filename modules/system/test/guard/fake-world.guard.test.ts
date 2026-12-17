import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseSse } from "../../src/owner-device.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { routesFor } from "../../src/world/hosts.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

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
  vendors.telegram.reset();
});

const chatBody = (extra: Record<string, unknown> = {}) => JSON.stringify({ model: "gemma-local", messages: [{ role: "user", content: "hei verden" }], max_tokens: 64, ...extra });
const post = (path: string, body: string, headers: Record<string, string> = {}) => fetch(`${world.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

describe("FakeWorld: modell-leverandøren (OpenAI-kompatibel)", () => {
  it("svarer uten strøm med choices og usage, og logger kallet med identitet og modell", async () => {
    vendors.model.script({ kind: "reply", text: "Hei fra fake-modellen", promptTokens: 12, completionTokens: 5 });
    const res = await post("/model/gemma-local/v1/chat/completions", chatBody());
    expect(res.status).toBe(200);
    const json = (await res.json()) as { choices: { message: { content: string }; finish_reason: string }[]; usage: { prompt_tokens: number; completion_tokens: number } };
    expect(json.choices[0]?.message.content).toBe("Hei fra fake-modellen");
    expect(json.choices[0]?.finish_reason).toBe("stop");
    expect(json.usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 5 });
    expect(vendors.model.calls).toHaveLength(1);
    expect(vendors.model.calls[0]).toMatchObject({ identity: "gemma-local", model: "gemma-local", stream: false });
    expect(world.unexpectedEgress()).toEqual([]);
  });

  it("svarer med SSE (data-biter, finish_reason, usage-bit og [DONE]) når stream=true", async () => {
    vendors.model.script({ kind: "reply", text: "en to tre fire fem seks" });
    const res = await post("/model/gemma-local/v1/chat/completions", chatBody({ stream: true, stream_options: { include_usage: true } }));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const frames = text.split("\n\n").filter((f) => f.startsWith("data: ") && !f.includes("[DONE]")).map((f) => JSON.parse(f.slice(6)) as { choices: { delta?: { content?: string }; finish_reason: string | null }[]; usage?: unknown });
    expect(frames.map((f) => f.choices[0]?.delta?.content ?? "").join("")).toBe("en to tre fire fem seks");
    expect(frames.some((f) => f.choices[0]?.finish_reason === "stop")).toBe(true);
    expect(frames.at(-1)?.usage).toBeDefined();
    expect(vendors.model.calls[0]?.stream).toBe(true);
  });

  it("kan skriptes til feil, failover-sekvens og avbrutt strøm", async () => {
    vendors.model.script({ kind: "error", status: 503, message: "overloaded" }, { kind: "reply", text: "andre forsøk" }, { kind: "interrupted", partial: "halv" });
    const first = await post("/model/x/v1/chat/completions", chatBody());
    expect(first.status).toBe(503);
    expect(await first.text()).toContain("overloaded");
    const second = await post("/model/x/v1/chat/completions", chatBody());
    expect(((await second.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content).toBe("andre forsøk");
    const cut = await post("/model/x/v1/chat/completions", chatBody({ stream: true }));
    const reader = cut.body?.getReader();
    let received = "";
    let failed = false;
    try {
      for (;;) {
        const part = await reader?.read();
        if (part === undefined || part.done) break;
        received += new TextDecoder().decode(part.value);
      }
    } catch {
      failed = true;
    }
    expect(received).toContain("halv");
    expect(received).not.toContain("[DONE]");
    expect(received).not.toContain('"finish_reason":"stop"');
    void failed;
    expect(vendors.model.calls).toHaveLength(3);
  });

  it("ruter en hostet leverandørvert (x-sys-original-host) til samme modell-fake med vertsnavn i loggen", async () => {
    const res = await post("/v1/chat/completions", chatBody({ model: "gpt-sys" }), { "x-sys-original-host": "api.openai.com", authorization: "Bearer composed-at-runtime" });
    expect(res.status).toBe(200);
    expect(vendors.model.calls[0]).toMatchObject({ host: "api.openai.com", model: "gpt-sys", identity: null });
    // autorisasjonsheaderen lagres aldri i klartekst i forespørselsloggen
    expect(world.requests("model").at(-1)?.headers["authorization"]).toBe("<masked>");
  });

  it("avviser en kropp uten model/messages med 400 (adapteren sender alltid begge)", async () => {
    const res = await post("/model/x/v1/chat/completions", JSON.stringify({ prompt: "x" }));
    expect(res.status).toBe(400);
  });

  it("strukturerte kall (response_format, minneuttrekket) har egen kø og standard: et chat-steg spises aldri av dem", async () => {
    vendors.model.script({ kind: "reply", text: "chat-svaret" });
    const structured = await post("/model/x/v1/chat/completions", chatBody({ response_format: { type: "json_schema", json_schema: { name: "uttrekk", schema: {} } } }));
    const structuredText = ((await structured.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content;
    expect(JSON.parse(structuredText as string)).toEqual({ candidates: [] });
    const chat = await post("/model/x/v1/chat/completions", chatBody());
    expect(((await chat.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content).toBe("chat-svaret");
    expect(vendors.model.calls.map((c) => c.structured)).toEqual([true, false]);
    expect(vendors.model.chatCalls).toHaveLength(1);
    vendors.model.scriptStructured({ kind: "reply", text: '{"candidates":[{"x":1}]}' });
    const scripted = await post("/model/x/v1/chat/completions", chatBody({ response_format: { type: "json_object" } }));
    expect(((await scripted.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content).toBe('{"candidates":[{"x":1}]}');
    vendors.model.reset();
    expect(vendors.model.calls).toHaveLength(0);
  });
});

describe("FakeWorld: uventet trafikk teller", () => {
  it("en sti ingen leverandør kjenner gir 404 og havner i unexpectedEgress", async () => {
    const before = world.unexpectedEgress().length;
    const res = await fetch(`${world.url}/model/x/v1/embeddings`, { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
    const unknownHost = await fetch(`${world.url}/v1/chat/completions`, { method: "POST", headers: { "x-sys-original-host": "api.not-faked.example" }, body: chatBody() });
    expect(unknownHost.status).toBe(404);
    const added = world.unexpectedEgress().slice(before);
    expect(added).toHaveLength(2);
    expect(added.every((e) => e.kind === "unhandled_world_request")).toBe(true);
    expect(added[1]?.detail).toContain("api.not-faked.example");
  });

  it("rapportert blokkert trafikk dedupliseres på prosess+sekvens, og selvtest-prober telles ikke", () => {
    const fresh = world.unexpectedEgress().length;
    world.reportEgress({ proc: "p@1", seq: 7, type: "egress_blocked", via: "net", host: "dedupe.invalid", port: 80 });
    world.reportEgress({ proc: "p@1", seq: 7, type: "egress_blocked", via: "net", host: "dedupe.invalid", port: 80 });
    world.reportEgress({ proc: "p@1", seq: 8, type: "egress_blocked", via: "net", host: "probe.invalid", probe: true });
    world.reportEgress({ proc: "p@1", seq: 9, type: "preload_active" });
    expect(world.unexpectedEgress().length - fresh).toBe(1);
  });

  it("rutetabellen er unik per vert og kommer fra de registrerte leverandørene", () => {
    const routes = world.routes();
    expect(routes["api.openai.com"]).toBe("model");
    expect(routes["api.telegram.org"]).toBe("telegram");
    expect(Object.keys(routes).sort()).toEqual([...world.vendors().flatMap((v) => v.hosts)].sort());
  });
});

describe("FakeWorld: registeret nekter dobbeltregistrering", () => {
  const vendor = (id: string, hosts: string[]) => ({ id, hosts, pathPrefixes: [], handle: () => undefined });

  it("routesFor kaster world_host_claimed_twice når to leverandører (eller en leverandør med dubletter) eier samme vert", () => {
    expect(routesFor([vendor("a", ["x.invalid"]), vendor("b", ["y.invalid"])])).toEqual({ "x.invalid": "a", "y.invalid": "b" });
    expect(() => routesFor([vendor("a", ["same.invalid"]), vendor("b", ["other.invalid", "same.invalid"])])).toThrow(/world_host_claimed_twice:same\.invalid/);
    expect(() => routesFor([vendor("a", ["dup.invalid", "dup.invalid"])])).toThrow(/world_host_claimed_twice:dup\.invalid/);
  });

  it("FakeWorld.routes() og addVendor avviser dobbeltregistrering (samme id, samme vert)", async () => {
    const fresh = await FakeWorld.start();
    try {
      fresh.addVendor(vendor("a", ["same.invalid"]));
      expect(() => fresh.addVendor(vendor("a", ["annen.invalid"]))).toThrow(/world_vendor_registered_twice:a/);
      fresh.addVendor(vendor("b", ["same.invalid"]));
      expect(() => fresh.routes()).toThrow(/world_host_claimed_twice:same\.invalid/);
    } finally {
      await fresh.stop();
    }
  });
});

describe("FakeWorld: Telegram Bot API", () => {
  const call = (method: string, init: RequestInit = {}, query = "") => fetch(`${world.url}/bot123456:composed-at-runtime/${method}${query}`, { ...init, headers: { "x-sys-original-host": "api.telegram.org", "content-type": "application/json" } });

  it("getMe, sendMessage (logges) og offset-bevisst getUpdates", async () => {
    expect(((await (await call("getMe")).json()) as { result: { is_bot: boolean } }).result.is_bot).toBe(true);
    const sent = await call("sendMessage", { method: "POST", body: JSON.stringify({ chat_id: "777", text: "hei bot" }) });
    expect(sent.status).toBe(200);
    expect(vendors.telegram.sent).toEqual([expect.objectContaining({ chatId: "777", text: "hei bot" })]);

    const a = vendors.telegram.enqueueUpdate({ chatId: 777, fromId: 11, text: "en" });
    const b = vendors.telegram.enqueueUpdate({ chatId: 777, fromId: 11, text: "to" });
    const all = (await (await call("getUpdates", {}, "?offset=0&timeout=0")).json()) as { result: { update_id: number }[] };
    expect(all.result.map((u) => u.update_id)).toEqual([a.update_id, b.update_id]);
    const after = (await (await call("getUpdates", {}, `?offset=${b.update_id}&timeout=0`)).json()) as { result: { update_id: number }[] };
    expect(after.result.map((u) => u.update_id)).toEqual([b.update_id]);
  });

  it("failNext gir en feilstatus én gang; ukjent metode og dårlig sendMessage er avvist", async () => {
    vendors.telegram.failNext(429);
    expect((await call("getMe")).status).toBe(429);
    expect((await call("getMe")).status).toBe(200);
    expect((await call("sendMessage", { method: "POST", body: JSON.stringify({ text: "uten chat" }) })).status).toBe(400);
    const before = world.unexpectedEgress().length;
    expect((await call("deleteWebhook", { method: "POST", body: "{}" })).status).toBe(404);
    expect(world.unexpectedEgress().length - before).toBe(1);
  });
});

describe("SSE-parseren i OwnerDevice", () => {
  it("leser event/data-par og JSON", () => {
    expect(parseSse('event: token\ndata: {"t":"a"}\n\nevent: done\ndata: {"ok":true}\n\n')).toEqual([
      { event: "token", data: { t: "a" } },
      { event: "done", data: { ok: true } }
    ]);
  });
});
