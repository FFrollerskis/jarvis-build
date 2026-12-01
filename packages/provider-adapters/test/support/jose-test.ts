import { createHmac, createPrivateKey, createSign, generateKeyPairSync, sign as cryptoSign, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * WP-MC1a: testhjelper for JOSE (kun test - aldri i src/). Nøkler genereres VED KJØRING (ingen privatnøkkel i repoet, gitleaks-trygt). Signeringen er ekte `node:crypto`, så testene beviser verifikasjonen mot reelle
 * RS256/ES256-signaturer, og kan lage det angriperen ville laget: `alg=none`, HS256 signert med den OFFENTLIGE nøkkelen som hemmelighet, manglende/feil `kid`, tuklet nyttelast.
 */
export type TestAlg = "RS256" | "ES256";

export interface TestKey {
  kid: string;
  alg: TestAlg;
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** Offentlig JWK slik en IdP publiserer den (med kid, use, alg). */
  publicJwk: JsonWebKey & { kid: string; use: "sig"; alg: TestAlg };
}

let counter = 0;

export function generateTestKey(alg: TestAlg = "RS256", kid?: string): TestKey {
  counter += 1;
  const id = kid ?? `test-key-${alg.toLowerCase()}-${counter}`;
  const pair = alg === "RS256"
    ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  return { kid: id, alg, privateKey: pair.privateKey, publicKey: pair.publicKey, publicJwk: { ...jwk, kid: id, use: "sig", alg } };
}

export function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

export function jsonSegment(value: unknown): string {
  return b64u(JSON.stringify(value));
}

/** Setter sammen en kompakt JWS: `header.payload.signature` der signaturen beregnes av `signature(signingInput)`. */
export function assemble(header: unknown, payload: unknown, signature: (signingInput: string) => Buffer | string): string {
  const signingInput = `${jsonSegment(header)}.${jsonSegment(payload)}`;
  const sig = signature(signingInput);
  return `${signingInput}.${typeof sig === "string" ? sig : b64u(sig)}`;
}

/** Signerer med en privatnøkkel (RS256: PKCS1 v1.5 + SHA-256; ES256: ECDSA P-256 + SHA-256 i rå r||s-form, slik JWS krever). */
export function signJws(key: TestKey, payload: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}): string {
  const header = { alg: key.alg, typ: "JWT", kid: key.kid, ...headerOverrides };
  return assemble(header, payload, (input) => signWith(key.privateKey, key.alg, input));
}

export function signWith(privateKey: KeyObject, alg: TestAlg, signingInput: string): Buffer {
  if (alg === "RS256") {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    return signer.sign(privateKey);
  }
  return cryptoSign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" });
}

/** `alg=none` uten signatur (tom tredje del) - det klassiske angrepet. */
export function unsignedNoneToken(payload: Record<string, unknown>, kid?: string): string {
  return `${jsonSegment({ alg: "none", typ: "JWT", ...(kid !== undefined ? { kid } : {}) })}.${jsonSegment(payload)}.`;
}

/** HS256 signert med den OFFENTLIGE nøkkelen (PEM eller JWK-JSON) som HMAC-hemmelighet - algoritmeforvirringsangrepet. */
export function hs256WithPublicKeyAsSecret(key: TestKey, payload: Record<string, unknown>, secretKind: "pem" | "jwk-json" = "pem"): string {
  const secret = secretKind === "pem" ? (key.publicKey.export({ type: "spki", format: "pem" }) as string) : JSON.stringify(key.publicJwk);
  return assemble({ alg: "HS256", typ: "JWT", kid: key.kid }, payload, (input) => createHmac("sha256", secret).update(input).digest());
}

/** En privat JWK (for å teste at en nøkkelsett med private felt avvises). */
export function privateJwkOf(key: TestKey): JsonWebKey {
  return key.privateKey.export({ format: "jwk" });
}

/** Rekonstruerer en privatnøkkel fra JWK (sanity for testene). */
export function privateKeyFromJwk(jwk: JsonWebKey): KeyObject {
  return createPrivateKey({ key: jwk, format: "jwk" });
}
