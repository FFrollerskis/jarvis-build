import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PROFILES_DIR, SERVICE_ENV_PATH } from "./paths.ts";

/** De tre tjenestene harnessen kan starte med en profil (migrate = compose-tjenesten `migrate`, samme veien som produksjon). */
export type ServiceName = "api" | "worker" | "migrate";
export const SERVICES: readonly ServiceName[] = ["api", "worker", "migrate"];

interface ServiceEnvModule {
  SERVICE_ENV: Record<string, readonly string[]>;
  FIXED_ENV: Record<string, Record<string, string>>;
  NEVER_IN_RUNTIME: readonly string[];
  TEST_ONLY_ENV: readonly string[];
}

// service-env.mjs har ingen typedeklarasjon: dynamisk import, typet her (samme mønster som øvrige vakter i repoet).
const serviceEnv = (await import(pathToFileURL(SERVICE_ENV_PATH).href)) as ServiceEnvModule;

/** Navnene hver tjeneste faktisk får i produksjon (compose sender kun det manifestet lister). */
export const SERVICE_ENV: Readonly<Record<ServiceName, readonly string[]>> = {
  api: serviceEnv.SERVICE_ENV["api"] ?? [],
  worker: serviceEnv.SERVICE_ENV["worker"] ?? [],
  migrate: serviceEnv.SERVICE_ENV["migrate"] ?? []
};
export const FIXED_ENV = serviceEnv.FIXED_ENV;
export const NEVER_IN_RUNTIME: readonly string[] = serviceEnv.NEVER_IN_RUNTIME;
export const TEST_ONLY_ENV: readonly string[] = serviceEnv.TEST_ONLY_ENV;

/**
 * Nøklene compose setter som literaler i tjenesteblokken (ikke via manifestet) pluss prosessens egen PATH/HOME:
 * harnessen setter dem selv og kun disse. Alt annet må stå i `SERVICE_ENV[service]`.
 */
export const INFRA_KEYS: readonly string[] = ["PATH", "HOME", "JARVIS_DB_HOST", "JARVIS_DB_PORT", "JARVIS_DB_NAME"];

export type ProfileSection = "all" | ServiceName;

export interface Profile {
  name: string;
  file: string;
  sections: Readonly<Record<ProfileSection, Readonly<Record<string, string>>>>;
}

const PROFILE_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const KEY = /^[A-Z][A-Z0-9_]*$/;

/**
 * Profilfilformat: `[all]`, `[api]`, `[worker]`, `[migrate]` som seksjonsoverskrifter, `NAVN=verdi` med én linje per variabel,
 * `#` for kommentarer. Ingen anførselstegn, ingen interpolasjon, ingen hemmeligheter (vakt: profile.guard.test.ts).
 */
export function parseProfile(name: string, text: string, file = `<${name}>`): Profile {
  const sections: Record<ProfileSection, Record<string, string>> = { all: {}, api: {}, worker: {}, migrate: {} };
  let current: ProfileSection | undefined;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const raw = (lines[i] as string).replace(/\r$/, "");
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([a-z]+)\]$/.exec(line);
    if (header) {
      const section = header[1] as ProfileSection;
      if (section !== "all" && !SERVICES.includes(section)) throw new Error(`profile_unknown_section:${name}:${i + 1}`);
      current = section;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0 || current === undefined) throw new Error(`profile_bad_line:${name}:${i + 1}`);
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (!KEY.test(key)) throw new Error(`profile_bad_key:${name}:${i + 1}`);
    if (Object.hasOwn(sections[current], key)) throw new Error(`profile_duplicate_key:${name}:${key}`);
    sections[current][key] = value;
  }
  return { name, file, sections };
}

export function loadProfile(name: string): Profile {
  if (!PROFILE_NAME.test(name)) throw new Error(`profile_name_invalid:${name}`);
  const file = join(PROFILES_DIR, `${name}.env`);
  if (!existsSync(file)) throw new Error(`profile_missing:${name}`);
  return parseProfile(name, readFileSync(file, "utf8"), file);
}

/**
 * Kontrakten en env valideres mot. Standarden er produksjonens egen (`PRODUCTION_ENV_RULES`, fra service-env.mjs). Kun vaktene sender en annen:
 * den siste sjekken i `buildServiceEnv` er dybdeforsvar (med produksjonens data stopper de tidligere sjekkene alt først), og den kan bare
 * bevises ved å gi den data der en forbudt nøkkel står i tjenestens tillatte liste.
 */
export interface EnvRules {
  readonly serviceEnv: Readonly<Record<ServiceName, readonly string[]>>;
  readonly neverInRuntime: readonly string[];
  readonly testOnly: readonly string[];
}

export const PRODUCTION_ENV_RULES: EnvRules = { serviceEnv: SERVICE_ENV, neverInRuntime: NEVER_IN_RUNTIME, testOnly: TEST_ONLY_ENV };

export function allowedKeys(service: ServiceName, rules: EnvRules = PRODUCTION_ENV_RULES): ReadonlySet<string> {
  return new Set<string>([...rules.serviceEnv[service], ...INFRA_KEYS]);
}

/** Ingen nøkkel utenfor det tjenesten får i produksjon; aldri vault-/admin-hemmeligheter i api/worker; aldri test-only-nøkler. Kaster med NØKKELNAVN (aldri verdi). */
export function assertEnvAllowed(env: Readonly<Record<string, string>>, service: ServiceName, rules: EnvRules = PRODUCTION_ENV_RULES): void {
  const allowed = allowedKeys(service, rules);
  for (const key of Object.keys(env)) {
    if (rules.testOnly.includes(key)) throw new Error(`env_test_only_key:${service}:${key}`);
    if ((service === "api" || service === "worker") && rules.neverInRuntime.includes(key)) throw new Error(`env_never_in_runtime:${service}:${key}`);
    if (!allowed.has(key)) throw new Error(`env_key_not_in_service_env:${service}:${key}`);
  }
}

export interface EnvSpec {
  service: ServiceName;
  profile?: Profile;
  /** PATH/HOME/DB-vert-port-navn: kun nøkler i `INFRA_KEYS`. */
  infra: Readonly<Record<string, string>>;
  /** Per-kjøring (db-bruker/-passord, port, sporfil, flyt-flagg): kun nøkler i `SERVICE_ENV[service]`; overstyrer profilen. */
  serviceEnv?: Readonly<Record<string, string>>;
  /** Kun vaktene (se `EnvRules`). */
  rules?: EnvRules;
}

/** Eneste vei til en prosess-env: ingen arv fra testprosessen, kun profil + infra + per-kjøring, alt validert mot `SERVICE_ENV[service]`. */
export function buildServiceEnv(spec: EnvSpec): Record<string, string> {
  const env: Record<string, string> = {};
  const rules = spec.rules ?? PRODUCTION_ENV_RULES;
  const allowed = allowedKeys(spec.service, rules);
  for (const [key, value] of Object.entries(spec.infra)) {
    if (!INFRA_KEYS.includes(key)) throw new Error(`env_infra_key_invalid:${key}`);
    env[key] = value;
  }
  if (spec.profile !== undefined) {
    for (const section of ["all", spec.service] as const) {
      for (const [key, value] of Object.entries(spec.profile.sections[section])) {
        if (!allowed.has(key) || INFRA_KEYS.includes(key)) throw new Error(`profile_key_not_in_service_env:${spec.profile.name}:${spec.service}:${key}`);
        env[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(spec.serviceEnv ?? {})) {
    if (!allowed.has(key) || INFRA_KEYS.includes(key)) throw new Error(`flag_key_not_in_service_env:${spec.service}:${key}`);
    env[key] = value;
  }
  assertEnvAllowed(env, spec.service, rules);
  return env;
}
