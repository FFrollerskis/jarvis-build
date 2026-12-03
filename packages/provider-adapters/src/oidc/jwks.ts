import type { DiscoveryDocument } from "./discovery.ts";
import { IdpError } from "./errors.ts";
import { requestJson, type FetchLike, type HttpLimits } from "./http.ts";
import { parseJwks, type JwsAlg, type VerificationKey } from "./jwk.ts";

/**
 * WP-MC1a K2: JWKS-cache med tre eksplisitte grenser (en IdP som er treg, nede eller fiendtlig skal aldri gi hverken en åpen dør eller en stormløkke):
 *   - FERSK (`maxAgeMs`): innenfor dette brukes cachen uten nettverk;
 *   - STALE (`maxStaleMs`): er IdP-en utilgjengelig (nettverk/tidsavbrudd/for stor kropp) når cachen er utløpt, brukes siste gode nøkkelsett til denne grensen (en innloggingsflyt som allerede er i gang
 *     overlever et kort avbrudd); deretter feiler alt lukket (`idp_unavailable`). Et nøkkelsett som feiler VALIDERING (ikke nettverk) erstatter aldri det gode OG gir aldri stale-bruk: det er en feil, ikke et avbrudd;
 *   - REFRESH-RATE (`minRefreshIntervalMs`): høyst ÉN henting per intervall, uansett årsak (utløpt cache, ukjent `kid`, forrige feil). En angriper som sender tokens med tilfeldige kid-er kan dermed ikke bruke oss
 *     til å hamre IdP-ens JWKS-endepunkt, og en død IdP hamres ikke av hvert innloggingsforsøk. En legitim nøkkelrotasjon fanges ved neste tillatte henting. Samtidige hentinger slås sammen (single-flight).
 * Et vellykket sett ERSTATTER det forrige i sin helhet: en nøkkel som er fjernet hos IdP-en (kompromittert/rotert ut) slutter å gjelde ved neste henting.
 */
export interface JwksDeps {
  /** Gir discovery-dokumentet (og dermed `jwks_uri`). */
  discovery: () => Promise<DiscoveryDocument>;
  limits: HttpLimits;
  fetchImpl: FetchLike;
  now: () => number;
  maxAgeMs: number;
  maxStaleMs: number;
  minRefreshIntervalMs: number;
}

const isTransient = (err: IdpError): boolean => err.code === "idp_unavailable" || err.code === "idp_timeout" || err.code === "idp_response_too_large";

export class JwksCache {
  private keys = new Map<string, VerificationKey>();
  private fetchedAt: number | undefined;
  private lastAttemptAt: number | undefined;
  private lastFailure: IdpError | undefined;
  private inflight: Promise<void> | undefined;

  /** Antall nettverkshentinger så langt (diagnostikk og tester). */
  refreshes = 0;

  constructor(private readonly deps: JwksDeps) {}

  async getKey(kid: string, alg: JwsAlg): Promise<VerificationKey> {
    await this.ensureFresh();
    let key = this.keys.get(kid);
    if (key === undefined && (this.inflight !== undefined || this.refreshAllowed())) {
      await this.refreshOrKeepStale();
      key = this.keys.get(kid);
    }
    if (key === undefined || key.alg !== alg) throw new IdpError("id_token_key_unknown");
    return key;
  }

  private refreshAllowed(): boolean {
    return this.lastAttemptAt === undefined || this.deps.now() - this.lastAttemptAt >= this.deps.minRefreshIntervalMs;
  }

  private async ensureFresh(): Promise<void> {
    if (this.inflight !== undefined) {
      try {
        await this.inflight;
      } catch {
        // utfallet leses fra `lastFailure` under
      }
    }
    const now = this.deps.now();
    if (this.fetchedAt !== undefined && now - this.fetchedAt < this.deps.maxAgeMs) return;
    if (this.refreshAllowed()) {
      await this.refreshOrKeepStale();
      return;
    }
    // Et forsøk er nylig gjort: bruk siste gode sett kun hvis forrige feil var et AVBRUDD (eller det ikke var noen feil) og settet ikke er eldre enn stale-grensen; ellers feil lukket.
    const usable = this.fetchedAt !== undefined && now - this.fetchedAt < this.deps.maxStaleMs && (this.lastFailure === undefined || isTransient(this.lastFailure));
    if (!usable) throw this.lastFailure ?? new IdpError("idp_unavailable");
  }

  private async refreshOrKeepStale(): Promise<void> {
    try {
      await this.refresh();
    } catch (err) {
      const failure = err instanceof IdpError ? err : new IdpError("idp_unavailable");
      const withinStale = this.fetchedAt !== undefined && this.deps.now() - this.fetchedAt < this.deps.maxStaleMs;
      if (isTransient(failure) && withinStale) return;
      throw failure;
    }
  }

  private refresh(): Promise<void> {
    if (this.inflight === undefined) {
      this.lastAttemptAt = this.deps.now();
      this.refreshes += 1;
      this.inflight = this.load().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private async load(): Promise<void> {
    try {
      const discovery = await this.deps.discovery();
      const response = await requestJson(discovery.jwksUri, { method: "GET" }, this.deps.limits, this.deps.fetchImpl);
      if (response.status !== 200) throw new IdpError("idp_unavailable");
      const parsed = parseJwks(response.json);
      if (parsed === undefined) throw new IdpError("idp_response_invalid");
      this.keys = parsed.keys;
      this.fetchedAt = this.deps.now();
      this.lastFailure = undefined;
    } catch (err) {
      this.lastFailure = err instanceof IdpError ? err : new IdpError("idp_unavailable");
      throw this.lastFailure;
    }
  }
}
