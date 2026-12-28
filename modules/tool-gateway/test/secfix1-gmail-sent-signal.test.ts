import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GmailTransport } from "@jarvis/tool-gateway";

/**
 * WP-SECFIX1 fiksrunde 1 (F4): `list_messages` eksponerer `sent` ("true"/"false") avledet av Gmail-etiketten SENT. Synken bruker KUN dette signalet (ikke From-headeren) for å regne en melding som utgående.
 * Etikettens semantikk er `NOT VERIFIED` mot offisiell dokumentasjon (dokumentasjonsverter er sperret i byggemiljøet): testen låser at transporten gjengir etiketten, ikke at leverandøren oppfører seg slik.
 */
const originalFetch = global.fetch;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("GmailTransport list_messages: sent-signalet", () => {
  let queue: Response[];

  beforeEach(() => {
    queue = [];
    global.fetch = vi.fn(async (input: string | URL) => {
      if (String(input).startsWith("https://oauth2.googleapis.com/token")) return jsonResponse(200, { access_token: "fake-access-token" });
      const next = queue.shift();
      if (!next) throw new Error(`uventet fetch-kall uten kø-oppføring: ${String(input)}`);
      return next;
    }) as unknown as typeof fetch;
    process.env["JARVIS_GOOGLE_CLIENT_ID"] = "test-client-id";
    process.env["JARVIS_GOOGLE_CLIENT_SECRET"] = "test-client-secret";
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  const message = (id: string, labelIds: string[] | undefined) => ({
    id, threadId: `t-${id}`, internalDate: "1700000000000", ...(labelIds === undefined ? {} : { labelIds }),
    payload: { headers: [{ name: "From", value: "konto@eksempel.test" }, { name: "To", value: "kari@kunde.test" }, { name: "Subject", value: "Emne" }], mimeType: "text/plain", body: { data: Buffer.from("x").toString("base64") } }
  });

  it("SENT-etiketten gir sent === \"true\"; INBOX/UNREAD og manglende etiketter gir \"false\" (fail-closed)", async () => {
    queue.push(jsonResponse(200, { messages: [{ id: "m-sent" }, { id: "m-inbox" }, { id: "m-nolabels" }, { id: "m-both" }] }));
    queue.push(jsonResponse(200, message("m-sent", ["SENT"])));
    queue.push(jsonResponse(200, message("m-inbox", ["INBOX", "UNREAD"])));
    queue.push(jsonResponse(200, message("m-nolabels", undefined)));
    queue.push(jsonResponse(200, message("m-both", ["INBOX", "SENT"])));
    const result = await new GmailTransport("konto@eksempel.test").invoke("list_messages", { max: 10 }, "refresh-token");
    const data = result.data as { messages: Array<{ id: string; sent: string }> };
    expect(Object.fromEntries(data.messages.map((m) => [m.id, m.sent]))).toEqual({ "m-sent": "true", "m-inbox": "false", "m-nolabels": "false", "m-both": "true" });
  });

  it("From-headeren alene gir aldri sent === \"true\" (signalet kommer fra etiketten)", async () => {
    queue.push(jsonResponse(200, { messages: [{ id: "m-from-account" }] }));
    queue.push(jsonResponse(200, message("m-from-account", ["INBOX"])));
    const result = await new GmailTransport("konto@eksempel.test").invoke("list_messages", { max: 10 }, "refresh-token");
    const data = result.data as { messages: Array<{ from: string; sent: string }> };
    expect(data.messages[0]?.from).toBe("konto@eksempel.test");
    expect(data.messages[0]?.sent).toBe("false");
  });
});
