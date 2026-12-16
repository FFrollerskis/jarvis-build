import { describe, expect, it } from "vitest";
// @ts-expect-error: ren .mjs uten typedeklarasjon (preloaden er JavaScript, den lastes med `node --import`)
import * as classify from "../../src/preload/classify.mjs";

/**
 * Klassifiseringen preloaden bygger på, prøvd som rene funksjoner. Egress-matrisen (`egress-matrix.guard.test.ts`) viser de samme avgjørelsene mot
 * ekte sockets, men sandkassen har ingen IPv6: formene som bare kan bindes/kobles på en maskin med IPv6 (`::ffff:0.0.0.0`, `::1`, udp6) er
 * derfor bevist HER på klassifiseringen, og det er det eneste beviset for dem (NOT VERIFIED mot ekte IPv6-sockets, se runbook).
 */
interface Classify {
  isLoopbackHost(host: unknown): boolean;
  isUnspecifiedHost(host: unknown): boolean;
  snapshotOptions(options: Record<string, unknown>, textKeys: readonly string[]): Record<string, unknown>;
  snapshotConnectArgs(args: readonly unknown[]): unknown[];
  connectTarget(args: readonly unknown[]): { ipc: boolean; path?: string; host?: unknown; port?: unknown; customLookup?: boolean };
  planDgramBind(type: string, args: readonly unknown[]): { action: string; args?: unknown[]; from?: string; to?: string; host?: string; port?: unknown };
}
const c = classify as unknown as Classify;

describe("isUnspecifiedHost: alle skrivemåter av «alle grensesnitt»", () => {
  it.each([
    undefined, null, "", "0.0.0.0", "::", "::0", "0::0", "0:0:0:0:0:0:0:0", "0000:0000:0000:0000:0000:0000:0000:0000", "[::]", "[::0]", " ".trim(),
    "::ffff:0.0.0.0", "::FFFF:0.0.0.0", "::ffff:0:0", "::ffff:0000:0000", "[::ffff:0.0.0.0]"
  ])("%j er uspesifisert", (host) => {
    expect(c.isUnspecifiedHost(host)).toBe(true);
  });

  it.each(["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "localhost", "192.0.2.1", "::ffff:127.0.0.1", "::ffff:192.0.2.1", "::ffff:7f00:1", "::ffff:c000:201", "0.0.0.1", "::2", "1::", "0:0:0:0:0:0:0:2", ":::", "example.invalid"])("%j er IKKE uspesifisert", (host) => {
    expect(c.isUnspecifiedHost(host)).toBe(false);
  });

  it("det IPv4-mappede mønsteret dømmes som IPv4-adressen den bærer (rekursjon FØR loopback-sjekken i lytterne)", () => {
    // `::ffff:127.0.0.1` er loopback men ikke uspesifisert (lyttes urørt), `::ffff:0.0.0.0` er begge deler (skrives om), en ytre adresse er ingen av dem.
    expect([c.isLoopbackHost("::ffff:127.0.0.1"), c.isUnspecifiedHost("::ffff:127.0.0.1")]).toEqual([true, false]);
    expect([c.isLoopbackHost("::ffff:0.0.0.0"), c.isUnspecifiedHost("::ffff:0.0.0.0")]).toEqual([true, true]);
    expect([c.isLoopbackHost("::ffff:192.0.2.1"), c.isUnspecifiedHost("::ffff:192.0.2.1")]).toEqual([false, false]);
    // Den heksadesimale skrivemåten av 0.0.0.0 er uspesifisert; den er IKKE loopback (blokkeres hvis den ikke skrives om).
    expect([c.isLoopbackHost("::ffff:0:0"), c.isUnspecifiedHost("::ffff:0:0")]).toEqual([false, true]);
  });
});

describe("isLoopbackHost", () => {
  it.each(["127.0.0.1", "127.9.8.7", "localhost", "LOCALHOST", "ip6-localhost", "::1", "[::1]", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "0.0.0.0", "::", "", undefined, null])("%j er loopback", (host) => {
    expect(c.isLoopbackHost(host)).toBe(true);
  });

  it.each(["192.0.2.1", "127.0.0.1.nip.io", "127.1", "localhost.", "::ffff:192.0.2.1", "::ffff:c000:201", "2001:db8::1", "example.invalid", "3221225985"])("%j er IKKE loopback", (host) => {
    expect(c.isLoopbackHost(host)).toBe(false);
  });
});

describe("snapshotConnectArgs: det som dømmes er det node får", () => {
  it("en getter leses ÉN gang, og kopien (ikke originalen) sendes videre", () => {
    let reads = 0;
    const options = { port: 80, get host(): string { reads += 1; return reads === 1 ? "127.0.0.1" : "192.0.2.1"; } };
    const args = c.snapshotConnectArgs([options]);
    const readsInSnapshot = reads;
    const copy = args[0] as { host: string; port: number };
    const sameObject = Object.is(copy, options); // (ikke `expect(...).not.toBe(options)`: chai formaterer objektet og leser getterne selv)
    const judged = c.connectTarget(args).host;
    const seenByNode = [copy.host, copy.host];
    expect({ readsInSnapshot, sameObject, judged, seenByNode, port: copy.port, readsAfterAll: reads }).toEqual({ readsInSnapshot: 1, sameObject: false, judged: "127.0.0.1", seenByNode: ["127.0.0.1", "127.0.0.1"], port: 80, readsAfterAll: 1 });
  });

  it("et vert-objekt med toString gjøres til tekst én gang; port og path likeså", () => {
    let reads = 0;
    const options = { host: { toString: () => (++reads === 1 ? "127.0.0.1" : "192.0.2.1") }, port: { toString: () => "81" } };
    const copy = c.snapshotConnectArgs([options])[0] as { host: unknown; port: unknown };
    expect([copy.host, copy.host, copy.port]).toEqual(["127.0.0.1", "127.0.0.1", "81"]);
    expect(reads).toBe(1);
    const pathCopy = c.snapshotConnectArgs([{ path: { toString: () => "/tmp/x.sock" } }])[0] as { path: unknown };
    expect(pathCopy.path).toBe("/tmp/x.sock");
  });

  it("nodes normaliserte [options, cb]-tuppel beholder symbolet og tilleggselementene, men får et kopiert alternativobjekt", () => {
    const marker = Symbol("normalizedArgs");
    const options = { host: "127.0.0.1", port: 1 };
    const tuple: unknown[] = [options, () => undefined];
    (tuple as unknown as Record<symbol, unknown>)[marker] = true;
    const out = c.snapshotConnectArgs([tuple]);
    const copy = out[0] as unknown[] & { [key: symbol]: unknown };
    expect(Array.isArray(copy)).toBe(true);
    expect(copy[marker]).toBe(true);
    expect(copy[1]).toBe(tuple[1]);
    expect(copy[0]).not.toBe(options);
    expect(copy[0]).toEqual(options);
  });

  it("posisjonelle argumenter og tuppler uten objekt er uendret (ingenting å kopiere)", () => {
    const positional = [80, "127.0.0.1"];
    expect(c.snapshotConnectArgs(positional)).toBe(positional);
    const pipe = ["/tmp/x.sock"];
    expect(c.snapshotConnectArgs(pipe)).toBe(pipe);
    const stringTuple = [["not-an-object"]];
    expect(c.snapshotConnectArgs(stringTuple)).toBe(stringTuple);
  });

  it("ekstra argumenter (callback) følger med", () => {
    const callback = () => undefined;
    const out = c.snapshotConnectArgs([{ host: "h", port: 1 }, callback]);
    expect(out[1]).toBe(callback);
  });
});

describe("connectTarget", () => {
  it("objekt, posisjonell, pipe-navn og tuppel", () => {
    expect(c.connectTarget([{ host: "192.0.2.1", port: 7 }])).toEqual({ ipc: false, host: "192.0.2.1", port: 7, customLookup: false });
    expect(c.connectTarget([{ port: 7 }])).toMatchObject({ host: "localhost" });
    expect(c.connectTarget([{ host: "h", port: 7, lookup: () => undefined }])).toMatchObject({ customLookup: true });
    expect(c.connectTarget([{ path: "/x/y.sock" }])).toEqual({ ipc: true, path: "/x/y.sock" });
    expect(c.connectTarget([[{ host: "192.0.2.2", port: 8 }, null]])).toMatchObject({ host: "192.0.2.2" });
    expect(c.connectTarget(["/x/y.sock"])).toEqual({ ipc: true, path: "/x/y.sock" });
    expect(c.connectTarget(["7016", "192.0.2.3"])).toEqual({ ipc: false, host: "192.0.2.3", port: "7016", customLookup: false });
    expect(c.connectTarget([7016])).toMatchObject({ host: "localhost", port: 7016 });
  });
});

describe("planDgramBind: UDP-lytting følger samme regel som TCP-lytting (kun loopback)", () => {
  const cb = (): void => undefined;

  it("manglende og uspesifisert adresse skrives om til loopback (udp4: 127.0.0.1, udp6: ::1), med kallerens port og callback", () => {
    expect(c.planDgramBind("udp4", [])).toEqual({ action: "rewrite", from: "(unspecified)", to: "127.0.0.1", port: undefined, args: [0, "127.0.0.1"] });
    expect(c.planDgramBind("udp4", [5000])).toEqual({ action: "rewrite", from: "(unspecified)", to: "127.0.0.1", port: 5000, args: [5000, "127.0.0.1"] });
    expect(c.planDgramBind("udp4", [5000, cb])).toEqual({ action: "rewrite", from: "(unspecified)", to: "127.0.0.1", port: 5000, args: [5000, "127.0.0.1", cb] });
    expect(c.planDgramBind("udp4", [cb])).toEqual({ action: "rewrite", from: "(unspecified)", to: "127.0.0.1", port: undefined, args: [0, "127.0.0.1", cb] });
    expect(c.planDgramBind("udp4", [5000, "0.0.0.0", cb])).toEqual({ action: "rewrite", from: "0.0.0.0", to: "127.0.0.1", port: 5000, args: [5000, "127.0.0.1", cb] });
    expect(c.planDgramBind("udp6", [5000, "::"])).toEqual({ action: "rewrite", from: "::", to: "::1", port: 5000, args: [5000, "::1"] });
    expect(c.planDgramBind("udp6", [5000, "::ffff:0.0.0.0"])).toMatchObject({ action: "rewrite", to: "::1" });
    expect(c.planDgramBind("udp6", [{ port: 5000 }, cb])).toEqual({ action: "rewrite", from: "(unspecified)", to: "::1", port: 5000, args: [{ port: 5000, address: "::1" }, cb] });
  });

  it("alternativobjektet: usbundet send/connect binder med { port: 0, exclusive: true } og null som callback, og det beholder øvrige felt", () => {
    const plan = c.planDgramBind("udp4", [{ port: 0, exclusive: true }, null]);
    expect(plan).toEqual({ action: "rewrite", from: "(unspecified)", to: "127.0.0.1", port: 0, args: [{ port: 0, exclusive: true, address: "127.0.0.1" }, null] });
    expect(c.planDgramBind("udp4", [{ port: 1, address: "" }])).toMatchObject({ action: "rewrite", from: "(unspecified)" });
    expect(c.planDgramBind("udp4", [{ port: 1, address: "0.0.0.0", reuseAddr: true }])).toMatchObject({ action: "rewrite", from: "0.0.0.0", args: [{ port: 1, address: "127.0.0.1", reuseAddr: true }] });
  });

  it("loopback slippes gjennom urørt, en ytre adresse eller et navn avvises", () => {
    expect(c.planDgramBind("udp4", [5000, "127.0.0.1"])).toEqual({ action: "pass", args: [5000, "127.0.0.1"] });
    expect(c.planDgramBind("udp4", [5000, "localhost", cb])).toEqual({ action: "pass", args: [5000, "localhost", cb] });
    expect(c.planDgramBind("udp6", [5000, "::1"])).toMatchObject({ action: "pass" });
    expect(c.planDgramBind("udp4", [{ port: 5, address: "127.0.0.1" }])).toMatchObject({ action: "pass" });
    expect(c.planDgramBind("udp4", [5000, "192.0.2.1"])).toEqual({ action: "deny", host: "192.0.2.1", port: 5000 });
    expect(c.planDgramBind("udp4", [{ port: 6, address: "192.0.2.2" }])).toEqual({ action: "deny", host: "192.0.2.2", port: 6 });
    expect(c.planDgramBind("udp4", [0, "udp.invalid"])).toMatchObject({ action: "deny", host: "udp.invalid" });
    expect(c.planDgramBind("udp6", [0, "2001:db8::1"])).toMatchObject({ action: "deny" });
    expect(c.planDgramBind("udp6", [0, "::ffff:192.0.2.1"])).toMatchObject({ action: "deny" });
  });

  it("en binding på en eksisterende fd har ingen adresse å dømme og går videre", () => {
    expect(c.planDgramBind("udp4", [{ fd: 7 }])).toMatchObject({ action: "pass" });
  });

  it("en adresse-getter leses ÉN gang, og kopien sendes videre", () => {
    let reads = 0;
    const options = { port: 1, get address(): string { reads += 1; return reads === 1 ? "127.0.0.1" : "0.0.0.0"; } };
    const plan = c.planDgramBind("udp4", [options]);
    expect(reads).toBe(1);
    expect(plan.action).toBe("pass");
    expect((plan.args?.[0] as { address: string }).address).toBe("127.0.0.1");
  });
});
