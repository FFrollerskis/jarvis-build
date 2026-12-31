import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { HttpError, MAX_JSON_BODY_BYTES, MAX_JSON_DEPTH, readJsonBody } from "../src/http-guard.ts";
import { createApiServer } from "../src/server.ts";

/** WP-SECDEPS: en JSON-kropp har en strukturell nestingsgrense (64, samme tall som utkastgrensen i ekspertregisteret) som sjekkes før noe skjema ser innholdet. */

/** En falsk innkommende forespørsel: en `PassThrough` med `headers`. */
function fakeReq(body: string): IncomingMessage {
  const stream = Object.assign(new PassThrough(), { headers: {} as Record<string, string> });
  stream.end(Buffer.from(body, "utf8"));
  return stream as unknown as IncomingMessage;
}

async function outcome(body: string): Promise<{ ok: true; value: unknown } | { ok: false; status: number; code: string } | { ok: false; other: string }> {
  try {
    return { ok: true, value: await readJsonBody(fakeReq(body)) };
  } catch (e) {
    return e instanceof HttpError ? { ok: false, status: e.status, code: e.code } : { ok: false, other: String(e) };
  }
}

const TOO_DEEP = { ok: false, status: 400, code: "payload_too_deep" };
const arrays = (levels: number): string => "[".repeat(levels) + "]".repeat(levels);
const objects = (levels: number): string => `${'{"a":'.repeat(levels - 1)}{}${"}".repeat(levels - 1)}`;
const mixed = (pairs: number): string => `${'[{"a":'.repeat(pairs)}0${"}]".repeat(pairs)}`;

describe("readJsonBody: nestingsgrensen", () => {
  it("grensen er 64 nivåer: 64 godtas og parses uendret, 65 avvises med 400 payload_too_deep (lister, objekter og blandet)", async () => {
    expect(MAX_JSON_DEPTH).toBe(64);
    for (const body of [arrays(64), objects(64), mixed(32)]) expect(await outcome(body)).toEqual({ ok: true, value: JSON.parse(body) });
    for (const body of [arrays(65), objects(65), mixed(33)]) expect(await outcome(body)).toEqual(TOO_DEEP);
  });

  it("en full 64 KiB-kropp nestet så dypt den kan, avvises med 400 (aldri en intern feil)", async () => {
    const body = arrays(MAX_JSON_BODY_BYTES / 2);
    expect(Buffer.byteLength(body)).toBe(MAX_JSON_BODY_BYTES);
    expect(await outcome(body)).toEqual(TOO_DEEP);
  });

  it("vanlige kropper er uendret: brede (mange søsken), klammer inne i strenger, escapede tegn og flerbytetegn", async () => {
    const bodies = [
      JSON.stringify({ items: Array.from({ length: 1000 }, (_, i) => ({ i, tags: ["a"] })) }),
      JSON.stringify({ note: "[{".repeat(200), quoted: `han sa "${"[".repeat(100)}"`, path: "C:\\temp\\", text: "blåbærsyltetøy {[(" }),
      JSON.stringify({ grant_token: "x", contract: { input: { data: { a: [{ b: { c: [1, 2, 3] } }] } } } })
    ];
    for (const body of bodies) expect(await outcome(body)).toEqual({ ok: true, value: JSON.parse(body) });
  });

  it("en streng som slutter på en omvendt skråstrek skjuler ikke nestingen etter den", async () => {
    expect(await outcome(`{"s":"x\\\\","d":${arrays(63)}}`)).toMatchObject({ ok: true });
    expect(await outcome(`{"s":"x\\\\","d":${arrays(64)}}`)).toEqual(TOO_DEEP);
  });

  it("tom kropp, ugyldig JSON og størrelsesgrensen oppfører seg som før", async () => {
    expect(await outcome("")).toEqual({ ok: true, value: {} });
    expect(await outcome("{not json")).toEqual({ ok: false, status: 400, code: "malformed_json" });
    expect(await outcome(arrays(MAX_JSON_BODY_BYTES))).toEqual({ ok: false, status: 413, code: "payload_too_large" });
  });
});

describe("HTTP-ruten svarer 400 med nøytral kode", () => {
  async function server(): Promise<{ url: string; close: () => Promise<void> }> {
    const s: Server = createApiServer({ devices: { issueChallenge: () => "nonce-test" } } as never);
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); }) };
  }
  const post = async (url: string, body: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${url}/devices/challenge`, { method: "POST", headers: { "content-type": "application/json" }, body });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("for dypt nestet kropp -> 400 payload_too_deep med request_id; vanlig kropp går gjennom som før", async () => {
    const s = await server();
    try {
      const deep = await post(s.url, `{"device_id":"dev-1","purpose":"session","x":${arrays(64)}}`);
      expect(deep.status).toBe(400);
      expect(deep.body).toEqual({ error: "payload_too_deep", request_id: expect.any(String) });
      const normal = await post(s.url, JSON.stringify({ device_id: "dev-1", purpose: "session" }));
      expect(normal).toEqual({ status: 200, body: { challenge: "nonce-test" } });
    } finally {
      await s.close();
    }
  });
});
