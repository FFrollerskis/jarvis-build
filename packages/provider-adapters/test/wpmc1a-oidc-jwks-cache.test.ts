import { beforeAll, describe, expect, it } from "vitest";
import { IdpError } from "../src/oidc/errors.ts";
import { JwksCache } from "../src/oidc/jwks.ts";
import type { DiscoveryDocument } from "../src/oidc/discovery.ts";
import { generateTestKey, type TestKey } from "./support/jose-test.ts";

/**
 * WP-MC1a K2: JWKS-cache-reglene isolert (injisert klokke og fetch): FERSK, STALE (kun ved avbrudd), REFRESH-RATE (maks én henting per intervall, også for ukjent kid), single-flight og at et nytt sett erstatter
 * det gamle i sin helhet. Hver regel har en negativ test som feiler hvis regelen fjernes (mutantene).
 */
const DISCOVERY: DiscoveryDocument = {
  issuer: "https://idp.example.test",
  authorizationEndpoint: new URL("https://idp.example.test/authorize"),
  tokenEndpoint: new URL("https://idp.example.test/token"),
  jwksUri: new URL("https://idp.example.test/jwks"),
  issParameterSupported: false
};

let keyA: TestKey;
let keyB: TestKey;
let ecKey: TestKey;
beforeAll(() => {
  keyA = generateTestKey("RS256", "key-a");
  keyB = generateTestKey("RS256", "key-b");
  ecKey = generateTestKey("ES256", "key-ec");
});

type Behavior = { status?: number; json?: unknown; throws?: boolean; delayMs?: number };
function rig(initial: Behavior, over: Partial<{ maxAgeMs: number; maxStaleMs: number; minRefreshIntervalMs: number }> = {}) {
  let clock = 1_000_000;
  const state = { behavior: initial, fetches: 0 };
  const fetchImpl = (async () => {
    state.fetches += 1;
    const b = state.behavior;
    if (b.delayMs) await new Promise((resolve) => setTimeout(resolve, b.delayMs));
    if (b.throws) throw new TypeError("network down");
    return new Response(JSON.stringify(b.json ?? {}), { status: b.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const cache = new JwksCache({
    discovery: async () => DISCOVERY, limits: { timeoutMs: 2000, maxBytes: 64 * 1024 }, fetchImpl, now: () => clock,
    maxAgeMs: over.maxAgeMs ?? 60_000, maxStaleMs: over.maxStaleMs ?? 600_000, minRefreshIntervalMs: over.minRefreshIntervalMs ?? 30_000
  });
  return { cache, state, advance: (ms: number) => { clock += ms; } };
}
const jwks = (...keys: TestKey[]) => ({ keys: keys.map((k) => k.publicJwk) });
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "NO_ERROR"; } catch (e) { return e instanceof IdpError ? e.code : `OTHER:${String(e)}`; }
}

describe("JwksCache: fersk, utløpt, stale", () => {
  it("første oppslag henter; fersk cache gjør ingen nye hentinger", async () => {
    const r = rig({ json: jwks(keyA) });
    expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a");
    r.advance(59_000);
    await r.cache.getKey("key-a", "RS256");
    expect(r.state.fetches).toBe(1);
  });

  it("utløpt cache henter på nytt (når intervallet tillater det)", async () => {
    const r = rig({ json: jwks(keyA) });
    await r.cache.getKey("key-a", "RS256");
    r.advance(61_000);
    await r.cache.getKey("key-a", "RS256");
    expect(r.state.fetches).toBe(2);
  });

  it("avbrudd (nettverk, 5xx, tidsavbrudd) etter at cachen er utløpt: siste gode sett brukes til stale-grensen, deretter idp_unavailable", async () => {
    for (const outage of [{ throws: true }, { status: 503, json: {} }] as Behavior[]) {
      const r = rig({ json: jwks(keyA) });
      await r.cache.getKey("key-a", "RS256");
      r.state.behavior = outage;
      r.advance(61_000);
      expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a"); // stale, innenfor 600 s
      r.advance(100_000);
      expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a"); // fortsatt innenfor stale (161 s etter henting)
      r.advance(600_000);
      expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_unavailable");
    }
  });

  it("et ugyldig nøkkelsett (validering, ikke nettverk) gir feil og ALDRI stale-bruk av det gamle - heller ikke i neste kall innenfor intervallet", async () => {
    const r = rig({ json: jwks(keyA) });
    await r.cache.getKey("key-a", "RS256");
    r.state.behavior = { json: { keys: [{ kty: "oct", kid: "x", k: "AA" }] } };
    r.advance(61_000);
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_response_invalid");
    r.advance(1_000); // innenfor 30 s-intervallet: ingen ny henting, men heller ingen stille bruk av det gamle settet
    const before = r.state.fetches;
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_response_invalid");
    expect(r.state.fetches).toBe(before);
  });

  it("første henting som feiler gir feil; neste forsøk innenfor intervallet hamrer ikke IdP-en", async () => {
    const r = rig({ throws: true });
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_unavailable");
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_unavailable");
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_unavailable");
    expect(r.state.fetches).toBe(1);
    r.advance(31_000);
    r.state.behavior = { json: jwks(keyA) };
    expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a");
    expect(r.state.fetches).toBe(2);
  });
});

describe("JwksCache: ukjent kid og refresh-rate", () => {
  it("ukjent kid utløser én henting; funnet etter rotasjon", async () => {
    const r = rig({ json: jwks(keyA) });
    await r.cache.getKey("key-a", "RS256");
    r.state.behavior = { json: jwks(keyA, keyB) };
    r.advance(31_000);
    expect((await r.cache.getKey("key-b", "RS256")).kid).toBe("key-b");
    expect(r.state.fetches).toBe(2);
  });

  it("ukjent kid innenfor intervallet gir key_unknown UTEN henting (maks én henting per intervall, uansett antall tokens)", async () => {
    const r = rig({ json: jwks(keyA) });
    await r.cache.getKey("key-a", "RS256");
    r.state.behavior = { json: jwks(keyA, keyB) };
    for (let i = 0; i < 20; i += 1) expect(await codeOf(r.cache.getKey(`rnd-${i}`, "RS256"))).toBe("id_token_key_unknown");
    expect(await codeOf(r.cache.getKey("key-b", "RS256"))).toBe("id_token_key_unknown");
    expect(r.state.fetches).toBe(1);
    r.advance(30_000); // nøyaktig intervallet: tillatt
    expect((await r.cache.getKey("key-b", "RS256")).kid).toBe("key-b");
    expect(r.state.fetches).toBe(2);
  });

  it("selv en fortsatt ukjent kid etter henting bruker intervallet (neste ukjente kid venter)", async () => {
    const r = rig({ json: jwks(keyA) });
    await r.cache.getKey("key-a", "RS256");
    r.advance(31_000);
    expect(await codeOf(r.cache.getKey("nope", "RS256"))).toBe("id_token_key_unknown");
    expect(r.state.fetches).toBe(2);
    expect(await codeOf(r.cache.getKey("nope-2", "RS256"))).toBe("id_token_key_unknown");
    expect(r.state.fetches).toBe(2);
  });

  it("et nytt sett erstatter det gamle i sin helhet: en fjernet nøkkel slutter å gjelde ved neste henting", async () => {
    const r = rig({ json: jwks(keyA, keyB) });
    expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a");
    r.state.behavior = { json: jwks(keyB) };
    r.advance(61_000);
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("id_token_key_unknown");
    expect((await r.cache.getKey("key-b", "RS256")).kid).toBe("key-b");
  });

  it("kid funnet, men med en annen algoritme enn headerens, er ukjent (RS256-nøkkel kan ikke brukes til ES256 og omvendt)", async () => {
    const r = rig({ json: jwks(keyA, ecKey) });
    expect((await r.cache.getKey("key-ec", "ES256")).alg).toBe("ES256");
    expect(await codeOf(r.cache.getKey("key-ec", "RS256"))).toBe("id_token_key_unknown");
    expect(await codeOf(r.cache.getKey("key-a", "ES256"))).toBe("id_token_key_unknown");
  });
});

describe("JwksCache: grenser som kan skygge for hverandre (egne tester per sti)", () => {
  it("stale-grensen gjelder også når en NY henting ikke er tillatt ennå (nylig forsøk): utover stale-grensen feiler alt lukket med forrige feil, aldri det gamle settet", async () => {
    // maxAge 10 s, maxStale 100 s, minRefresh 50 s: forsøket ved 60 s feiler (innenfor stale) og stenger henting til 110 s; ved 105 s er settet eldre enn stale-grensen
    const r = rig({ json: jwks(keyA) }, { maxAgeMs: 10_000, maxStaleMs: 100_000, minRefreshIntervalMs: 50_000 });
    await r.cache.getKey("key-a", "RS256");
    r.state.behavior = { throws: true };
    r.advance(60_000);
    expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a"); // stale, innenfor 100 s
    expect(r.state.fetches).toBe(2);
    r.advance(30_000); // 90 s: fortsatt innenfor stale, ingen ny henting tillatt
    expect((await r.cache.getKey("key-a", "RS256")).kid).toBe("key-a");
    expect(r.state.fetches).toBe(2);
    r.advance(15_000); // 105 s: utenfor stale, og ny henting er ikke tillatt (45 s siden forrige forsøk)
    expect(await codeOf(r.cache.getKey("key-a", "RS256"))).toBe("idp_unavailable");
    expect(r.state.fetches).toBe(2);
  });

  it("single-flight gjelder også med VARM cache: samtidige oppslag av samme nye kid (rotasjon) gir nøyaktig én ekstra henting", async () => {
    const r = rig({ json: jwks(keyA) });
    await r.cache.getKey("key-a", "RS256");
    expect(r.state.fetches).toBe(1);
    r.state.behavior = { json: jwks(keyA, keyB), delayMs: 40 };
    r.advance(31_000); // intervallet har gått, men cachen er fortsatt fersk (60 s)
    const keys = await Promise.all([r.cache.getKey("key-b", "RS256"), r.cache.getKey("key-b", "RS256"), r.cache.getKey("key-b", "RS256")]);
    expect(keys.map((k) => k.kid)).toEqual(["key-b", "key-b", "key-b"]);
    expect(r.state.fetches).toBe(2);
  });
});

describe("JwksCache: single-flight", () => {
  it("samtidige oppslag (også for ulike kid) slår sammen til én henting", async () => {
    const r = rig({ json: jwks(keyA, keyB), delayMs: 100 });
    const results = await Promise.all([r.cache.getKey("key-a", "RS256"), r.cache.getKey("key-b", "RS256"), r.cache.getKey("key-a", "RS256"), codeOf(r.cache.getKey("nope", "RS256"))]);
    expect(results[0]).toMatchObject({ kid: "key-a" });
    expect(results[1]).toMatchObject({ kid: "key-b" });
    expect(results[3]).toBe("id_token_key_unknown");
    expect(r.state.fetches).toBe(1);
  });

  it("en feilet henting deles av alle ventende oppslag (alle feiler lukket, ingen ekstra henting)", async () => {
    const r = rig({ throws: true, delayMs: 50 });
    const codes = await Promise.all([codeOf(r.cache.getKey("key-a", "RS256")), codeOf(r.cache.getKey("key-b", "RS256")), codeOf(r.cache.getKey("key-c", "RS256"))]);
    expect(codes).toEqual(["idp_unavailable", "idp_unavailable", "idp_unavailable"]);
    expect(r.state.fetches).toBe(1);
  });
});
