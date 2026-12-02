import { createHash } from "node:crypto";
import { IdentityAssertionSchema, type AuthStrengthPolicy, type IdentityAssertion } from "@jarvis/contracts";
import { safeEqual } from "./constant-time.ts";
import { IdpError } from "./errors.ts";
import { mapAuthStrength } from "./auth-strength.ts";
import type { JwsAlg, VerificationKey } from "./jwk.ts";
import { parseCompactJws, verifySignature } from "./jws.ts";

/**
 * WP-MC1a K2: validering av en `id_token` etter OpenID Connect Core §3.1.3.7 (+ §3.1.3.6 `at_hash`). Rekkefølgen er sikkerhetskritisk og låst av testene:
 *   1. format (tre base64url-deler, JSON-objekter, ingen `crit`);
 *   2. `alg` mot allowlisten (`RS256`/`ES256`; ALDRI `none`, ALDRI HS*) FØR noen nøkkel slås opp - en HS256-token signert med den offentlige nøkkelen som hemmelighet når aldri en HMAC-kodevei, den finnes ikke;
 *   3. `kid` kreves; nøkkelen hentes fra IdP-ens JWKS (aldri fra tokenet), og algoritmen må passe nøkkelen;
 *   4. signaturen;
 *   5. først NÅ leses claims: `iss` (eksakt), `aud` (inneholder klienten) og `azp`, `exp`/`nbf`/`iat` med liten klokketoleranse, maks levetid og maks alder, utstedt ikke før forsøket startet, `nonce`
 *      (konstant tid), `sub`, `auth_time` (kreves når `max_age` er bedt om), `at_hash` (hvis oppgitt).
 * Alt som ikke trengs for et IDENTITETSBEVIS (roller, grupper, organisasjons-claims, profil) leses aldri: resultatet er en `IdentityAssertion` som ikke har felt for dem (D-MC-26).
 */
export interface IdTokenContext {
  issuer: string;
  clientId: string;
  nonce: string;
  allowedAlgs: readonly JwsAlg[];
  nowMs: number;
  clockSkewSeconds: number;
  maxLifetimeSeconds: number;
  maxIssuedAgeSeconds: number;
  /** Når forsøket startet: en token utstedt FØR dette (utover toleransen) kan ikke høre til forsøket. */
  attemptCreatedAtMs: number;
  /** Tilgangstokenet fra samme tokensvar, hvis det fulgte med (for `at_hash`). */
  accessToken?: string;
  /** Når satt: `max_age` ble bedt om, `auth_time` kreves og må være ferskere enn dette (+ toleranse). */
  maxAuthAgeSeconds?: number;
  authStrength: AuthStrengthPolicy;
  /** Slår opp den offentlige nøkkelen for (kid, alg). Kaster `IdpError` (`id_token_key_unknown`, `idp_unavailable`, ...). */
  keys: (kid: string, alg: JwsAlg) => Promise<VerificationKey>;
}

const SUBJECT_PATTERN = /^[\x20-\x7E]{1,255}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

function hasControlCharacter(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function audienceOf(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value as string[];
  return undefined;
}

/** at_hash = base64url(venstre halvdel av SHA-256(access_token)) - SHA-256 er hash-algoritmen for både RS256 og ES256. */
function atHashOf(accessToken: string): string {
  return createHash("sha256").update(accessToken, "ascii").digest().subarray(0, 16).toString("base64url");
}

export async function verifyIdToken(token: string, ctx: IdTokenContext): Promise<IdentityAssertion> {
  const parsed = parseCompactJws(token);
  if ("code" in parsed) throw new IdpError("id_token_malformed");
  if (!(ctx.allowedAlgs as readonly string[]).includes(parsed.alg)) throw new IdpError("id_token_alg_not_allowed");
  if (parsed.kid === undefined) throw new IdpError("id_token_key_missing");
  const key = await ctx.keys(parsed.kid, parsed.alg as JwsAlg);
  if (!verifySignature(parsed, key)) throw new IdpError("id_token_signature_invalid");
  return assertionFromClaims(parsed.payload, ctx);
}

function assertionFromClaims(claims: Record<string, unknown>, ctx: IdTokenContext): IdentityAssertion {
  const nowS = ctx.nowMs / 1000;
  const skew = ctx.clockSkewSeconds;

  if (claims["iss"] !== ctx.issuer) throw new IdpError("id_token_issuer_mismatch");

  const audiences = audienceOf(claims["aud"]);
  if (audiences === undefined || !audiences.includes(ctx.clientId)) throw new IdpError("id_token_audience_mismatch");
  const azp = claims["azp"];
  if (azp !== undefined && azp !== ctx.clientId) throw new IdpError("id_token_authorized_party_mismatch");
  if (audiences.length > 1 && azp === undefined) throw new IdpError("id_token_authorized_party_mismatch");

  const exp = finite(claims["exp"]);
  const iat = finite(claims["iat"]);
  if (exp === undefined || iat === undefined) throw new IdpError("id_token_claims_invalid");
  if (nowS - skew >= exp) throw new IdpError("id_token_expired");
  const nbf = claims["nbf"];
  if (nbf !== undefined) {
    const notBefore = finite(nbf);
    if (notBefore === undefined) throw new IdpError("id_token_claims_invalid");
    if (nowS + skew < notBefore) throw new IdpError("id_token_not_yet_valid");
  }
  if (iat > nowS + skew) throw new IdpError("id_token_issued_in_future");
  if (exp <= iat) throw new IdpError("id_token_claims_invalid");
  if (exp - iat > ctx.maxLifetimeSeconds) throw new IdpError("id_token_lifetime_too_long");
  if (nowS - iat > ctx.maxIssuedAgeSeconds + skew) throw new IdpError("id_token_too_old");
  if (iat < ctx.attemptCreatedAtMs / 1000 - skew) throw new IdpError("id_token_too_old");

  const nonce = claims["nonce"];
  if (typeof nonce !== "string" || !safeEqual(nonce, ctx.nonce)) throw new IdpError("id_token_nonce_mismatch");

  const subject = claims["sub"];
  if (typeof subject !== "string" || !SUBJECT_PATTERN.test(subject) || subject !== subject.trim()) throw new IdpError("id_token_subject_invalid");

  const acr = claims["acr"];
  if (acr !== undefined && (typeof acr !== "string" || acr.length === 0 || acr.length > 256)) throw new IdpError("id_token_claims_invalid");
  const amrClaim = claims["amr"];
  let amr: string[] | undefined;
  if (amrClaim !== undefined) {
    if (!Array.isArray(amrClaim) || amrClaim.length > 16 || !amrClaim.every((v) => typeof v === "string" && v.length > 0 && v.length <= 64)) throw new IdpError("id_token_claims_invalid");
    amr = amrClaim as string[];
  }

  const authTimeClaim = claims["auth_time"];
  let authTime: number | undefined;
  if (authTimeClaim !== undefined) {
    const value = finite(authTimeClaim);
    if (value === undefined || value < 0 || !Number.isInteger(value) || value > nowS + skew || value > iat + skew) throw new IdpError("id_token_claims_invalid");
    authTime = value;
  }
  if (ctx.maxAuthAgeSeconds !== undefined) {
    if (authTime === undefined) throw new IdpError("id_token_auth_time_missing");
    if (nowS - authTime > ctx.maxAuthAgeSeconds + skew) throw new IdpError("id_token_auth_too_old");
  }

  const atHash = claims["at_hash"];
  if (atHash !== undefined) {
    if (typeof atHash !== "string" || ctx.accessToken === undefined || !safeEqual(atHash, atHashOf(ctx.accessToken))) throw new IdpError("id_token_at_hash_mismatch");
  }

  const email = claims["email"];
  const displayEmail = typeof email === "string" && email.length <= 320 && EMAIL_PATTERN.test(email) && !hasControlCharacter(email) ? email : undefined;
  const emailVerified = claims["email_verified"];

  const assertion = {
    issuer: ctx.issuer,
    subject,
    auth_strength: mapAuthStrength({ ...(acr !== undefined ? { acr } : {}), ...(amr !== undefined ? { amr } : {}) }, ctx.authStrength),
    ...(authTime !== undefined ? { auth_time: authTime } : {}),
    issued_at: Math.floor(iat),
    expires_at: Math.floor(exp),
    ...(acr !== undefined ? { acr } : {}),
    ...(amr !== undefined ? { amr } : {}),
    ...(displayEmail !== undefined ? { email: displayEmail, ...(typeof emailVerified === "boolean" ? { email_verified: emailVerified } : {}) } : {})
  };
  const checked = IdentityAssertionSchema.safeParse(assertion);
  if (!checked.success) throw new IdpError("id_token_claims_invalid");
  return checked.data;
}
