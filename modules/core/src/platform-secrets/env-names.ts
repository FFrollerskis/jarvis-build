/**
 * WP-MC5a (K6, D-MC-33): NAVNENE på det som er plattformens EGNE miljønøkler og tabeller. Ingen verdier, ingen miljølesing her - kun konstanter som oppstartsvakten (api/worker), plattform-CLI-en og vakttestene deler.
 * `PLATFORM_ENV_KEYS` speiles av `PLATFORM_ENV` i `infra/local/service-env.mjs` (en vakttest låser likheten): en tenant-runtime (api, worker, voice, browser) skal aldri få en av dem, og `NEVER_IN_RUNTIME` inneholder dem alle.
 * `PLATFORM_TABLES` er de tre PLATFORM-klassifiserte tabellene (migrasjon 172/173); en vakttest låser likheten mot `-- jarvis-class: <tabell> PLATFORM`-annotasjonene i migrasjonene.
 */
export const PLATFORM_ENV_KEYS = [
  "INFISICAL_PLATFORM_CLIENT_ID",
  "INFISICAL_PLATFORM_CLIENT_SECRET",
  "INFISICAL_PLATFORM_ENV",
  "INFISICAL_PLATFORM_PROJECT_ID",
  "INFISICAL_PLATFORM_URL",
  "JARVIS_PLATFORM_DB_PASSWORD",
  "JARVIS_PLATFORM_DB_USER"
] as const;
export type PlatformEnvKey = (typeof PLATFORM_ENV_KEYS)[number];

/** Bryteren (ikke en hemmelighet). Kun den eksakte verdien `on` slår plattformfunksjonene på. */
export const PLATFORM_VAULT_FLAG = "JARVIS_PLATFORM_VAULT";

export const PLATFORM_TABLES = ["platform_rotation_policy", "platform_secret_audit", "platform_secret_registry"] as const;
