import { constants, verify } from "node:crypto";
import { b64uDecode } from "./base64url.ts";
import type { VerificationKey } from "./jwk.ts";

/**
 * WP-MC1a: kompakt JWS (RFC 7515) - parsing og signaturverifisering for id_token. Bevisst smal:
 *  - nøyaktig tre deler, hver STRENGT base64url; header og nyttelast må være JSON-OBJEKTER;
 *  - `crit` avvises (vi forstår ingen kritiske utvidelser: RFC 7515 §4.1.11 sier avvis);
 *  - `jwk`/`jku`/`x5u`/`x5c` i headeren leses ALDRI (nøkkelen kommer kun fra IdP-ens JWKS via `kid`);
 *  - størrelsesgrense før noe parses (en id_token er noen få KiB);
 *  - signaturen verifiseres med RSASSA-PKCS1-v1_5/SHA-256 (RS256) eller ECDSA P-256/SHA-256 i rå r||s-form (ES256, nøyaktig 64 byte), og KUN når nøkkelens algoritme er lik headerens (`alg`).
 * Selve algoritme-allowlisten (aldri `none`, aldri HS*) håndheves i `id-token.ts` FØR nøkkelen slås opp.
 */
export const MAX_ID_TOKEN_BYTES = 16 * 1024;

export interface ParsedJws {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  /** `base64url(header) + "." + base64url(payload)` - nøyaktig det som er signert. */
  signingInput: string;
  signature: Buffer;
  alg: string;
  /** Kun satt når `kid` er en ikke-tom streng. */
  kid: string | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function jsonObjectOf(segment: string): Record<string, unknown> | undefined {
  const bytes = b64uDecode(segment);
  if (bytes === null || bytes.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseCompactJws(token: unknown): ParsedJws | { code: "id_token_malformed" } {
  const malformed = { code: "id_token_malformed" } as const;
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_ID_TOKEN_BYTES) return malformed;
  const parts = token.split(".");
  if (parts.length !== 3) return malformed;
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
  const header = jsonObjectOf(headerSegment);
  const payload = jsonObjectOf(payloadSegment);
  const signature = b64uDecode(signatureSegment);
  if (header === undefined || payload === undefined || signature === null) return malformed;
  if ("crit" in header) return malformed;
  const alg = header["alg"];
  if (typeof alg !== "string") return malformed;
  const kid = header["kid"];
  return { header, payload, signingInput: `${headerSegment}.${payloadSegment}`, signature, alg, kid: typeof kid === "string" && kid.length > 0 ? kid : undefined };
}

/** `true` kun når signaturen er gyldig for NØYAKTIG denne nøkkelen og algoritmen i headeren er nøkkelens algoritme. Kaster aldri. */
export function verifySignature(parsed: Pick<ParsedJws, "signingInput" | "signature" | "alg">, key: VerificationKey): boolean {
  if (parsed.alg !== key.alg) return false;
  const data = Buffer.from(parsed.signingInput, "ascii");
  try {
    if (key.alg === "RS256") {
      return verify("sha256", data, { key: key.key, padding: constants.RSA_PKCS1_PADDING }, parsed.signature);
    }
    if (parsed.signature.length !== 64) return false;
    return verify("sha256", data, { key: key.key, dsaEncoding: "ieee-p1363" }, parsed.signature);
  } catch {
    return false;
  }
}
