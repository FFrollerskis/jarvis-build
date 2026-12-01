import { describe, expect, it } from "vitest";
import { OidcIdentityProvider, parseJwks } from "../../src/oidc/index.ts";

/**
 * WP-MC1a K9: conformance-suiten for en OIDC-IdP, uavhengig av hvilken IdP det er. Den kjører de IKKE-interaktive kontrollene som enhver IdP bak `IdentityProviderAdapter` må bestå: discovery (eksakt utsteder,
 * https-endepunkter, PKCE S256 annonsert, `code`-flyt, signaturalgoritme vi støtter), JWKS (parsbart, `kid` på hver brukbar nøkkel, kun RS256/ES256-nøkler uten private felt) og at klienten kan bygge en korrekt
 * autorisasjonsadresse (S256, state, nonce, eksakt redirect_uri, vertsbinding til discovery). Den INTERAKTIVE delen (selve innloggingen med passkey/MFA hos en ekte IdP) kan ikke automatiseres her: den kjøres
 * mot fake-IdP-en (`wpmc1a-oidc-client.test.ts`) og er en eierhandling mot den ekte IdP-en (`NOT VERIFIED`, se runbooken).
 * Kontrollene er vanlige funksjoner (`conformanceChecks`) slik at en meta-test kan bevise at suiten FEILER mot en IdP som bryter reglene.
 */
export interface ConformanceTarget {
  issuer: string;
  clientId: string;
  redirectUri: string;
  /** KUN fake-IdP-en på loopback. En ekte utsteder skal alltid være https. */
  allowInsecureLoopback: boolean;
}

async function fetchJson(url: string): Promise<{ status: number; type: string; json: Record<string, unknown> }> {
  const response = await fetch(url, { redirect: "error", headers: { accept: "application/json" } });
  return { status: response.status, type: response.headers.get("content-type") ?? "", json: (await response.json()) as Record<string, unknown> };
}

const discoveryUrl = (t: ConformanceTarget): string => `${t.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;

export const conformanceChecks: ReadonlyArray<{ name: string; run: (t: ConformanceTarget) => Promise<void> }> = [
  {
    name: "discovery: 200 JSON med eksakt utsteder, https-endepunkter og code-flyt",
    run: async (t) => {
      const res = await fetchJson(discoveryUrl(t));
      expect(res.status).toBe(200);
      expect(res.type.toLowerCase()).toContain("json");
      expect(res.json["issuer"]).toBe(t.issuer);
      for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
        const value = res.json[field];
        expect(typeof value, field).toBe("string");
        const url = new URL(value as string);
        expect(url.username + url.password + url.hash, `${field}: ingen innlogging/fragment`).toBe("");
        if (!t.allowInsecureLoopback) expect(url.protocol, `${field} må være https`).toBe("https:");
      }
      if (res.json["response_types_supported"] !== undefined) expect(res.json["response_types_supported"]).toContain("code");
      if (res.json["grant_types_supported"] !== undefined) expect(res.json["grant_types_supported"]).toContain("authorization_code");
    }
  },
  {
    name: "discovery: PKCE S256 er annonsert, og minst én støttet id_token-algoritme (RS256/ES256) er annonsert",
    run: async (t) => {
      const { json } = await fetchJson(discoveryUrl(t));
      expect(json["code_challenge_methods_supported"], "S256 må annonseres: ellers nekter klienten å starte").toContain("S256");
      const algs = json["id_token_signing_alg_values_supported"] as string[] | undefined;
      expect(Array.isArray(algs)).toBe(true);
      expect(algs!.some((a) => a === "RS256" || a === "ES256")).toBe(true);
    }
  },
  {
    name: "JWKS: parsbart, minst én brukbar RS256/ES256-nøkkel, alle brukbare nøkler har kid og ingen privat felt",
    run: async (t) => {
      const { json } = await fetchJson(discoveryUrl(t));
      const { json: jwks } = await fetchJson(json["jwks_uri"] as string);
      const parsed = parseJwks(jwks);
      expect(parsed, "ingen brukbar signaturnøkkel i JWKS").toBeDefined();
      expect(parsed!.keys.size).toBeGreaterThanOrEqual(1);
      for (const key of jwks["keys"] as Array<Record<string, unknown>>) for (const secret of ["d", "p", "q", "dp", "dq", "qi", "k"]) expect(secret in key, `privat felt ${secret} i en offentlig JWKS`).toBe(false);
      for (const key of parsed!.keys.values()) expect(["RS256", "ES256"]).toContain(key.alg);
    }
  },
  {
    name: "klienten bygger en korrekt autorisasjonsadresse: S256, state, nonce, eksakt redirect_uri og endepunktet fra discovery",
    run: async (t) => {
      const client = new OidcIdentityProvider({ issuer: t.issuer, clientId: t.clientId, redirectUris: [t.redirectUri], allowInsecureLoopback: t.allowInsecureLoopback, timeoutMs: 8_000 });
      const begun = await client.beginLogin({ redirectUri: t.redirectUri });
      expect(begun.ok, begun.ok ? "" : begun.code).toBe(true);
      if (!begun.ok) return;
      const url = new URL(begun.authorizationUrl);
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("client_id")).toBe(t.clientId);
      expect(url.searchParams.get("redirect_uri")).toBe(t.redirectUri);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(url.searchParams.get("state")).toBe(begun.attempt.state);
      expect(url.searchParams.get("nonce")).toBe(begun.attempt.nonce);
      expect(url.searchParams.get("scope")).toContain("openid");
      const { json } = await fetchJson(discoveryUrl(t));
      expect(url.origin + url.pathname).toBe(json["authorization_endpoint"]);
    }
  }
];

export function registerIdpConformance(label: string, target: () => ConformanceTarget, options: { skip?: boolean } = {}): void {
  const suite = options.skip ? describe.skip : describe;
  suite(`IdP-conformance (${label})`, () => {
    for (const check of conformanceChecks) it(check.name, () => check.run(target()));
  });
}
