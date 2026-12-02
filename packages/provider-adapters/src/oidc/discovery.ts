import { IdpError } from "./errors.ts";
import { parseEndpointUrl, requestJson, type EndpointPolicy, type FetchLike, type HttpLimits } from "./http.ts";
import type { JwsAlg } from "./jwk.ts";

/**
 * WP-MC1a K2: OpenID Connect Discovery (`/.well-known/openid-configuration`). Dokumentet er IdP-ens påstand om sine egne endepunkter og vurderes derfor ubetrodd:
 *   - `issuer` i dokumentet må være EKSAKT lik den konfigurerte utstederen (OIDC Discovery §4.3: ellers kan en annen utsteder utgi seg for denne; ingen normalisering, ingen skråstrek-toleranse);
 *   - hvert endepunkt må bestå `EndpointPolicy` (https, vert i allowlisten): et dokument kan ikke peke tokenforespørselen (kode + PKCE-verifier + evt. klienthemmelighet) til en vilkårlig vert;
 *   - PKCE `S256` MÅ annonseres (`code_challenge_methods_supported`): uten det kan vi ikke vite at IdP-en håndhever PKCE, og vi nekter å starte et forsøk (fail closed; aldri `plain`);
 *   - `response_types_supported` (hvis oppgitt) må ha `code`, `grant_types_supported` (hvis oppgitt) `authorization_code`, og `id_token_signing_alg_values_supported` (hvis oppgitt) må dele minst én algoritme med allowlisten.
 * Dokumentet caches (`maxAgeMs`); er IdP-en nede brukes den siste gode kopien til `maxStaleMs` (stale-if-error), deretter feiler alt lukket (`idp_unavailable`).
 * REFRESH-RATE (`minRefreshIntervalMs`, A-LOW-3 / B-L2; som `JwksCache`): høyst ÉN utgående henting per intervall, uansett utfall. `/auth/oidc/start` er uautentisert, så uten dette ville hvert kall mot en død (eller fiendtlig treg) IdP gi
 * en utgående forespørsel med opptil 5 s tidsavbrudd. Innenfor intervallet gjøres INGEN ny henting: siste gode dokument brukes kun hvis forrige feil var et AVBRUDD (og dokumentet ikke er eldre enn stale-grensen); en valideringsfeil
 * (feil utsteder, ingen S256, ...) og en utløpt stale-grense gir SAMME lukkede feilkode igjen, uten nytt kall. Samtidige hentinger slås sammen (single-flight).
 */
export interface DiscoveryDocument {
  issuer: string;
  authorizationEndpoint: URL;
  tokenEndpoint: URL;
  jwksUri: URL;
  /** RFC 9207: IdP-en sender `iss` i autorisasjonssvaret, og klienten MÅ da kreve det. */
  issParameterSupported: boolean;
}

export interface DiscoveryDeps {
  issuer: string;
  policy: EndpointPolicy;
  limits: HttpLimits;
  fetchImpl: FetchLike;
  now: () => number;
  allowedAlgs: readonly JwsAlg[];
  maxAgeMs: number;
  maxStaleMs: number;
  /** Høyst én utgående henting per intervall, uansett utfall (A-LOW-3). 0 = ingen demping (kun tester; klienten bruker 30 s som standard). */
  minRefreshIntervalMs: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** stale-if-error gjelder kun et NETTVERKSproblem (IdP nede), aldri et dokument som feilet validering (det er en annen feil enn «utilgjengelig»). */
const isTransient = (err: unknown): boolean => err instanceof IdpError && (err.code === "idp_unavailable" || err.code === "idp_timeout" || err.code === "idp_response_too_large");

export class DiscoveryClient {
  private cached: { doc: DiscoveryDocument; fetchedAt: number } | undefined;
  private inflight: Promise<DiscoveryDocument> | undefined;
  private lastAttemptAt: number | undefined;
  private lastFailure: IdpError | undefined;

  constructor(private readonly deps: DiscoveryDeps) {}

  async get(): Promise<DiscoveryDocument> {
    const now = this.deps.now();
    if (this.cached !== undefined && now - this.cached.fetchedAt < this.deps.maxAgeMs) return this.cached.doc;
    if (this.inflight === undefined && this.lastAttemptAt !== undefined) {
      const sinceLastAttempt = now - this.lastAttemptAt;
      // en klokke som har gått bakover (sinceLastAttempt < 0) demper aldri for alltid
      if (sinceLastAttempt >= 0 && sinceLastAttempt < this.deps.minRefreshIntervalMs) return this.recentAttempt(now);
    }
    try {
      return await this.refresh();
    } catch (err) {
      if (isTransient(err) && this.cached !== undefined && this.deps.now() - this.cached.fetchedAt < this.deps.maxStaleMs) return this.cached.doc;
      throw err;
    }
  }

  /** Et forsøk er gjort for kort tid siden: ingen ny henting. Siste gode dokument brukes kun hvis forrige feil var et AVBRUDD (eller det ikke var noen feil) og det ikke er eldre enn stale-grensen; ellers feiler det lukket med SISTE feil. */
  private recentAttempt(now: number): DiscoveryDocument {
    const cached = this.cached;
    if (cached !== undefined && now - cached.fetchedAt < this.deps.maxStaleMs && (this.lastFailure === undefined || isTransient(this.lastFailure))) return cached.doc;
    throw this.lastFailure ?? new IdpError("idp_unavailable");
  }

  private refresh(): Promise<DiscoveryDocument> {
    if (this.inflight === undefined) {
      this.lastAttemptAt = this.deps.now();
      this.inflight = this.load().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private async load(): Promise<DiscoveryDocument> {
    try {
      const location = parseEndpointUrl(`${this.deps.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, this.deps.policy);
      if (location === undefined) throw new IdpError("endpoint_not_allowed");
      const response = await requestJson(location, { method: "GET" }, this.deps.limits, this.deps.fetchImpl);
      if (response.status !== 200) throw new IdpError("idp_unavailable");
      const doc = this.validate(response.json);
      this.cached = { doc, fetchedAt: this.deps.now() };
      this.lastFailure = undefined;
      return doc;
    } catch (err) {
      this.lastFailure = err instanceof IdpError ? err : new IdpError("idp_unavailable");
      throw this.lastFailure;
    }
  }

  private validate(json: unknown): DiscoveryDocument {
    if (!isRecord(json)) throw new IdpError("idp_response_invalid");
    if (json["issuer"] !== this.deps.issuer) throw new IdpError("discovery_issuer_mismatch");
    const endpoint = (name: string): URL => {
      const raw = json[name];
      if (typeof raw !== "string") throw new IdpError("idp_response_invalid");
      const url = parseEndpointUrl(raw, this.deps.policy);
      if (url === undefined) throw new IdpError("endpoint_not_allowed");
      return url;
    };
    const authorizationEndpoint = endpoint("authorization_endpoint");
    const tokenEndpoint = endpoint("token_endpoint");
    const jwksUri = endpoint("jwks_uri");
    const includes = (name: string, value: string): boolean => {
      const list = json[name];
      return Array.isArray(list) && list.includes(value);
    };
    if (json["response_types_supported"] !== undefined && !includes("response_types_supported", "code")) throw new IdpError("config_invalid");
    if (json["grant_types_supported"] !== undefined && !includes("grant_types_supported", "authorization_code")) throw new IdpError("config_invalid");
    if (!includes("code_challenge_methods_supported", "S256")) throw new IdpError("pkce_s256_unsupported");
    const algs = json["id_token_signing_alg_values_supported"];
    if (algs !== undefined && !(Array.isArray(algs) && algs.some((a) => (this.deps.allowedAlgs as readonly unknown[]).includes(a)))) throw new IdpError("config_invalid");
    return { issuer: this.deps.issuer, authorizationEndpoint, tokenEndpoint, jwksUri, issParameterSupported: json["authorization_response_iss_parameter_supported"] === true };
  }
}
