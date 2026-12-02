import { createPublicKey, type KeyObject } from "node:crypto";
import { b64uDecode } from "./base64url.ts";

/**
 * WP-MC1a: import av OFFENTLIGE signaturnøkler fra et JWKS (RFC 7517) til `node:crypto`-nøkler. Ingen JOSE-avhengighet: kun det id_token-verifikasjonen trenger (RS256 og ES256), og alt annet avvises.
 *
 * En nøkkel er brukbar bare hvis: den er en RSA-nøkkel (>= 2048 bit, offentlig eksponent odde og >= 65537) eller en EC P-256-nøkkel; den har en `kid`; den er ment for signaturverifisering (`use` er `sig` eller utelatt, `key_ops` inneholder `verify`
 * hvis oppgitt); `alg` (hvis oppgitt) er nøyaktig algoritmen nøkkeltypen tilsier (RSA -> RS256, EC -> ES256); og den har INGEN private felt (en offentlig JWKS med `d`/`p`/`q`/`k` er en lekkasje hos IdP-en
 * og en nøkkel vi aldri vil bruke). Algoritmen bindes til nøkkeltypen (`VerificationKey.alg`), slik at en RS256-nøkkel aldri kan verifisere en HS256-/ES256-token og omvendt (algoritmeforvirring).
 */
export type JwsAlg = "RS256" | "ES256";

export interface VerificationKey {
  kid: string;
  alg: JwsAlg;
  key: KeyObject;
}

const PRIVATE_PARAMS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;
const MIN_RSA_BITS = 2048;
const MIN_RSA_EXPONENT = 65_537n;
const MAX_KEYS_PER_SET = 64;
const MAX_KID_LENGTH = 256;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function bitLength(bytes: Buffer): number {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i += 1;
  if (i === bytes.length) return 0;
  return (bytes.length - i - 1) * 8 + (32 - Math.clz32(bytes[i] as number));
}

/** `undefined` = nøkkelen avvises (aldri en delvis akseptert nøkkel). */
export function importVerificationKey(jwk: unknown): VerificationKey | undefined {
  if (!isRecord(jwk)) return undefined;
  const kid = jwk["kid"];
  if (typeof kid !== "string" || kid.length < 1 || kid.length > MAX_KID_LENGTH) return undefined;
  for (const name of PRIVATE_PARAMS) if (name in jwk) return undefined;
  if (jwk["use"] !== undefined && jwk["use"] !== "sig") return undefined;
  const ops = jwk["key_ops"];
  if (ops !== undefined && !(Array.isArray(ops) && ops.includes("verify"))) return undefined;
  const kty = jwk["kty"];
  const declaredAlg = jwk["alg"];
  try {
    if (kty === "RSA") {
      if (declaredAlg !== undefined && declaredAlg !== "RS256") return undefined;
      const n = b64uDecode(jwk["n"]);
      const e = b64uDecode(jwk["e"]);
      if (n === null || e === null || n.length === 0 || e.length === 0 || bitLength(n) < MIN_RSA_BITS) return undefined;
      // A-LOW-1: en svak offentlig eksponent (0, 1, 2, 3, ... partall) lar en angriper forfalske en signatur UTEN privatnøkkel (med e = 1 er signaturen bare EMSA-PKCS1-paddingen av innholdet). `createPublicKey` godtar dem, så
      // grensen settes her: eksponenten må være odde og minst 65537 (F4, det alle IdP-er bruker).
      const exponent = BigInt(`0x${e.toString("hex")}`);
      if (exponent < MIN_RSA_EXPONENT || exponent % 2n === 0n) return undefined;
      const key = createPublicKey({ key: { kty: "RSA", n: jwk["n"] as string, e: jwk["e"] as string }, format: "jwk" });
      if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) return undefined;
      return { kid, alg: "RS256", key };
    }
    if (kty === "EC") {
      if (declaredAlg !== undefined && declaredAlg !== "ES256") return undefined;
      if (jwk["crv"] !== "P-256") return undefined;
      const x = b64uDecode(jwk["x"]);
      const y = b64uDecode(jwk["y"]);
      if (x === null || y === null || x.length !== 32 || y.length !== 32) return undefined;
      const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk["x"] as string, y: jwk["y"] as string }, format: "jwk" });
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return undefined;
      return { kid, alg: "ES256", key };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface ParsedJwks {
  keys: Map<string, VerificationKey>;
  /** Antall oppføringer som ble avvist (ubrukelig nøkkel eller tvetydig duplikat-kid). */
  rejected: number;
}

/**
 * `undefined` = ikke et brukbart nøkkelsett (feil form, over 64 nøkler, eller ingen gyldig nøkkel). To nøkler med SAMME `kid` er tvetydige: begge droppes (en token med den kid-en får «ukjent nøkkel»
 * i stedet for å bli verifisert mot en vilkårlig av dem).
 */
export function parseJwks(json: unknown): ParsedJwks | undefined {
  if (!isRecord(json)) return undefined;
  const list = json["keys"];
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_KEYS_PER_SET) return undefined;
  const keys = new Map<string, VerificationKey>();
  const duplicates = new Set<string>();
  let rejected = 0;
  for (const entry of list) {
    const key = importVerificationKey(entry);
    if (!key) {
      rejected += 1;
      continue;
    }
    if (keys.has(key.kid) || duplicates.has(key.kid)) {
      duplicates.add(key.kid);
      continue;
    }
    keys.set(key.kid, key);
  }
  for (const kid of duplicates) {
    keys.delete(kid);
    rejected += 2;
  }
  // Antall duplikat-oppføringer er minst to per kid; tellingen over er en nedre grense (rapporteres kun til diagnostikk).
  if (keys.size === 0) return undefined;
  return { keys, rejected };
}
