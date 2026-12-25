import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { request, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX8 (H7, F6 INFO-11, hypotese): hvilken adresse ser per-IP-grensen bak en videresending? Målt hermetisk mot den EKTE serveren: klientene kommer fra egne loopback-adresser (127.0.0.10/.11) gjennom en TCP-videresender som
 * selv kobler til api-et fra en bestemt adresse. `clientKey` stoler på `X-Forwarded-For` KUN når peeren er nøyaktig 127.0.0.1/::1.
 *  - Videresender fra en ikke-loopback adresse (her 127.0.0.2; på NAS: Docker-broens gateway etter `tailscale serve` -> 127.0.0.1:port -> docker-proxy): alle klienter deler ETT tak, og XFF hjelper ikke. NOT VERIFIED på NAS.
 *  - Videresender fra 127.0.0.1 (proxy i samme nettnavnerom): XFF brukes, egne tak per klient.
 *  - Direkte klienter fra ulike adresser: egne tak.
 * Testen endrer ingenting; den dokumenterer atferden runbooken viser til (`docs/runbooks/WPSECFIX8_MODE_HYGIENE.md`).
 */
const LIMIT = 3;
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

async function listen(server: Server | TcpServer): Promise<number> {
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  closers.push(() => new Promise<void>((done) => { server.close(() => done()); (server as Server).closeAllConnections?.(); }));
  return (server.address() as AddressInfo).port;
}

const startApi = (): Promise<number> => listen(createApiServer({ rateLimits: { authPerIpPerMinute: LIMIT, perIpPerMinute: 1000 } } as unknown as ApiDeps));

/** En videresender som kobler til api-et FRA `from` (slik en proxy/bro fremstår for api-et). */
async function forwarder(apiPort: number, from: string): Promise<number> {
  return listen(createTcpServer((client) => {
    const upstream = connect({ host: "127.0.0.1", port: apiPort, localAddress: from });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  }));
}

/** Ett kall til en autentiseringsrute fra en bestemt klientadresse, slik en betrodd proxy (Tailscale Serve) ville merket det med XFF. Svaret 404 = sluppet forbi begrenseren (ruten er ikke koblet), 429 = begrenset. */
function call(port: number, clientAddress: string): Promise<number> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/devices/challenge", localAddress: clientAddress, agent: false, headers: { "content-type": "application/json", "x-forwarded-for": clientAddress } }, (res) => {
      res.resume();
      res.on("end", () => done(res.statusCode ?? 0));
    });
    req.once("error", fail);
    req.end("{}");
  });
}

async function exhaust(port: number, client: string): Promise<void> {
  for (let i = 0; i < LIMIT; i += 1) expect(await call(port, client)).toBe(404);
  expect(await call(port, client)).toBe(429);
}

describe("per-IP-grensen bak en videresending", () => {
  it("proxy/bro med ikke-loopback adresse: klient B er allerede begrenset etter at klient A har brukt opp taket (felles bøtte, XFF ignoreres)", async () => {
    const port = await forwarder(await startApi(), "127.0.0.2");
    await exhaust(port, "127.0.0.10");
    expect(await call(port, "127.0.0.11")).toBe(429);
  });

  it("kontroll: proxy på loopback (127.0.0.1) bruker XFF, så klient B har sitt eget tak", async () => {
    const port = await forwarder(await startApi(), "127.0.0.1");
    await exhaust(port, "127.0.0.10");
    expect(await call(port, "127.0.0.11")).toBe(404);
  });

  it("kontroll: direkte klienter fra ulike adresser har egne tak", async () => {
    const port = await startApi();
    await exhaust(port, "127.0.0.10");
    expect(await call(port, "127.0.0.11")).toBe(404);
  });
});
