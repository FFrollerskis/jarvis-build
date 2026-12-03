import {
  AuthStrengthPolicySchema, DEFAULT_AUTH_STRENGTH_POLICY, type AuthStrengthPolicy, type BeginLoginInput, type BeginLoginResult, type CompleteLoginInput, type CompleteLoginResult, type IdentityProviderAdapter,
  type IdpCallbackParams, type LoginAttemptSecrets
} from "@jarvis/contracts";
import { safeEqual } from "./constant-time.ts";
import { DiscoveryClient, type DiscoveryDocument } from "./discovery.ts";
import { IdpError, failureCodeOf } from "./errors.ts";
import { hostKey, normalizeHostEntry, parseEndpointUrl, requestJson, type EndpointPolicy, type FetchLike } from "./http.ts";
import { verifyIdToken } from "./id-token.ts";
import { JwksCache } from "./jwks.ts";
import type { JwsAlg } from "./jwk.ts";
import { PKCE_METHOD, codeChallengeS256, generateCodeVerifier, generateOpaqueToken } from "./pkce.ts";

/**
 * WP-MC1a K2/K10: generisk OpenID Connect-klient (authorization code + PKCE S256) som `IdentityProviderAdapter`. Ingen leverandør-SDK, ingen ny avhengighet: `node:crypto` og global `fetch`.
 *
 * ENKELTHETER SOM ER LÅST AV DESIGNEN (og testene):
 *  - PKCE `S256` er obligatorisk og kan ikke velges bort; `plain` finnes ikke i koden. Discovery MÅ annonsere S256 (ellers `pkce_s256_unsupported` før noe forsøk startes).
 *  - `state` og `nonce` (256 bit) og `code_verifier` (384 bit) genereres her og returneres til kalleren som `LoginAttemptSecrets`; kalleren lagrer dem server-side (enkeltbruk, TTL, bundet til nettleseren).
 *  - `redirect_uri` må være EKSAKT lik en oppføring i allowlisten (ingen normalisering, ingen prefiks-/vertsmatch): klienten sender aldri en `redirect_uri` den ikke har i konfigurasjonen.
 *  - `iss` i autorisasjonssvaret (RFC 9207) kreves når IdP-en annonserer den, og må i alle tilfeller være lik utstederen når den er med (mix-up-forsvar).
 *  - Tokenendepunktet kalles med tidsavbrudd, størrelsesgrense og `redirect: "error"`; feil bærer kun en lukket kode (aldri tokens, aldri svarkropp, aldri klienthemmelighet).
 *  - Klienthemmeligheten (konfidensiell klient) hentes via `clientSecret()` VED HVERT KALL (vault-referanse; rotasjon virker umiddelbart) og finnes aldri i konfigurasjonsobjektet. Offentlig klient + PKCE er standard.
 *  - Resultatet er en `IdentityAssertion` (kun bevis): roller/grupper/organisasjons-claims leses ikke (D-MC-26).
 */
export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  /** Eksakt allowlist; første = standard. https, eller http mot loopback (utvikling). */
  redirectUris: readonly string[];
  scopes?: readonly string[];
  allowedAlgs?: readonly JwsAlg[];
  clockSkewSeconds?: number;
  maxLifetimeSeconds?: number;
  maxIssuedAgeSeconds?: number;
  /** `max_age` (sekunder): ber IdP-en om fersk autentisering og krever `auth_time` som er ferskere. */
  maxAuthAgeSeconds?: number;
  acrValues?: readonly string[];
  authStrength?: AuthStrengthPolicy;
  tokenEndpointAuthMethod?: "none" | "client_secret_basic" | "client_secret_post";
  /** Hemmeligheten leses ved hvert tokenkall; `undefined`/tom = konfigurasjonsfeil (aldri en stille nedgradering til offentlig klient). */
  clientSecret?: () => Promise<string | undefined>;
  /** Ekstra tillatte verter for endepunktene (utover utsteder-verten). */
  endpointHosts?: readonly string[];
  /** KUN tester: tillat http mot loopback for IdP-endepunktene. Produksjonskoblingen setter den aldri. */
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  discovery?: { maxAgeMs?: number; maxStaleMs?: number; minRefreshIntervalMs?: number };
  jwks?: { maxAgeMs?: number; maxStaleMs?: number; minRefreshIntervalMs?: number };
  fetch?: FetchLike;
  now?: () => number;
}

export class OidcConfigError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`oidc_config_invalid: ${reasons.join(",")}`);
    this.name = "OidcConfigError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const ACR_TOKEN = /^[\x21-\x7E]{1,256}$/;
const DEFAULTS = {
  scopes: ["openid"] as readonly string[],
  allowedAlgs: ["RS256", "ES256"] as readonly JwsAlg[],
  clockSkewSeconds: 30,
  maxLifetimeSeconds: 86_400,
  maxIssuedAgeSeconds: 300,
  timeoutMs: 5_000,
  maxResponseBytes: 128 * 1024,
  discoveryMaxAgeMs: 60 * 60 * 1000,
  discoveryMaxStaleMs: 24 * 60 * 60 * 1000,
  discoveryMinRefreshIntervalMs: 30_000,
  jwksMaxAgeMs: 60 * 60 * 1000,
  jwksMaxStaleMs: 24 * 60 * 60 * 1000,
  jwksMinRefreshIntervalMs: 30_000
};

export interface ResolvedOidcConfig {
  issuer: string;
  clientId: string;
  redirectUris: readonly string[];
  scopes: readonly string[];
  allowedAlgs: readonly JwsAlg[];
  clockSkewSeconds: number;
  maxLifetimeSeconds: number;
  maxIssuedAgeSeconds: number;
  maxAuthAgeSeconds: number | undefined;
  acrValues: readonly string[];
  authStrength: AuthStrengthPolicy;
  method: "none" | "client_secret_basic" | "client_secret_post";
  clientSecret: (() => Promise<string | undefined>) | undefined;
  policy: EndpointPolicy;
  timeoutMs: number;
  maxResponseBytes: number;
}

const inRange = (value: number, min: number, max: number): boolean => Number.isInteger(value) && value >= min && value <= max;

/** Validerer og fyller inn standardverdier. Kaster `OidcConfigError` med statiske årsaksnavn (aldri verdier) - slik at en feilkonfigurasjon stopper oppstarten tydelig uten å lekke noe. */
export function resolveOidcConfig(config: OidcClientConfig): ResolvedOidcConfig {
  const reasons: string[] = [];
  const insecure = config.allowInsecureLoopback === true;
  let issuerUrl: URL | undefined;
  try {
    issuerUrl = new URL(config.issuer);
  } catch {
    reasons.push("issuer_invalid");
  }
  if (issuerUrl !== undefined) {
    const secure = issuerUrl.protocol === "https:";
    const loopbackHttp = insecure && issuerUrl.protocol === "http:" && LOOPBACK_HOSTS.has(issuerUrl.hostname);
    if (!secure && !loopbackHttp) reasons.push("issuer_not_https");
    if (issuerUrl.search !== "" || issuerUrl.hash !== "" || issuerUrl.username !== "" || issuerUrl.password !== "") reasons.push("issuer_has_query_or_credentials");
  }
  if (typeof config.clientId !== "string" || !/^[\x21-\x7E]{1,256}$/.test(config.clientId)) reasons.push("client_id_invalid");

  const redirectUris = config.redirectUris ?? [];
  if (redirectUris.length < 1 || redirectUris.length > 8 || new Set(redirectUris).size !== redirectUris.length) reasons.push("redirect_uris_invalid");
  for (const uri of redirectUris) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(uri);
    } catch {
      reasons.push("redirect_uri_invalid");
      continue;
    }
    const okScheme = parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname));
    if (!okScheme || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "" || uri.includes("*")) reasons.push("redirect_uri_not_allowed_form");
  }

  const scopes = config.scopes ?? DEFAULTS.scopes;
  if (!scopes.includes("openid") || scopes.length > 8 || !scopes.every((s) => SCOPE_TOKEN.test(s))) reasons.push("scopes_invalid");
  const allowedAlgs = config.allowedAlgs ?? DEFAULTS.allowedAlgs;
  if (allowedAlgs.length === 0 || !allowedAlgs.every((a) => a === "RS256" || a === "ES256")) reasons.push("algs_invalid");
  const clockSkewSeconds = config.clockSkewSeconds ?? DEFAULTS.clockSkewSeconds;
  if (!inRange(clockSkewSeconds, 0, 120)) reasons.push("clock_skew_invalid");
  const maxLifetimeSeconds = config.maxLifetimeSeconds ?? DEFAULTS.maxLifetimeSeconds;
  if (!inRange(maxLifetimeSeconds, 60, 604_800)) reasons.push("max_lifetime_invalid");
  const maxIssuedAgeSeconds = config.maxIssuedAgeSeconds ?? DEFAULTS.maxIssuedAgeSeconds;
  if (!inRange(maxIssuedAgeSeconds, 30, 3_600)) reasons.push("max_issued_age_invalid");
  if (config.maxAuthAgeSeconds !== undefined && !inRange(config.maxAuthAgeSeconds, 1, 31_536_000)) reasons.push("max_auth_age_invalid");
  const acrValues = config.acrValues ?? [];
  if (acrValues.length > 8 || !acrValues.every((v) => ACR_TOKEN.test(v))) reasons.push("acr_values_invalid");
  const timeoutMs = config.timeoutMs ?? DEFAULTS.timeoutMs;
  if (!inRange(timeoutMs, 200, 60_000)) reasons.push("timeout_invalid");
  const maxResponseBytes = config.maxResponseBytes ?? DEFAULTS.maxResponseBytes;
  if (!inRange(maxResponseBytes, 1024, 1024 * 1024)) reasons.push("max_response_invalid");

  const authStrengthParsed = AuthStrengthPolicySchema.safeParse(config.authStrength ?? DEFAULT_AUTH_STRENGTH_POLICY);
  if (!authStrengthParsed.success) reasons.push("auth_strength_policy_invalid");

  const method = config.tokenEndpointAuthMethod ?? "none";
  if (method !== "none" && method !== "client_secret_basic" && method !== "client_secret_post") reasons.push("auth_method_invalid");
  if (method === "none" && config.clientSecret !== undefined) reasons.push("secret_without_confidential_method");
  if (method !== "none" && config.clientSecret === undefined) reasons.push("confidential_method_without_secret");

  const hosts = new Set<string>();
  if (issuerUrl !== undefined) hosts.add(hostKey(issuerUrl));
  for (const entry of config.endpointHosts ?? []) {
    const normalized = normalizeHostEntry(entry);
    if (normalized === undefined) reasons.push("endpoint_host_invalid");
    else hosts.add(normalized);
  }

  if (reasons.length > 0) throw new OidcConfigError([...new Set(reasons)]);
  return {
    issuer: config.issuer,
    clientId: config.clientId,
    redirectUris,
    scopes,
    allowedAlgs,
    clockSkewSeconds,
    maxLifetimeSeconds,
    maxIssuedAgeSeconds,
    maxAuthAgeSeconds: config.maxAuthAgeSeconds,
    acrValues,
    authStrength: AuthStrengthPolicySchema.parse(config.authStrength ?? DEFAULT_AUTH_STRENGTH_POLICY),
    method,
    clientSecret: config.clientSecret,
    policy: { allowedHosts: hosts, allowInsecureLoopback: insecure },
    timeoutMs,
    maxResponseBytes
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class OidcIdentityProvider implements IdentityProviderAdapter {
  readonly kind = "oidc" as const;
  readonly issuer: string;
  private readonly config: ResolvedOidcConfig;
  private readonly discovery: DiscoveryClient;
  private readonly jwks: JwksCache;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(config: OidcClientConfig) {
    this.config = resolveOidcConfig(config);
    this.issuer = this.config.issuer;
    this.fetchImpl = config.fetch ?? fetch;
    this.now = config.now ?? Date.now;
    const limits = { timeoutMs: this.config.timeoutMs, maxBytes: this.config.maxResponseBytes };
    this.discovery = new DiscoveryClient({
      issuer: this.config.issuer, policy: this.config.policy, limits, fetchImpl: this.fetchImpl, now: this.now, allowedAlgs: this.config.allowedAlgs,
      maxAgeMs: config.discovery?.maxAgeMs ?? DEFAULTS.discoveryMaxAgeMs, maxStaleMs: config.discovery?.maxStaleMs ?? DEFAULTS.discoveryMaxStaleMs,
      minRefreshIntervalMs: config.discovery?.minRefreshIntervalMs ?? DEFAULTS.discoveryMinRefreshIntervalMs
    });
    this.jwks = new JwksCache({
      discovery: () => this.discovery.get(), limits, fetchImpl: this.fetchImpl, now: this.now,
      maxAgeMs: config.jwks?.maxAgeMs ?? DEFAULTS.jwksMaxAgeMs, maxStaleMs: config.jwks?.maxStaleMs ?? DEFAULTS.jwksMaxStaleMs, minRefreshIntervalMs: config.jwks?.minRefreshIntervalMs ?? DEFAULTS.jwksMinRefreshIntervalMs
    });
  }

  /** Diagnostikk/tester: antall JWKS-hentinger over nettverket. */
  get jwksRefreshes(): number {
    return this.jwks.refreshes;
  }

  async beginLogin(input: BeginLoginInput): Promise<BeginLoginResult> {
    try {
      if (!this.config.redirectUris.includes(input.redirectUri)) throw new IdpError("redirect_uri_not_allowed");
      const discovery = await this.discovery.get();
      const attempt: LoginAttemptSecrets = {
        state: generateOpaqueToken(),
        nonce: generateOpaqueToken(),
        codeVerifier: generateCodeVerifier(),
        redirectUri: input.redirectUri,
        createdAtMs: this.now()
      };
      const url = new URL(discovery.authorizationEndpoint.toString());
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", this.config.clientId);
      url.searchParams.set("redirect_uri", attempt.redirectUri);
      url.searchParams.set("scope", this.config.scopes.join(" "));
      url.searchParams.set("state", attempt.state);
      url.searchParams.set("nonce", attempt.nonce);
      url.searchParams.set("code_challenge", codeChallengeS256(attempt.codeVerifier));
      url.searchParams.set("code_challenge_method", PKCE_METHOD);
      if (this.config.maxAuthAgeSeconds !== undefined) url.searchParams.set("max_age", String(this.config.maxAuthAgeSeconds));
      if (this.config.acrValues.length > 0) url.searchParams.set("acr_values", this.config.acrValues.join(" "));
      return { ok: true, authorizationUrl: url.toString(), attempt };
    } catch (err) {
      return { ok: false, code: failureCodeOf(err) };
    }
  }

  async completeLogin(input: CompleteLoginInput): Promise<CompleteLoginResult> {
    try {
      return { ok: true, assertion: await this.complete(input.attempt, input.callback) };
    } catch (err) {
      return { ok: false, code: failureCodeOf(err) };
    }
  }

  private async complete(attempt: LoginAttemptSecrets, callback: IdpCallbackParams) {
    if (!this.config.redirectUris.includes(attempt.redirectUri)) throw new IdpError("redirect_uri_not_allowed");
    if (typeof callback.state !== "string" || !safeEqual(callback.state, attempt.state)) throw new IdpError("state_mismatch");
    if (callback.error !== undefined) throw new IdpError("callback_error");
    const code = callback.code;
    if (typeof code !== "string" || code.length === 0 || code.length > 2048 || /\s/.test(code)) throw new IdpError("callback_params_invalid");
    const discovery = await this.discovery.get();
    if (callback.iss !== undefined ? callback.iss !== this.config.issuer : discovery.issParameterSupported) throw new IdpError("callback_issuer_mismatch");
    const tokens = await this.exchangeCode(discovery, code, attempt);
    return verifyIdToken(tokens.idToken, {
      issuer: this.config.issuer,
      clientId: this.config.clientId,
      nonce: attempt.nonce,
      allowedAlgs: this.config.allowedAlgs,
      nowMs: this.now(),
      clockSkewSeconds: this.config.clockSkewSeconds,
      maxLifetimeSeconds: this.config.maxLifetimeSeconds,
      maxIssuedAgeSeconds: this.config.maxIssuedAgeSeconds,
      attemptCreatedAtMs: attempt.createdAtMs,
      ...(tokens.accessToken !== undefined ? { accessToken: tokens.accessToken } : {}),
      ...(this.config.maxAuthAgeSeconds !== undefined ? { maxAuthAgeSeconds: this.config.maxAuthAgeSeconds } : {}),
      authStrength: this.config.authStrength,
      keys: (kid, alg) => this.jwks.getKey(kid, alg)
    });
  }

  private async exchangeCode(discovery: DiscoveryDocument, code: string, attempt: LoginAttemptSecrets): Promise<{ idToken: string; accessToken: string | undefined }> {
    const tokenUrl = parseEndpointUrl(discovery.tokenEndpoint.toString(), this.config.policy);
    if (tokenUrl === undefined) throw new IdpError("endpoint_not_allowed");
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: attempt.redirectUri, code_verifier: attempt.codeVerifier });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (this.config.method === "none") {
      form.set("client_id", this.config.clientId);
    } else {
      const secret = await this.config.clientSecret?.();
      if (typeof secret !== "string" || secret.length === 0) throw new IdpError("config_invalid");
      if (this.config.method === "client_secret_basic") {
        headers["authorization"] = `Basic ${Buffer.from(`${formEncode(this.config.clientId)}:${formEncode(secret)}`).toString("base64")}`;
      } else {
        form.set("client_id", this.config.clientId);
        form.set("client_secret", secret);
      }
    }
    const response = await requestJson(tokenUrl, { method: "POST", headers, body: form.toString() }, { timeoutMs: this.config.timeoutMs, maxBytes: this.config.maxResponseBytes }, this.fetchImpl);
    if (response.status >= 400 && response.status < 500 && response.status !== 429) throw new IdpError("token_exchange_rejected");
    if (response.status !== 200) throw new IdpError("idp_unavailable");
    const body = response.json;
    if (!isRecord(body)) throw new IdpError("idp_response_invalid");
    const tokenType = body["token_type"];
    if (tokenType !== undefined && !(typeof tokenType === "string" && tokenType.toLowerCase() === "bearer")) throw new IdpError("idp_response_invalid");
    const idToken = body["id_token"];
    if (typeof idToken !== "string" || idToken.length === 0) throw new IdpError("id_token_missing");
    const accessToken = body["access_token"];
    if (accessToken !== undefined && (typeof accessToken !== "string" || accessToken.length === 0 || accessToken.length > 16_384)) throw new IdpError("idp_response_invalid");
    return { idToken, accessToken };
  }
}

/** RFC 6749 §2.3.1: klient-id og hemmelighet er `application/x-www-form-urlencoded`-kodet FØR base64 i Basic-headeren. */
function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

export function createOidcIdentityProvider(config: OidcClientConfig): OidcIdentityProvider {
  return new OidcIdentityProvider(config);
}
