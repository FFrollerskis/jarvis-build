import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EgressProxy, isPublicAddress, parseConnectTarget } from "../egress-proxy.mjs";
import { DEFAULT_MAX_CLIENT_HELLO_BYTES } from "../lib/tls-hello.mjs";
import { captureNodeClientHello, clientHello, EXT, extension } from "./support/tls-hello.mjs";

/**
 * WP-C1 (D-32 port 9): egress-proxyen er CONNECT-only med eksakt vert:port-allowlist og SSRF-/DNS-rebinding-vern. Testes mot
 * lokale servere og injiserte resolve/connect (proxyen NEKTER loopback, så en suksess-tunnel må omdirigeres til en lokal ekkoserver).
 */

const LOOPBACK_CLIENTS = [{ network: "127.0.0.0", prefix: 8 }];
const ALLOW = ["github.com:443", "api.github.com:443", "api.anthropic.com:443"];

let echo; let echoPort; let proxy; let proxyPort; let events; let dials; let resolveCalls; let echoReceived;
const cleanup = [];

beforeEach(async () => {
  echoReceived = [];
  echo = net.createServer((socket) => { socket.on("data", (d) => { echoReceived.push(Buffer.from(d)); socket.write(d); }); socket.on("error", () => undefined); });
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  echoPort = echo.address().port;
  events = []; dials = []; resolveCalls = [];
});
afterEach(async () => {
  for (const s of cleanup.splice(0)) s.destroy();
  await proxy?.stop();
  await new Promise((r) => echo.close(r));
});

async function startProxy(options = {}) {
  proxy = new EgressProxy({
    allow: ALLOW, allowedClientCidrs: LOOPBACK_CLIENTS,
    resolve: async (host) => { resolveCalls.push(host); return ["140.82.112.3"]; },
    connect: (ip, port) => { dials.push({ ip, port }); return net.connect(echoPort, "127.0.0.1"); }, // «internett» = lokal ekkoserver
    onEvent: (e) => events.push(e),
    ...options
  });
  proxyPort = (await proxy.start(0, "127.0.0.1")).port;
  return proxy;
}

/** Sender en rå forespørsel til proxyen; returnerer statuslinje + resten. */
function rawRequest(text, { keepOpen = false, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    cleanup.push(socket);
    let buf = "";
    const done = () => { if (!keepOpen) resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1] ?? 0), text: buf, socket }); };
    socket.on("data", (d) => {
      buf += d.toString("utf8");
      if (keepOpen && buf.includes("\r\n\r\n")) resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1] ?? 0), text: buf, socket });
    });
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", reject);
    socket.write(binary ? Buffer.from(text, "latin1") : text);
  });
}
const connectReq = (authority, extra = "") => `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${extra}\r\n`;

describe("A: gyldig tunnel", () => {
  it("CONNECT til allowlistet vert:port -> 200, data flyter begge veier, og proxyen kobler til den VALIDERTE IP-en", async () => {
    await startProxy();
    const r = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    expect(r.status).toBe(200);
    const hello = clientHello({ sni: "github.com" }); // N1: tunnelen åpnes først etter at SNI-en er bundet til CONNECT-navnet
    const got = await new Promise((resolve) => {
      let seen = Buffer.alloc(0);
      r.socket.on("data", (d) => { seen = Buffer.concat([seen, d]); if (seen.length >= hello.length + "hei-fra-klient".length) resolve(seen); });
      r.socket.write(hello);
      setTimeout(() => r.socket.write("hei-fra-klient"), 50);
    });
    expect(got.equals(Buffer.concat([hello, Buffer.from("hei-fra-klient")]))).toBe(true);
    expect(dials).toEqual([{ ip: "140.82.112.3", port: 443 }]);
    expect(resolveCalls).toEqual(["github.com"]);
    expect(events.find((e) => e.event === "connect_allowed")).toMatchObject({ host: "github.com", port: 443 });
  });

  it("bytes sendt rett etter CONNECT-headerne (TLS ClientHello i samme pakke) videresendes - når hilsenen er en gyldig ClientHello for CONNECT-navnet (N1)", async () => {
    await startProxy();
    const hello = clientHello({ sni: "api.anthropic.com" });
    const r = await rawRequest(`${connectReq("api.anthropic.com:443")}${hello.toString("latin1")}`, { keepOpen: true, binary: true });
    expect(r.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(Buffer.concat(echoReceived).equals(hello)).toBe(true);
  });

  it("normaliserer store bokstaver og avsluttende punktum i verten (samme vert)", async () => {
    await startProxy();
    expect((await rawRequest(connectReq("GitHub.COM:443"), { keepOpen: true })).status).toBe(200);
    expect((await rawRequest(connectReq("github.com.:443"), { keepOpen: true })).status).toBe(200);
  });
});

describe("B: allowlisten er eksakt vert:port", () => {
  it("annen vert, annen port, subdomene, domene-suffiks-triks nektes (403) uten oppslag eller tilkobling", async () => {
    await startProxy();
    for (const target of ["example.com:443", "github.com:80", "github.com:22", "github.com:8443", "evil.github.com:443", "github.com.evil.com:443", "xgithub.com:443", "api.github.com:80", "anthropic.com:443", "statsig.anthropic.com:443", "localhost:443", "metadata.google.internal:80", "github.com:4430"]) {
      const r = await rawRequest(connectReq(target));
      expect(r.status, target).toBe(403);
    }
    expect(dials).toEqual([]);
    expect(resolveCalls).toEqual([]);
    expect(events.filter((e) => e.reason === "not_allowlisted")).toHaveLength(13);
  });

  it("IP-literaler og IPv6-former er aldri gyldige mål (400), uansett om de er private eller offentlige", async () => {
    await startProxy();
    for (const target of ["127.0.0.1:443", "10.0.0.5:443", "169.254.169.254:80", "192.168.1.1:443", "140.82.112.3:443", "1.1.1.1:443", "[::1]:443", "[2606:4700::1111]:443", "::1:443", "0x7f.1:443", "2130706433:443", "0177.0.0.1:443"]) {
      const r = await rawRequest(connectReq(target));
      expect([400, 403], target).toContain(r.status);
      expect(r.status === 200).toBe(false);
    }
    expect(dials).toEqual([]);
  });

  it("feilformede mål: brukerinfo, sti, uten port, port 0/65536, tomt, for langt, mellomrom, kontrolltegn", async () => {
    await startProxy();
    for (const target of ["user@github.com:443", "github.com:443/path", "github.com", "github.com:0", "github.com:65536", ":443", `${"a".repeat(300)}.com:443`, "git hub.com:443", "github.com:443\u0000", "-github.com:443", "github..com:443", "github.com:44 3"]) {
      const r = await rawRequest(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n\r\n`).catch(() => ({ status: 0 }));
      // 400/403 fra proxyen, eller 0 = forbindelsen ble lukket uten svar (feilformet forespørselslinje avvist av HTTP-parseren)
      expect([0, 400, 403], JSON.stringify(target)).toContain(r.status);
    }
    expect(dials).toEqual([]);
  });
});

describe("C: SSRF og DNS-rebinding - proxyen slår opp selv og kobler til den validerte IP-en", () => {
  const privateAnswers = [
    ["loopback", ["127.0.0.1"]], ["rfc1918-10", ["10.0.0.5"]], ["rfc1918-172", ["172.16.5.5"]], ["rfc1918-192", ["192.168.1.10"]],
    ["link-local/metadata", ["169.254.169.254"]], ["cgnat/tailscale", ["100.64.1.1"]], ["unspecified", ["0.0.0.0"]], ["multicast", ["224.0.0.1"]],
    ["ipv6-loopback", ["::1"]], ["ipv6-ula", ["fc00::1"]], ["ipv6-linklocal", ["fe80::1"]], ["ipv4-mapped", ["::ffff:127.0.0.1"]],
    ["ipv4-mapped-hex", ["::ffff:7f00:1"]], ["6to4", ["2002:7f00:1::"]], ["nat64", ["64:ff9b::127.0.0.1"]], ["blandet svar (offentlig + privat)", ["140.82.112.3", "10.0.0.1"]],
    ["blandet svar omvendt", ["10.0.0.1", "140.82.112.3"]], ["ugyldig adresse", ["ikke-en-ip"]], ["docs-prefiks", ["192.0.2.1"]]
  ];
  for (const [name, answers] of privateAnswers) {
    it(`allowlistet vert som løses til ${name} nektes (403) og det kobles aldri til`, async () => {
      await startProxy({ resolve: async () => answers });
      const r = await rawRequest(connectReq("github.com:443"));
      expect(r.status).toBe(403);
      expect(dials).toEqual([]);
      expect(events.at(-1)).toMatchObject({ event: "connect_denied", reason: "resolves_to_private_address", host: "github.com", port: 443 });
    });
  }

  it("rebinding: første svar offentlig, påfølgende private - tilkoblingen går til den FØRSTE, validerte IP-en (ett oppslag per CONNECT)", async () => {
    let n = 0;
    await startProxy({ resolve: async () => { n += 1; return n === 1 ? ["140.82.112.3"] : ["127.0.0.1"]; } });
    const first = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    expect(first.status).toBe(200);
    expect(dials).toEqual([{ ip: "140.82.112.3", port: 443 }]);
    expect(n).toBe(1); // aldri et nytt oppslag mellom sjekk og tilkobling
    const second = await rawRequest(connectReq("github.com:443"));
    expect(second.status).toBe(403); // nå svarer DNS privat -> nektet
    expect(dials).toHaveLength(1);
  });

  it("offentlige IPv4 og IPv6-adresser slippes gjennom", async () => {
    await startProxy({ resolve: async () => ["2606:4700::1111", "140.82.112.3"] });
    const r = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    expect(r.status).toBe(200);
    expect(dials[0].ip).toBe("2606:4700::1111");
  });

  it("DNS-feil/tomt svar nektes (403), og en oppstrøms som ikke svarer gir 502", async () => {
    await startProxy({ resolve: async () => { throw new Error("SERVFAIL"); } });
    expect((await rawRequest(connectReq("github.com:443"))).status).toBe(403);
    await proxy.stop();
    await startProxy({ resolve: async () => [] });
    expect((await rawRequest(connectReq("github.com:443"))).status).toBe(403);
    await proxy.stop();
    await startProxy({ connect: () => net.connect(1, "127.0.0.1") }); // port 1 avviser
    expect((await rawRequest(connectReq("github.com:443"))).status).toBe(502);
  });

  it("isPublicAddress: tabell", () => {
    for (const ip of ["140.82.112.3", "8.8.8.8", "1.1.1.1", "2606:4700::1111", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ["127.0.0.1", "127.255.255.254", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "100.127.255.255", "0.0.0.0", "255.255.255.255", "224.0.0.1", "240.0.0.1", "198.18.0.1", "::", "::1", "fc00::", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "2002:0a00:0001::", "64:ff9b::10.0.0.1", "not-an-ip", "", "999.1.1.1", "1.2.3",
      // utfasede/lokale IPv6-områder som ellers kunne nådd interne mål: IPv4-kompatible (::a.b.c.d), site-local, lokal NAT64
      "::7f00:1", "::a00:1", "::a9fe:a9fe", "fec0::1", "feff::1", "64:ff9b:1::1", "64:ff9b:1:ffff::1", "::ffff:0:0", "::ffff:a9fe:a9fe"]) expect(isPublicAddress(ip), ip).toBe(false);
    // og en ekte offentlig IPv6-adresse blir ikke fanget av de nye områdene
    for (const ip of ["2606:50c0:8000::154", "2a01:4f8:c17:1::1", "2001:4860:4860::8888"]) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it("innebygd IPv4 i ALLE skrivemåter (byte-basert): NAT64/SIIT/mappet/6to4 i hex, full form, store bokstaver, ledende nuller og punktdesimal gir samme svar som IPv4-adressen", () => {
    // Node og de fleste resolvere skriver slike adresser i HEX (64:ff9b::7f00:1), ikke punktdesimal - en tekst-regex for punktdesimal slapp hex-formen gjennom
    const embedded = {
      "7f00:1": "127.0.0.1", "a00:1": "10.0.0.1", "c0a8:101": "192.168.1.1", "a9fe:a9fe": "169.254.169.254", "ac10:1": "172.16.0.1", "6440:1": "100.64.0.1", "0:0": "0.0.0.0", "8c52:7003": "140.82.112.3", "808:808": "8.8.8.8"
    };
    for (const [hex, dotted] of Object.entries(embedded)) {
      const expected = isPublicAddress(dotted);
      const forms = [
        `64:ff9b::${hex}`, `0064:ff9b:0000:0000:0000:0000:${hex.replace(/^([0-9a-f]+):([0-9a-f]+)$/, (_, a, b) => `${a.padStart(4, "0")}:${b.padStart(4, "0")}`)}`, `64:FF9B::${hex.toUpperCase()}`, `64:ff9b::${dotted}`, `64:ff9b:0:0:0:0:${dotted}`,
        `::ffff:${hex}`, `::FFFF:${hex}`, `0:0:0:0:0:ffff:${hex}`, `0000:0000:0000:0000:0000:ffff:${hex.replace(/^([0-9a-f]+):([0-9a-f]+)$/, (_, a, b) => `${a.padStart(4, "0")}:${b.padStart(4, "0")}`)}`, `::ffff:${dotted}`,
        `::ffff:0:${hex}`, `::ffff:0:${dotted}`, `0:0:0:0:ffff:0:${hex}`
      ];
      for (const ip of forms) expect(isPublicAddress(ip), `${ip} (${dotted})`).toBe(expected);
    }
    // 6to4 (2002:AABB:CCDD::) bærer IPv4-adressen i biter 16-47
    expect(isPublicAddress("2002:7f00:1::")).toBe(false);
    expect(isPublicAddress("2002:a9fe:a9fe::1")).toBe(false);
    expect(isPublicAddress("2002:8c52:7003::1")).toBe(true);
    // ikke-offentlige områder som ellers ligner offentlige: IETF-protokolltildelingen, dokumentasjon, SRv6
    for (const ip of ["2001::1", "2001:1::1", "2001:2::1", "2001:3::1", "2001:10::1", "2001:20::1", "2001:1ff::1", "3fff::1", "3fff:fff::1", "5f00::1", "5f00:1::1", "::ffff:0:0", "2001:db8:1::1"]) expect(isPublicAddress(ip), ip).toBe(false);
    // og områdene rett utenfor er fortsatt offentlige (GitHub, Cloudflare, Google ligger her)
    for (const ip of ["2001:200::1", "2001:4860:4860::8888", "2606:50c0:8000::154", "2606:4700::6810:84e5", "2600::1", "2a00:1450:4001:80b::200e", "4000::1"]) expect(isPublicAddress(ip), ip).toBe(true);
    // uparsbart er aldri offentlig, uansett hva isIP mener om sone-id
    for (const ip of ["fe80::1%eth0", "::1%lo", "1:2:3:4:5:6:7:8:9", ":::", "1::2::3", "g::1", 1, null, undefined, {}]) expect(isPublicAddress(ip), String(ip)).toBe(false);
  });
});

describe("D: ingen vanlig HTTP-videresending - alt som ikke er CONNECT avvises", () => {
  it("GET/POST/PUT/DELETE/TRACE/OPTIONS (absolutt URI og origin-form) gir 405 med Allow: CONNECT; ingen oppslag eller tilkobling", async () => {
    await startProxy();
    for (const method of ["GET", "POST", "PUT", "DELETE", "TRACE", "OPTIONS", "HEAD", "PATCH"]) {
      for (const target of ["http://github.com/", "http://127.0.0.1:80/", "/", "http://169.254.169.254/latest/meta-data/"]) {
        const r = await rawRequest(`${method} ${target} HTTP/1.1\r\nHost: github.com\r\nContent-Length: 0\r\n\r\n`);
        expect(r.status, `${method} ${target}`).toBe(405);
        expect(r.text.toLowerCase()).toContain("allow: connect");
      }
    }
    expect(dials).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });
});

describe("E: klient-CIDR og grenser", () => {
  it("klient utenfor jobbnettets CIDR nektes (403) før noe annet skjer", async () => {
    await startProxy({ allowedClientCidrs: [{ network: "172.30.77.0", prefix: 24 }] });
    const r = await rawRequest(connectReq("github.com:443"));
    expect(r.status).toBe(403);
    expect(events.at(-1)).toMatchObject({ reason: "client_not_allowed" });
    expect(resolveCalls).toEqual([]);
  });

  it("maks samtidige tilkoblinger (global og per klient) gir 503; plass frigjøres når en tunnel lukkes", async () => {
    await startProxy({ maxConnections: 2, maxConnectionsPerClient: 5 });
    const a = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    const b = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await rawRequest(connectReq("github.com:443"))).status).toBe(503);
    a.socket.destroy();
    await new Promise((r) => setTimeout(r, 150));
    expect((await rawRequest(connectReq("github.com:443"), { keepOpen: true })).status).toBe(200);
    await proxy.stop();
    await startProxy({ maxConnections: 10, maxConnectionsPerClient: 1 });
    expect((await rawRequest(connectReq("github.com:443"), { keepOpen: true })).status).toBe(200);
    expect((await rawRequest(connectReq("github.com:443"))).status).toBe(503);
  });

  it("idle-tidsavbrudd og maks tunnel-levetid river tunnelen", async () => {
    await startProxy({ idleTimeoutMs: 250 });
    const idle = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    idle.socket.write(clientHello({ sni: "github.com" })); // godkjent hilsen først: det er den etablerte tunnelen som skal tidsavbrytes
    const closedIdle = await new Promise((resolve) => { idle.socket.on("close", () => resolve(true)); setTimeout(() => resolve(false), 3_000); });
    expect(closedIdle).toBe(true);
    expect(events.some((e) => e.event === "connect_allowed")).toBe(true);
    await proxy.stop();
    await startProxy({ idleTimeoutMs: 60_000, maxTunnelMs: 300 });
    const live = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    live.socket.write(clientHello({ sni: "github.com" }));
    const keepAlive = setInterval(() => live.socket.write("x"), 50);
    const closedLife = await new Promise((resolve) => { live.socket.on("close", () => resolve(true)); setTimeout(() => resolve(false), 3_000); });
    clearInterval(keepAlive);
    expect(closedLife).toBe(true);
  });

  it("tilkobling som aldri etableres gir 502 etter connect-tidsavbruddet", async () => {
    await startProxy({ connectTimeoutMs: 300, connect: () => new net.Socket() }); // aldri connect()
    const t0 = Date.now();
    const r = await rawRequest(connectReq("github.com:443"));
    expect(r.status).toBe(502);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("start() nekter jokertegn-adresse og vertsnavn", async () => {
    const p = new EgressProxy({ allow: ALLOW, allowedClientCidrs: LOOPBACK_CLIENTS });
    for (const host of ["0.0.0.0", "::", "localhost", "", "::1"]) await expect(p.start(0, host), host).rejects.toThrow("egress_proxy_requires_specific_ipv4_listen_address");
  });
});

describe("H: klient som forsvinner midt i oppslag/oppkobling lekker ingen upstream-sockets (B-M1)", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Hver upstream-socket proxyen noen gang åpner, så testen kan telle hvilke som fortsatt lever. */
  let upstreams;
  beforeEach(() => { upstreams = []; });
  const openUpstreams = () => upstreams.filter((u) => !u.destroyed).length;
  const tracked = () => { const u = net.connect(echoPort, "127.0.0.1"); upstreams.push(u); return u; };

  /** Rå forbindelse som sender CONNECT og deretter RST etter `rstAfterMs` (en jobb som dør/avbryter midt i oppslaget). */
  const connectThenReset = (rstAfterMs) => new Promise((resolve) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    cleanup.push(socket);
    socket.on("error", () => undefined);
    socket.on("close", resolve);
    socket.on("connect", () => { socket.write(connectReq("github.com:443")); setTimeout(() => socket.resetAndDestroy(), rstAfterMs); });
  });

  it("RST mens proxyen slår opp DNS (reviewerens repro: 40 forsøk) -> ingen åpne upstream-sockets, og slot-regnskapet er tomt", async () => {
    await startProxy({ resolve: async () => { await sleep(150); return ["140.82.112.3"]; }, connect: tracked, maxConnections: 8, maxConnectionsPerClient: 4, idleTimeoutMs: 60_000 });
    for (let i = 0; i < 40; i += 1) await connectThenReset(30);
    await sleep(600);
    expect(openUpstreams()).toBe(0); // før: 40 åpne sockets (idle-timeout 120 s) mens active=0 - maxConnections omgått
    expect(proxy.active).toBe(0);
    expect(proxy.perClient.size).toBe(0);
    expect(events.some((e) => e.event === "connect_allowed")).toBe(false);
  }, 30_000);

  it("RST mens proxyen kobler til upstream (oppkoblingen tar 150 ms) -> den halvåpne oppkoblingen rives med en gang; ingenting henger igjen", async () => {
    // Oppkoblingen starter først etter 150 ms (som en treg handshake); er klienten borte da, skal den aldri bli en tunnel.
    const slow = () => {
      const u = new net.Socket();
      upstreams.push(u);
      setTimeout(() => { if (!u.destroyed) u.connect(echoPort, "127.0.0.1"); }, 150);
      return u;
    };
    await startProxy({ connect: slow, maxConnections: 8, maxConnectionsPerClient: 4, idleTimeoutMs: 60_000 });
    await connectThenReset(40); // klienten er borte etter ca. 40 ms; oppkoblingen ville først startet etter 150 ms
    await sleep(30);
    expect(upstreams.at(-1)?.destroyed).toBe(true); // revet MED EN GANG (avbrutt), ikke først når oppkoblingen er ferdig og vi oppdager at klienten er borte
    for (let i = 0; i < 20; i += 1) await connectThenReset(40);
    await sleep(600);
    expect(upstreams.length).toBeGreaterThan(0);
    expect(openUpstreams()).toBe(0);
    expect(proxy.active).toBe(0);
    expect(proxy.perClient.size).toBe(0);
  }, 30_000);

  it("klienten forsvinner i SAMME øyeblikk som oppkoblingen lykkes (close er ikke levert ennå): upstream rives og plassen frigis", async () => {
    let dial;
    await startProxy({ connect: () => { dial = new net.Socket(); upstreams.push(dial); return dial; }, connectTimeoutMs: 5_000, idleTimeoutMs: 60_000 });
    const client = net.connect(proxyPort, "127.0.0.1");
    cleanup.push(client);
    client.on("error", () => undefined);
    client.on("connect", () => client.write(connectReq("github.com:443")));
    for (let i = 0; i < 100 && dial === undefined; i += 1) await sleep(10);
    expect(dial).toBeDefined();
    // synkront i ett tikk: serversiden av klienten ødelegges (destroyed=true; close kommer først i neste tikk) og oppkoblingen «lykkes»
    for (const server of proxy.sockets) server.destroy();
    dial.emit("connect");
    await sleep(300);
    expect(dial.destroyed).toBe(true);
    expect(proxy.active).toBe(0);
    expect(events.some((e) => e.event === "connect_aborted" && e.reason === "client_gone")).toBe(true);
    expect(events.some((e) => e.event === "connect_allowed")).toBe(false); // aldri en tunnel, aldri et 200-svar til en klient som er borte
  });

  it("klienten forsvinner i SAMME øyeblikk som DNS-oppslaget svarer (destroyed, men close ikke levert): ingen oppkobling forsøkes i det hele tatt", async () => {
    let answer;
    await startProxy({ resolve: () => new Promise((r) => { answer = () => r(["140.82.112.3"]); }), connect: tracked });
    const client = net.connect(proxyPort, "127.0.0.1");
    cleanup.push(client);
    client.on("error", () => undefined);
    client.on("connect", () => client.write(connectReq("github.com:443")));
    for (let i = 0; i < 100 && answer === undefined; i += 1) await sleep(10);
    expect(answer).toBeDefined();
    for (const server of proxy.sockets) server.destroy();
    answer();
    await sleep(300);
    expect(upstreams).toHaveLength(0); // proxyen sjekker clientSocket.destroyed før den dialer (close-hendelsen kommer først senere fra libuv)
    expect(proxy.active).toBe(0);
  });

  it("klienten forsvinner ETTER at tunnelen er etablert: upstream rives umiddelbart (ikke ved idle-tidsavbruddet)", async () => {
    await startProxy({ connect: tracked, idleTimeoutMs: 60_000 });
    const r = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    expect(r.status).toBe(200);
    expect(openUpstreams()).toBe(1);
    r.socket.resetAndDestroy();
    await sleep(300);
    expect(openUpstreams()).toBe(0);
    expect(proxy.active).toBe(0);
  });

  it("klientsiden har egen idle-timer, uavhengig av upstream: en tunnel hvis upstream aldri tidsavbryter rives likevel", async () => {
    await startProxy({ connect: () => { const u = tracked(); u.setTimeout = () => u; return u; }, idleTimeoutMs: 250 });
    const idle = await rawRequest(connectReq("github.com:443"), { keepOpen: true });
    const closed = await new Promise((resolve) => { idle.socket.on("close", () => resolve(true)); setTimeout(() => resolve(false), 3_000); });
    expect(closed).toBe(true);
  });
});

describe("I: rå tilkoblinger før CONNECT er lest - per-IP-tak, global grense og kort header-timeout (B-L1)", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Rå forbindelse fra en bestemt kilde-IP (127.0.0.0/8: hver adresse er en egen «jobb-container»). */
  const from = (localAddress, onConnect) => {
    const socket = net.connect({ host: "127.0.0.1", port: proxyPort, localAddress });
    cleanup.push(socket);
    socket.on("error", () => undefined);
    socket.on("connect", () => onConnect?.(socket));
    return socket;
  };
  const halfSent = (socket) => socket.write("CONNECT github.com:443 HTTP/1.1\r\nHost: x\r\n"); // aldri ferdig header-blokk
  const answerTo = (localAddress) => new Promise((resolve) => {
    let out = "";
    const s = from(localAddress, (sock) => sock.write(connectReq("github.com:443")));
    s.on("data", (d) => { out += d; if (out.includes("\r\n\r\n")) resolve(out.split("\r\n")[0]); });
    s.on("close", () => resolve(out ? out.split("\r\n")[0] : "closed-without-answer"));
    setTimeout(() => resolve("timeout"), 3_000);
  });

  it("én klient-IP kan ikke fylle alle rå plasser med halvsendte header-blokker: taket per IP holdes, og en annen jobb får svar (før: closed-without-answer)", async () => {
    await startProxy({ maxConnections: 4, maxConnectionsPerClient: 2 }); // server.maxConnections = 8, rå tilkoblinger per IP = 2 x 2 = 4
    const held = Array.from({ length: 12 }, () => from("127.0.0.2", halfSent));
    await sleep(400);
    expect(held.filter((s) => !s.destroyed).length).toBe(4);
    expect(events.some((e) => e.event === "connect_denied" && e.reason === "too_many_raw_connections" && e.client === "127.0.0.2")).toBe(true);
    expect(await answerTo("127.0.0.3")).toBe("HTTP/1.1 200 Connection Established");
    // plassen frigjøres når en av de holdte lukkes
    held.find((s) => !s.destroyed).destroy();
    await sleep(200);
    expect(proxy.rawPerClient.get("127.0.0.2")).toBe(3);
  });

  it("tallet på rå tilkoblinger går tilbake til null når alle er lukket (ingen lekkasje i telleren)", async () => {
    await startProxy({ maxConnections: 4, maxConnectionsPerClient: 2 });
    const sockets = Array.from({ length: 6 }, () => from("127.0.0.2", halfSent));
    await sleep(300);
    for (const s of sockets) s.destroy();
    await sleep(300);
    expect(proxy.rawPerClient.size).toBe(0);
  });

  it("den globale grensen (server.maxConnections = 2 x maxConnections) holder også når hver klient er under sitt eget tak", async () => {
    await startProxy({ maxConnections: 2, maxConnectionsPerClient: 10, maxRawConnectionsPerClient: 50 }); // server.maxConnections = 4
    const first = ["127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"].map((ip) => from(ip, halfSent));
    await sleep(300);
    expect(first.every((s) => !s.destroyed)).toBe(true);
    const fifth = from("127.0.0.6", halfSent);
    const closed = await new Promise((resolve) => { fifth.on("close", () => resolve(true)); setTimeout(() => resolve(false), 1_500); });
    expect(closed).toBe(true); // avvist av serveren uten svar
  });

  it("header-blokken må være ferdig på sekunder: en halvsendt forespørsel rives etter headersTimeout (ikke etter Nodes standard 60 s)", async () => {
    // request-timeout settes høyt med vilje: det er header-timeouten alene som skal rive en halvsendt header-blokk (ellers maskerer request-timeouten den)
    await startProxy({ headersTimeoutMs: 300, requestTimeoutMs: 30_000, timeoutCheckIntervalMs: 50 });
    const slow = from("127.0.0.2", halfSent);
    const closed = await new Promise((resolve) => { slow.on("close", () => resolve(true)); setTimeout(() => resolve(false), 2_500); });
    expect(closed).toBe(true);
    await sleep(100);
    expect(proxy.rawPerClient.size).toBe(0);
  });

  it("standardverdiene: header-timeout 5 s, request-timeout 10 s, sjekkintervall 1 s, rå tak per IP = 2 x tunneltaket per klient", () => {
    const p = new EgressProxy({ allow: ALLOW, allowedClientCidrs: LOOPBACK_CLIENTS });
    expect([p.headersTimeoutMs, p.requestTimeoutMs, p.timeoutCheckIntervalMs, p.maxRawPerClient, p.maxPerClient]).toEqual([5_000, 10_000, 1_000, 32, 16]);
    expect(new EgressProxy({ allow: ALLOW, allowedClientCidrs: LOOPBACK_CLIENTS, headersTimeoutMs: 20_000, requestTimeoutMs: 1_000 }).requestTimeoutMs).toBe(20_000); // Node krever header <= request
  });
});

describe("F: logging - kun vert:port og årsak, aldri innhold", () => {
  it("hendelser inneholder ikke tunnel-data, stier eller header-innhold", async () => {
    await startProxy();
    const r = await rawRequest(connectReq("github.com:443", "Authorization: Bearer TOPP-HEMMELIG\r\nX-Secret: HEMMELIG-HEADER\r\n"), { keepOpen: true });
    r.socket.write("TUNNEL-HEMMELIG-DATA");
    await rawRequest("GET http://github.com/hemmelig/sti?token=QUERY-HEMMELIG HTTP/1.1\r\nHost: github.com\r\n\r\n");
    await new Promise((res) => setTimeout(res, 100));
    const logged = JSON.stringify(events);
    for (const secret of ["TOPP-HEMMELIG", "HEMMELIG-HEADER", "TUNNEL-HEMMELIG-DATA", "QUERY-HEMMELIG", "/hemmelig/sti"]) expect(logged, secret).not.toContain(secret);
    for (const e of events) expect(Object.keys(e).every((k) => ["event", "host", "port", "reason", "client"].includes(k))).toBe(true);
  });
});

describe("J: SNI-binding (SECFIX11 N1/L-1) - tunnelen bindes til CONNECT-navnet; ClientHello leses FØR noe videresendes", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const received = () => Buffer.concat(echoReceived);

  /** CONNECT, vent på 200, send så `chunks` (med `gapMs` mellom) og se hva som skjer. */
  async function tunnelSend(authority, chunks, { gapMs = 15, waitMs = 300 } = {}) {
    const socket = net.connect(proxyPort, "127.0.0.1");
    cleanup.push(socket);
    let head = Buffer.alloc(0); let headDone = false; let status = 0; let closed = false;
    const echoed = [];
    socket.on("data", (d) => {
      if (headDone) { echoed.push(Buffer.from(d)); return; }
      head = Buffer.concat([head, d]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      headDone = true;
      status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head.toString("latin1"))?.[1] ?? 0);
      echoed.push(head.subarray(end + 4));
    });
    socket.on("close", () => { closed = true; });
    socket.on("error", () => undefined);
    socket.write(connectReq(authority));
    for (let i = 0; i < 100 && !headDone && !closed; i += 1) await sleep(10);
    if (status === 200) {
      for (const chunk of chunks) {
        if (closed) break;
        socket.write(chunk);
        await sleep(gapMs);
      }
      for (let i = 0; i < waitMs / 10 && !closed; i += 1) await sleep(10);
    }
    return { status, closed, echoed: Buffer.concat(echoed), socket };
  }
  const denials = () => events.filter((e) => e.event === "connect_denied").map((e) => e.reason);

  it("riktig SNI: tilkoblingen virker som før, og de leste bytene sendes UENDRET videre (ekkoserveren får nøyaktig hilsenen)", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const hello = clientHello({ sni: "api.anthropic.com" });
    const r = await tunnelSend("api.anthropic.com:443", [hello]);
    expect(r.status).toBe(200);
    expect(r.closed).toBe(false);
    expect(received().equals(hello)).toBe(true);
    expect(r.echoed.equals(hello)).toBe(true); // og data flyter tilbake
    expect(events.find((e) => e.event === "connect_allowed")).toMatchObject({ host: "api.anthropic.com", port: 443 });
    const more = Buffer.from("etter-hilsenen");
    r.socket.write(more);
    await sleep(100);
    expect(received().subarray(hello.length).equals(more)).toBe(true);
  });

  it("fremmed SNI (CONNECT til tillatt vert, hilsen for et annet domene) rives: ingenting når oppstrøms, og årsaken logges", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const r = await tunnelSend("api.anthropic.com:443", [clientHello({ sni: "angriper.example" })]);
    expect(r.closed).toBe(true);
    expect(received().length).toBe(0);
    expect(events.filter((e) => e.event === "connect_allowed")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ event: "connect_denied", reason: "sni_mismatch", host: "api.anthropic.com", port: 443 });
    expect(JSON.stringify(events)).not.toContain("angriper");
  });

  it("SNI for en ANNEN allowlistet vert er også en avvisning (binding mot det aktuelle CONNECT-navnet, ikke mot allowlisten)", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const r = await tunnelSend("api.anthropic.com:443", [clientHello({ sni: "github.com" })]);
    expect(r.closed).toBe(true);
    expect(received().length).toBe(0);
    expect(denials()).toEqual(["sni_mismatch"]);
  });

  it("SNI skal være eksakt og med små bokstaver: store bokstaver, avsluttende punktum, ledende/etterfølgende tegn og IP-literal avvises", async () => {
    for (const sni of ["API.anthropic.com", "api.anthropic.com.", "xapi.anthropic.com", "api.anthropic.com\u0000", "140.82.112.3", " api.anthropic.com"]) {
      await startProxy({ helloTimeoutMs: 2_000 });
      const r = await tunnelSend("api.anthropic.com:443", [clientHello({ sni })], { waitMs: 100 });
      expect(r.closed, JSON.stringify(sni)).toBe(true);
      expect(received().length, JSON.stringify(sni)).toBe(0);
      echoReceived = [];
      await proxy.stop();
    }
  });

  it("manglende SNI avvises (hilsen uten server_name)", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const r = await tunnelSend("api.anthropic.com:443", [clientHello({ sni: null })]);
    expect(r.closed).toBe(true);
    expect(received().length).toBe(0);
    expect(denials()).toEqual(["sni_missing"]);
  });

  it("flere navn i server_name-listen avvises, selv om det første er riktig", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const r = await tunnelSend("api.anthropic.com:443", [clientHello({ sni: ["api.anthropic.com", "angriper.example"] })]);
    expect(r.closed).toBe(true);
    expect(received().length).toBe(0);
    expect(denials()).toEqual(["sni_multiple_names"]);
  });

  it("ECH-utvidelsen (og eldre ESNI-utkast) avvises, selv med riktig ytre SNI", async () => {
    for (const ext of [{ ech: true }, { extensions: [extension(EXT.ESNI_DRAFT, Buffer.alloc(8, 2))] }]) {
      await startProxy({ helloTimeoutMs: 2_000 });
      const r = await tunnelSend("api.anthropic.com:443", [clientHello({ sni: "api.anthropic.com", ...ext })], { waitMs: 100 });
      expect(r.closed).toBe(true);
      expect(received().length).toBe(0);
      expect(denials()).toEqual(["ech_not_allowed"]);
      echoReceived = []; events = [];
      await proxy.stop();
    }
  });

  it("hilsen delt over flere TCP-segmenter OG flere TLS-records godtas når SNI stemmer (og sendes uendret videre)", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const hello = clientHello({ sni: "api.anthropic.com", split: [7, 1, 40] }); // tre records (7, 1, 40 byte + resten)
    const pieces = [];
    for (let i = 0; i < hello.length; i += 9) pieces.push(hello.subarray(i, i + 9)); // 9 byte per TCP-segment, midt i record-hoder og felt
    const r = await tunnelSend("api.anthropic.com:443", pieces, { gapMs: 5 });
    expect(r.closed).toBe(false);
    expect(received().equals(hello)).toBe(true);
  });

  it("hilsen delt over flere records med FREMMED SNI avvises også", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const hello = clientHello({ sni: "angriper.example", split: [20, 20] });
    const r = await tunnelSend("api.anthropic.com:443", [hello.subarray(0, 30), hello.subarray(30)]);
    expect(r.closed).toBe(true);
    expect(received().length).toBe(0);
  });

  it("søppel som første byte (HTTP-tekst, SSLv2-hilsen, nullbyte, annen record-type) rives uten å vente på fristen", async () => {
    const junk = [Buffer.from("GET / HTTP/1.1\r\n\r\n"), Buffer.from([0x80, 0x2e, 0x01, 0x00, 0x02]), Buffer.alloc(40), Buffer.from([0x17, 0x03, 0x03, 0x00, 0x05, 1, 2, 3, 4, 5]), Buffer.from([0x16, 0x02, 0x00, 0x00, 0x05, 1, 2, 3, 4, 5])];
    for (const bytes of junk) {
      await startProxy({ helloTimeoutMs: 5_000 });
      const t0 = Date.now();
      const r = await tunnelSend("api.anthropic.com:443", [bytes], { waitMs: 1_500 });
      expect(r.closed, bytes.toString("hex")).toBe(true);
      expect(Date.now() - t0, bytes.toString("hex")).toBeLessThan(1_500);
      expect(received().length).toBe(0);
      expect(denials().at(-1)).toMatch(/^(not_tls_handshake|tls_version_invalid)$/);
      echoReceived = []; events = [];
      await proxy.stop();
    }
  });

  it("treg klient: hilsen som ikke er ferdig innen fristen rives (både «ingenting sendt» og «halv hilsen»)", async () => {
    const hello = clientHello({ sni: "api.anthropic.com" });
    for (const chunks of [[], [hello.subarray(0, 12)]]) {
      await startProxy({ helloTimeoutMs: 250 });
      const t0 = Date.now();
      const r = await tunnelSend("api.anthropic.com:443", chunks, { waitMs: 2_000 });
      expect(r.closed).toBe(true);
      expect(Date.now() - t0).toBeLessThan(1_800);
      expect(received().length).toBe(0);
      expect(denials()).toEqual(["client_hello_timeout"]);
      expect(proxy.active).toBe(0);
      events = [];
      await proxy.stop();
    }
  });

  it("ingen ubegrenset buffer: erklært lengde over taket avvises umiddelbart, og en strøm uten fullført hilsen avvises ved taket", async () => {
    await startProxy({ helloTimeoutMs: 5_000, maxClientHelloBytes: 2_048 });
    const huge = Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x3f, 0xff]), Buffer.from([0x01, 0x00, 0xff, 0xff]), Buffer.alloc(100, 7)]); // handshake-lengde 65535
    const a = await tunnelSend("api.anthropic.com:443", [huge], { waitMs: 800 });
    expect(a.closed).toBe(true);
    expect(denials().at(-1)).toBe("client_hello_too_large");
    events = [];
    // gyldige record-hoder som aldri fullfører en hilsen: 1-bytes records
    const trickle = Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x00, 0x05, 0xdc]), ...Array.from({ length: 400 }, () => Buffer.from([0x16, 0x03, 0x01, 0x00, 0x01, 0x00]))]);
    const b = await tunnelSend("api.anthropic.com:443", [trickle], { waitMs: 800 });
    expect(b.closed).toBe(true);
    expect(denials().at(-1)).toBe("client_hello_too_large");
    expect(received().length).toBe(0);
  });

  it("hilsen fra en ekte Node-TLS-klient (fanget på loopback) godtas med riktig SNI og avvises med feil", async () => {
    const real = await captureNodeClientHello("api.anthropic.com");
    await startProxy({ helloTimeoutMs: 2_000 });
    const ok = await tunnelSend("api.anthropic.com:443", [real]);
    expect(ok.closed).toBe(false);
    expect(received().equals(real)).toBe(true);
    echoReceived = [];
    const wrong = await tunnelSend("github.com:443", [real]);
    expect(wrong.closed).toBe(true);
    expect(received().length).toBe(0);
  });

  it("hilsen sendt i SAMME pakke som CONNECT-headerne (head-bytes) bindes også til navnet", async () => {
    await startProxy({ helloTimeoutMs: 2_000 });
    const good = clientHello({ sni: "api.anthropic.com" });
    const r1 = await rawRequest(Buffer.concat([Buffer.from(connectReq("api.anthropic.com:443")), good]).toString("latin1"), { keepOpen: true, binary: true });
    expect(r1.status).toBe(200);
    await sleep(150);
    expect(received().equals(good)).toBe(true);
    echoReceived = [];
    const r2 = await rawRequest(Buffer.concat([Buffer.from(connectReq("api.anthropic.com:443")), clientHello({ sni: "angriper.example" })]).toString("latin1"), { keepOpen: true, binary: true });
    await sleep(150);
    expect(r2.socket.destroyed).toBe(true);
    expect(received().length).toBe(0);
  });

  it("en avvisning river BEGGE sider: den oppstrøms soklen som allerede er åpnet blir lukket (ingen halvåpen tunnel), og plassen frigis", async () => {
    const upstreams = [];
    await startProxy({ helloTimeoutMs: 300, connect: () => { const u = net.connect(echoPort, "127.0.0.1"); upstreams.push(u); return u; } });
    const bad = await tunnelSend("api.anthropic.com:443", [clientHello({ sni: "angriper.example" })], { waitMs: 100 });
    expect(bad.closed).toBe(true);
    const slow = await tunnelSend("api.anthropic.com:443", [], { waitMs: 800 });
    expect(slow.closed).toBe(true);
    expect(upstreams).toHaveLength(2);
    await sleep(100);
    expect(upstreams.every((u) => u.destroyed)).toBe(true);
    expect(proxy.active).toBe(0);
    expect(proxy.perClient.size).toBe(0);
  });

  it("hendelsene inneholder fortsatt kun event/host/port/reason/client (ingen SNI-tekst, ingen byte)", async () => {
    await startProxy({ helloTimeoutMs: 400 });
    await tunnelSend("api.anthropic.com:443", [clientHello({ sni: "hemmelig-angriper.example" })], { waitMs: 100 });
    await tunnelSend("api.anthropic.com:443", [Buffer.from("TUNNEL-HEMMELIG")], { waitMs: 100 });
    for (const e of events) expect(Object.keys(e).every((k) => ["event", "host", "port", "reason", "client"].includes(k))).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/hemmelig/i);
  });

  describe("SECFIX11-fix1 F6: standardverdiene i produksjon, oppstrøms-lukking i bufferfasen og halv-lukking etter godkjenning", () => {
    /** Falsk sokkel med nøyaktig det `bindTunnelToHello` rører (on/once/off/emit, pause, pipe, write, destroy); alt som skjer er loggført. */
    class FakeSocket extends EventEmitter {
      constructor() {
        super();
        this.destroyCalls = 0;
        /** @type {Buffer[]} */
        this.writes = [];
        /** @type {unknown[]} */
        this.pipedTo = [];
        this.paused = false;
      }

      destroy() { this.destroyCalls += 1; return this; }

      pause() { this.paused = true; return this; }

      /** @param {Buffer | string} chunk */
      write(chunk) { this.writes.push(Buffer.from(chunk)); return true; }

      /** @param {unknown} destination */
      pipe(destination) { this.pipedTo.push(destination); return destination; }
    }
    const HOST = "api.anthropic.com";
    /** En proxy UTEN overstyring av hilsen-fristen/-taket (slik `main()` bygger den), og et sokkelpar bundet til den. */
    const bound = (head = Buffer.alloc(0)) => {
      const seen = [];
      const p = new EgressProxy({ allow: ALLOW, allowedClientCidrs: LOOPBACK_CLIENTS, onEvent: (e) => seen.push(e) });
      const clientSocket = new FakeSocket();
      const tunnel = new FakeSocket();
      p.bindTunnelToHello({ clientSocket, tunnel, head, host: HOST, port: 443, client: "127.0.0.1" });
      return { p, seen, clientSocket, tunnel };
    };
    /** En komplett, gyldig hilsen (én record) på NØYAKTIG `wireSize` trådbyte, fylt med en utvidelse parseren ikke tolker. */
    const helloOfWireSize = (wireSize) => {
      const filler = (n) => extension(0x1234, Buffer.alloc(n));
      const base = clientHello({ sni: HOST, extensions: [filler(0)] });
      const hello = clientHello({ sni: HOST, extensions: [filler(wireSize - base.length)] });
      expect(hello.length).toBe(wireSize);
      return hello;
    };

    it("standardverdiene: hilsen-frist 5 s og tak 16 KiB (A-L3); main() overstyrer ingen av dem, så produksjon bruker nøyaktig disse", async () => {
      const p = new EgressProxy({ allow: ALLOW, allowedClientCidrs: LOOPBACK_CLIENTS });
      expect([p.helloTimeoutMs, p.maxClientHelloBytes]).toEqual([5_000, 16_384]);
      expect(DEFAULT_MAX_CLIENT_HELLO_BYTES).toBe(16_384);
      const source = await readFile(new URL("../egress-proxy.mjs", import.meta.url), "utf8");
      const mainSource = source.slice(source.indexOf("async function main()"));
      expect(mainSource.length).toBeGreaterThan(200);
      expect(mainSource).not.toMatch(/helloTimeoutMs|maxClientHelloBytes/);
    });

    it("fristen er 5 s FRA bindingen (fake timere mot standarden): ingenting etter 4999 ms, avvist med client_hello_timeout ved 5000 ms, og ingen byte nådde oppstrøms", () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { seen, clientSocket, tunnel } = bound();
        vi.advanceTimersByTime(4_999);
        expect(seen).toEqual([]);
        expect([clientSocket.destroyCalls, tunnel.destroyCalls]).toEqual([0, 0]);
        vi.advanceTimersByTime(1);
        expect(seen).toEqual([{ event: "connect_denied", reason: "client_hello_timeout", host: HOST, port: 443, client: "127.0.0.1" }]);
        expect([clientSocket.destroyCalls, tunnel.destroyCalls]).toEqual([1, 1]);
        expect(tunnel.writes).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("taket er trådbyte inkl. record-hode (standarden): 16384 byte godtas uendret, 16385 avvises client_hello_too_large - både i ett stykke og delt i segmenter", () => {
      for (const chunk of [Number.POSITIVE_INFINITY, 4_096, 1_000]) {
        const accepted = helloOfWireSize(16_384);
        const ok = bound();
        for (let at = 0; at < accepted.length; at += Math.min(chunk, accepted.length)) ok.clientSocket.emit("data", accepted.subarray(at, at + chunk));
        expect(ok.seen.map((e) => e.event), `16384 / ${chunk}`).toEqual(["connect_allowed"]);
        expect(Buffer.concat(ok.tunnel.writes).equals(accepted), `16384 / ${chunk}: de leste bytene sendes uendret videre`).toBe(true);
        expect(ok.clientSocket.destroyCalls).toBe(0);

        const rejected = helloOfWireSize(16_385);
        const bad = bound();
        for (let at = 0; at < rejected.length && bad.seen.length === 0; at += Math.min(chunk, rejected.length)) bad.clientSocket.emit("data", rejected.subarray(at, at + chunk));
        expect(bad.seen, `16385 / ${chunk}`).toEqual([{ event: "connect_denied", reason: "client_hello_too_large", host: HOST, port: 443, client: "127.0.0.1" }]);
        expect([bad.clientSocket.destroyCalls, bad.tunnel.destroyCalls]).toEqual([1, 1]);
        expect(bad.tunnel.writes).toEqual([]);
      }
    });

    it("oppstrøms som lukker mens hilsenen leses (bufferfasen) river klienten med en gang (A-L4): ikke først ved hilsen-fristen, og plassen frigis", async () => {
      const closing = net.createServer((socket) => socket.destroy());
      await new Promise((resolveListen) => closing.listen(0, "127.0.0.1", resolveListen));
      const closingPort = /** @type {net.AddressInfo} */ (closing.address()).port;
      try {
        await startProxy({ helloTimeoutMs: 10_000, connect: () => net.connect(closingPort, "127.0.0.1") });
        const t0 = Date.now();
        const r = await tunnelSend(`${HOST}:443`, [], { waitMs: 3_000 });
        expect(r.status).toBe(200);
        expect(r.closed, "klienten er revet av oppstrøms-lukkingen").toBe(true);
        expect(Date.now() - t0, "godt under hilsen-fristen på 10 s").toBeLessThan(2_500);
        await sleep(50);
        expect(denials(), "revet av lukkingen, ikke av hilsen-fristen").toEqual([]);
        expect(proxy.active).toBe(0);
        expect(proxy.perClient.size).toBe(0);
      } finally {
        await new Promise((resolveClose) => closing.close(resolveClose));
      }
    });

    it("halv-lukking (FIN) FØR hilsen er komplett avvises client_hello_incomplete; ETTER godkjent hilsen er den uten virkning (deny()-vakten, B-LOW-3 PX7)", () => {
      const early = bound();
      early.clientSocket.emit("data", clientHello({ sni: HOST }).subarray(0, 20));
      early.clientSocket.emit("end");
      expect(early.seen).toEqual([{ event: "connect_denied", reason: "client_hello_incomplete", host: HOST, port: 443, client: "127.0.0.1" }]);
      expect([early.clientSocket.destroyCalls, early.tunnel.destroyCalls]).toEqual([1, 1]);

      const hello = clientHello({ sni: HOST });
      const late = bound();
      late.clientSocket.emit("data", hello);
      expect(late.seen.map((e) => e.event)).toEqual(["connect_allowed"]);
      late.clientSocket.emit("end");
      expect(late.seen.map((e) => e.event), "ingen avvisningshendelse etter godkjenning").toEqual(["connect_allowed"]);
      expect([late.clientSocket.destroyCalls, late.tunnel.destroyCalls], "ingen sokkel rives av FIN-en").toEqual([0, 0]);
      expect(late.tunnel.writes).toEqual([hello]);
    });

    it("halv-lukking etter godkjent hilsen leverer svaret (reviewerens probe): hele ekkoet kommer tilbake, og hendelsene er kun connect_allowed", async () => {
      await startProxy({ helloTimeoutMs: 2_000 });
      const hello = clientHello({ sni: HOST });
      const socket = net.connect(proxyPort, "127.0.0.1");
      cleanup.push(socket);
      /** @type {Buffer[]} */
      const chunks = [];
      socket.on("data", (d) => chunks.push(Buffer.from(d)));
      socket.on("error", () => undefined);
      const closed = new Promise((resolveClosed) => socket.once("close", resolveClosed));
      socket.write(connectReq(`${HOST}:443`));
      for (let i = 0; i < 100 && !Buffer.concat(chunks).includes("\r\n\r\n"); i += 1) await sleep(10);
      expect(Buffer.concat(chunks).toString("latin1")).toMatch(/^HTTP\/1\.1 200 /);
      socket.end(hello); // hilsenen og FIN i ett
      await Promise.race([closed, sleep(3_000)]);
      const all = Buffer.concat(chunks);
      expect(all.subarray(all.indexOf("\r\n\r\n") + 4).equals(hello), "hele hilsenen ekkoet tilbake etter halv-lukkingen").toBe(true);
      expect(events.map((e) => e.event)).toEqual(["connect_allowed"]);
    });
  });
});

describe("G: parseConnectTarget", () => {
  it("godtar kun dns.navn:port", () => {
    expect(parseConnectTarget("GitHub.com:443")).toEqual({ host: "github.com", port: 443 });
    expect(parseConnectTarget("api.anthropic.com.:443")).toEqual({ host: "api.anthropic.com", port: 443 });
    for (const bad of ["", "github.com", "1.2.3.4:80", "[::1]:80", "a@b.com:1", "x.com:99999", "x.com:0", "x.com:abc", "x .com:1", "x.com:1/", undefined, null, 5]) {
      expect(() => parseConnectTarget(bad), String(bad)).toThrow();
    }
  });
});
