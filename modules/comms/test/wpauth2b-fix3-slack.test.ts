import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderRejectedError, SlackAdapter } from "../src/index.ts";

/**
 * WP-AUTH2b fiksrunde 3 (M3 + L3): Slack. (1) `messageExists` (delt av klasse C `edit_message` og klasse D `delete_message`) faller tilbake til `conversations.replies` når `conversations.history` ikke treffer, slik at et TRÅDSVAR
 * ikke gir en falsk `message_not_found`. `conversations.replies` tar KUN `application/x-www-form-urlencoded` (GET med spørrestreng; ikke JSON-hjelperen), og alt som ikke BEVISER at meldingen finnes er `false` (fail-lukket for
 * redigering). Hvorvidt `conversations.history` utelater trådsvar er `NOT VERIFIED` (dokumentasjonen sier det ikke direkte); fallbacken er ufarlig om den gjør det. (2) `chat.update` har `parse` og IKKE `unfurl_links`/`unfurl_media`
 * (de finnes kun på `chat.postMessage`); `parse: "none"` gjør at en redigering ikke auto-lenker, som sendingen. `fetch` er stubbet: ingen nettverk.
 */
interface Call { url: string; init: RequestInit }
let calls: Call[] = [];
function stub(handler: (call: Call) => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call);
  });
}
const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bodyOf = (c: Call): Record<string, unknown> => JSON.parse(String(c.init.body)) as Record<string, unknown>;
afterEach(() => vi.unstubAllGlobals());

const PARENT = "1731840000.000100";
const REPLY = "1731840000.000200";
const target = (over: { recipient?: string; target_message_id?: string } = {}) => ({ account_ref: "T0AAAAAAAA", recipient: "C0AAAAAAAA", target_message_id: REPLY, ...over });
const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });

/** history og replies med hvert sitt svar (en funksjon per metode, så en test kan skille dem). */
function route(history: () => Response, replies: () => Response): void {
  stub((call) => {
    if (call.url === "https://slack.com/api/conversations.history") return history();
    if (call.url.startsWith("https://slack.com/api/conversations.replies")) return replies();
    return jsonRes({ ok: false, error: "unexpected_method" });
  });
}

describe("M3: messageExists faller tilbake til conversations.replies når history ikke treffer", () => {
  it("toppnivåmelding: history treffer, og replies kalles ALDRI (ett kall)", async () => {
    stub(() => jsonRes({ ok: true, messages: [{ ts: PARENT }] }));
    expect(await new SlackAdapter().messageExists(target({ target_message_id: PARENT }), "fake-token-for-test")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://slack.com/api/conversations.history");
    expect(calls[0]!.init.method).toBe("POST");
    expect(bodyOf(calls[0]!)).toEqual({ channel: "C0AAAAAAAA", latest: PARENT, inclusive: true, limit: 1 });
  });

  it("trådsvar: history treffer ikke (gir den ELDRE toppnivåmeldingen), replies treffer: true; replies er en GET med spørrestreng (form-kodet), uten JSON-kropp og uten JSON-innholdstype", async () => {
    route(
      () => jsonRes({ ok: true, messages: [{ ts: PARENT }] }),
      () => jsonRes({ ok: true, messages: [{ ts: PARENT, thread_ts: PARENT }, { ts: REPLY, thread_ts: PARENT }], has_more: false })
    );
    expect(await new SlackAdapter().messageExists(target(), "fake-token-for-test")).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe(`https://slack.com/api/conversations.replies?channel=C0AAAAAAAA&ts=${REPLY}&limit=200`);
    expect(calls[1]!.init.method).toBe("GET");
    expect(calls[1]!.init.body).toBeUndefined();
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer fake-token-for-test");
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("content-type");
  });

  it("finnes ikke: history treffer ikke og replies sier thread_not_found: false (begge kall gjort)", async () => {
    route(() => jsonRes({ ok: true, messages: [] }), () => jsonRes({ ok: false, error: "thread_not_found" }));
    expect(await new SlackAdapter().messageExists(target(), "t")).toBe(false);
    expect(calls.map((c) => c.url.split("?")[0])).toEqual(["https://slack.com/api/conversations.history", "https://slack.com/api/conversations.replies"]);
  });

  it("flere sider mulig (has_more) og målet er ikke på første side: false (fail-lukket), og det blar ikke videre (ingen tredje forespørsel)", async () => {
    route(
      () => jsonRes({ ok: true, messages: [{ ts: PARENT }] }),
      () => jsonRes({ ok: true, messages: [{ ts: PARENT, thread_ts: PARENT }], has_more: true, response_metadata: { next_cursor: "dXNlcjpVMDYxTkZUVDI=" } })
    );
    expect(await new SlackAdapter().messageExists(target(), "t")).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["avslag (missing_scope)", () => jsonRes({ ok: false, error: "missing_scope" })],
    ["rate limit (429)", () => jsonRes({ ok: false, error: "ratelimited" }, 429)],
    ["HTTP 500 uten kropp", () => new Response("", { status: 500 })],
    ["uleselig kropp", () => new Response("<html>", { status: 200 })],
    ["ok uten messages", () => jsonRes({ ok: true })],
    ["messages er ikke en liste", () => jsonRes({ ok: true, messages: "x" })],
    ["ts er et tall, ikke en streng", () => jsonRes({ ok: true, messages: [{ ts: 1731840000.0002 }] })],
    ["meldinger uten ts", () => jsonRes({ ok: true, messages: [{}, null, "x", { ts: null }] })],
    ["annen melding (annen ts)", () => jsonRes({ ok: true, messages: [{ ts: "1731840000.000299" }] })],
    // kroppen har målet, men svaret er ikke et bevis (kun `ok: true` er det): aldri true på et svar som ikke sier ok
    ["ok mangler, men kroppen har målet", () => jsonRes({ messages: [{ ts: REPLY }] })],
    ["ok er en streng, ikke den boolske true, og kroppen har målet", () => jsonRes({ ok: "true", messages: [{ ts: REPLY }] })],
    ["ok: false selv om kroppen har målet", () => jsonRes({ ok: false, error: "thread_not_found", messages: [{ ts: REPLY }] })]
  ])("feil fra replies (%s): false, aldri et unntak og aldri true", async (_name, replies) => {
    route(() => jsonRes({ ok: true, messages: [{ ts: PARENT }] }), replies);
    expect(await new SlackAdapter().messageExists(target(), "t")).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("nettverksfeil i replies (etter at history lyktes) gir false, ikke et unntak", async () => {
    stub((call) => {
      if (call.url.startsWith("https://slack.com/api/conversations.replies")) throw reset;
      return jsonRes({ ok: true, messages: [{ ts: PARENT }] });
    });
    expect(await new SlackAdapter().messageExists(target(), "t")).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("en feil i selve history er uendret: unntaket går videre, og replies kalles ikke", async () => {
    stub(() => jsonRes({ ok: false, error: "missing_scope" }));
    const err = await new SlackAdapter().messageExists(target(), "t").catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as Error).message).toBe("comms_provider_rejected:slack:missing_scope");
    expect(calls).toHaveLength(1);
  });

  it("kanal og ts URL-kodes i spørrestrengen: ingen parameter kan smugles inn", async () => {
    route(() => jsonRes({ ok: true, messages: [] }), () => jsonRes({ ok: false, error: "thread_not_found" }));
    await new SlackAdapter().messageExists(target({ recipient: "C0A&ts=1.1&limit=1" }), "t");
    const url = new URL(calls[1]!.url);
    expect(url.searchParams.getAll("channel")).toEqual(["C0A&ts=1.1&limit=1"]);
    expect(url.searchParams.getAll("ts")).toEqual([REPLY]);
    expect(url.searchParams.getAll("limit")).toEqual(["200"]);
  });
});

describe("M3: samme funksjon for klasse C edit_message og klasse D delete_message (ÉN lesing, ÉN fallback)", () => {
  const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
  const read = (relative: string): string => readFileSync(join(ROOT, relative), "utf8");

  it("edit_message og delete_message har begge `check_message_target` som preflight_action, og klasse C-adapteren leser den samme handlingen", () => {
    const tools = read("modules/comms/src/tools.ts");
    for (const action of ["edit_message", "delete_message"]) {
      const start = tools.indexOf(`action: "${action}"`);
      expect(start, action).toBeGreaterThan(0);
      const block = tools.slice(start, tools.indexOf("\n    },", start));
      expect(block, action).toContain('preflight_action: "check_message_target"');
    }
    expect(read("modules/comms/src/class-c-adapter.ts")).toContain('action: "check_message_target"');
  });

  it("check_message_target -> funnel.checkTarget -> adapter.messageExists, og SlackAdapter.messageExists er den ENESTE lesingen av conversations.history i comms (ingen parallell eksistenslesing)", () => {
    expect(read("modules/comms/src/transport.ts")).toMatch(/case "check_message_target":\s*\n\s*return \{ data: await funnel\.checkTarget\(/);
    expect(read("modules/comms/src/funnel.ts")).toMatch(/async checkTarget\([\s\S]*?adapter\.messageExists\(/);
    const adapters = read("modules/comms/src/adapters.ts");
    expect(adapters.match(/"conversations\.history"/g)).toHaveLength(1);
    expect(adapters.match(/conversations\.replies\?/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(adapters).not.toMatch(/this\.api\("conversations\.replies"/);
  });
});

describe("L3: chat.update har parse og ikke unfurl_links/unfurl_media (de finnes kun på chat.postMessage)", () => {
  it("edit sender nøyaktig channel, ts, text og parse: none", async () => {
    stub(() => jsonRes({ ok: true, ts: "1.2" }));
    await new SlackAdapter().edit({ account_ref: "T0AAAAAAAA", recipient: "C0AAAAAAAA", target_message_id: "1.2", text: "rettet" }, "t");
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.update");
    expect(bodyOf(calls[0]!)).toEqual({ channel: "C0AAAAAAAA", ts: "1.2", text: "rettet", parse: "none" });
  });

  it("chat.postMessage beholder unfurl_links/unfurl_media: false og har ikke parse (standard none)", async () => {
    stub(() => jsonRes({ ok: true, ts: "1.3", message: {} }));
    await new SlackAdapter().send({ account_ref: "T0AAAAAAAA", recipient: "C0AAAAAAAA", text: "hei", template: null, media: null, thread_ref: null }, "t");
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(bodyOf(calls[0]!)).toEqual({ channel: "C0AAAAAAAA", text: "hei", unfurl_links: false, unfurl_media: false });
  });

  it("kommentaren i adapteren sier at unfurl-flaggene gjelder chat.postMessage og at chat.update har parse", () => {
    const text = readFileSync(join(fileURLToPath(new URL("../../../", import.meta.url)), "modules/comms/src/adapters.ts"), "utf8");
    expect(text).toMatch(/`unfurl_links`\/`unfurl_media` finnes KUN på `chat\.postMessage`/);
    expect(text).not.toMatch(/`unfurl_links`\/`unfurl_media`[^\n]*`chat\.update`[^\n]*(finnes|gjelder|støtter)/);
    expect(text).toMatch(/`chat\.update`[^\n]*`parse`/);
    expect(text).not.toMatch(/Lenke-\/mediaforhåndsvisning er slått av\s*\n\s*\* \(Slack henter ellers URL-er i teksten selv\)\./);
  });
});
