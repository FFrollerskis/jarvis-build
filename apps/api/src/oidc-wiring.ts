import type pg from "pg";
import {
  AuthStrengthPolicySchema, DEFAULT_AUTH_STRENGTH_POLICY, IdpAuthStrengthSchema, InvalidEnvValueError, envInt, type AuthStrengthPolicy, type IdentityContext, type IdpAuthStrength
} from "@jarvis/contracts";
import { IdentityProviderLinkService, OidcAttemptStore, OidcLoginService } from "@jarvis/core";
import { OidcConfigError, OidcIdentityProvider, type FetchLike, type JwsAlg, type OidcClientConfig } from "@jarvis/provider-adapters";
import type { OidcApiDeps, OidcCookieSpec } from "./oidc-routes.ts";

/**
 * WP-MC1a K5/K10: ÉN felles kobling av OIDC-innloggingen (api-only). Flagg `JARVIS_OIDC`: KUN den eksakte verdien `on` slår på (alt annet, også `true`/`ON`/` on`, er AV; en ikke-tom verdi som ikke er `on`/`off` meldes høyt
 * og tolkes som AV - aldri en stille aktivering). AV = `api: null`: ingen rute, ingen tjeneste, ingen nettverkstrafikk, ingen DB-tilgang (identisk med main).
 *
 * PÅ med ugyldig konfigurasjon = `invalid_config` (main.ts avslutter oppstarten med en tydelig melding, uten verdier): en halvferdig identitetskonfigurasjon skal aldri stille bli stående. IdP-en kontaktes ALDRI ved
 * oppstart (discovery/JWKS hentes ved første bruk), så et IdP-avbrudd hindrer ikke API-et i å starte og berører ikke eksisterende grant-sesjoner (K7).
 *
 * Konfigurasjon (alt ikke-hemmelig; `client_secret` finnes aldri her: `JARVIS_OIDC_CLIENT_SECRET_REF` er NAVNET på hemmeligheten i vaulten, som leses ved hvert tokenkall):
 *   JARVIS_OIDC_ISSUER, JARVIS_OIDC_CLIENT_ID, JARVIS_OIDC_REDIRECT_URIS (eksakt allowlist), JARVIS_OIDC_SCOPES (standard `openid`), JARVIS_OIDC_ALGS (standard `RS256,ES256`), JARVIS_OIDC_CLOCK_SKEW_SECONDS (30),
 *   JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS (86400), JARVIS_OIDC_MAX_AUTH_AGE_SECONDS (valgfri: `max_age` + `auth_time`-krav), JARVIS_OIDC_ACR_VALUES (valgfri), JARVIS_OIDC_AUTH_STRENGTH_MAP (JSON; standard =
 *   `DEFAULT_AUTH_STRENGTH_POLICY`), JARVIS_OIDC_MIN_AUTH_STRENGTH (`active` standard | `passive`), JARVIS_OIDC_ATTEMPT_TTL_SECONDS (300), JARVIS_OIDC_MAX_PENDING_ATTEMPTS (200), JARVIS_OIDC_ENDPOINT_HOSTS (valgfri ekstra
 *   verter), JARVIS_OIDC_AUDIT_TENANT_ID (standard eierens tenant).
 */
export const OIDC_FLAG = "JARVIS_OIDC";

export interface OidcWiringOptions {
  env: Record<string, string | undefined>;
  pool: pg.Pool;
  /** Eierens tenant: standard login-/revisjonstenant. */
  defaultAuditTenantId: string;
  /** Den suverene eier-porten (samme predikat som kontrollsentrene): kun den kan opprette/revokere IdP-koblinger i MC1a. */
  ownerGate: (identity: IdentityContext) => boolean;
  /** Vault-leseren (Infisical-primær, .env-fallback): kun for konfidensiell klient. */
  secrets: { get(ref: string): Promise<string | null | undefined> };
  /** KUN tester. */
  fetchImpl?: FetchLike;
  now?: () => number;
  /** KUN tester (fake IdP på loopback). Produksjonskoblingen i main.ts sender den aldri (kildevakt). */
  allowInsecureLoopback?: boolean;
}

export type OidcWiring =
  | { state: "off"; api: null; log: null }
  | { state: "invalid_flag"; api: null; log: Record<string, unknown> }
  | { state: "invalid_config"; api: null; reasons: string[]; log: Record<string, unknown> }
  | { state: "on"; api: OidcApiDeps; log: Record<string, unknown>; login: OidcLoginService; links: IdentityProviderLinkService };

interface ParsedEnv {
  issuer: string;
  clientId: string;
  clientSecretRef: string | undefined;
  redirectUris: string[];
  scopes: string[];
  algs: JwsAlg[];
  clockSkewSeconds: number;
  maxLifetimeSeconds: number;
  maxAuthAgeSeconds: number | undefined;
  acrValues: string[];
  authStrength: AuthStrengthPolicy;
  minAuthStrength: IdpAuthStrength;
  attemptTtlSeconds: number;
  maxPending: number;
  endpointHosts: string[];
  auditTenantId: string;
}

const list = (raw: string | undefined, separator: RegExp): string[] => (raw ?? "").split(separator).map((s) => s.trim()).filter((s) => s.length > 0);

function parseEnv(env: Record<string, string | undefined>, defaultAuditTenantId: string): { ok: true; value: ParsedEnv } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const text = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v === undefined || v === "" ? undefined : v;
  };
  const int = (name: string, fallback: number, min: number, max: number): number => {
    try {
      return envInt(name, fallback, { min, max }, env);
    } catch (err) {
      reasons.push(err instanceof InvalidEnvValueError ? `${name}_invalid` : `${name}_unreadable`);
      return fallback;
    }
  };
  const issuer = text("JARVIS_OIDC_ISSUER");
  if (issuer === undefined) reasons.push("JARVIS_OIDC_ISSUER_missing");
  const clientId = text("JARVIS_OIDC_CLIENT_ID");
  if (clientId === undefined) reasons.push("JARVIS_OIDC_CLIENT_ID_missing");
  const redirectUris = list(env["JARVIS_OIDC_REDIRECT_URIS"], /[,\s]+/);
  if (redirectUris.length === 0) reasons.push("JARVIS_OIDC_REDIRECT_URIS_missing");
  const scopes = text("JARVIS_OIDC_SCOPES") === undefined ? ["openid"] : list(env["JARVIS_OIDC_SCOPES"], /[,\s]+/);
  const algsRaw = text("JARVIS_OIDC_ALGS") === undefined ? ["RS256", "ES256"] : list(env["JARVIS_OIDC_ALGS"], /[,\s]+/);
  if (!algsRaw.every((a) => a === "RS256" || a === "ES256") || algsRaw.length === 0) reasons.push("JARVIS_OIDC_ALGS_invalid");
  let authStrength: AuthStrengthPolicy = DEFAULT_AUTH_STRENGTH_POLICY;
  const mapRaw = text("JARVIS_OIDC_AUTH_STRENGTH_MAP");
  if (mapRaw !== undefined) {
    try {
      const parsed = AuthStrengthPolicySchema.safeParse(JSON.parse(mapRaw));
      if (parsed.success) authStrength = parsed.data;
      else reasons.push("JARVIS_OIDC_AUTH_STRENGTH_MAP_invalid");
    } catch {
      reasons.push("JARVIS_OIDC_AUTH_STRENGTH_MAP_not_json");
    }
  }
  const minRaw = text("JARVIS_OIDC_MIN_AUTH_STRENGTH") ?? "active";
  const minParsed = IdpAuthStrengthSchema.safeParse(minRaw);
  if (!minParsed.success) reasons.push("JARVIS_OIDC_MIN_AUTH_STRENGTH_invalid");
  const maxAuthAgeSet = text("JARVIS_OIDC_MAX_AUTH_AGE_SECONDS") !== undefined;
  const value: ParsedEnv = {
    issuer: issuer ?? "",
    clientId: clientId ?? "",
    clientSecretRef: text("JARVIS_OIDC_CLIENT_SECRET_REF"),
    redirectUris,
    scopes,
    algs: algsRaw as JwsAlg[],
    clockSkewSeconds: int("JARVIS_OIDC_CLOCK_SKEW_SECONDS", 30, 0, 120),
    maxLifetimeSeconds: int("JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS", 86_400, 60, 604_800),
    maxAuthAgeSeconds: maxAuthAgeSet ? int("JARVIS_OIDC_MAX_AUTH_AGE_SECONDS", 1, 1, 31_536_000) : undefined,
    acrValues: list(env["JARVIS_OIDC_ACR_VALUES"], /\s+/),
    authStrength,
    minAuthStrength: minParsed.success ? minParsed.data : "active",
    attemptTtlSeconds: int("JARVIS_OIDC_ATTEMPT_TTL_SECONDS", 300, 30, 900),
    maxPending: int("JARVIS_OIDC_MAX_PENDING_ATTEMPTS", 200, 1, 100_000),
    endpointHosts: list(env["JARVIS_OIDC_ENDPOINT_HOSTS"], /[,\s]+/),
    auditTenantId: text("JARVIS_OIDC_AUDIT_TENANT_ID") ?? defaultAuditTenantId
  };
  if (value.auditTenantId.length === 0) reasons.push("JARVIS_OIDC_AUDIT_TENANT_ID_missing");
  return reasons.length > 0 ? { ok: false, reasons: [...new Set(reasons)] } : { ok: true, value };
}

/** Cookie-valg utledet av redirect-URI-ene: alle https => `__Host-`-cookie (Secure, Path=/); alle loopback-http (utvikling) => enkel cookie begrenset til /auth/oidc. Blanding avvises (ett binding-skjema per utrulling). */
export function cookieSpecFor(redirectUris: readonly string[]): OidcCookieSpec | undefined {
  const https = redirectUris.every((u) => u.startsWith("https://"));
  const http = redirectUris.every((u) => u.startsWith("http://"));
  if (https) return { name: "__Host-jarvis_oidc_bind", path: "/", secure: true };
  if (http) return { name: "jarvis_oidc_bind", path: "/auth/oidc", secure: false };
  return undefined;
}

export function buildOidcWiring(options: OidcWiringOptions): OidcWiring {
  const raw = options.env[OIDC_FLAG];
  if (raw === undefined || raw === "" || raw === "off") return { state: "off", api: null, log: null };
  if (raw !== "on") {
    return {
      state: "invalid_flag", api: null,
      log: { msg: "oidc_flag_value_ignored", flag: OIDC_FLAG, received: raw.replace(/[^\x20-\x7E]/g, "?").slice(0, 16), effective: "off", hint: "KUN eksakt `on` slår OIDC-innlogging på (store/små bokstaver og omsluttende blanke teller). OIDC er AV." }
    };
  }
  const parsed = parseEnv(options.env, options.defaultAuditTenantId);
  const cookie = parsed.ok ? cookieSpecFor(parsed.value.redirectUris) : undefined;
  if (!parsed.ok || cookie === undefined) {
    const reasons = parsed.ok ? ["redirect_uris_mixed_or_unsupported_schemes"] : parsed.reasons;
    return { state: "invalid_config", api: null, reasons, log: { msg: "oidc_config_invalid", flag: OIDC_FLAG, reasons, hint: "JARVIS_OIDC=on krever gyldig konfigurasjon (se docs/runbooks/WPMC1A_OIDC_ADAPTER.md). API-et starter ikke med en halvferdig identitetskonfigurasjon." } };
  }
  const v = parsed.value;
  const secretRef = v.clientSecretRef;
  const client: OidcClientConfig = {
    issuer: v.issuer,
    clientId: v.clientId,
    redirectUris: v.redirectUris,
    scopes: v.scopes,
    allowedAlgs: v.algs,
    clockSkewSeconds: v.clockSkewSeconds,
    maxLifetimeSeconds: v.maxLifetimeSeconds,
    acrValues: v.acrValues,
    authStrength: v.authStrength,
    endpointHosts: v.endpointHosts,
    ...(v.maxAuthAgeSeconds !== undefined ? { maxAuthAgeSeconds: v.maxAuthAgeSeconds } : {}),
    ...(secretRef !== undefined
      ? { tokenEndpointAuthMethod: "client_secret_basic" as const, clientSecret: async (): Promise<string | undefined> => (await options.secrets.get(secretRef)) ?? undefined }
      : {}),
    ...(options.fetchImpl !== undefined ? { fetch: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.allowInsecureLoopback === true ? { allowInsecureLoopback: true } : {})
  };
  let adapter: OidcIdentityProvider;
  try {
    adapter = new OidcIdentityProvider(client);
  } catch (err) {
    const reasons = err instanceof OidcConfigError ? [...err.reasons] : ["adapter_config_invalid"];
    return { state: "invalid_config", api: null, reasons, log: { msg: "oidc_config_invalid", flag: OIDC_FLAG, reasons, hint: "Adapterens konfigurasjonsvalidering avviste verdiene (kun årsaksnavn vises)." } };
  }
  const attempts = new OidcAttemptStore(options.pool, { tenantId: v.auditTenantId, ttlSeconds: v.attemptTtlSeconds, maxPending: v.maxPending });
  const links = new IdentityProviderLinkService(options.pool, { authorize: (actor) => options.ownerGate(actor) });
  const login = new OidcLoginService({
    pool: options.pool, adapter, attempts, links, auditTenantId: v.auditTenantId, minAuthStrength: v.minAuthStrength,
    ...(options.now !== undefined ? { now: options.now } : {})
  });
  const api: OidcApiDeps = { login, redirectUris: v.redirectUris, cookie, issuer: v.issuer, links };
  return {
    state: "on", api, login, links,
    log: { msg: "oidc_enabled", flag: OIDC_FLAG, issuer_host: new URL(v.issuer).host, redirect_uris: v.redirectUris.length, confidential_client: secretRef !== undefined, min_auth_strength: v.minAuthStrength, note: "IdP kontaktes først ved første innlogging; ingen sesjoner utstedes (MC3)." }
  };
}
