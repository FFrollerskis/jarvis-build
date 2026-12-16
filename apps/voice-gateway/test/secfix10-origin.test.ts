import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { isOriginAllowed, parseAllowedOrigins } from "../src/origin-policy.ts";
import { parseTrustedProxies, peerKey } from "../src/limits.ts";
import { IDENTITY, TestClient, sleep, startGateway, type RunningGateway } from "./wpv2-harness.ts";

/**
 * WP-SECFIX10 G1 + G2 (F9-2): tale-WebSocket har Origin-kontroll, og `peerKey` stoler ikke blindt paa `X-Forwarded-For`.
 */

let gateway: RunningGateway | undefined;
afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

interface Attempt {
  outcome: "open" | "rejected";
  status?: number;
  ws?: WebSocket;
}

/** Aapner en WebSocket med gitt Origin/Host og rapporterer om oppgraderingen ble godtatt eller avvist (med HTTP-status). */
function attempt(url: string, headers: Record<string, string> = {}): Promise<Attempt> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("error", () => undefined);
    ws.once("open", () => resolve({ outcome: "open", ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ outcome: "rejected", status: res.statusCode ?? 0 });
    });
  });
}

describe("G1: Origin-kontroll paa tale-WebSocket (ekte server, ekte WebSocket-klient)", () => {
  it("fremmed Origin avvises med 403 (rod i dag: 101)", async () => {
    gateway = await startGateway();
    const result = await attempt(gateway.url, { Origin: "https://evil.example" });
    expect(result).toEqual({ outcome: "rejected", status: 403 });
  });

  it("avvist oppkobling opptar ingen plass og naar aldri en sesjon", async () => {
    gateway = await startGateway();
    for (let i = 0; i < 5; i += 1) {
      await attempt(gateway.url, { Origin: "https://evil.example" });
    }
    const status = (await (await fetch(`http://127.0.0.1:${gateway.port}/status`)).json()) as { connections: { active: number } };
    expect(status.connections.active).toBe(0);
  });

  it("egen opprinnelse godtas: samme IP-vert som Host, uansett port (siden bor paa API-porten, gatewayen paa 3020)", async () => {
    gateway = await startGateway();
    const result = await attempt(gateway.url, { Origin: "http://127.0.0.1:3010" });
    expect(result.outcome).toBe("open");
    result.ws?.close();
  });

  it("manglende Origin godtas (native klienter, tester)", async () => {
    gateway = await startGateway();
    const result = await attempt(gateway.url);
    expect(result.outcome).toBe("open");
    result.ws?.close();
  });

  it("localhost som Host og Origin godtas", async () => {
    gateway = await startGateway();
    const result = await attempt(gateway.url, { Host: `localhost:${gateway.port}`, Origin: "http://localhost:3010" });
    expect(result.outcome).toBe("open");
    result.ws?.close();
  });

  it("DNS-rebinding: samme NAVN i Origin og Host men verken IP, localhost eller konfigurert -> 403", async () => {
    gateway = await startGateway();
    const result = await attempt(gateway.url, { Host: `evil.example:${gateway.port}`, Origin: "http://evil.example:3010" });
    expect(result).toEqual({ outcome: "rejected", status: 403 });
  });

  it("Origin: null, rot, annen protokoll og Origin med sti/innlogging avvises", async () => {
    gateway = await startGateway();
    for (const origin of ["null", "garbage", "file:///tmp/x.html", "ftp://127.0.0.1", "http://user:pw@127.0.0.1:3010", "http://127.0.0.1:3010/sti", "http://127.0.0.1:3010?x=1", ""]) {
      const result = await attempt(gateway.url, { Origin: origin });
      expect(result.outcome, origin).toBe("rejected");
    }
  });

  it("konfigurert opprinnelse godtas (f.eks. eierens tailnet-side), en annen avvises", async () => {
    gateway = await startGateway({ allowedOrigins: ["https://jarvis.example.test"] });
    const ok = await attempt(gateway.url, { Origin: "https://jarvis.example.test" });
    expect(ok.outcome).toBe("open");
    ok.ws?.close();
    expect((await attempt(gateway.url, { Origin: "https://jarvis.example.test:8443" })).outcome).toBe("rejected");
    expect((await attempt(gateway.url, { Origin: "http://jarvis.example.test" })).outcome).toBe("rejected");
    expect((await attempt(gateway.url, { Origin: "https://other.example.test" })).outcome).toBe("rejected");
  });

  it("en godkjent Origin faar en fungerende bevist sesjon (barge-in/tale er uberoert)", async () => {
    gateway = await startGateway();
    const client = await new TestClient(gateway.url, { headers: { Origin: "http://127.0.0.1:3010" } }).connect();
    await client.startProven(IDENTITY);
    expect(client.closeEvent).toBeNull();
    client.close();
  });

  it("HTTP /health og /status er upaavirket av Origin-kontrollen", async () => {
    gateway = await startGateway();
    const response = await fetch(`http://127.0.0.1:${gateway.port}/status`, { headers: { Origin: "https://evil.example" } });
    expect(response.status).toBe(200);
  });
});

describe("G1: isOriginAllowed / parseAllowedOrigins (ren logikk)", () => {
  const allow = (origin: string | undefined, host: string | undefined, configured: string[] = []): boolean =>
    isOriginAllowed(origin, host, parseAllowedOrigins(configured.join(",")));

  it("manglende Origin: tillatt; ukjent: avvist", () => {
    expect(allow(undefined, "127.0.0.1:3020")).toBe(true);
    expect(allow("https://evil.example", "127.0.0.1:3020")).toBe(false);
  });

  it("IPv4, IPv6 og localhost som samme vert", () => {
    expect(allow("http://127.0.0.1:3010", "127.0.0.1:3020")).toBe(true);
    expect(allow("http://192.168.1.20:3010", "192.168.1.20:3020")).toBe(true);
    expect(allow("http://[::1]:3010", "[::1]:3020")).toBe(true);
    expect(allow("http://localhost:3010", "localhost:3020")).toBe(true);
    expect(allow("https://localhost", "localhost:3020")).toBe(true);
  });

  it("samme IP i Origin men en ANNEN Host (og omvendt) avvises", () => {
    expect(allow("http://127.0.0.1:3010", "192.168.1.20:3020")).toBe(false);
    expect(allow("http://192.168.1.20:3010", "127.0.0.1:3020")).toBe(false);
    expect(allow("http://127.0.0.1:3010", undefined)).toBe(false);
    expect(allow("http://127.0.0.1:3010", "")).toBe(false);
  });

  it("samme navn paa Origin og Host: bare localhost, ellers maa Origin staa i listen", () => {
    expect(allow("http://jarvis.example.test", "jarvis.example.test:3020")).toBe(false);
    expect(allow("http://jarvis.example.test", "jarvis.example.test:3020", ["http://jarvis.example.test"])).toBe(true);
  });

  it("ugyldig Host-header avvises (ingen unntak)", () => {
    expect(allow("http://127.0.0.1:3010", "127.0.0.1:3020/extra")).toBe(false);
    expect(allow("http://127.0.0.1:3010", "a b")).toBe(false);
  });

  it("parseAllowedOrigins: normaliserer, dropper ugyldige og duplikater, kommer fra kommaliste", () => {
    expect([...parseAllowedOrigins(" https://A.example.test/ , http://b.example.test:8080,nonsense, ,https://A.example.test ")].sort()).toEqual([
      "http://b.example.test:8080",
      "https://a.example.test"
    ]);
    expect(parseAllowedOrigins(undefined).size).toBe(0);
    expect(parseAllowedOrigins("").size).toBe(0);
    // Joker er aldri tillatt.
    expect(parseAllowedOrigins("*").size).toBe(0);
    expect(parseAllowedOrigins("https://*.example.test").size).toBe(0);
    // Kun http(s).
    expect(parseAllowedOrigins("ftp://x.example.test,file:///x").size).toBe(0);
  });
});

describe("G2: peerKey stoler ikke blindt paa X-Forwarded-For", () => {
  const req = (remote: string | undefined, xff?: string) => ({ socket: { remoteAddress: remote }, headers: xff ? { "x-forwarded-for": xff } : {} }) as never;

  it("uten konfigurert betrodd proxy: socket-adressen, ogsaa fra loopback (rod i dag: siste XFF-element)", () => {
    expect(peerKey(req("127.0.0.1", "9.9.9.9, 100.64.0.7"))).toBe("127.0.0.1");
    expect(peerKey(req("::1", "100.64.0.8"))).toBe("::1");
    expect(peerKey(req("100.64.0.9", "1.1.1.1"))).toBe("100.64.0.9");
    expect(peerKey(req(undefined))).toBe("unknown");
  });

  it("med betrodd proxy: siste XFF-element, men KUN naar socketen er proxyen", () => {
    const trusted = parseTrustedProxies("127.0.0.1, 172.18.0.1");
    expect(peerKey(req("127.0.0.1", "9.9.9.9, 100.64.0.7"), trusted)).toBe("100.64.0.7");
    expect(peerKey(req("172.18.0.1", "100.64.0.8"), trusted)).toBe("100.64.0.8");
    expect(peerKey(req("100.64.0.9", "1.1.1.1"), trusted)).toBe("100.64.0.9");
    expect(peerKey(req("127.0.0.1"), trusted)).toBe("127.0.0.1");
    expect(peerKey(req("127.0.0.1", " , "), trusted)).toBe("127.0.0.1");
  });

  it("en betrodd proxy som sender tekst som ikke er en IP-adresse gir ingen egen peer (socket-adressen)", () => {
    const trusted = parseTrustedProxies("127.0.0.1");
    expect(peerKey(req("127.0.0.1", "ikke-en-ip, fantasi-peer"), trusted)).toBe("127.0.0.1");
    expect(peerKey(req("127.0.0.1", "10.0.0.5, <script>"), trusted)).toBe("127.0.0.1");
  });

  it("IPv4-mappet IPv6 sammenlignes likt (::ffff:127.0.0.1 = 127.0.0.1)", () => {
    expect(peerKey(req("::ffff:127.0.0.1", "100.64.0.7"), parseTrustedProxies("127.0.0.1"))).toBe("100.64.0.7");
    expect(peerKey(req("127.0.0.1", "100.64.0.7"), parseTrustedProxies("::ffff:127.0.0.1"))).toBe("100.64.0.7");
  });

  it("parseTrustedProxies: kun gyldige IP-adresser; tomt, joker og navn gir ingen betrodd proxy", () => {
    expect(parseTrustedProxies(undefined).size).toBe(0);
    expect(parseTrustedProxies("").size).toBe(0);
    expect(parseTrustedProxies("*").size).toBe(0);
    expect(parseTrustedProxies("proxy.example.test").size).toBe(0);
    expect(parseTrustedProxies("10.0.0.0/8").size).toBe(0);
    expect([...parseTrustedProxies("127.0.0.1, ::1 ,junk")].sort()).toEqual(["127.0.0.1", "::1"]);
  });

  it("en lokal prosess som roterer X-Forwarded-For omgaar ikke per-peer-grensen (ekte server, rod i dag)", async () => {
    gateway = await startGateway({ limits: { maxConnectionsPerPeer: 2, maxConnections: 10 } });
    const a = await new TestClient(gateway.url, { headers: { "X-Forwarded-For": "10.0.0.1" } }).connect();
    const b = await new TestClient(gateway.url, { headers: { "X-Forwarded-For": "10.0.0.2" } }).connect();
    await a.startProven({ ...IDENTITY, device_id: "dev-a" });
    await b.startProven({ ...IDENTITY, device_id: "dev-b" });
    const c = await new TestClient(gateway.url, { headers: { "X-Forwarded-For": "10.0.0.3" } }).connect();
    await c.waitFor((m) => m.type === "error" && m["error"] === "voice_busy");
    expect((await c.waitClosed()).code).toBe(1013);
    a.close();
    b.close();
  });

  it("med den lokale proxyen konfigurert som betrodd regnes klienten bak den (ulike XFF = ulike peers)", async () => {
    gateway = await startGateway({ limits: { maxConnectionsPerPeer: 1, maxConnections: 10 }, trustedProxies: ["127.0.0.1", "::1", "::ffff:127.0.0.1"] });
    const a = await new TestClient(gateway.url, { headers: { "X-Forwarded-For": "10.0.0.1" } }).connect();
    await a.startProven({ ...IDENTITY, device_id: "dev-a" });
    const b = await new TestClient(gateway.url, { headers: { "X-Forwarded-For": "10.0.0.2" } }).connect();
    await b.startProven({ ...IDENTITY, device_id: "dev-b" });
    expect(b.closeEvent).toBeNull();
    const again = await new TestClient(gateway.url, { headers: { "X-Forwarded-For": "10.0.0.1" } }).connect();
    await again.waitFor((m) => m.type === "error" && m["error"] === "voice_busy");
    a.close();
    b.close();
    await sleep(20);
  });
});
