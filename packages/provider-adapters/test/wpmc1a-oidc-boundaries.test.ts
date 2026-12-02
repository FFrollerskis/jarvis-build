import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_AUTH_STRENGTH_POLICY } from "@jarvis/contracts";
import { safeEqual } from "../src/oidc/constant-time.ts";
import { IdpError } from "../src/oidc/errors.ts";
import { verifyIdToken, type IdTokenContext } from "../src/oidc/id-token.ts";
import { importVerificationKey, type VerificationKey } from "../src/oidc/jwk.ts";
import { startFakeIdp, type FakeIdp } from "./support/fake-idp.ts";
import { clientFor, failureOf, resetIdp, runLogin } from "./support/oidc-harness.ts";
import { generateTestKey, signJws, type TestKey } from "./support/jose-test.ts";

/**
 * WP-MC1a fiks-runde 1 (A-LOW-6): testhullene reviewer A fant ved mutasjon. Ti mutanter overlevde byggerens suite fordi reglene ikke var isolert: eksakte tidsgrenser (nbf, iat, levetid, alder, auth-alder), `auth_time` <= iat + skew,
 * en 4-delt token med GYLDIG base64 (byggerens case hadde ugyldig base64 og isolerte ikke regelen), Content-Type i isolasjon (gyldig JSON, feil innholdstype), form-koding av klienthemmelighet med spesialtegn og `safeEqual` på
 * lengde/prefiks. Her er reviewerens prober (A-T1, A-T3/A-E4, A-E1, A-E2, A-E3, A-E5) gjort permanente: hver testen feiler hvis den tilhørende regelen svekkes (mutantene ID12, ID14, ID17, ID19, ID29, ID32, JW02, HT05, CL19, CT01).
 */
const ISSUER = "https://idp.example.test";
const CLIENT = "jarvis-test-client";
const NONCE = "nonce-0123456789";
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;

let ec: TestKey;
beforeAll(() => {
  ec = generateTestKey("ES256", "ec-1");
});

const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ iss: ISSUER, sub: "user-1", aud: CLIENT, exp: NOW_S + 300, iat: NOW_S - 10, nonce: NONCE, ...over });

function ctx(over: Partial<IdTokenContext> = {}): IdTokenContext {
  const key = importVerificationKey(ec.publicJwk) as VerificationKey;
  return {
    issuer: ISSUER, clientId: CLIENT, nonce: NONCE, allowedAlgs: ["RS256", "ES256"], nowMs: NOW_MS, clockSkewSeconds: 30, maxLifetimeSeconds: 3600, maxIssuedAgeSeconds: 300,
    attemptCreatedAtMs: NOW_MS - 20_000, authStrength: DEFAULT_AUTH_STRENGTH_POLICY,
    keys: async (kid, alg) => {
      if (kid !== key.kid || alg !== key.alg) throw new IdpError("id_token_key_unknown");
      return key;
    },
    ...over
  };
}

/** `ACCEPT` eller den lukkede feilkoden (aldri tekst fra tokenet). */
async function outcome(token: unknown, c: IdTokenContext = ctx()): Promise<string> {
  try {
    await verifyIdToken(token as string, c);
    return "ACCEPT";
  } catch (err) {
    return err instanceof IdpError ? err.code : `THROW:${(err as Error).name}`;
  }
}

describe("A-T1 (ID12, ID14, ID17, ID19): ALLE tidsgrenser mot et uavhengig orakel (skew 0 og 30): grensen er riktig på begge sider", () => {
  for (const skew of [0, 30]) {
    it(`skew=${skew}: aksept/avvisning er identisk med orakelet for hver kombinasjon av iat, exp og nbf`, async () => {
      const maxLife = 3600;
      const maxAge = 300;
      const attemptS = NOW_S - 20;
      const iats = [NOW_S - maxAge - skew - 1, NOW_S - maxAge - skew, NOW_S - 10, NOW_S + skew, NOW_S + skew + 1, attemptS - skew - 1, attemptS - skew];
      const exps: Array<(iat: number) => number> = [
        () => NOW_S - skew - 1, () => NOW_S - skew, () => NOW_S - skew + 1, () => NOW_S - skew + 0.5, () => NOW_S, () => NOW_S + 1,
        (iat) => iat, (iat) => iat + 1, (iat) => iat + maxLife, (iat) => iat + maxLife + 1, () => NOW_S + 300
      ];
      const nbfs: Array<number | undefined> = [undefined, NOW_S + skew, NOW_S + skew + 1, NOW_S - 1];
      const mismatches: string[] = [];
      let combinations = 0;
      let accepted = 0;
      for (const iat of iats) {
        for (const e of exps) {
          for (const nbf of nbfs) {
            const exp = e(iat);
            const payload = claims({ iat, exp, ...(nbf !== undefined ? { nbf } : {}) });
            // orakelet er SKREVET UAVHENGIG av implementasjonen (aritmetikk mot «nå», ikke dens kontrollflyt)
            const expected = exp > NOW_S - skew && (nbf === undefined || nbf <= NOW_S + skew) && iat <= NOW_S + skew && exp > iat && exp - iat <= maxLife && NOW_S - iat <= maxAge + skew && iat >= attemptS - skew;
            const got = await outcome(signJws(ec, payload), ctx({ clockSkewSeconds: skew, maxLifetimeSeconds: maxLife, maxIssuedAgeSeconds: maxAge, attemptCreatedAtMs: attemptS * 1000 }));
            combinations += 1;
            if (got === "ACCEPT") accepted += 1;
            if ((got === "ACCEPT") !== expected) mismatches.push(`iat=${iat - NOW_S} exp=${exp - NOW_S} nbf=${nbf === undefined ? "-" : nbf - NOW_S} orakel=${expected} fikk=${got}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
      // rutenettet er ikke tomt i noen retning: det finnes både aksepterte og avviste kombinasjoner
      expect(combinations).toBe(iats.length * exps.length * nbfs.length);
      expect(accepted).toBeGreaterThan(0);
      expect(accepted).toBeLessThan(combinations);
    }, 60_000);
  }

  it("de fire grensene hver for seg, med kodene: nbf = nå+skew godtas, +1 gir not_yet_valid; iat = nå+skew godtas, +1 gir issued_in_future; exp-iat = maks godtas, +1 gir lifetime_too_long; nå-iat = maks+skew godtas, +1 gir too_old", async () => {
    const skew = 30;
    const c = ctx({ clockSkewSeconds: skew, maxLifetimeSeconds: 3600, maxIssuedAgeSeconds: 300, attemptCreatedAtMs: (NOW_S - 1000) * 1000 });
    expect(await outcome(signJws(ec, claims({ nbf: NOW_S + skew })), c)).toBe("ACCEPT"); // ID12: `<` ikke `<=`
    expect(await outcome(signJws(ec, claims({ nbf: NOW_S + skew + 1 })), c)).toBe("id_token_not_yet_valid");
    expect(await outcome(signJws(ec, claims({ iat: NOW_S + skew, exp: NOW_S + skew + 300 })), c)).toBe("ACCEPT"); // ID14: `>` ikke `>=`
    expect(await outcome(signJws(ec, claims({ iat: NOW_S + skew + 1, exp: NOW_S + skew + 300 })), c)).toBe("id_token_issued_in_future");
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 10, exp: NOW_S - 10 + 3600 })), c)).toBe("ACCEPT"); // ID17: `>` ikke `>=`
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 10, exp: NOW_S - 10 + 3601 })), c)).toBe("id_token_lifetime_too_long");
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 300 - skew, exp: NOW_S + 100 })), c)).toBe("ACCEPT"); // ID19: `>` ikke `>=`
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 300 - skew - 1, exp: NOW_S + 100 })), c)).toBe("id_token_too_old");
  });

  it("A-E5 (ID19, isolert): max alder på iat mot et GAMMELT forsøk (så forsøksstart-regelen ikke skygger): iat = nå-(maks+skew) godtas, ett sekund eldre gir too_old", async () => {
    const c = ctx({ attemptCreatedAtMs: (NOW_S - 900) * 1000 });
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 330, exp: NOW_S + 100 })), c)).toBe("ACCEPT");
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 331, exp: NOW_S + 100 })), c)).toBe("id_token_too_old");
  });
});

describe("A-E1 (ID29, ID32): auth_time mot iat og max_age-grensen", () => {
  it("ID29: auth_time senere enn iat + skew (men innenfor nå + skew) avvises som claims_invalid; nøyaktig iat + skew godtas", async () => {
    const c = ctx({ attemptCreatedAtMs: (NOW_S - 200) * 1000 });
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 100, exp: NOW_S + 200, auth_time: NOW_S - 50 })), c)).toBe("id_token_claims_invalid"); // iat + 30 = nå - 70 < auth_time
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 100, exp: NOW_S + 200, auth_time: NOW_S - 70 })), c)).toBe("ACCEPT"); // nøyaktig iat + skew
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 100, exp: NOW_S + 200, auth_time: NOW_S - 71 })), c)).toBe("ACCEPT");
    expect(await outcome(signJws(ec, claims({ iat: NOW_S - 100, exp: NOW_S + 200, auth_time: NOW_S - 69 })), c)).toBe("id_token_claims_invalid");
  });

  it("ID32: max_age: nøyaktig på grensen (maxAuth + skew) godtas, ett sekund over gir auth_too_old, og manglende auth_time gir auth_time_missing", async () => {
    const c = ctx({ maxAuthAgeSeconds: 60 });
    expect(await outcome(signJws(ec, claims({ auth_time: NOW_S - 90 })), c)).toBe("ACCEPT");
    expect(await outcome(signJws(ec, claims({ auth_time: NOW_S - 91 })), c)).toBe("id_token_auth_too_old");
    expect(await outcome(signJws(ec, claims()), c)).toBe("id_token_auth_time_missing");
  });
});

describe("A-E4 / A-T3 (JW02): en token med GYLDIGE segmenter og en ekstra del er malformed (token-malleabilitet)", () => {
  it("h.p.s godtas; h.p.s.AAAA (fjerde del er gyldig base64url), h.p.s. (tom fjerde) og h.p. (manglende signatur) avvises som malformed - regelen er isolert fra base64-sjekken", async () => {
    const good = signJws(ec, claims());
    expect(await outcome(good)).toBe("ACCEPT");
    expect(await outcome(`${good}.AAAA`)).toBe("id_token_malformed");
    expect(await outcome(`${good}.${Buffer.from("extra").toString("base64url")}`)).toBe("id_token_malformed");
    expect(await outcome(`${good}.`)).toBe("id_token_malformed");
    expect(await outcome(`${good}.AAAA.BBBB`)).toBe("id_token_malformed");
    const [h, p] = good.split(".") as [string, string, string];
    expect(await outcome(`${h}.${p}`), "to deler").toBe("id_token_malformed");
    // tre deler med TOM signatur er velformet, men signaturen er ugyldig (ikke malformed): grensen mellom de to reglene er riktig
    expect(await outcome(`${h}.${p}.`)).toBe("id_token_signature_invalid");
  });
});

describe("A-E3 (CT01): safeEqual (konstant tid): lengdeforskjell og prefiks", () => {
  it("prefiks, lengre, kortere, tom og ulik bytelengde med samme tegnlengde gir false; lik gir true (også tom mot tom og unicode mot seg selv)", () => {
    expect(safeEqual("abc123", "abc123")).toBe(true);
    expect(safeEqual("", "")).toBe(true);
    expect(safeEqual("é", "é")).toBe(true);
    for (const [a, b] of [["abc", "abc123"], ["abc123", "abc"], ["", "a"], ["a", ""], ["é", "e"], ["e", "é"], ["abc123", "abc124"], ["abc123", "ABC123"]] as const) expect(safeEqual(a, b), `${a} / ${b}`).toBe(false);
  });

  it("nonce-sammenligningen i verifyIdToken: et prefiks av riktig nonce, og riktig nonce + suffiks, avvises (id_token_nonce_mismatch)", async () => {
    expect(await outcome(signJws(ec, claims({ nonce: NONCE.slice(0, 5) })))).toBe("id_token_nonce_mismatch");
    expect(await outcome(signJws(ec, claims({ nonce: `${NONCE}x` })))).toBe("id_token_nonce_mismatch");
    expect(await outcome(signJws(ec, claims({ nonce: NONCE })))).toBe("ACCEPT");
  });
});

describe("A-E2 (HT05, CL19): Content-Type er en EGEN regel, og klienthemmeligheten form-kodes i Basic-headeren (RFC 6749 §2.3.1)", () => {
  let idp: FakeIdp;
  beforeAll(async () => {
    idp = await startFakeIdp();
  });
  afterAll(async () => {
    await idp.stop();
  });

  it("HT05: token-, discovery- og JWKS-svar som er GYLDIG JSON men text/html, text/plain, application/xml, application/jsonp eller application/x-json gir idp_response_invalid; application/json (med charset) og +json godtas", async () => {
    const out: Record<string, string> = {};
    for (const contentType of ["text/html", "text/plain", "application/xml", "application/jsonp", "application/x-json"]) {
      resetIdp(idp);
      idp.override.tokenBody = (body) => ({ json: body, contentType });
      out[`token ${contentType}`] = failureOf(await runLogin(clientFor(idp), idp));
    }
    for (const contentType of ["text/html", "text/plain"]) {
      resetIdp(idp);
      idp.override.discovery = (doc) => ({ json: doc, contentType });
      const begun = await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0] as string });
      out[`discovery ${contentType}`] = begun.ok ? "ACCEPTED" : begun.code;
    }
    resetIdp(idp);
    idp.override.jwks = (set) => ({ json: set, contentType: "text/html" });
    out["jwks text/html"] = failureOf(await runLogin(clientFor(idp), idp));
    for (const contentType of ["application/json; charset=utf-8", "application/vnd.api+json"]) {
      resetIdp(idp);
      idp.override.tokenBody = (body) => ({ json: body, contentType });
      out[`token ${contentType}`] = failureOf(await runLogin(clientFor(idp), idp));
    }
    for (const [name, outcomeOf] of Object.entries(out)) {
      if (name === "token application/json; charset=utf-8" || name === "token application/vnd.api+json") expect(outcomeOf, name).toBe("NO_ERROR");
      else expect(outcomeOf, name).toBe("idp_response_invalid");
    }
  });

  it("CL19: konfidensiell klient med spesialtegn i hemmeligheten (%, :, +, /, =, &): Basic-headeren er form-kodet og IdP-en godtar; client_secret_post virker også", async () => {
    // (uten mellomrom: fake-IdP-en dekoder Basic med decodeURIComponent, ikke form-dekoding, så `+` for mellomrom speiles ikke; reviewer A, I6)
    const secret = ["s3", "%cr3t:v+a/l=u&e"].join("-");
    const confidential = await startFakeIdp({ clientSecret: secret });
    try {
      const basic = await runLogin(clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_basic", clientSecret: async () => secret }), confidential);
      expect(failureOf(basic)).toBe("NO_ERROR");
      resetIdp(confidential);
      const post = await runLogin(clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_post", clientSecret: async () => secret }), confidential);
      expect(failureOf(post)).toBe("NO_ERROR");
      // kontroll: en FEIL hemmelighet avvises (testen er ikke tom: IdP-en sjekker hemmeligheten)
      resetIdp(confidential);
      const wrong = await runLogin(clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_basic", clientSecret: async () => `${secret}x` }), confidential);
      expect(failureOf(wrong)).toBe("token_exchange_rejected");
    } finally {
      await confidential.stop();
    }
  });
});
