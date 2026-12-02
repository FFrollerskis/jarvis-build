import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_AUTH_STRENGTH_POLICY, type AuthStrengthPolicy } from "@jarvis/contracts";
import { b64uDecode, b64uEncode } from "../src/oidc/base64url.ts";
import { IdpError } from "../src/oidc/errors.ts";
import { importVerificationKey, parseJwks, type VerificationKey } from "../src/oidc/jwk.ts";
import { MAX_ID_TOKEN_BYTES, parseCompactJws, verifySignature } from "../src/oidc/jws.ts";
import { verifyIdToken, type IdTokenContext } from "../src/oidc/id-token.ts";
import { mapAuthStrength } from "../src/oidc/auth-strength.ts";
import { assemble, b64u, generateTestKey, hs256WithPublicKeyAsSecret, jsonSegment, privateJwkOf, signJws, signWith, unsignedNoneToken, type TestKey } from "./support/jose-test.ts";

/**
 * WP-MC1a K2/K9: id_token-validering, JWK-import, kompakt JWS og acr/amr-tabellen - mot ekte RS256/ES256-signaturer (nøkler genereres ved kjøring). Hver sjekk i OIDC Core §3.1.3.7 har en negativ test som feiler hvis
 * sjekken fjernes (mutantene i `mutants`-rapporten). Feil kastes som `IdpError` med en lukket maskinkode - aldri tekst fra tokenet.
 */
const ISSUER = "https://idp.example.test";
const CLIENT = "jarvis-test-client";
const NONCE = "nonce-0123456789";
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;

let rsa: TestKey;
let ec: TestKey;
let other: TestKey;
beforeAll(() => {
  rsa = generateTestKey("RS256", "rsa-1");
  ec = generateTestKey("ES256", "ec-1");
  other = generateTestKey("RS256", "rsa-1"); // samme kid som `rsa`, men en ANNEN nøkkel
});

const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISSUER, sub: "user-1", aud: CLIENT, exp: NOW_S + 300, iat: NOW_S - 10, nonce: NONCE, ...over
});

function keyOf(test: TestKey): VerificationKey {
  const key = importVerificationKey(test.publicJwk);
  if (!key) throw new Error("test key must import");
  return key;
}

function ctx(over: Partial<IdTokenContext> = {}): IdTokenContext {
  const keys = new Map<string, VerificationKey>([[rsa.kid, keyOf(rsa)], [ec.kid, keyOf(ec)]]);
  return {
    issuer: ISSUER, clientId: CLIENT, nonce: NONCE, allowedAlgs: ["RS256", "ES256"], nowMs: NOW_MS, clockSkewSeconds: 30, maxLifetimeSeconds: 3600, maxIssuedAgeSeconds: 300,
    attemptCreatedAtMs: NOW_MS - 20_000, authStrength: DEFAULT_AUTH_STRENGTH_POLICY,
    keys: async (kid, alg) => {
      const key = keys.get(kid);
      if (!key || key.alg !== alg) throw new IdpError("id_token_key_unknown");
      return key;
    },
    ...over
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "NO_ERROR";
  } catch (err) {
    if (err instanceof IdpError) return err.code;
    throw err;
  }
}

describe("base64url (strengt)", () => {
  it("rundtur og avvisning av alt utenfor alfabetet: padding, + og /, mellomrom, linjeskift, ugyldig lengde", () => {
    expect(b64uEncode(Buffer.from([251, 255, 254]))).toBe("-__-");
    expect(b64uDecode("-__-")).toEqual(Buffer.from([251, 255, 254]));
    for (const bad of ["ab=", "a+b", "a/b", "ab cd", "ab\ncd", "a", "abcde", "åååå"]) expect(b64uDecode(bad), JSON.stringify(bad)).toBeNull();
    expect(b64uDecode("")).toEqual(Buffer.alloc(0));
  });
});

describe("JWK-import (kun offentlige RS256/ES256-nøkler til signaturverifisering)", () => {
  it("importerer RSA og EC P-256, og nøkkelen kan verifisere en ekte signatur", () => {
    const a = importVerificationKey(rsa.publicJwk);
    const b = importVerificationKey(ec.publicJwk);
    expect(a).toMatchObject({ kid: "rsa-1", alg: "RS256" });
    expect(b).toMatchObject({ kid: "ec-1", alg: "ES256" });
  });

  it("avviser nøkler som ikke kan brukes trygt: private felt, use=enc, key_ops uten verify, feil alg, manglende kid, for liten RSA, feil kurve, symmetrisk, ukjent kty, ikke-objekt", () => {
    const small = generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ format: "jwk" });
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "jwk" });
    const bad: unknown[] = [
      { ...rsa.publicJwk, ...privateJwkOf(rsa) },
      { ...rsa.publicJwk, d: "AAAA" },
      { ...rsa.publicJwk, use: "enc" },
      { ...rsa.publicJwk, key_ops: ["encrypt"] },
      { ...rsa.publicJwk, alg: "RS512" },
      { ...rsa.publicJwk, alg: "HS256" },
      { ...rsa.publicJwk, alg: "ES256" },
      { ...ec.publicJwk, alg: "RS256" },
      { ...rsa.publicJwk, kid: undefined },
      { ...rsa.publicJwk, kid: "" },
      { ...rsa.publicJwk, kid: "k".repeat(257) },
      { ...small, kid: "small" },
      { ...p384, kid: "p384" },
      { kty: "oct", k: "AAAA", kid: "sym" },
      { kty: "OKP", crv: "Ed25519", x: ec.publicJwk.x, kid: "okp" },
      { ...rsa.publicJwk, n: "!!!" },
      "string", null, 7, []
    ];
    for (const jwk of bad) expect(importVerificationKey(jwk), JSON.stringify(jwk)?.slice(0, 80)).toBeUndefined();
    expect(importVerificationKey({ ...rsa.publicJwk, key_ops: ["verify"] })).toBeDefined();
    expect(importVerificationKey({ ...rsa.publicJwk, use: undefined, alg: undefined })).toMatchObject({ alg: "RS256" });
  });

  it("parseJwks: ukjente/ubrukelige nøkler hoppes over, duplikat-kid droppes helt (tvetydig), og et sett uten gyldig nøkkel er ugyldig", () => {
    const set = parseJwks({ keys: [rsa.publicJwk, ec.publicJwk, { kty: "oct", kid: "x", k: "AA" }, { ...rsa.publicJwk, kid: "dup" }, { ...ec.publicJwk, kid: "dup" }] });
    expect([...set.keys.keys()].sort()).toEqual(["ec-1", "rsa-1"]);
    expect(set.rejected).toBe(3);
    expect(parseJwks({ keys: [] })).toBeUndefined();
    expect(parseJwks({ keys: [{ kty: "oct", kid: "x", k: "AA" }] })).toBeUndefined();
    expect(parseJwks({})).toBeUndefined();
    expect(parseJwks({ keys: "no" })).toBeUndefined();
    expect(parseJwks(null)).toBeUndefined();
    expect(parseJwks({ keys: Array.from({ length: 65 }, (_, i) => ({ ...ec.publicJwk, kid: `k${i}` })) })).toBeUndefined();
  });

  // A-LOW-1 (fiks-runde 1): en svak RSA-eksponent (e = 1, 3, partall) lar noen FORFALSKE en signatur uten privatnøkkel; nøkkelen avvises derfor ved import (offentlig eksponent >= 65537 og odde).
  const eBytes = (e: number): string => {
    const hex = e.toString(16);
    return b64uEncode(Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex"));
  };
  const withExponent = (e: string): Record<string, unknown> => ({ ...rsa.publicJwk, e, kid: "exp-test" });

  it("A-LOW-1: RSA-eksponenten er grensetestet: e = 0, 1, 2, 3, 65535 (odde, under 65537), 65536 og 65538 (partall) avvises; 65537 og 65539 (odde, >= 65537) godtas", () => {
    for (const e of [1, 2, 3, 5, 17, 255, 65_535, 65_536, 65_538, 65_540]) expect(importVerificationKey(withExponent(eBytes(e))), `e=${e}`).toBeUndefined();
    expect(importVerificationKey(withExponent(b64uEncode(Buffer.from([0])))), "e=0").toBeUndefined();
    for (const e of [65_537, 65_539, 1_000_003]) expect(importVerificationKey(withExponent(eBytes(e))), `e=${e}`).toMatchObject({ kid: "exp-test", alg: "RS256" });
    // ledende nullbyte endrer ikke verdien: 0x00 0x01 0x00 0x01 er 65537 (godtas), og 0x00 0x00 0x01 er 1 (avvises)
    expect(importVerificationKey(withExponent(b64uEncode(Buffer.from([0, 1, 0, 1]))))).toBeDefined();
    expect(importVerificationKey(withExponent(b64uEncode(Buffer.from([0, 0, 1]))))).toBeUndefined();
    expect(importVerificationKey(withExponent(b64uEncode(Buffer.from([1, 0, 0])))), "e=65536").toBeUndefined();
    // den ekte testnøkkelen (e = 65537) er fortsatt godtatt
    expect(importVerificationKey(rsa.publicJwk)).toMatchObject({ alg: "RS256" });
  });

  it("A-LOW-1 (reviewerens probe A-X2): en token FORFALSKET uten privatnøkkel mot en nøkkel med e = 1 verifiserer mot den rå nøkkelen (angrepet er ekte), men nøkkelen avvises ved import, så ingen forfalsket token aksepteres", async () => {
    const weak = { ...rsa.publicJwk, e: "AQ", kid: "weak-e1" }; // e = 1
    const forgedClaims = claims({ sub: "attacker-chosen-subject" });
    // EMSA-PKCS1-v1_5(SHA-256) uten privatnøkkel: 0x00 01 FF..FF 00 || DigestInfo(sha256); med e = 1 er signaturen selve EM
    const forged = assemble({ alg: "RS256", kid: "weak-e1" }, forgedClaims, (input) => {
      const digest = createHash("sha256").update(input).digest();
      const info = Buffer.concat([Buffer.from("3031300d060960864801650304020105000420", "hex"), digest]);
      const modulusBytes = (b64uDecode(weak["n"] as string) as Buffer).length;
      return Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.alloc(modulusBytes - info.length - 3, 0xff), Buffer.from([0x00]), info]);
    });
    // kontroll: den RÅ nøkkelen (uten vår import) ville akseptert forfalskningen: testen er ikke tom
    const rawKey: VerificationKey = { kid: "weak-e1", alg: "RS256", key: createPublicKey({ key: weak as never, format: "jwk" }) };
    const parsed = parseCompactJws(forged);
    expect("code" in parsed).toBe(false);
    expect(verifySignature(parsed as never, rawKey)).toBe(true);
    expect((await verifyIdToken(forged, ctx({ keys: async () => rawKey }))).subject).toBe("attacker-chosen-subject");
    // vår import avviser nøkkelen, også inne i et JWKS (resten av settet beholdes)
    expect(importVerificationKey(weak)).toBeUndefined();
    const set = parseJwks({ keys: [weak, ec.publicJwk] }) as NonNullable<ReturnType<typeof parseJwks>>;
    expect(set.keys.has("weak-e1")).toBe(false);
    expect(set.keys.has("ec-1")).toBe(true);
    expect(set.rejected).toBe(1);
    const strict = ctx({ keys: async (kid, alg) => { const k = set.keys.get(kid); if (!k || k.alg !== alg) throw new IdpError("id_token_key_unknown"); return k; } });
    expect(await codeOf(verifyIdToken(forged, strict))).toBe("id_token_key_unknown");
  });
});

describe("kompakt JWS: format", () => {
  it("avviser tokens som ikke er tre base64url-deler, header/nyttelast som ikke er JSON-objekter, crit, for stor og ikke-streng", () => {
    const good = signJws(rsa, claims());
    expect(parseCompactJws(good)).toMatchObject({ alg: "RS256", kid: "rsa-1", payload: { sub: "user-1" } });
    const cases: Array<[string, unknown]> = [
      ["tom", ""], ["to deler", "a.b"], ["fire deler", "a.b.c.d"], ["ikke-streng", 42], ["ikke-base64url", "@@@.@@@.@@@"], ["padding", `${jsonSegment({ alg: "RS256" })}=.${jsonSegment({})}.AA`],
      ["header ikke JSON", `${b64u("not json")}.${jsonSegment({})}.AA`], ["header er array", `${jsonSegment([1])}.${jsonSegment({})}.AA`], ["nyttelast er array", `${jsonSegment({ alg: "RS256" })}.${jsonSegment([1])}.AA`],
      ["nyttelast er streng", `${jsonSegment({ alg: "RS256" })}.${jsonSegment("x")}.AA`],
      ["crit", `${jsonSegment({ alg: "RS256", crit: ["exp"], exp: 1 })}.${jsonSegment({})}.AA`], ["alg mangler", `${jsonSegment({ kid: "k" })}.${jsonSegment({})}.AA`], ["alg ikke streng", `${jsonSegment({ alg: 5 })}.${jsonSegment({})}.AA`],
      ["for stor", `${"a".repeat(MAX_ID_TOKEN_BYTES)}.b.c`]
    ];
    for (const [name, token] of cases) expect(parseCompactJws(token), name).toEqual({ code: "id_token_malformed" });
  });

  it("signaturen verifiseres kun med en nøkkel av riktig type: RS256 mot RSA, ES256 mot EC - aldri på tvers (algoritmeforvirring)", () => {
    const rsToken = parseCompactJws(signJws(rsa, claims())) as Exclude<ReturnType<typeof parseCompactJws>, { code: string }>;
    const esToken = parseCompactJws(signJws(ec, claims())) as Exclude<ReturnType<typeof parseCompactJws>, { code: string }>;
    expect(verifySignature(rsToken, keyOf(rsa))).toBe(true);
    expect(verifySignature(esToken, keyOf(ec))).toBe(true);
    expect(verifySignature(rsToken, keyOf(ec))).toBe(false);
    expect(verifySignature(esToken, keyOf(rsa))).toBe(false);
    expect(verifySignature(rsToken, keyOf(other))).toBe(false);
  });

  it("ALGORITMEFORVIRRING: en gyldig ES256-signatur under en RS256-header (og omvendt) avvises mot nøkkelen, direkte og gjennom verifyIdToken selv om nøkkelkilden ikke binder alg", async () => {
    type Parsed = Exclude<ReturnType<typeof parseCompactJws>, { code: string }>;
    const rsLabelledEc = parseCompactJws(signJws(ec, claims(), { alg: "RS256" })) as Parsed;
    const esLabelledRsa = parseCompactJws(signJws(rsa, claims(), { alg: "ES256" })) as Parsed;
    expect(rsLabelledEc.alg).toBe("RS256");
    expect(esLabelledRsa.alg).toBe("ES256");
    expect(verifySignature(rsLabelledEc, keyOf(ec))).toBe(false);
    expect(verifySignature(esLabelledRsa, keyOf(rsa))).toBe(false);
    // en nøkkelkilde som (feilaktig) gir samme nøkkel uansett alg skal ikke åpne døren: sjekken finnes også i verifySignature
    const sloppyKeys = (key: VerificationKey) => async () => key;
    expect(await codeOf(verifyIdToken(signJws(ec, claims(), { alg: "RS256" }), ctx({ keys: sloppyKeys(keyOf(ec)) })))).toBe("id_token_signature_invalid");
    expect(await codeOf(verifyIdToken(signJws(rsa, claims(), { alg: "ES256" }), ctx({ keys: sloppyKeys(keyOf(rsa)) })))).toBe("id_token_signature_invalid");
    // kontroll: riktig merking med samme nøkkelkilde er gyldig
    expect((await verifyIdToken(signJws(ec, claims()), ctx({ keys: sloppyKeys(keyOf(ec)) }))).subject).toBe("user-1");
  });

  it("ES256-signaturen må være nøyaktig 64 byte (rå r||s); en DER-kodet signatur avvises", () => {
    const ok = parseCompactJws(signJws(ec, claims())) as { signature: Buffer; signingInput: string; alg: string; header: object; payload: object };
    expect(ok.signature.length).toBe(64);
    expect(verifySignature({ ...ok, signature: Buffer.concat([ok.signature, Buffer.from([0])]) } as never, keyOf(ec))).toBe(false);
    expect(verifySignature({ ...ok, signature: ok.signature.subarray(0, 63) } as never, keyOf(ec))).toBe(false);
  });
});

describe("verifyIdToken: gyldig token", () => {
  it("RS256 og ES256 gir et bevis med issuer, subject og tider; styrke fra acr/amr-tabellen", async () => {
    const rs = await verifyIdToken(signJws(rsa, claims({ acr: "phr", amr: ["hwk"], auth_time: NOW_S - 5, email: "someone@example.test", email_verified: true })), ctx());
    expect(rs).toEqual({ issuer: ISSUER, subject: "user-1", auth_strength: "active", auth_time: NOW_S - 5, issued_at: NOW_S - 10, expires_at: NOW_S + 300, acr: "phr", amr: ["hwk"], email: "someone@example.test", email_verified: true });
    const es = await verifyIdToken(signJws(ec, claims()), ctx());
    expect(es).toMatchObject({ issuer: ISSUER, subject: "user-1", auth_strength: "passive" });
  });

  it("aud som liste med azp = klienten er gyldig; roller, grupper og organisasjons-claims leses aldri (D-MC-26)", async () => {
    const withRoles = claims({ aud: [CLIENT, "api-resource"], azp: CLIENT, roles: ["admin", "owner"], groups: ["g1"], org_id: "org-9", "urn:zitadel:iam:org:id": "9", "urn:zitadel:iam:org:project:roles": { admin: { "9": "x" } }, tenant_id: "t-1", person_id: "p-1", is_admin: true });
    const plain = claims({ aud: [CLIENT, "api-resource"], azp: CLIENT });
    const a = await verifyIdToken(signJws(rsa, withRoles), ctx());
    const b = await verifyIdToken(signJws(rsa, plain), ctx());
    expect(a).toEqual(b);
    expect(Object.keys(a).some((k) => /role|group|org|tenant|person|admin/i.test(k))).toBe(false);
  });

  it("e-post er kun visning: ugyldig e-post, e-post som ikke er streng og kontrolltegn gir ingen visningsverdi - aldri en feil", async () => {
    for (const email of ["not-an-email", 7, "a@b\nc", "x".repeat(400) + "@example.test"]) {
      const out = await verifyIdToken(signJws(rsa, claims({ email })), ctx());
      expect(out.email, String(email).slice(0, 20)).toBeUndefined();
    }
  });
});

describe("verifyIdToken: algoritme og nøkkel", () => {
  it("alg=none avvises FØR noen nøkkel slås opp", async () => {
    let lookups = 0;
    const c = ctx({ keys: async () => { lookups += 1; throw new IdpError("id_token_key_unknown"); } });
    expect(await codeOf(verifyIdToken(unsignedNoneToken(claims(), "rsa-1"), c))).toBe("id_token_alg_not_allowed");
    expect(await codeOf(verifyIdToken(unsignedNoneToken(claims()), c))).toBe("id_token_alg_not_allowed");
    expect(lookups).toBe(0);
  });

  it("HS256 signert med den offentlige nøkkelen som hemmelighet (PEM og JWK-JSON) avvises: HS* er aldri tillatt", async () => {
    expect(await codeOf(verifyIdToken(hs256WithPublicKeyAsSecret(rsa, claims(), "pem"), ctx()))).toBe("id_token_alg_not_allowed");
    expect(await codeOf(verifyIdToken(hs256WithPublicKeyAsSecret(rsa, claims(), "jwk-json"), ctx()))).toBe("id_token_alg_not_allowed");
  });

  it("andre algoritmer (RS512, PS256, ES384, EdDSA, HS512, tom, store/små bokstaver) er utenfor allowlisten", async () => {
    for (const alg of ["RS512", "PS256", "ES384", "EdDSA", "HS512", "", "rs256", "None", "NONE"]) {
      const token = assemble({ alg, kid: rsa.kid }, claims(), () => "AAAA");
      expect(await codeOf(verifyIdToken(token, ctx())), alg).toBe("id_token_alg_not_allowed");
    }
  });

  it("allowlisten kan snevres inn: ES256 avvises når kun RS256 er tillatt", async () => {
    expect(await codeOf(verifyIdToken(signJws(ec, claims()), ctx({ allowedAlgs: ["RS256"] })))).toBe("id_token_alg_not_allowed");
    expect((await verifyIdToken(signJws(rsa, claims()), ctx({ allowedAlgs: ["RS256"] }))).subject).toBe("user-1");
  });

  it("manglende kid avvises; ukjent kid avvises; kid som ikke er en streng avvises", async () => {
    const noKid = assemble({ alg: "RS256", typ: "JWT" }, claims(), () => "AAAA");
    expect(await codeOf(verifyIdToken(noKid, ctx()))).toBe("id_token_key_missing");
    const unknown = signJws({ ...rsa, kid: "nope" } as TestKey, claims());
    expect(await codeOf(verifyIdToken(unknown, ctx()))).toBe("id_token_key_unknown");
    const numeric = assemble({ alg: "RS256", kid: 7 }, claims(), () => "AAAA");
    expect(await codeOf(verifyIdToken(numeric, ctx()))).toBe("id_token_key_missing");
    const empty = assemble({ alg: "RS256", kid: "" }, claims(), () => "AAAA");
    expect(await codeOf(verifyIdToken(empty, ctx()))).toBe("id_token_key_missing");
  });

  it("signatur fra en annen nøkkel med samme kid, tuklet nyttelast og tuklet signatur avvises", async () => {
    expect(await codeOf(verifyIdToken(signJws(other, claims()), ctx()))).toBe("id_token_signature_invalid");
    const good = signJws(rsa, claims());
    const [h, , s] = good.split(".") as [string, string, string];
    expect(await codeOf(verifyIdToken(`${h}.${jsonSegment(claims({ sub: "admin" }))}.${s}`, ctx()))).toBe("id_token_signature_invalid");
    expect(await codeOf(verifyIdToken(`${good.slice(0, -4)}AAAA`, ctx()))).toBe("id_token_signature_invalid");
  });

  it("en innebygd jwk/jku/x5u i headeren brukes aldri: angriperens egen nøkkel i tokenet gir ikke gyldighet", async () => {
    const attacker = generateTestKey("RS256", "rsa-1");
    const token = assemble({ alg: "RS256", kid: "rsa-1", jwk: attacker.publicJwk, jku: "http://attacker.example.test/jwks", x5u: "http://attacker.example.test/cert" }, claims(), (input) => signWith(attacker.privateKey, "RS256", input));
    expect(await codeOf(verifyIdToken(token, ctx()))).toBe("id_token_signature_invalid");
  });

  it("nøkkelen må passe til algoritmen i headeren: RS256-header mot en EC-nøkkel under samme kid gir ukjent nøkkel", async () => {
    const sameKid = { ...ec, kid: "rsa-1" } as TestKey;
    const token = signJws(sameKid, claims(), { alg: "RS256", kid: "rsa-1" });
    // nøkkel-oppslaget gir rsa-1 (RSA) - signaturen er EC-signert og feiler
    expect(await codeOf(verifyIdToken(token, ctx()))).toBe("id_token_signature_invalid");
    const esWithRsaKid = signJws(ec, claims(), { kid: "rsa-1" });
    expect(await codeOf(verifyIdToken(esWithRsaKid, ctx()))).toBe("id_token_key_unknown");
  });
});

describe("verifyIdToken: claims (OIDC Core §3.1.3.7)", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["iss: feil utsteder", claims({ iss: "https://evil.example.test" }), "id_token_issuer_mismatch"],
    ["iss: prefiks av riktig", claims({ iss: `${ISSUER}/x` }), "id_token_issuer_mismatch"],
    ["iss: avsluttende skråstrek er en annen streng", claims({ iss: `${ISSUER}/` }), "id_token_issuer_mismatch"],
    ["iss: mangler", (() => { const c = claims(); delete c["iss"]; return c; })(), "id_token_issuer_mismatch"],
    ["iss: ikke streng", claims({ iss: 7 }), "id_token_issuer_mismatch"],
    ["aud: annen klient (token-substitusjon)", claims({ aud: "other-client" }), "id_token_audience_mismatch"],
    ["aud: liste uten klienten", claims({ aud: ["a", "b"], azp: CLIENT }), "id_token_audience_mismatch"],
    ["aud: tom liste", claims({ aud: [] }), "id_token_audience_mismatch"],
    ["aud: mangler", (() => { const c = claims(); delete c["aud"]; return c; })(), "id_token_audience_mismatch"],
    ["aud: liste med ikke-streng", claims({ aud: [CLIENT, 7] }), "id_token_audience_mismatch"],
    ["azp: annen enn klienten", claims({ azp: "other-client" }), "id_token_authorized_party_mismatch"],
    ["azp: mangler ved flere audiences", claims({ aud: [CLIENT, "x"] }), "id_token_authorized_party_mismatch"],
    ["azp: ikke streng", claims({ azp: 5 }), "id_token_authorized_party_mismatch"],
    ["exp: utløpt", claims({ exp: NOW_S - 31 }), "id_token_expired"],
    ["exp: nøyaktig nå uten toleranse-rest", claims({ exp: NOW_S - 30 }), "id_token_expired"],
    ["exp: mangler", (() => { const c = claims(); delete c["exp"]; return c; })(), "id_token_claims_invalid"],
    ["exp: streng", claims({ exp: "9999999999" }), "id_token_claims_invalid"],
    ["exp: NaN-lignende", claims({ exp: null }), "id_token_claims_invalid"],
    ["nbf: i fremtiden", claims({ nbf: NOW_S + 31 }), "id_token_not_yet_valid"],
    ["iat: mangler", (() => { const c = claims(); delete c["iat"]; return c; })(), "id_token_claims_invalid"],
    ["iat: i fremtiden", claims({ iat: NOW_S + 31, exp: NOW_S + 400 }), "id_token_issued_in_future"],
    ["iat: for gammel (over grensen)", claims({ iat: NOW_S - 331, exp: NOW_S + 100 }), "id_token_too_old"],
    ["iat: utstedt før forsøket startet", claims({ iat: NOW_S - 100, exp: NOW_S + 100 }), "id_token_too_old"],
    ["levetid: over maks", claims({ iat: NOW_S - 10, exp: NOW_S - 10 + 3601 }), "id_token_lifetime_too_long"],
    ["levetid: exp før iat", claims({ iat: NOW_S - 5, exp: NOW_S - 6 }), "id_token_claims_invalid"],
    ["levetid: exp lik iat (null levetid)", claims({ iat: NOW_S - 5, exp: NOW_S - 5 }), "id_token_claims_invalid"],
    ["nonce: feil", claims({ nonce: "other-nonce" }), "id_token_nonce_mismatch"],
    ["nonce: mangler", (() => { const c = claims(); delete c["nonce"]; return c; })(), "id_token_nonce_mismatch"],
    ["nonce: ikke streng", claims({ nonce: 5 }), "id_token_nonce_mismatch"],
    ["sub: mangler", (() => { const c = claims(); delete c["sub"]; return c; })(), "id_token_subject_invalid"],
    ["sub: tom", claims({ sub: "" }), "id_token_subject_invalid"],
    ["sub: ikke streng", claims({ sub: 12 }), "id_token_subject_invalid"],
    ["sub: over 255 tegn", claims({ sub: "a".repeat(256) }), "id_token_subject_invalid"],
    ["sub: kontrolltegn", claims({ sub: "a\u0000b" }), "id_token_subject_invalid"],
    ["sub: linjeskift", claims({ sub: "a\nb" }), "id_token_subject_invalid"],
    ["sub: ikke-ASCII", claims({ sub: "café" }), "id_token_subject_invalid"],
    ["sub: omsluttende mellomrom", claims({ sub: " user-1" }), "id_token_subject_invalid"],
    ["acr: ikke streng", claims({ acr: 5 }), "id_token_claims_invalid"],
    ["amr: ikke liste", claims({ amr: "pwd" }), "id_token_claims_invalid"],
    ["amr: liste med ikke-streng", claims({ amr: ["pwd", 1] }), "id_token_claims_invalid"],
    ["amr: for mange", claims({ amr: Array.from({ length: 17 }, (_, i) => `m${i}`) }), "id_token_claims_invalid"],
    ["auth_time: ikke tall", claims({ auth_time: "x" }), "id_token_claims_invalid"],
    ["auth_time: i fremtiden", claims({ auth_time: NOW_S + 31 }), "id_token_claims_invalid"],
    // iat kan ligge innenfor toleransen i fremtiden; auth_time skal likevel aldri være senere enn «nå + toleranse» (ikke bare «iat + toleranse»)
    ["auth_time: i fremtiden selv om iat også er det", claims({ iat: NOW_S + 29, exp: NOW_S + 400, auth_time: NOW_S + 50 }), "id_token_claims_invalid"]
  ];
  for (const [name, payload, code] of cases) {
    it(`${name} -> ${code}`, async () => {
      expect(await codeOf(verifyIdToken(signJws(rsa, payload), ctx()))).toBe(code);
    });
  }

  it("klokketoleranse: innenfor toleransen aksepteres exp, nbf og iat; utenfor avvises (konfigurerbar, liten)", async () => {
    const lateButWithinSkew = claims({ iat: NOW_S - 40, exp: NOW_S - 29 });
    expect((await verifyIdToken(signJws(rsa, lateButWithinSkew), ctx())).subject).toBe("user-1");
    expect((await verifyIdToken(signJws(rsa, claims({ nbf: NOW_S + 29 })), ctx())).subject).toBe("user-1");
    expect((await verifyIdToken(signJws(rsa, claims({ iat: NOW_S + 29, exp: NOW_S + 400 })), ctx())).subject).toBe("user-1");
    expect(await codeOf(verifyIdToken(signJws(rsa, lateButWithinSkew), ctx({ clockSkewSeconds: 0 })))).toBe("id_token_expired");
    expect((await verifyIdToken(signJws(rsa, claims({ exp: NOW_S + 1 })), ctx({ clockSkewSeconds: 0 }))).subject).toBe("user-1");
  });

  it("maks alder på iat er en EGEN grense: den avvises også når forsøket er gammelt nok til at «utstedt før forsøket»-regelen ikke slår inn (og grensen er eksakt)", async () => {
    const oldAttempt = ctx({ attemptCreatedAtMs: NOW_MS - 900_000 });
    expect(await codeOf(verifyIdToken(signJws(rsa, claims({ iat: NOW_S - 331, exp: NOW_S + 100 })), oldAttempt))).toBe("id_token_too_old");
    expect((await verifyIdToken(signJws(rsa, claims({ iat: NOW_S - 329, exp: NOW_S + 100 })), oldAttempt)).subject).toBe("user-1");
    // og maks alder følger konfigurasjonen
    expect(await codeOf(verifyIdToken(signJws(rsa, claims({ iat: NOW_S - 100, exp: NOW_S + 100 })), ctx({ attemptCreatedAtMs: NOW_MS - 900_000, maxIssuedAgeSeconds: 30 })))).toBe("id_token_too_old");
  });

  it("en gyldig signert token over 16 KiB avvises som malformed (størrelsesgrensen er en egen regel, ikke et biprodukt av ugyldig format); like under grensen aksepteres", async () => {
    const padded = (size: number): string => signJws(rsa, claims({ padding: "x".repeat(size) }));
    const tooLarge = padded(MAX_ID_TOKEN_BYTES);
    expect(tooLarge.length).toBeGreaterThan(MAX_ID_TOKEN_BYTES);
    expect(await codeOf(verifyIdToken(tooLarge, ctx()))).toBe("id_token_malformed");
    // ett kjent gyldig nyttelast under grensen: samme token uten polstring er gyldig, og en moderat polstring også
    const moderate = padded(4096);
    expect(moderate.length).toBeLessThan(MAX_ID_TOKEN_BYTES);
    expect((await verifyIdToken(moderate, ctx())).subject).toBe("user-1");
  });

  it("at_hash: stemmer = gyldig; feil = avvist; mangler = hoppet over; finnes uten access_token = avvist", async () => {
    const accessToken = "access-token-abc";
    const atHash = createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url");
    expect((await verifyIdToken(signJws(rsa, claims({ at_hash: atHash })), ctx({ accessToken }))).subject).toBe("user-1");
    expect(await codeOf(verifyIdToken(signJws(rsa, claims({ at_hash: "AAAAAAAAAAAAAAAAAAAAAA" })), ctx({ accessToken })))).toBe("id_token_at_hash_mismatch");
    expect(await codeOf(verifyIdToken(signJws(rsa, claims({ at_hash: 5 })), ctx({ accessToken })))).toBe("id_token_at_hash_mismatch");
    expect((await verifyIdToken(signJws(rsa, claims()), ctx({ accessToken }))).subject).toBe("user-1");
    expect(await codeOf(verifyIdToken(signJws(rsa, claims({ at_hash: atHash })), ctx()))).toBe("id_token_at_hash_mismatch");
  });

  it("max_age: auth_time kreves, og må være ferskere enn grensen (med toleranse)", async () => {
    const c = ctx({ maxAuthAgeSeconds: 60 });
    expect(await codeOf(verifyIdToken(signJws(rsa, claims()), c))).toBe("id_token_auth_time_missing");
    expect(await codeOf(verifyIdToken(signJws(rsa, claims({ auth_time: NOW_S - 91 })), c))).toBe("id_token_auth_too_old");
    expect((await verifyIdToken(signJws(rsa, claims({ auth_time: NOW_S - 89 })), c)).auth_time).toBe(NOW_S - 89);
    // uten krav er auth_time valgfri og ikke aldersbegrenset
    expect((await verifyIdToken(signJws(rsa, claims({ auth_time: NOW_S - 10_000 })), ctx())).auth_time).toBe(NOW_S - 10_000);
  });

  it("styrken følger tabellen: acr phr gir active; pwd alene gir passive; tabell uten treff gir passive; aldri signed", async () => {
    const strong = await verifyIdToken(signJws(rsa, claims({ acr: "phr" })), ctx());
    const weak = await verifyIdToken(signJws(rsa, claims({ amr: ["pwd"] })), ctx());
    const none = await verifyIdToken(signJws(rsa, claims({ acr: "phr", amr: ["hwk"] })), ctx({ authStrength: { active: [] } }));
    expect([strong.auth_strength, weak.auth_strength, none.auth_strength]).toEqual(["active", "passive", "passive"]);
  });
});

describe("acr/amr-tabellen (mapAuthStrength)", () => {
  const policy: AuthStrengthPolicy = { active: [{ acr: ["urn:strong"] }, { amr_all: ["pwd", "otp"] }, { amr_any: ["hwk", "swk"], acr: ["urn:medium"] }] };
  it("OG innen en regel, ELLER mellom regler; exact string match (store/små bokstaver spiller rolle)", () => {
    expect(mapAuthStrength({ acr: "urn:strong" }, policy)).toBe("active");
    expect(mapAuthStrength({ amr: ["otp", "pwd"] }, policy)).toBe("active");
    expect(mapAuthStrength({ amr: ["pwd"] }, policy)).toBe("passive");
    expect(mapAuthStrength({ acr: "urn:medium", amr: ["hwk"] }, policy)).toBe("active");
    expect(mapAuthStrength({ acr: "urn:medium" }, policy)).toBe("passive");
    expect(mapAuthStrength({ amr: ["hwk"] }, policy)).toBe("passive");
    expect(mapAuthStrength({ acr: "URN:STRONG" }, policy)).toBe("passive");
    expect(mapAuthStrength({}, policy)).toBe("passive");
    expect(mapAuthStrength({ acr: "urn:strong" }, { active: [] })).toBe("passive");
  });

  it("en regel uten betingelser treffer ALDRI (siste forsvar selv om skjemaet skulle omgås): hverken tom regel alene eller sammen med gyldige regler gir active uten treff", () => {
    const empty = { active: [{}] } as unknown as AuthStrengthPolicy;
    expect(mapAuthStrength({ acr: "phr", amr: ["hwk", "mfa"] }, empty)).toBe("passive");
    expect(mapAuthStrength({}, empty)).toBe("passive");
    const mixed = { active: [{}, { acr: ["urn:strong"] }] } as unknown as AuthStrengthPolicy;
    expect(mapAuthStrength({ acr: "other" }, mixed)).toBe("passive");
    expect(mapAuthStrength({ acr: "urn:strong" }, mixed)).toBe("active");
  });

  it("returnerer aldri signed, uansett input (egenskapstest over en rekke verdier)", () => {
    const values = ["signed", "phr", "phrh", "hwk", "mfa", "pwd", "otp", "urn:strong", "", "x"];
    for (const acr of values) for (const a of values) for (const b of values) {
      const out = mapAuthStrength({ acr, amr: [a, b] }, DEFAULT_AUTH_STRENGTH_POLICY);
      expect(["passive", "active"]).toContain(out);
    }
  });

  it("standardtabellen: kun flerfaktor/nøkkelbaserte metoder gir active", () => {
    const d = DEFAULT_AUTH_STRENGTH_POLICY;
    expect(mapAuthStrength({ acr: "phr" }, d)).toBe("active");
    expect(mapAuthStrength({ acr: "phrh" }, d)).toBe("active");
    expect(mapAuthStrength({ amr: ["hwk"] }, d)).toBe("active");
    expect(mapAuthStrength({ amr: ["mfa"] }, d)).toBe("active");
    expect(mapAuthStrength({ amr: ["pwd", "otp"] }, d)).toBe("active");
    for (const weak of [["pwd"], ["sms"], ["otp"], ["swk"], ["kba"], ["pin"], []]) expect(mapAuthStrength({ amr: weak }, d), weak.join(",")).toBe("passive");
  });
});
