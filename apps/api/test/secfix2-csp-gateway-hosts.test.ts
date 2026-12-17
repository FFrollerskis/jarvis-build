import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deviceProofBrowserSource } from "@jarvis/contracts";
import { createApiServer, renderStaticPage, staticPageHeaders, type ApiDeps } from "../src/server.ts";
import { hostnameFromHostHeader, normalizeGatewayHostname, parseVoiceGatewayHosts, voiceGatewayConnectSources } from "../src/voice-gateway-hosts.ts";

/** Et gyldig DNS-navn med nøyaktig `total` tegn (etiketter på høyst 63 tegn, adskilt av punktum). */
function dnsNameOfLength(total: number): string {
  const labels: string[] = [];
  let remaining = total;
  while (remaining > 0) {
    const take = Math.min(63, remaining);
    labels.push("a".repeat(take));
    remaining -= take + 1;
  }
  return labels.join(".");
}

/**
 * WP-SECFIX2 (F4-4 d): CSP `connect-src` for de statiske sidene låses til sidens EGEN vert på port 3020 (fra `Host`-headeren, strengt validert) pluss eksakte, konfigurerte verter
 * (`JARVIS_VOICE_GATEWAY_HOSTS`). Aldri jokertegn, aldri en vert som ikke består valideringen. En side som bærer enhetsnøkkelen og talebeviset kan dermed ikke sende dem til en vilkårlig lagret adresse.
 */
describe("hostnameFromHostHeader: kun et strengt gyldig vertsnavn slipper inn", () => {
  it.each([
    ["192.0.2.11:3010", "192.0.2.11"],
    ["localhost:3010", "localhost"],
    ["LOCALHOST", "localhost"],
    ["pc.sf2.example", "pc.sf2.example"],
    ["pc.sf2.example:443", "pc.sf2.example"]
  ])("%s -> %s", (header, expected) => {
    expect(hostnameFromHostHeader(header)).toBe(expected);
  });

  // WP-SECFIX2 (fiksrunde 1, F4): en IPv6-literal i hakeparenteser er IKKE en gyldig vertskilde i `connect-src` (nettleseren ignorerer hele kilden), så den støttes ikke: en side åpnet på en slik adresse får ingen egen gateway-kilde, og
  // `JARVIS_VOICE_GATEWAY_HOSTS` avviser den med en tydelig årsak (egne tester under). Bruk vertsnavn.
  it.each([
    "[::1]:3010",
    "[::1]",
    "[2001:db8::1]",
    "[2001:db8::1]:443",
    "[::1;x]:3010",
    "[::1];connect-src *",
    "[;]",
    "[::1]x",
    " [::1]"
  ])("en IPv6-literal avvises: %j", (header) => {
    expect(hostnameFromHostHeader(header)).toBeNull();
  });

  it("en Host-header lengre enn 300 tegn avvises før noe annet vurderes, også når vertsnavnet etter trimming ville vært gyldig", () => {
    expect(hostnameFromHostHeader(`valid.example${" ".repeat(300)}`)).toBeNull();
    expect(hostnameFromHostHeader(`valid.example${" ".repeat(10)}`)).toBe("valid.example");
  });

  // Porten i headeren brukes ikke (kun vertsnavnet), men en port som ikke er 1-5 sifre er ikke en gyldig Host-header.
  it("porten i Host-headeren har ett til fem sifre; ellers avvises hele headeren", () => {
    expect(hostnameFromHostHeader("pc.example:1")).toBe("pc.example");
    expect(hostnameFromHostHeader("pc.example:12345")).toBe("pc.example");
    expect(hostnameFromHostHeader("pc.example:123456")).toBeNull();
    expect(hostnameFromHostHeader("pc.example:")).toBeNull();
  });

  it("vertsnavnets øvre grense er 253 tegn: 253 godtas, 254 avvises (også i Host-headeren)", () => {
    const name253 = dnsNameOfLength(253);
    const name254 = dnsNameOfLength(254);
    expect(name253).toHaveLength(253);
    expect(name254).toHaveLength(254);
    expect(hostnameFromHostHeader(name253)).toBe(name253);
    expect(hostnameFromHostHeader(name254)).toBeNull();
  });

  it.each([
    undefined,
    "",
    "*",
    "*.example.com",
    "a b",
    "evil.example;script-src *",
    "evil.example\r\nx: y",
    "evil.example:abc",
    "evil.example:99999999",
    "user@evil.example",
    "evil.example/path",
    "-bad.example",
    "bad-.example",
    "a..b",
    "[::1",
    "[zz]",
    `${"a".repeat(64)}.example`,
    "x".repeat(400)
  ])("avvises: %j", (header) => {
    expect(hostnameFromHostHeader(header as string | undefined)).toBeNull();
  });
});

describe("parseVoiceGatewayHosts: eksakte verter, aldri jokertegn", () => {
  it("tom/manglende = ingen ekstra verter", () => {
    expect(parseVoiceGatewayHosts(undefined)).toEqual({ ok: true, hosts: [] });
    expect(parseVoiceGatewayHosts("")).toEqual({ ok: true, hosts: [] });
    expect(parseVoiceGatewayHosts("   ")).toEqual({ ok: true, hosts: [] });
  });

  it("normaliserer til vert:port (standardport 3020), små bokstaver og uten duplikater", () => {
    expect(parseVoiceGatewayHosts("Voice.SF2.Example, pc.example:4020 ,voice.sf2.example:3020,192.0.2.11,192.0.2.11:3021")).toEqual({
      ok: true,
      hosts: ["voice.sf2.example:3020", "pc.example:4020", "192.0.2.11:3020", "192.0.2.11:3021"]
    });
  });

  // WP-SECFIX2 (fiksrunde 1, F4): hele verdien er ugyldig så snart ÉN oppføring er en IPv6-literal, og årsaken er maskinlesbar (aldri verdien selv).
  it.each([
    "[::1]",
    "[::1]:3021",
    "[2001:db8::1]",
    "[2001:db8::1]:4020",
    "[::1;x]",
    "[::1;connect-src *]",
    "voice.example,[::1]",
    "[::1],voice.example",
    " [::1] "
  ])("en IPv6-literal i %j gir ok=false med årsaken ipv6_literal_not_supported", (raw) => {
    expect(parseVoiceGatewayHosts(raw)).toEqual({ ok: false, code: "voice_gateway_hosts_invalid", reason: "ipv6_literal_not_supported" });
  });

  it.each([
    "*",
    "*.example.com",
    "ws://voice.example",
    "https://voice.example",
    "voice.example/path",
    "user@voice.example",
    "voice.example:0",
    "voice.example:65536",
    "voice.example:abc",
    "voice.example,",
    ",voice.example",
    "a,,b",
    "voice example",
    "voice.example;connect-src *",
    "[::1",
    "-voice.example"
  ])("ugyldig verdi %j gir ok=false (oppstarten stopper)", (raw) => {
    expect(parseVoiceGatewayHosts(raw)).toEqual({ ok: false, code: "voice_gateway_hosts_invalid" });
  });

  it("vertsnavnets øvre grense (253 tegn) gjelder også for JARVIS_VOICE_GATEWAY_HOSTS", () => {
    const name253 = dnsNameOfLength(253);
    expect(normalizeGatewayHostname(name253)).toBe(name253);
    expect(normalizeGatewayHostname(dnsNameOfLength(254))).toBeNull();
    expect(parseVoiceGatewayHosts(name253)).toEqual({ ok: true, hosts: [`${name253}:3020`] });
    expect(parseVoiceGatewayHosts(dnsNameOfLength(254))).toEqual({ ok: false, code: "voice_gateway_hosts_invalid" });
  });

  it("normalizeGatewayHostname godtar kun DNS-navn og IPv4 (en IPv6-literal er ikke en gyldig CSP-kilde)", () => {
    expect(normalizeGatewayHostname(" Nas.Example ")).toBe("nas.example");
    expect(normalizeGatewayHostname("192.0.2.11")).toBe("192.0.2.11");
    expect(normalizeGatewayHostname("*")).toBeNull();
    expect(normalizeGatewayHostname("a:b")).toBeNull();
    expect(normalizeGatewayHostname("[::1]")).toBeNull();
    expect(normalizeGatewayHostname("[2001:db8::1]")).toBeNull();
    expect(normalizeGatewayHostname("[::1;x]")).toBeNull();
    expect(normalizeGatewayHostname("a;b.example")).toBeNull();
    expect(normalizeGatewayHostname("a_b.example")).toBeNull();
  });
});

describe("voiceGatewayConnectSources", () => {
  it("sidens egen vert på 3020 (ws og wss), uten port fra Host-headeren", () => {
    expect(voiceGatewayConnectSources("192.0.2.11:3010")).toEqual(["ws://192.0.2.11:3020", "wss://192.0.2.11:3020"]);
  });

  it("konfigurerte verter kommer i tillegg, uten duplikater, og en ugyldig Host-header åpner ingenting", () => {
    expect(voiceGatewayConnectSources("192.0.2.11:3010", ["voice.example:3020", "192.0.2.11:3020"])).toEqual([
      "ws://192.0.2.11:3020", "wss://192.0.2.11:3020", "ws://voice.example:3020", "wss://voice.example:3020"
    ]);
    expect(voiceGatewayConnectSources("evil;x", [])).toEqual([]);
    expect(voiceGatewayConnectSources(undefined, ["voice.example"])).toEqual(["ws://voice.example:3020", "wss://voice.example:3020"]);
  });

  it("hopper over en ugyldig konfigurert oppføring i stedet for å slippe den inn", () => {
    expect(voiceGatewayConnectSources(undefined, ["*", "ws://x", "ok.example"])).toEqual(["ws://ok.example:3020", "wss://ok.example:3020"]);
  });

  it("en IPv6-literal gir aldri en kilde: verken fra Host-headeren eller fra konfigurasjonen", () => {
    expect(voiceGatewayConnectSources("[::1]:3010", [])).toEqual([]);
    expect(voiceGatewayConnectSources("[2001:db8::1]", ["[::1]:3020", "[2001:db8::1]"])).toEqual([]);
    expect(voiceGatewayConnectSources("192.0.2.11:3010", ["[::1]:3020"])).toEqual(["ws://192.0.2.11:3020", "wss://192.0.2.11:3020"]);
  });
});

describe("staticPageHeaders: connect-src bærer kun eksakte kilder", () => {
  it("uten gateway-kilder: kun 'self'", () => {
    expect(staticPageHeaders("N")["content-security-policy"]).toContain("connect-src 'self'; frame-src 'self'");
  });

  it("aldri et jokertegn i hele policyen, uansett hvilke (gyldige) kilder som gis", () => {
    const csp = staticPageHeaders("N", voiceGatewayConnectSources("192.0.2.11:3010", ["voice.example:4020"]))["content-security-policy"] as string;
    expect(csp).toContain("connect-src 'self' ws://192.0.2.11:3020 wss://192.0.2.11:3020 ws://voice.example:4020 wss://voice.example:4020;");
    expect(csp).not.toMatch(/\*/);
  });

  it("script-src og style-src bærer KUN nonce: verken unsafe-inline eller unsafe-eval, og ingen andre kilder", () => {
    const csp = staticPageHeaders("N0nce", voiceGatewayConnectSources("192.0.2.11:3010", ["voice.example:4020"]))["content-security-policy"] as string;
    const directives = csp.split("; ");
    expect(directives).toContain("script-src 'nonce-N0nce'");
    expect(directives).toContain("style-src 'nonce-N0nce'");
    expect(directives).toContain("default-src 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
  });

  it("serverens kilde har ingen jokertegn-literal for gatewayen lenger", () => {
    const source = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(source).not.toContain("ws://*:3020");
    expect(source).not.toContain("wss://*:3020");
  });
});

describe("ekte server: CSP følger Host-headeren og eierens konfigurerte verter", () => {
  let server: Server;
  let port = 0;

  function get(path: string, host: string): Promise<{ status: number; csp: string; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { host } }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, csp: String(res.headers["content-security-policy"] ?? ""), body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  beforeAll(async () => {
    server = createApiServer({ owner: { tenant_id: "tenant-csp", person_id: "person-csp" }, voiceGatewayHosts: ["voice.other.example:3020"] } as unknown as ApiDeps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  });

  it.each(["/voice", "/dashboard", "/chat", "/control", "/"])("%s: sidens egen vert + den konfigurerte verten, og ingenting annet", async (path) => {
    const res = await get(path, "192.0.2.11:3010");
    expect(res.status).toBe(200);
    expect(res.csp).toContain("connect-src 'self' ws://192.0.2.11:3020 wss://192.0.2.11:3020 ws://voice.other.example:3020 wss://voice.other.example:3020;");
    expect(res.csp).not.toMatch(/\*/);
  });

  it("en ugyldig Host-header gir ingen gateway-kilde fra headeren (kun konfigurerte verter)", async () => {
    const res = await get("/voice", "evil.example;connect-src");
    expect(res.csp).toContain("connect-src 'self' ws://voice.other.example:3020 wss://voice.other.example:3020;");
    expect(res.csp).not.toContain("evil");
  });

  it("en side åpnet på en IPv6-literal får ingen egen gateway-kilde (kun konfigurerte verter), og policyen har aldri hakeparenteser", async () => {
    for (const host of ["[::1]:3010", "[2001:db8::1]"]) {
      const res = await get("/voice", host);
      expect(res.status, host).toBe(200);
      expect(res.csp, host).toContain("connect-src 'self' ws://voice.other.example:3020 wss://voice.other.example:3020;");
      expect(res.csp, host).not.toMatch(/[[\]]/);
    }
  });

  it("de delte skriptene er satt inn med nonce, i riktig rekkefølge, og stedfortrederen er borte (voice, dashboard, chat, control)", async () => {
    for (const path of ["/voice", "/dashboard", "/chat", "/control"]) {
      const res = await get(path, "192.0.2.11:3010");
      const nonce = /script-src 'nonce-([^']+)'/.exec(res.csp)?.[1] as string;
      expect(res.body, path).not.toContain("<!--JARVIS_DEVICE_KEY_SCRIPT-->");
      expect(res.body, path).not.toMatch(/<script>/);
      const scripts = [...res.body.matchAll(/<script nonce="([^"]+)">/g)];
      expect(scripts.length, path).toBeGreaterThanOrEqual(3);
      for (const s of scripts) expect(s[1]).toBe(nonce);
      const proofAt = res.body.indexOf("const JarvisDeviceProof = ");
      const keyAt = res.body.indexOf("const JarvisDeviceKey = ");
      expect(proofAt, path).toBeGreaterThan(-1);
      expect(keyAt, path).toBeGreaterThan(proofAt);
      expect(res.body.indexOf("JarvisDeviceKey.loadOrCreate()"), path).toBeGreaterThan(keyAt);
    }
  });

  it("skallet (command.html) har ikke nøkkelskriptene: det leser aldri nøkkelen", async () => {
    const res = await get("/", "192.0.2.11:3010");
    expect(res.body).not.toContain("JarvisDeviceKey");
    expect(res.body).not.toContain("JarvisDeviceProof");
  });
});

describe("ekte main.ts: en ugyldig JARVIS_VOICE_GATEWAY_HOSTS stopper oppstarten (fail closed), uten å lekke verdien", () => {
  const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const boot = (hosts: string) =>
    spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "/tmp",
        JARVIS_ENV: "dev",
        JARVIS_DB_HOST: "127.0.0.1",
        JARVIS_DB_USER: "jarvis_sf2_rt",
        JARVIS_DB_PASSWORD: `pw-${randomBytes(6).toString("hex")}`,
        JARVIS_TENANT_ID: "tenant-sf2-csp",
        JARVIS_OWNER_PERSON_ID: "person-sf2-csp",
        JARVIS_OWNER_NAME: "Csp",
        JARVIS_VOICE_GATEWAY_HOSTS: hosts
      },
      encoding: "utf8",
      timeout: 120_000
    });

  it.each(["*", "*.sf2-secret.example", "ws://sf2-secret.example", "sf2-secret.example:99999", "sf2-secret.example,,other.example"])(
    "%s: exit 1 med kun koden i loggen",
    (hosts) => {
      const res = boot(hosts);
      expect(res.status).toBe(1);
      const line = res.stderr.trim().split("\n").filter((l) => l.startsWith("{")).at(-1) as string;
      expect(JSON.parse(line)).toEqual({ msg: "voice_gateway_hosts_invalid_refusing_to_start", code: "voice_gateway_hosts_invalid" });
      expect(res.stderr).not.toContain("sf2-secret");
      expect(res.stdout).not.toContain("jarvis-api listening");
    },
    180_000
  );

  it.each(["[::1]", "[2001:db8::1]:4020", "voice.example,[::1]:3020"])(
    "en IPv6-literal i verdien (%s): exit 1 med koden OG årsaken ipv6_literal_not_supported i loggen, aldri verdien",
    (hosts) => {
      const res = boot(hosts);
      expect(res.status).toBe(1);
      const line = res.stderr.trim().split("\n").filter((l) => l.startsWith("{")).at(-1) as string;
      expect(JSON.parse(line)).toEqual({ msg: "voice_gateway_hosts_invalid_refusing_to_start", code: "voice_gateway_hosts_invalid", reason: "ipv6_literal_not_supported" });
      expect(res.stderr).not.toContain("::1");
      expect(res.stderr).not.toContain("2001");
      expect(res.stdout).not.toContain("jarvis-api listening");
    },
    180_000
  );
});

describe("renderStaticPage: stedfortrederen for de delte skriptene", () => {
  const keyScript = readFileSync(new URL("../../web/device-key.js", import.meta.url), "utf8");

  it("settes inn med nonce, og begge skriptene står ordrett (uendret) i siden", () => {
    const out = renderStaticPage("<body><!--JARVIS_DEVICE_KEY_SCRIPT--><script>x()</script></body>", "NONCE");
    expect(out).not.toContain("<!--JARVIS_DEVICE_KEY_SCRIPT-->");
    expect(out).toContain('<script nonce="NONCE">\nconst JarvisDeviceProof = ');
    expect(out).toContain(`<script nonce="NONCE">\n${keyScript}\n</script>`);
    expect(out).toContain('<script nonce="NONCE">x()</script>');
    expect(out).not.toMatch(/<script>/);
    expect(out.indexOf("const JarvisDeviceProof = ")).toBeLessThan(out.indexOf("const JarvisDeviceKey = "));
    expect(out.indexOf("const JarvisDeviceKey = ")).toBeLessThan(out.indexOf("x()"));
  });

  it("den delte meldingsbyggeren i siden er KONTRAKTENS kilde (samme bytes som tjeneren bruker), ikke en kopi", () => {
    const out = renderStaticPage("<!--JARVIS_DEVICE_KEY_SCRIPT-->", "N");
    expect(out).toContain(deviceProofBrowserSource());
  });

  it("en side uten stedfortrederen får ingen skript", () => {
    const out = renderStaticPage("<body><script>x()</script></body>", "N");
    expect(out).toBe('<body><script nonce="N">x()</script></body>');
  });

  it("skriptene kan ikke bryte ut av script-elementet (ingen avsluttende script-tagg og ingen HTML-kommentar)", () => {
    expect(keyScript).not.toMatch(/<\/script|<!--/i);
    expect(deviceProofBrowserSource()).not.toMatch(/<\/script|<!--/i);
  });
});
