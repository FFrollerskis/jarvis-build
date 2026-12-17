import { generateKeyPairSync } from "node:crypto";
import { connect, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceEnrollmentService, DeviceService, MAX_OUTSTANDING_CHALLENGES, MAX_OUTSTANDING_CHALLENGES_PER_DEVICE, SessionGrantService } from "@jarvis/core";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX2 (fiksrunde 1, F7): den EKTE serveren (`createApiServer`, ekte `DeviceEnrollmentService`/`DeviceService`, tom pool-stub, ingen database) over RÅ TCP, slik at vi kan sende Host-headere og forespørselslinjer en
 * vanlig HTTP-klient aldri sender:
 *   R1  Host-headeren inn i CSP `connect-src`: bare strengt gyldige vertsnavn (DNS/IPv4) blir en kilde; alt annet gir ingen egen kilde; konfigurerte verter står alltid; aldri jokertegn, aldri `unsafe-*`
 *   R2  de delte nøkkelskriptene settes inn med nonce, i rekkefølge, på de fire sidene som bruker nøkkelen og IKKE på skallet; nonce er ny per forespørsel
 *   R3  `/devices/register` med uvanlige nøkler: aldri 5xx, ugjennomsiktige avslag, ingen stakk eller nøkkeltekst i svaret
 *   R4  `/devices/challenge`: per enhet fortrenges den eldste, globalt tak gir 429 med fast kropp (grensene leses fra kodens egne konstanter)
 */
let server: Server;
let port = 0;
let devices: DeviceService;

beforeAll(async () => {
  const pool = {} as unknown as pg.Pool;
  devices = new DeviceService(pool);
  const enrollment = new DeviceEnrollmentService({ pool, devices, grants: new SessionGrantService(pool) });
  server = createApiServer({
    devices, enrollment, owner: { tenant_id: "tenant-hdr", person_id: "person-hdr" }, voiceGatewayHosts: ["voice.example:3020"],
    rateLimits: { authPerIpPerMinute: 1_000_000, perIpPerMinute: 1_000_000 }
  } as unknown as ApiDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
});

interface Raw { status: number; headers: Record<string, string[]>; body: string; rawHead: string }
function rawRequest(bytes: Buffer | string, timeoutMs = 8000): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("timeout")); }, timeoutMs);
    sock.on("connect", () => sock.write(typeof bytes === "string" ? Buffer.from(bytes, "latin1") : bytes));
    sock.on("data", (d) => { chunks.push(d); });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
    sock.on("close", () => {
      clearTimeout(timer);
      const s = Buffer.concat(chunks).toString("latin1");
      const idx = s.indexOf("\r\n\r\n");
      const head = idx === -1 ? s : s.slice(0, idx);
      const body = idx === -1 ? "" : s.slice(idx + 4);
      const lines = head.split("\r\n");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "")?.[1] ?? 0);
      const headers: Record<string, string[]> = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(":");
        if (i > 0) (headers[l.slice(0, i).toLowerCase()] ??= []).push(l.slice(i + 1).trim());
      }
      let decoded = body;
      if ((headers["transfer-encoding"] ?? []).some((v) => /chunked/i.test(v))) {
        let rest = body;
        let acc = "";
        for (;;) {
          const nl = rest.indexOf("\r\n");
          if (nl === -1) break;
          const size = parseInt(rest.slice(0, nl), 16);
          if (!Number.isFinite(size) || size === 0) break;
          acc += rest.slice(nl + 2, nl + 2 + size);
          rest = rest.slice(nl + 2 + size + 2);
        }
        decoded = acc;
      }
      resolve({ status, headers, body: decoded, rawHead: head });
    });
  });
}
const get = (path: string, hostLine: string | null, extra = ""): Promise<Raw> =>
  rawRequest(`GET ${path} HTTP/1.1\r\n${hostLine === null ? "" : `Host: ${hostLine}\r\n`}${extra}Connection: close\r\n\r\n`);
const cspOf = (r: Raw): string => (r.headers["content-security-policy"] ?? [""])[0] as string;
const directiveOf = (csp: string, name: string): string => csp.split("; ").find((d) => d === name || d.startsWith(`${name} `)) ?? "";
const connectSources = (csp: string): string[] => directiveOf(csp, "connect-src").split(" ").slice(1);

const BASELINE = ["default-src", "script-src", "style-src", "img-src", "media-src", "connect-src", "frame-src", "frame-ancestors", "base-uri", "form-action", "object-src"];
/** Det eneste en kilde i `connect-src` kan være: 'self', eller ws/wss mot et DNS-navn/IPv4 med port (aldri hakeparenteser, jokertegn eller skilletegn). */
const SOURCE = /^(?:'self'|wss?:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?:[0-9]{1,5})$/;
function policyProblems(csp: string): string[] {
  const problems: string[] = [];
  const names = csp.split("; ").map((d) => d.split(" ")[0]);
  if (JSON.stringify(names) !== JSON.stringify(BASELINE)) problems.push(`direktivene er endret: ${names.join(",")}`);
  for (const token of connectSources(csp)) if (!SOURCE.test(token)) problems.push(`ugyldig connect-src-kilde ${JSON.stringify(token)}`);
  if (csp.includes("*")) problems.push("jokertegn i policyen");
  if (/unsafe-inline|unsafe-eval/.test(csp)) problems.push("unsafe-nøkkelord i policyen");
  for (const name of ["script-src", "style-src"]) {
    if (!new RegExp(`^${name} 'nonce-[A-Za-z0-9+/=]+'$`).test(directiveOf(csp, name))) problems.push(`${name} bærer noe annet enn en nonce: ${directiveOf(csp, name)}`);
  }
  if (/[\r\n]/.test(csp)) problems.push("linjeskift i policyen");
  return problems;
}

describe("R1: Host-headeren inn i CSP connect-src (rå TCP, fiendtlige verdier)", () => {
  const CONFIGURED = ["ws://voice.example:3020", "wss://voice.example:3020"];
  const ownOf = (host: string): string[] => [`ws://${host}:3020`, `wss://${host}:3020`];
  // Nodes parser slipper disse gjennom som 200; verdiene er ellers ugyldige som vertsnavn og gir derfor ingen egen kilde.
  const cases: Array<[string, string, string[]]> = [
    ["vanlig IPv4 med port", "192.0.2.11:3010", ownOf("192.0.2.11")],
    ["vanlig IPv4 uten port", "192.0.2.11", ownOf("192.0.2.11")],
    ["localhost", "localhost:3010", ownOf("localhost")],
    ["store bokstaver", "LOCALHOST:3010", ownOf("localhost")],
    ["blandet case med port 80", "Mixed.Case.Example:80", ownOf("mixed.case.example")],
    ["punycode", "xn--bcher-kva.example:3010", ownOf("xn--bcher-kva.example")],
    ["port 0 (porten fra headeren brukes aldri)", "evil.example:0", ownOf("evil.example")],
    ["port 99999 (porten fra headeren brukes aldri)", "evil.example:99999", ownOf("evil.example")],
    ["IPv6-literal (ingen egen kilde: ikke en gyldig vertskilde)", "[::1]:3010", []],
    ["IPv6-literal uten port", "[2001:db8::1]", []],
    ["IPv4-mappet IPv6", "[::ffff:192.0.2.1]:3010", []],
    ["IPv6 med sone-id", "[fe80::1%25eth0]:3010", []],
    ["IPv6 med søppel etter parentesen", "[::1]evil;x", []],
    ["semikolon-injeksjon", "evil.example;script-src *", []],
    ["semikolon etter port", "evil.example:3000;script-src 'unsafe-inline'", []],
    ["komma", "evil.example, other.example", []],
    ["apostrof", "evil.example'", []],
    ["apostrofer rundt", "'evil.example'", []],
    ["anførselstegn", 'evil.example"', []],
    ["blank i midten", "a b", []],
    ["blank og nøkkelord", "evil.example 'unsafe-inline'", []],
    ["jokertegn", "*.example", []],
    ["tom port", "evil.example:", []],
    ["bare port", ":3010", []],
    ["kolon-kjede", "192.0.2.1:3010:99", []],
    ["bruker@vert", "user@evil.example", []],
    ["sti", "evil.example/x", []],
    ["sti etter port", "evil.example:3010/ws://x", []],
    ["backslash", "evil.example\\x", []],
    ["prosentkodet linjeskift", "evil.example%0d%0aX-Injected: 1", []],
    ["understrek", "my_host.example:3010", []],
    ["avsluttende punktum (FQDN)", "nas.example.:3010", []],
    ["etikett lenger enn 63 tegn", `${"a".repeat(64)}.example`, []],
    ["vert lenger enn 253 tegn", `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(20)}`, []],
    ["Host lenger enn 300 tegn", "a".repeat(301), []],
    ["ikke-ASCII (latin1-byte)", `b${String.fromCharCode(0xfc)}cher.example`, []]
  ];
  for (const [name, host, expectOwn] of cases) {
    it(`Host «${name}»: nøyaktig riktige kilder, ellers uendret policy`, async () => {
      const r = await get("/dashboard", host);
      expect(r.status, r.rawHead).toBe(200);
      expect(r.headers["content-security-policy"]).toHaveLength(1);
      const csp = cspOf(r);
      expect(policyProblems(csp)).toEqual([]);
      expect(connectSources(csp)).toEqual(["'self'", ...expectOwn, ...CONFIGURED]);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'self'");
      expect(csp).toContain("object-src 'none'");
    });
  }

  // Verdier der Nodes parser selv kan avvise forespørselen (400) eller slippe den gjennom: i begge tilfeller skal ingenting fiendtlig slippe inn i policyen.
  const parserDependent: Array<[string, Buffer | string]> = [
    ["tom Host", "GET /dashboard HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n"],
    ["Host med tabulatorer rundt", "GET /dashboard HTTP/1.1\r\nHost:\tlocalhost\t\r\nConnection: close\r\n\r\n"],
    ["tabulator i midten", "GET /dashboard HTTP/1.1\r\nHost: a\tb\r\nConnection: close\r\n\r\n"],
    ["to Host-headere", "GET /dashboard HTTP/1.1\r\nHost: first.example\r\nHost: second.example\r\nConnection: close\r\n\r\n"],
    ["obs-fold-fortsettelse", "GET /dashboard HTTP/1.1\r\nHost: localhost\r\n ;script-src *\r\nConnection: close\r\n\r\n"],
    ["Kelvin-tegn (UTF-8-bytes)", Buffer.from(`GET /dashboard HTTP/1.1\r\nHost: example${String.fromCodePoint(0x212a)}.test\r\nConnection: close\r\n\r\n`, "utf8")],
    ["tyrkisk stor I med prikk (UTF-8-bytes)", Buffer.from(`GET /dashboard HTTP/1.1\r\nHost: ${String.fromCodePoint(0x130)}nfo.test\r\nConnection: close\r\n\r\n`, "utf8")],
    ["ugyldige IPv4-oktetter", "GET /dashboard HTTP/1.1\r\nHost: 999.999.999.999\r\nConnection: close\r\n\r\n"],
    ["X-Forwarded-Host med injeksjon", "GET /dashboard HTTP/1.1\r\nHost: localhost:3010\r\nX-Forwarded-Host: evil.example;script-src *\r\nConnection: close\r\n\r\n"],
    ["Forwarded-header", "GET /dashboard HTTP/1.1\r\nHost: localhost:3010\r\nForwarded: host=evil.example\r\nConnection: close\r\n\r\n"],
    ["absolutt forespørselsmål med annen vert", "GET http://evil.example/dashboard HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"],
    ["forsøk på header-injeksjon i en ekstra header", "GET /dashboard HTTP/1.1\r\nHost: a.example\r\nX-Injected: yes\r\nConnection: close\r\n\r\n"],
    ["rotsiden med fiendtlig Host", "GET / HTTP/1.1\r\nHost: evil.example;x\r\nConnection: close\r\n\r\n"],
    ["talesiden med fiendtlig Host", "GET /voice HTTP/1.1\r\nHost: evil.example;x\r\nConnection: close\r\n\r\n"],
    ["kontrollsiden med IPv6", "GET /control HTTP/1.1\r\nHost: [::1]\r\nConnection: close\r\n\r\n"]
  ];
  for (const [name, bytes] of parserDependent) {
    it(`${name}: avvist av parseren (400) eller en policy uten fiendtlige kilder`, async () => {
      const r = await rawRequest(bytes);
      if (r.status !== 200) {
        expect(r.status, r.rawHead).toBe(400);
        return;
      }
      expect(r.headers["content-security-policy"]).toHaveLength(1);
      expect(policyProblems(cspOf(r))).toEqual([]);
      expect(cspOf(r)).not.toMatch(/evil|second\.example/);
      expect(r.rawHead).not.toMatch(/x-injected/i);
    });
  }

  it("manglende Host (HTTP/1.0): kun den konfigurerte verten", async () => {
    const r = await rawRequest("GET /dashboard HTTP/1.0\r\n\r\n");
    expect(r.status).toBe(200);
    expect(connectSources(cspOf(r))).toEqual(["'self'", ...CONFIGURED]);
    expect(policyProblems(cspOf(r))).toEqual([]);
  });

  it("X-Forwarded-Host og Forwarded påvirker ikke policyen: kun Host-headeren teller", async () => {
    const r = await get("/dashboard", "good.example:3010", "X-Forwarded-Host: evil.example\r\nForwarded: host=evil2.example\r\n");
    expect(r.status).toBe(200);
    expect(connectSources(cspOf(r))).toEqual(["'self'", ...ownOf("good.example"), ...CONFIGURED]);
    expect(cspOf(r)).not.toContain("evil");
  });

  it("script-src og style-src bærer kun nonce (aldri unsafe-inline), og nonce er ny per forespørsel", async () => {
    const a = await get("/dashboard", "localhost");
    const b = await get("/dashboard", "localhost");
    const na = /script-src 'nonce-([^']+)'/.exec(cspOf(a))?.[1];
    const nb = /script-src 'nonce-([^']+)'/.exec(cspOf(b))?.[1];
    expect(na).toBeTruthy();
    expect(na).not.toBe(nb);
    expect(directiveOf(cspOf(a), "style-src")).toBe(`style-src 'nonce-${na as string}'`);
    expect(directiveOf(cspOf(a), "script-src")).toBe(`script-src 'nonce-${na as string}'`);
    expect(cspOf(a)).not.toContain("unsafe-inline");
    expect(cspOf(a)).not.toContain("unsafe-eval");
  });
});

describe("R2: de delte nøkkelskriptene er satt inn på de fire sidene (og ikke på skallet), med nonce", () => {
  for (const [path, expectKey] of [["/chat", true], ["/dashboard", true], ["/control", true], ["/voice", true], ["/", false]] as const) {
    it(`GET ${path}`, async () => {
      const r = await get(path, "127.0.0.1:3010");
      expect(r.status).toBe(200);
      const nonce = /script-src 'nonce-([^']+)'/.exec(cspOf(r))?.[1] as string;
      expect(nonce.length).toBeGreaterThan(10);
      expect(r.body).not.toContain("<!--JARVIS_DEVICE_KEY_SCRIPT-->");
      expect(r.body).not.toContain("<!--JARVIS_OWNER_META-->");
      // hvert <script> og <style> har nonce, og INGEN script uten nonce
      const scriptTags = r.body.match(/<script\b[^>]*>/gi) ?? [];
      for (const tag of scriptTags) expect(tag, tag).toContain(`nonce="${nonce}"`);
      const styleTags = r.body.match(/<style\b[^>]*>/gi) ?? [];
      for (const tag of styleTags) expect(tag, tag).toContain(`nonce="${nonce}"`);
      expect((r.body.match(/const JarvisDeviceProof\s*=/g) ?? []).length).toBe(expectKey ? 1 : 0);
      expect((r.body.match(/const JarvisDeviceKey\s*=/g) ?? []).length).toBe(expectKey ? 1 : 0);
      if (expectKey) {
        const iProof = r.body.indexOf("const JarvisDeviceProof");
        const iKey = r.body.indexOf("const JarvisDeviceKey");
        const iFirstUse = r.body.search(/JarvisDeviceKey\.(loadOrCreate|signChallenge|publicKeyPem)/);
        expect(iProof).toBeLessThan(iKey);
        expect(iKey).toBeLessThan(iFirstUse);
      } else {
        expect(r.body).not.toContain("JarvisDeviceKey");
        expect(r.body).not.toContain("JarvisDeviceProof");
      }
      const r2 = await get(path, "127.0.0.1:3010");
      expect(/script-src 'nonce-([^']+)'/.exec(cspOf(r2))?.[1]).not.toBe(nonce);
    });
  }
});

describe("R3: /devices/register med uvanlige nøkler gjennom den EKTE ruten", () => {
  const post = (body: unknown): Promise<Raw> => {
    const payload = JSON.stringify(body);
    return rawRequest(`POST /devices/register HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`);
  };
  const ed = generateKeyPairSync("ed25519");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const edPub = ed.publicKey.export({ type: "spki", format: "pem" }).toString();
  const edPriv = ed.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const rsaPub = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
  const reqOf = (pem: unknown, enrollment: unknown = { kind: "device_proof", authorizing_device_id: "a", challenge: "chal-x", signature: "AAAA" }): unknown => ({
    tenant_id: "t", person_id: "p", device: { device_id: "d1", public_key_pem: pem }, enrollment
  });
  // (status, reason) slik ruten svarer: 400 for malformed_request/invalid_public_key, ellers 403 {ok:false, reason}.
  const cases: Array<[string, unknown, number, string]> = [
    ["RSA", rsaPub, 403, "unsupported_key_type"],
    ["tom streng", "", 400, "malformed_request"],
    ["søppel", "not a pem", 400, "invalid_public_key"],
    ["avkortet", edPub.slice(0, 40), 400, "invalid_public_key"],
    ["tall", 7, 400, "malformed_request"],
    ["null", null, 400, "malformed_request"],
    ["objekt", { a: 1 }, 400, "malformed_request"],
    ["liste", [edPub], 400, "malformed_request"],
    ["NUL i PEM", `${edPub}${String.fromCharCode(0)}`, 400, "invalid_public_key"],
    ["to nøkler i samme tekst", edPub + rsaPub, 400, "invalid_public_key"],
    ["privatnøkkel-PEM i stedet for offentlig nøkkel", edPriv, 400, "invalid_public_key"],
    ["gyldig nøkkel, ukjent challenge", edPub, 403, "authorizing_device_proof_invalid"]
  ];
  for (const [name, pem, status, reason] of cases) {
    it(`public_key_pem «${name}» gir ${status} ${reason}`, async () => {
      const r = await post(reqOf(pem));
      expect(r.status).toBe(status);
      const parsed = JSON.parse(r.body) as Record<string, unknown>;
      expect(parsed["reason"] ?? parsed["error"]).toBe(reason);
      expect(r.body).not.toMatch(/stack|at .*\.ts|node_modules|BEGIN (PUBLIC|PRIVATE) KEY/);
    });
  }
  it("1 MB PEM-streng avvises uten krasj (aldri 5xx)", async () => {
    const r = await post(reqOf("A".repeat(1_100_000)));
    expect([400, 403, 413]).toContain(r.status);
  });
  it("en signatur på 2 MB gir ingen krasj (aldri 5xx)", async () => {
    const r = await post(reqOf(edPub, { kind: "device_proof", authorizing_device_id: "a", challenge: "chal-x", signature: "A".repeat(2_100_000) }));
    expect([400, 403, 413]).toContain(r.status);
  });
});

describe("R4: /devices/challenge: grenser (leses fra kodens egne konstanter)", () => {
  const post = (body: unknown): Promise<Raw> => {
    const payload = JSON.stringify(body);
    return rawRequest(`POST /devices/challenge HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`);
  };
  const pendingMap = (): Map<string, { device_id: string; purpose: string; expires: number }> =>
    (devices as unknown as { challenges: Map<string, { device_id: string; purpose: string; expires: number }> }).challenges;

  it("per enhet: den nye utstedelsen over grensen fortrenger den eldste (aldri avvist), og den eldste kan ikke lenger brukes", async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_OUTSTANDING_CHALLENGES_PER_DEVICE + 1; i += 1) {
      const r = await post({ device_id: "dev-evict", purpose: "session" });
      expect(r.status).toBe(200);
      ids.push(String((JSON.parse(r.body) as { challenge: string }).challenge));
    }
    const pending = pendingMap();
    expect(pending.has(ids[0] as string)).toBe(false);
    expect(pending.has(ids[ids.length - 1] as string)).toBe(true);
    expect([...pending.values()].filter((v) => v.device_id === "dev-evict")).toHaveLength(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE);
  });

  it("globalt tak: grensen gir 429 med fast kropp, en enhet som allerede har utestående kan likevel få en ny, og tilstanden gjenopprettes ved utløp", async () => {
    const pending = pendingMap();
    for (let i = 0; pending.size < MAX_OUTSTANDING_CHALLENGES; i += 1) devices.issueChallenge(`flood-${Math.floor(i / MAX_OUTSTANDING_CHALLENGES_PER_DEVICE)}`, "session");
    expect(pending.size).toBe(MAX_OUTSTANDING_CHALLENGES);
    const denied = await post({ device_id: "dev-new-victim", purpose: "session" });
    expect(denied.status).toBe(429);
    expect(JSON.parse(denied.body)).toEqual({ error: "rate_limited", request_id: expect.any(String) });
    expect(denied.body).not.toMatch(/dev-new-victim|flood/);
    const again = await post({ device_id: "flood-0", purpose: "session" });
    expect(again.status).toBe(200);
    expect(pending.size).toBe(MAX_OUTSTANDING_CHALLENGES);
    for (const v of pending.values()) v.expires = Date.now() - 1;
    const ok = await post({ device_id: "dev-new-victim", purpose: "session" });
    expect(ok.status).toBe(200);
    expect(pending.size).toBe(1);
  });

  it("kroppen valideres: manglende/ukjent formål, ekstra felt og ugyldig enhets-id gir 400", async () => {
    for (const body of [
      { device_id: "dev-x" }, { device_id: "dev-x", purpose: "enrol" }, { device_id: "dev-x", purpose: "session", extra: 1 },
      { device_id: "a b", purpose: "session" }, { device_id: "", purpose: "session" }, { device_id: `d${"x".repeat(128)}`, purpose: "session" }, [], null, "text"
    ]) {
      const r = await post(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(JSON.parse(r.body)).toEqual({ error: "malformed_request", request_id: expect.any(String) });
    }
  });
});
