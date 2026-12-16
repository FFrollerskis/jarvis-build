import type { ConnectionInvalidationSink, ConnectionInvalidationTarget } from "@jarvis/core";

/**
 * WP-MC6a (K5 pkt. 3, A6): cache-sinkene api- og worker-prosessene kobler til `ConnectionInvalidator` (kjernen kjenner ikke cachene; regel 3). Hver sink er et tynt, IDEMPOTENT adapter mot en cache som FINNES i prosessen, og aldri leser eller returnerer en verdi:
 *  - `identity_cache`: `InfisicalMachineIdentityProvider.invalidateTenant` (bufrede identitetstokens for tenanten; miljøet når raden lot seg tolke, ellers hele tenanten);
 *  - `oauth_token_cache`: `invalidateAllAccessTokenCaches` (OAuth-tokencachene er prosessbrede; en ny utveksling skjer ved neste bruk);
 *  - `connector_health_cache`: `ToolGateway.health` (BO-03; verktøy-id-ene til connectoren, eller HELE kartet når connectoren er ukjent: aldri smalere);
 *  - `github_token_cache`: `GitHubAppAuth.invalidate` (installasjonstokenet; kun for `github`, eller når connectoren er ukjent).
 * En sink som kaster eller ikke svarer i tide gjør tilbakekallingen SYNLIG som delvis (`ConnectionInvalidator`), aldri et stille «ok». Hva som IKKE er dekket (en CLI-prosess har ingen cacher; vendor-side token-revokering) står i runbooken.
 */
export const IDENTITY_CACHE_SINK = "identity_cache";
export const OAUTH_TOKEN_CACHE_SINK = "oauth_token_cache";
export const CONNECTOR_HEALTH_CACHE_SINK = "connector_health_cache";
export const GITHUB_TOKEN_CACHE_SINK = "github_token_cache";

export function identityCacheSink(provider: { invalidateTenant(tenantId: string, environment?: string): number }): ConnectionInvalidationSink {
  return {
    name: IDENTITY_CACHE_SINK,
    invalidate: (target: ConnectionInvalidationTarget): void => {
      provider.invalidateTenant(target.tenant_id, ...(target.environment !== null ? [target.environment] : []));
    }
  };
}

export function oauthTokenCacheSink(invalidateAll: () => unknown): ConnectionInvalidationSink {
  return {
    name: OAUTH_TOKEN_CACHE_SINK,
    invalidate: (): void => {
      invalidateAll();
    }
  };
}

/** `health` er `ToolGateway.health` (tool_id -> tilstand). Kjente verktøy-id-er slettes enkeltvis; ingen kjente (en rad som ikke lot seg tolke) tømmer hele kartet. */
export function connectorHealthCacheSink(health: { delete(key: string): boolean; clear(): void }): ConnectionInvalidationSink {
  return {
    name: CONNECTOR_HEALTH_CACHE_SINK,
    invalidate: (target: ConnectionInvalidationTarget): void => {
      if (target.tool_ids.length === 0) {
        health.clear();
        return;
      }
      for (const toolId of target.tool_ids) health.delete(toolId);
    }
  };
}

export function githubTokenCacheSink(app: { invalidate(): void }): ConnectionInvalidationSink {
  return {
    name: GITHUB_TOKEN_CACHE_SINK,
    invalidate: (target: ConnectionInvalidationTarget): void => {
      if (target.connector_id === null || target.connector_id === "github") app.invalidate();
    }
  };
}

/** Hva en prosess har av cacher (alt valgfritt: en prosess uten en cache registrerer ingen sink for den). */
export interface ProcessCaches {
  readonly identity?: { invalidateTenant(tenantId: string, environment?: string): number } | undefined;
  readonly oauth?: (() => unknown) | undefined;
  readonly health?: { delete(key: string): boolean; clear(): void } | undefined;
  readonly github?: { invalidate(): void } | undefined;
}

export function sinksForCaches(caches: ProcessCaches): ConnectionInvalidationSink[] {
  const sinks: ConnectionInvalidationSink[] = [];
  if (caches.identity !== undefined) sinks.push(identityCacheSink(caches.identity));
  if (caches.oauth !== undefined) sinks.push(oauthTokenCacheSink(caches.oauth));
  if (caches.health !== undefined) sinks.push(connectorHealthCacheSink(caches.health));
  if (caches.github !== undefined) sinks.push(githubTokenCacheSink(caches.github));
  return sinks;
}
