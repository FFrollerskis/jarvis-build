import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscordTransport, SlackTransport, TelegramTransport, TwilioTransport, WhatsAppTransport } from "../src/live-transports.ts";

/**
 * WP-SECFIX29: en utgående melding får ALDRI lenkeforhåndsvisning der leverandøren har en innstilling for det. Med forhåndsvisning på henter leverandøren en adresse i meldingsteksten selv, uten at mottakeren har
 * trykket på noe. Ellers sendes meldingen som før (samme mottaker, samme tekst). Twilio og Telnyx (SMS) har ingen slik innstilling.
 */
const URL_TEXT = "Se https://example.invalid/side?x=1";

interface Call { url: string; body: unknown }

function stub(response: unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: String(url), body: raw.startsWith("{") ? JSON.parse(raw) : raw });
    return { ok: true, json: async () => response } as unknown as Response;
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("A: verktøylagets transporter slår av forhåndsvisningen", () => {
  it("Telegram sendMessage: link_preview_options.is_disabled=true, ellers uendret", async () => {
    const calls = stub({ result: { message_id: 7 } });
    await new TelegramTransport("chat-1").invoke("notify", { message: URL_TEXT }, "token-x");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bottoken-x/sendMessage");
    expect(calls[0]!.body).toEqual({ chat_id: "chat-1", text: URL_TEXT, link_preview_options: { is_disabled: true } });
  });

  it("Slack chat.postMessage: unfurl_links=false og unfurl_media=false", async () => {
    const calls = stub({ ok: true, ts: "1.2" });
    await new SlackTransport().invoke("notify", { channel: "#general", message: URL_TEXT }, "token-x");
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(calls[0]!.body).toEqual({ channel: "#general", text: URL_TEXT, unfurl_links: false, unfurl_media: false });
  });

  it("Discord opprett melding: flags=4 (SUPPRESS_EMBEDS)", async () => {
    const calls = stub({ id: "1" });
    await new DiscordTransport().invoke("notify", { channel_id: "111", message: URL_TEXT }, "token-x");
    expect(calls[0]!.body).toEqual({ content: URL_TEXT, flags: 4 });
  });

  it("WhatsApp tekstmelding: preview_url=false", async () => {
    const calls = stub({ messages: [{ id: "wamid.1" }] });
    await new WhatsAppTransport(async () => "1234567890").invoke("notify", { to: "+4790000000", message: URL_TEXT }, "token-x");
    expect(calls[0]!.body).toEqual({ messaging_product: "whatsapp", to: "+4790000000", type: "text", text: { body: URL_TEXT, preview_url: false } });
  });

  it("Twilio SMS har ingen innstilling: kroppen er uendret", async () => {
    const calls = stub({ sid: "SM1" });
    await new TwilioTransport(async () => "AC0000000000", async () => "+4790000001").invoke("notify", { to: "+4790000000", message: URL_TEXT }, "token-x");
    expect(calls[0]!.body).toBe(new URLSearchParams({ To: "+4790000000", From: "+4790000001", Body: URL_TEXT }).toString());
  });
});
