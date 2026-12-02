import { describe, expect, it } from "vitest";
import { IdpError } from "../src/oidc/errors.ts";
import { DiscoveryClient } from "../src/oidc/discovery.ts";
import { hostKey, normalizeHostEntry, parseEndpointUrl, type EndpointPolicy } from "../src/oidc/http.ts";

/**
 * WP-MC1a K2: endepunktpolicyen (SSRF-grensen: kun https mot allowlistede verter, http mot loopback KUN med testbryteren) og discovery-cachen (fersk, stale kun ved NETTVERKSavbrudd - aldri for et dokument som feiler validering)
 * testet isolert, slik at hver regel har en negativ test som feiler hvis regelen fjernes (mutantene M42-M48 og M41).
 */
const ISSUER = "https://idp.example.test";
const policy = (over: Partial<EndpointPolicy> = {}): EndpointPolicy => ({ allowedHosts: new Set(["idp.example.test"]), allowInsecureLoopback: false, ...over });

describe("parseEndpointUrl: kun https mot allowlistede verter", () => {
  it("godtar https mot en allowlistet vert (vertsnavn uten hensyn til store/små bokstaver), og returnerer URL-en uendret", () => {
    expect(parseEndpointUrl("https://idp.example.test/token", policy())?.href).toBe("https://idp.example.test/token");
    expect(parseEndpointUrl("https://IDP.Example.TEST/Token?x=1", policy())?.href).toBe("https://idp.example.test/Token?x=1");
  });

  it("avviser en vert utenfor allowlisten: annen vert, underdomene-triks, annen port, og brukerinfo-triks", () => {
    for (const bad of ["https://other.example.test/token", "https://idp.example.test.evil.example/token", "https://evil.example/https://idp.example.test/token", "https://idp.example.test:8443/token", "https://idp.example.test@evil.example/token"]) {
      expect(parseEndpointUrl(bad, policy()), bad).toBeUndefined();
    }
    // en port må stå i allowlisten for å gjelde
    expect(parseEndpointUrl("https://idp.example.test:8443/token", policy({ allowedHosts: new Set(["idp.example.test:8443"]) }))?.port).toBe("8443");
  });

  it("http mot en vanlig vert avvises ALLTID - også når testbryteren allowInsecureLoopback er på (den åpner kun loopback)", () => {
    expect(parseEndpointUrl("http://idp.example.test/token", policy())).toBeUndefined();
    expect(parseEndpointUrl("http://idp.example.test/token", policy({ allowInsecureLoopback: true }))).toBeUndefined();
  });

  it("http mot loopback avvises uten testbryteren og godtas kun med den (og kun for allowlistet vert:port)", () => {
    for (const host of ["127.0.0.1:9000", "localhost:9000", "[::1]:9000"]) {
      const allowed = new Set([host]);
      const url = `http://${host}/token`;
      expect(parseEndpointUrl(url, policy({ allowedHosts: allowed })), `${host} uten bryter`).toBeUndefined();
      expect(parseEndpointUrl(url, policy({ allowedHosts: allowed, allowInsecureLoopback: true }))?.host, `${host} med bryter`).toBe(host);
      expect(parseEndpointUrl(url, policy({ allowedHosts: new Set(["idp.example.test"]), allowInsecureLoopback: true })), `${host} utenfor allowlisten`).toBeUndefined();
    }
  });

  it("avviser legitimasjon og fragment i URL-en, ugyldige og ikke-http(s)-skjemaer, for lange og ikke-streng-verdier", () => {
    const bad: unknown[] = [
      "https://user:pw@idp.example.test/token", "https://user@idp.example.test/token", "https://idp.example.test/token#frag", "javascript:alert(1)", "file:///etc/passwd", "ftp://idp.example.test/token",
      "//idp.example.test/token", "not a url", "", `https://idp.example.test/${"a".repeat(2100)}`, 42, null, undefined, {}
    ];
    for (const value of bad) expect(parseEndpointUrl(value, policy({ allowInsecureLoopback: true })), String(value).slice(0, 40)).toBeUndefined();
  });
});

describe("hostKey og normalizeHostEntry", () => {
  it("hostKey gir `host[:port]` med små bokstaver; normalizeHostEntry godtar kun rene vert-oppføringer", () => {
    expect(hostKey(new URL("https://IDP.example.test:8443/x"))).toBe("idp.example.test:8443");
    expect(normalizeHostEntry("IDP.example.test")).toBe("idp.example.test");
    expect(normalizeHostEntry("idp.example.test:8443")).toBe("idp.example.test:8443");
    expect(normalizeHostEntry("[::1]:9000")).toBe("[::1]:9000");
    for (const bad of ["", "https://idp.example.test", "idp.example.test/path", "idp.example.test path", "user@idp.example.test", "a_b.example.test", "idp.example.test?x=1", "*.example.test", "idp.example.test#x"]) {
      expect(normalizeHostEntry(bad), bad).toBeUndefined();
    }
  });
});

describe("DiscoveryClient: fersk, stale kun ved avbrudd, aldri stale for et dokument som feiler validering", () => {
  const document = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], id_token_signing_alg_values_supported: ["RS256"], ...over
  });

  type Behavior = { body?: unknown; status?: number; throws?: boolean; contentType?: string };
  function rig(initial: Behavior, over: Partial<{ maxAgeMs: number; maxStaleMs: number; minRefreshIntervalMs: number }> = {}) {
    let clock = 5_000_000;
    const state = { behavior: initial, fetches: 0 };
    const fetchImpl = (async () => {
      state.fetches += 1;
      const b = state.behavior;
      if (b.throws) throw new TypeError("network down");
      return new Response(JSON.stringify(b.body ?? document()), { status: b.status ?? 200, headers: { "content-type": b.contentType ?? "application/json" } });
    }) as typeof fetch;
    const client = new DiscoveryClient({
      issuer: ISSUER, policy: policy(), limits: { timeoutMs: 2000, maxBytes: 64 * 1024 }, fetchImpl, now: () => clock, allowedAlgs: ["RS256", "ES256"],
      // 0 = ingen demping: de eldre testene her utløser en ny henting ved hver utløpte get() (demping testes i egen blokk under, med eksplisitt intervall)
      maxAgeMs: over.maxAgeMs ?? 10_000, maxStaleMs: over.maxStaleMs ?? 100_000, minRefreshIntervalMs: over.minRefreshIntervalMs ?? 0
    });
    return { client, state, advance: (ms: number) => { clock += ms; } };
  }
  async function codeOf(promise: Promise<unknown>): Promise<string> {
    try { await promise; return "NO_ERROR"; } catch (err) { return err instanceof IdpError ? err.code : `OTHER:${String(err)}`; }
  }

  it("et gyldig dokument caches (ingen ny henting innenfor maxAge) og er endepunkt-URL-er, ikke strenger", async () => {
    const r = rig({});
    const first = await r.client.get();
    expect(first.tokenEndpoint.href).toBe(`${ISSUER}/token`);
    expect(first.authorizationEndpoint).toBeInstanceOf(URL);
    r.advance(9_000);
    await r.client.get();
    expect(r.state.fetches).toBe(1);
    r.advance(2_000);
    await r.client.get();
    expect(r.state.fetches).toBe(2);
  });

  it("nettverksavbrudd etter at cachen er utløpt: siste gode dokument brukes til stale-grensen (503 og nettverksfeil), deretter idp_unavailable", async () => {
    for (const outage of [{ throws: true }, { status: 503, body: {} }] as Behavior[]) {
      const r = rig({});
      await r.client.get();
      r.state.behavior = outage;
      r.advance(20_000);
      expect((await r.client.get()).issuer).toBe(ISSUER); // stale
      r.advance(70_000);
      expect((await r.client.get()).issuer).toBe(ISSUER); // 90 s: fortsatt innenfor 100 s
      r.advance(20_000);
      expect(await codeOf(r.client.get())).toBe("idp_unavailable"); // 110 s
    }
  });

  it("et dokument som FEILER VALIDERING etter at cachen er utløpt gir feil - aldri stille bruk av det gamle dokumentet (det er en feil, ikke et avbrudd)", async () => {
    const cases: Array<[string, Behavior, string]> = [
      ["annen issuer", { body: document({ issuer: "https://other.example.test" }) }, "discovery_issuer_mismatch"],
      ["uten PKCE S256", { body: document({ code_challenge_methods_supported: ["plain"] }) }, "pkce_s256_unsupported"],
      ["endepunkt utenfor allowlisten", { body: document({ token_endpoint: "https://evil.example/token" }) }, "endpoint_not_allowed"],
      ["ikke JSON", { contentType: "text/html", body: "<html>" }, "idp_response_invalid"],
      ["response_types uten code", { body: document({ response_types_supported: ["token"] }) }, "config_invalid"]
    ];
    for (const [name, behavior, code] of cases) {
      const r = rig({});
      await r.client.get();
      r.state.behavior = behavior;
      r.advance(20_000); // utløpt, men innenfor stale
      expect(await codeOf(r.client.get()), name).toBe(code);
    }
  });

  it("et gyldig, endret dokument erstatter det gamle når cachen er utløpt", async () => {
    const r = rig({});
    await r.client.get();
    r.state.behavior = { body: document({ token_endpoint: `${ISSUER}/token2` }) };
    r.advance(20_000);
    expect((await r.client.get()).tokenEndpoint.href).toBe(`${ISSUER}/token2`);
  });

  describe("A-LOW-3 / B-L2: høyst ÉN utgående henting per minRefreshIntervalMs (en død IdP hamres ikke av hvert innloggingsforsøk)", () => {
    const INTERVAL = 30_000;

    it("20 get() mot en død IdP gir NØYAKTIG én utgående forespørsel, alle feiler med samme lukkede kode, og etter intervallet gjøres nøyaktig én til", async () => {
      const r = rig({ throws: true }, { minRefreshIntervalMs: INTERVAL });
      for (let i = 0; i < 20; i += 1) expect(await codeOf(r.client.get()), `get ${i}`).toBe("idp_unavailable");
      expect(r.state.fetches).toBe(1);
      r.advance(INTERVAL - 1);
      for (let i = 0; i < 20; i += 1) expect(await codeOf(r.client.get()), `get ${i} like før intervallet`).toBe("idp_unavailable");
      expect(r.state.fetches).toBe(1);
      r.advance(1); // nøyaktig intervallet: nå er en ny henting tillatt
      for (let i = 0; i < 20; i += 1) expect(await codeOf(r.client.get()), `get ${i} etter intervallet`).toBe("idp_unavailable");
      expect(r.state.fetches).toBe(2);
    });

    it("samtidige get() slås sammen (single-flight): 20 parallelle gir én forespørsel, og en etterfølgende get() innenfor intervallet gir ingen ny", async () => {
      const r = rig({}, { minRefreshIntervalMs: INTERVAL });
      const docs = await Promise.all(Array.from({ length: 20 }, () => r.client.get()));
      expect(new Set(docs.map((d) => d.issuer)).size).toBe(1);
      expect(r.state.fetches).toBe(1);
      expect((await r.client.get()).issuer).toBe(ISSUER);
      expect(r.state.fetches).toBe(1);
      const dead = rig({ throws: true }, { minRefreshIntervalMs: INTERVAL });
      const settled = await Promise.all(Array.from({ length: 20 }, () => codeOf(dead.client.get())));
      expect(settled.every((c) => c === "idp_unavailable")).toBe(true);
      expect(dead.state.fetches).toBe(1);
    });

    it("en VALIDERINGSFEIL (ikke et avbrudd) dempes også, med SAMME lukkede kode og uten nytt kall, og gir aldri stille bruk av et gammelt dokument; etter intervallet hentes det på nytt", async () => {
      const r = rig({}, { minRefreshIntervalMs: INTERVAL, maxAgeMs: 10_000, maxStaleMs: 600_000 });
      await r.client.get(); // fetch 1: gyldig
      r.state.behavior = { body: document({ issuer: "https://other.example.test" }) };
      r.advance(INTERVAL); // cachen er utløpt og intervallet har gått
      expect(await codeOf(r.client.get())).toBe("discovery_issuer_mismatch"); // fetch 2
      for (let i = 0; i < 10; i += 1) expect(await codeOf(r.client.get()), `get ${i}`).toBe("discovery_issuer_mismatch");
      expect(r.state.fetches).toBe(2);
      r.state.behavior = {}; // IdP-en er rettet
      r.advance(INTERVAL);
      expect((await r.client.get()).issuer).toBe(ISSUER);
      expect(r.state.fetches).toBe(3);
      // den gamle valideringsfeilen er NULLSTILT av den vellykkede hentingen: når cachen (maxAge 10 s) er utløpt, men intervallet ikke, brukes det gode dokumentet (stale) uten nytt kall og uten den gamle feilen
      r.advance(11_000);
      expect((await r.client.get()).issuer).toBe(ISSUER);
      expect(r.state.fetches).toBe(3);
    });

    it("stale-if-error består: siste gode dokument brukes (innenfor maxStale) UTEN nytt kall innenfor intervallet, og feiler lukket med siste feil utover stale-grensen", async () => {
      const r = rig({}, { minRefreshIntervalMs: INTERVAL, maxAgeMs: 10_000, maxStaleMs: 100_000 });
      await r.client.get(); // t = 0
      r.state.behavior = { throws: true };
      r.advance(INTERVAL); // t = 30 s: cache utløpt, forsøk tillatt: feiler, stale brukes
      expect((await r.client.get()).issuer).toBe(ISSUER);
      expect(r.state.fetches).toBe(2);
      r.advance(10_000); // t = 40 s: innenfor intervallet fra forrige forsøk: ingen kall, stale brukes
      for (let i = 0; i < 5; i += 1) expect((await r.client.get()).issuer).toBe(ISSUER);
      expect(r.state.fetches).toBe(2);
      r.advance(70_000); // t = 110 s: forbi stale-grensen (100 s) OG intervallet: nytt forsøk feiler, ingenting er brukbart
      expect(await codeOf(r.client.get())).toBe("idp_unavailable");
      expect(r.state.fetches).toBe(3);
      r.advance(5_000); // innenfor intervallet og forbi stale-grensen: siste feil returneres uten nytt kall
      expect(await codeOf(r.client.get())).toBe("idp_unavailable");
      expect(r.state.fetches).toBe(3);
    });

    it("IdP-en kommer tilbake: første henting etter intervallet lykkes, feiltilstanden nullstilles og dokumentet caches som vanlig", async () => {
      const r = rig({ throws: true }, { minRefreshIntervalMs: INTERVAL });
      expect(await codeOf(r.client.get())).toBe("idp_unavailable");
      r.state.behavior = {};
      expect(await codeOf(r.client.get()), "innenfor intervallet: fortsatt demping").toBe("idp_unavailable");
      expect(r.state.fetches).toBe(1);
      r.advance(INTERVAL);
      expect((await r.client.get()).issuer).toBe(ISSUER);
      expect(r.state.fetches).toBe(2);
      await r.client.get();
      expect(r.state.fetches, "cachet (maxAge 10 s)").toBe(2);
    });

    it("en klokke som har gått BAKOVER demper ikke for alltid: et forrige forsøk «i fremtiden» er ikke «nylig»", async () => {
      const r = rig({ throws: true }, { minRefreshIntervalMs: INTERVAL });
      await codeOf(r.client.get());
      r.advance(-5_000);
      expect(await codeOf(r.client.get())).toBe("idp_unavailable");
      expect(r.state.fetches).toBe(2);
    });

    it("intervall 0 betyr ingen demping (hver utløpte get() henter): standarden i klienten er 30 s, ikke 0", async () => {
      const r = rig({ throws: true }, { minRefreshIntervalMs: 0 });
      for (let i = 0; i < 5; i += 1) await codeOf(r.client.get());
      expect(r.state.fetches).toBe(5);
    });
  });
});
