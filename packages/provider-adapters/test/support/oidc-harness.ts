import type { CompleteLoginResult, IdpCallbackParams, BeginLoginResult, LoginAttemptSecrets } from "@jarvis/contracts";
import { OidcIdentityProvider, type OidcClientConfig } from "../../src/oidc/index.ts";
import type { FakeIdp } from "./fake-idp.ts";

/**
 * WP-MC1a: felles sele for klient-/conformance-testene: bygger en klient mot en fake IdP og kjører «nettleser-etappen» (authorize -> callback-parametre). Kun testhjelper.
 */
export function clientFor(idp: FakeIdp, over: Partial<OidcClientConfig> = {}): OidcIdentityProvider {
  return new OidcIdentityProvider({
    issuer: idp.issuer,
    clientId: idp.clientId,
    redirectUris: idp.redirectUris,
    allowInsecureLoopback: true,
    timeoutMs: 1500,
    jwks: { minRefreshIntervalMs: 0 },
    // standardklienten i testene demper ikke discovery-hentingen (demping testes eksplisitt i wpmc1a-oidc-http/-client med `minRefreshIntervalMs: 30_000`)
    discovery: { minRefreshIntervalMs: 0 },
    ...over
  });
}

export function resetIdp(idp: FakeIdp): void {
  idp.override = {};
  idp.claims = undefined;
  idp.sign = undefined;
  idp.header = {};
  idp.user = { sub: "fake-user-1", acr: "phr", amr: ["hwk"] };
  idp.requests.length = 0;
  idp.tokenCalls = 0;
}

export function callbackParamsOf(location: string | undefined): IdpCallbackParams {
  if (location === undefined) return {};
  const url = new URL(location);
  const get = (name: string): string | undefined => url.searchParams.get(name) ?? undefined;
  const code = get("code");
  const state = get("state");
  const error = get("error");
  const iss = get("iss");
  return { ...(code !== undefined ? { code } : {}), ...(state !== undefined ? { state } : {}), ...(error !== undefined ? { error } : {}), ...(iss !== undefined ? { iss } : {}) };
}

export interface LoginRun {
  begun: BeginLoginResult;
  attempt?: LoginAttemptSecrets;
  params?: IdpCallbackParams;
  done?: CompleteLoginResult;
}

/** begin -> «nettleseren» åpner authorize hos IdP-en -> complete med det IdP-en sendte tilbake. `tweak` kan endre forsøket/parametrene (for å simulere angrep) før complete. */
export async function runLogin(
  client: OidcIdentityProvider,
  idp: FakeIdp,
  tweak: { attempt?: (a: LoginAttemptSecrets) => LoginAttemptSecrets; params?: (p: IdpCallbackParams) => IdpCallbackParams; redirectUri?: string } = {}
): Promise<LoginRun> {
  const begun = await client.beginLogin({ redirectUri: tweak.redirectUri ?? (idp.redirectUris[0] as string) });
  if (!begun.ok) return { begun };
  const { location } = await idp.browse(begun.authorizationUrl);
  const params = tweak.params ? tweak.params(callbackParamsOf(location)) : callbackParamsOf(location);
  const attempt = tweak.attempt ? tweak.attempt(begun.attempt) : begun.attempt;
  const done = await client.completeLogin({ attempt, callback: params });
  return { begun, attempt, params, done };
}

export function failureOf(run: LoginRun): string {
  if (!run.begun.ok) return run.begun.code;
  if (run.done === undefined) return "NOT_COMPLETED";
  return run.done.ok ? "NO_ERROR" : run.done.code;
}
