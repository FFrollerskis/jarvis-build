import { connect, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  InvalidWebhookSignatureError, NeonomicsCredentialsUnavailableError, NeonomicsTenantNotConfiguredError, StripeCredentialsUnavailableError, StripeTenantNotConfiguredError,
  VippsCredentialsUnavailableError, VippsTenantNotConfiguredError, WallesterCredentialsUnavailableError, WallesterTenantNotConfiguredError
} from "@jarvis/finance";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX6 (R6): de fire finans-webhookene (Stripe, Vipps, Neonomics, Wallester).
 *  (a) samme svar UTAD for ugyldig legitimasjon og manglende oppsett (internt skilles de i loggen, med fast årsakskode og aldri innhold),
 *  (b) den strenge per-IP-grensen gjelder hver av dem (egen teller per sti),
 *  (c) kroppen leses med lesefrist og felles samtidighetsgrense (som komms-webhookene), og en deklarert for stor kropp avvises før noe leses.
 * Ingen database: tjenestene er enkle stubber som kaster feilklassene fra `@jarvis/finance`.
 */
type Mode = "ok" | "bad" | "unconfigured_credentials" | "unconfigured_tenant";
let mode: Mode = "ok";
const outcome = (unavailable: () => Error, notConfigured: () => Error) => async () => {
  if (mode === "bad") throw new InvalidWebhookSignatureError("synthetic");
  if (mode === "unconfigured_credentials") throw unavailable();
  if (mode === "unconfigured_tenant") throw notConfigured();
  return { status: "processed", eventId: "ev-sf6" };
};

const PROVIDERS = [
  { path: "/webhooks/stripe", provider: "stripe" },
  { path: "/webhooks/vipps", provider: "vipps" },
  { path: "/webhooks/neonomics", provider: "neonomics" },
  { path: "/webhooks/wallester", provider: "wallester" }
] as const;

function financeStub(bodyRead?: Record<string, number>) {
  return {
    service: {
      ingestStripeWebhookEvent: outcome(() => new StripeCredentialsUnavailableError("tenant-x"), () => new StripeTenantNotConfiguredError()),
      ingestVippsWebhookEvent: outcome(() => new VippsCredentialsUnavailableError("tenant-x"), () => new VippsTenantNotConfiguredError()),
      ingestNeonomicsWebhookEvent: outcome(() => new NeonomicsCredentialsUnavailableError("tenant-x"), () => new NeonomicsTenantNotConfiguredError())
    },
    cards: { ingestWallesterWebhookEvent: outcome(() => new WallesterCredentialsUnavailableError("tenant-x"), () => new WallesterTenantNotConfiguredError()) },
    ...(bodyRead !== undefined ? { bodyRead } : {})
  };
}

async function startServer(deps: Record<string, unknown>): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = createApiServer(deps as unknown as ApiDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const post = (url: string, path: string, body = "{}"): Promise<Response> => fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });

const HIGH = { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 };

const REQUEST_ID = /^req_[0-9a-f-]{36}$/;
/**
 * Svar-headerne som kan sammenlignes mellom to svar: alle unntatt tidsstempelet. `x-request-id` normaliseres til om verdien er ekkoet fra forespørselen eller tjenerens egen (`req_…`, ny per svar),
 * så et svar som ekkoer i det ene tilfellet og ikke i det andre skiller seg ut, mens to likeverdige svar er like.
 */
const comparableHeaders = (headers: Headers, echoed: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (name === "date") continue;
    out[name] = name === "x-request-id" ? (value === echoed ? "<ekko>" : REQUEST_ID.test(value) ? "<tjener>" : value) : value;
  }
  return out;
};

describe("R6a: samme svar utad for ugyldig legitimasjon og manglende oppsett", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  const logged: string[] = [];
  beforeAll(async () => { srv = await startServer({ finance: financeStub(), rateLimits: HIGH }); });
  afterAll(async () => { await srv.close(); });
  afterEach(() => { mode = "ok"; vi.restoreAllMocks(); logged.length = 0; });

  for (const { path } of PROVIDERS) {
    it(`${path}: status, kropp (uten forespørsels-id) og svar-headere er like for ugyldig legitimasjon, manglende legitimasjon og manglende tenant-oppsett`, async () => {
      // Forespørselen bærer en `x-request-id`, slik at et svar som ekkoer den i det ene tilfellet og ikke i det andre (en header-forskjell) også ville vist seg.
      const echoed = `echo-sf6-${path.slice(path.lastIndexOf("/") + 1)}`;
      const seen: Array<{ status: number; body: Record<string, unknown>; headers: Record<string, string> }> = [];
      for (const m of ["bad", "unconfigured_credentials", "unconfigured_tenant"] as const) {
        mode = m;
        const res = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": echoed }, body: "{}" });
        const parsed = (await res.json()) as Record<string, unknown>;
        seen.push({
          status: res.status, body: Object.fromEntries(Object.entries(parsed).filter(([name]) => name !== "request_id")), headers: comparableHeaders(res.headers, echoed)
        });
      }
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
      expect(seen[0]!.status).toBeGreaterThanOrEqual(400);
      expect(seen[0]!.status).not.toBe(503); // leverandøren skal ikke kunne lese av om oppsettet finnes; ikke-2xx gir fortsatt gjentakelse
      // Ikke tom likhet: sammenligningen ser faktisk headere (innholdstype og forespørsels-id), og bare Wallester ekkoer id-en fra forespørselen.
      expect(Object.keys(seen[0]!.headers)).toEqual(expect.arrayContaining(["content-type", "x-request-id"]));
      expect(seen[0]!.headers["x-request-id"]).toBe(path === "/webhooks/wallester" ? "<ekko>" : "<tjener>");
    });
  }

  it("den interne loggen skiller de to tilfellene med en fast årsakskode, har nøyaktig fire felt, og bærer aldri kropp, header eller adresse", async () => {
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { logged.push(String(line)); });
    const marker = "kropp-markoer-sf6-9f3a";
    const everything: string[] = [];
    for (const { path, provider } of PROVIDERS) {
      mode = "bad";
      await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${marker}`, "x-api-key": marker }, body: JSON.stringify({ marker }) });
      mode = "unconfigured_credentials";
      await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${marker}`, "x-api-key": marker }, body: JSON.stringify({ marker }) });
      const records = logged.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return undefined; } }).filter((r) => r?.["msg"] === "finance_webhook_refused" && r["provider"] === provider);
      expect(records.map((r) => r?.["reason"]), provider).toEqual(["credential_rejected", "not_configured"]);
      // Nøyaktig nøkkelsettet: et ekstra felt (adresse, sti, header, kropp) ville vært et nytt sted for innhold å lekke gjennom loggen.
      for (const record of records) {
        expect(Object.keys(record!).sort(), `${provider}: ${JSON.stringify(record)}`).toEqual(["msg", "provider", "reason", "request_id"]);
        expect(record!["request_id"], provider).toMatch(REQUEST_ID);
      }
      everything.push(...logged);
      logged.length = 0;
    }
    expect(everything.length).toBeGreaterThanOrEqual(PROVIDERS.length * 2);
    const text = everything.join("\n");
    expect(text).not.toContain(marker);
    expect(text).not.toMatch(/127\.0\.0\.1|::1|::ffff/);
  });

  it("kontroll: en vellykket mottakelse gir fortsatt 200 på alle fire", async () => {
    mode = "ok";
    for (const { path } of PROVIDERS) expect((await post(srv.url, path)).status, path).toBe(200);
  });
});

describe("R6b: den strenge per-IP-grensen gjelder hver finans-webhook (egen teller per sti)", () => {
  it("den fjerde forespørselen innen minuttet til samme sti gir 429; en annen sti påvirkes ikke", async () => {
    mode = "bad";
    const srv = await startServer({ finance: financeStub(), rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 3, perDevicePerMinute: 100_000 } });
    try {
      for (const { path } of PROVIDERS) {
        const statuses: number[] = [];
        for (let i = 0; i < 4; i += 1) statuses.push((await post(srv.url, path)).status);
        expect(statuses.slice(0, 3).every((s) => s !== 429), `${path} første tre`).toBe(true);
        expect(statuses[3], `${path} fjerde`).toBe(429);
      }
    } finally {
      mode = "ok";
      await srv.close();
    }
  });
});

/** Rå forespørsel over en socket, så en kropp kan holdes igjen (fetch sender alltid hele kroppen). Svarer med alt som ble mottatt, og om forbindelsen ble lukket av tjeneren. */
function rawRequest(port: number, head: string, opts: { waitMs: number }): { done: Promise<{ text: string; closedByServer: boolean }>; socket: Socket } {
  const socket = connect(port, "127.0.0.1");
  let text = "";
  let closedByServer = false;
  socket.on("data", (chunk) => { text += chunk.toString("utf8"); });
  socket.on("error", () => undefined);
  socket.on("close", () => { closedByServer = true; });
  socket.write(head);
  const done = new Promise<{ text: string; closedByServer: boolean }>((resolve) => { setTimeout(() => resolve({ text, closedByServer }), opts.waitMs); });
  return { done, socket };
}
const head = (path: string, contentLength: number): string => `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${contentLength}\r\n\r\n`;

describe("R6c: kroppen leses med lesefrist og samtidighetsgrense", () => {
  it("en deklarert for stor kropp avvises med 413 før noe leses (alle fire)", async () => {
    const srv = await startServer({ finance: financeStub(), rateLimits: HIGH });
    try {
      for (const { path } of PROVIDERS) {
        const { done, socket } = rawRequest(srv.port, head(path, 2 * 1024 * 1024), { waitMs: 600 });
        const { text } = await done;
        socket.destroy();
        expect(text, path).toMatch(/^HTTP\/1\.1 413/);
        expect(text, path).toContain("payload_too_large");
      }
    } finally {
      await srv.close();
    }
  });

  it("en kropp som aldri blir ferdig sendt får forbindelsen lukket etter lesefristen (ikke Nodes 300 sekunder), på alle fire", async () => {
    const srv = await startServer({ finance: financeStub({ deadlineMs: 250 }), rateLimits: HIGH });
    try {
      for (const { path } of PROVIDERS) {
        const { done, socket } = rawRequest(srv.port, head(path, 100) + "abc", { waitMs: 1500 });
        const result = await done;
        socket.destroy();
        expect(result.closedByServer, path).toBe(true);
        expect(result.text, path).not.toMatch(/^HTTP\/1\.1 200/);
      }
    } finally {
      await srv.close();
    }
  });

  it("når de store lesingene tar all plassen, får neste 503 webhook_busy med retry-after (felles grense for de fire stiene)", async () => {
    const srv = await startServer({ finance: financeStub({ deadlineMs: 4000, maxConcurrentLarge: 1, largeBytes: 10, retryAfterSeconds: 7 }), rateLimits: HIGH });
    try {
      const holder = rawRequest(srv.port, head("/webhooks/stripe", 100), { waitMs: 1200 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const second = rawRequest(srv.port, head("/webhooks/vipps", 100), { waitMs: 600 });
      const { text } = await second.done;
      second.socket.destroy();
      holder.socket.destroy();
      expect(text).toMatch(/^HTTP\/1\.1 503/);
      expect(text).toContain("webhook_busy");
      expect(text.toLowerCase()).toContain("retry-after: 7");
    } finally {
      await srv.close();
    }
  });
});
