import { describe, expect, it } from "vitest";
import { normalizeIp, parseTrustedProxies, peerKey } from "../src/limits.ts";

/**
 * WP-SECFIX10 fiksrunde 1 (F3): peer-noekkelen er alltid den NORMALISERTE adressen (samme adresse i ulike skrivemaater = samme noekkel),
 * ogsaa naar noekkelen er socket-adressen, og store bokstaver i en konfigurert IPv6-proxy gjenkjennes.
 */
const req = (remote: string | undefined, xff?: string | string[]) =>
  ({ socket: { remoteAddress: remote }, headers: xff === undefined ? {} : { "x-forwarded-for": xff } }) as never;

describe("F3: peerKey returnerer den normaliserte adressen", () => {
  const trusted = parseTrustedProxies("127.0.0.1");

  it("::ffff:1.2.3.4 og 1.2.3.4 fra betrodd proxy gir SAMME noekkel", () => {
    expect(peerKey(req("127.0.0.1", "::ffff:198.51.100.5"), trusted)).toBe("198.51.100.5");
    expect(peerKey(req("127.0.0.1", "198.51.100.5"), trusted)).toBe("198.51.100.5");
    expect(peerKey(req("::ffff:127.0.0.1", "::FFFF:198.51.100.5"), trusted)).toBe("198.51.100.5");
  });

  it("store bokstaver i IPv6 fra betrodd proxy normaliseres til smaa", () => {
    expect(peerKey(req("127.0.0.1", "2001:DB8::ABCD"), trusted)).toBe("2001:db8::abcd");
  });

  it("socket-adressen (ingen betrodd proxy) normaliseres ogsaa: dual-stack ::ffff:a.b.c.d er samme peer som a.b.c.d", () => {
    expect(peerKey(req("::ffff:203.0.113.9"))).toBe("203.0.113.9");
    expect(peerKey(req("203.0.113.9"))).toBe("203.0.113.9");
    expect(peerKey(req("2001:DB8::1"))).toBe("2001:db8::1");
    expect(peerKey(req(undefined))).toBe("unknown");
  });

  it("falske XFF-former (med port, unknown, tekst) faller tilbake til proxyens normaliserte adresse", () => {
    expect(peerKey(req("::ffff:127.0.0.1", "198.51.100.5:1234"), trusted)).toBe("127.0.0.1");
    expect(peerKey(req("127.0.0.1", "unknown"), trusted)).toBe("127.0.0.1");
    expect(peerKey(req("127.0.0.1", "198.51.100.5, unknown"), trusted)).toBe("127.0.0.1");
    expect(peerKey(req("127.0.0.1", ""), trusted)).toBe("127.0.0.1");
  });

  it("store bokstaver i en KONFIGURERT IPv6-proxy gjenkjennes (proxy-listen normaliseres)", () => {
    const upper = parseTrustedProxies("2001:DB8::AA, 127.0.0.1");
    expect([...upper].sort()).toEqual(["127.0.0.1", "2001:db8::aa"]);
    expect(peerKey(req("2001:db8::aa", "198.51.100.5"), upper)).toBe("198.51.100.5");
    expect(peerKey(req("2001:DB8::AA", "198.51.100.5"), upper)).toBe("198.51.100.5");
    // En ikke-konfigurert peer stoles ikke paa, uansett skrivemaate.
    expect(peerKey(req("2001:db8::ab", "198.51.100.5"), upper)).toBe("2001:db8::ab");
  });

  it("normalizeIp: smaa bokstaver, mappet IPv4, urørt ellers", () => {
    expect(normalizeIp(" ::FFFF:1.2.3.4 ")).toBe("1.2.3.4");
    expect(normalizeIp("::ffff:zzz")).toBe("::ffff:zzz");
    expect(normalizeIp("FE80::1")).toBe("fe80::1");
  });
});
