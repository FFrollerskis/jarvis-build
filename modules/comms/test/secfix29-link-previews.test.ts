import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscordAdapter, type AdapterSend } from "../src/index.ts";

/**
 * WP-SECFIX29: Discord-adapteren slår av forhåndsvisningen (`flags` med SUPPRESS_EMBEDS) både når en melding opprettes og når teksten redigeres. Slack- og WhatsApp-adapterne gjør det fra før (se `adapters.test.ts`);
 * SMS-, Messenger-, Instagram- og Teams-adapterne har ingen kjent innstilling.
 */
const calls: Array<{ url: string; body: unknown }> = [];

function stub(): void {
  calls.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) as unknown });
    return new Response(JSON.stringify({ id: "123456789012345999" }), { status: 200, headers: { "content-type": "application/json" } });
  });
}

const TEXT = "Se https://example.invalid/side?x=1";
const send = (over: Partial<AdapterSend> = {}): AdapterSend => ({ account_ref: "g", recipient: "123456789012345678", text: TEXT, template: null, media: null, thread_ref: null, ...over });

afterEach(() => vi.unstubAllGlobals());

describe("A: DiscordAdapter slår av forhåndsvisningen", () => {
  it("opprett: flags=4 ved siden av omtale-vernet", async () => {
    stub();
    await new DiscordAdapter().send(send(), "token-x");
    expect(calls[0]!.body).toEqual({ content: TEXT, allowed_mentions: { parse: [] }, flags: 4 });
  });

  it("svar i tråd: flags=4 sammen med message_reference", async () => {
    stub();
    await new DiscordAdapter().send(send({ thread_ref: "123456789012345001" }), "token-x");
    expect(calls[0]!.body).toEqual({ content: TEXT, allowed_mentions: { parse: [] }, flags: 4, message_reference: { message_id: "123456789012345001", fail_if_not_exists: false } });
  });

  it("rediger: flags=4, så en ny lenke i redigert tekst ikke får forhåndsvisning", async () => {
    stub();
    await new DiscordAdapter().edit({ account_ref: "g", recipient: "123456789012345678", target_message_id: "123456789012345001", text: TEXT }, "token-x");
    expect(calls[0]!.body).toEqual({ content: TEXT, allowed_mentions: { parse: [] }, flags: 4 });
  });
});
