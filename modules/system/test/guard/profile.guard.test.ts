import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROFILES_DIR } from "../../src/paths.ts";
import { FIXED_ENV, INFRA_KEYS, NEVER_IN_RUNTIME, SERVICE_ENV, TEST_ONLY_ENV, assertEnvAllowed, buildServiceEnv, loadProfile, parseProfile, type ServiceName } from "../../src/profile.ts";

const SERVICES: readonly ServiceName[] = ["api", "worker", "migrate"];
const SECRET_KEY = /(PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE|CREDENTIAL|SIGNING)/i;
/** Baseline = kjernen UTEN noe kapabilitetsflagg. Å legge noe til her er en bevisst beslutning, ikke en tilfeldighet. */
const BASELINE_KEYS: readonly string[] = ["JARVIS_ENV"];

const baseInfra = { PATH: "/usr/bin", HOME: "/tmp/h", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: "5432", JARVIS_DB_NAME: "db" };

describe("profiler: kun navn tjenesten faktisk får i produksjon, ingen hemmeligheter", () => {
  const files = readdirSync(PROFILES_DIR).filter((f) => f.endsWith(".env"));

  it("det finnes en baseline-profil", () => {
    expect(files).toContain("baseline.env");
  });

  for (const file of files) {
    const name = file.replace(/\.env$/, "");
    const profile = loadProfile(name);
    it(`${file}: hvert navn står i SERVICE_ENV for tjenesten som leser seksjonen`, () => {
      for (const service of SERVICES) {
        for (const section of ["all", service] as const) {
          for (const key of Object.keys(profile.sections[section])) {
            expect(SERVICE_ENV[service], `${key} i [${section}] er ikke i SERVICE_ENV.${service}`).toContain(key);
          }
        }
      }
    });
    it(`${file}: ingen hemmeligheter (hemmelighetsnavn har tom verdi, ingen lange token-lignende verdier, ingen vault-/admin-navn)`, () => {
      const text = readFileSync(join(PROFILES_DIR, file), "utf8");
      for (const section of Object.values(profile.sections)) {
        for (const [key, value] of Object.entries(section)) {
          if (SECRET_KEY.test(key)) expect(value, `${key} er et hemmelighetsnavn: verdien hører ikke hjemme i en profil`).toBe("");
          expect(value.length, key).toBeLessThanOrEqual(120);
          expect(/[A-Za-z0-9+/_=-]{32,}/.test(value), `${key} ligner en hemmelighet`).toBe(false);
          expect(NEVER_IN_RUNTIME, key).not.toContain(key);
          expect(TEST_ONLY_ENV, key).not.toContain(key);
        }
      }
      expect(text).not.toMatch(/-----BEGIN|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}/);
    });
  }

  it("baseline har ingen kapabilitetsflagg: kun den pinnede nøkkelmengden", () => {
    const baseline = loadProfile("baseline");
    const keys = Object.values(baseline.sections).flatMap((section) => Object.keys(section));
    expect([...keys].sort()).toEqual([...BASELINE_KEYS].sort());
    for (const key of keys) expect(key).not.toMatch(/(_ENABLED|_ENABLE|_ON)$/);
  });
});

describe("buildServiceEnv: den eneste veien til en prosess-env", () => {
  it("gir kun profil + infra + per-kjøring, og arver ingenting fra testprosessen", () => {
    process.env["SYS_GUARD_CANARY_VAR"] = "skal-ikke-lekke";
    try {
      for (const service of SERVICES) {
        const env = buildServiceEnv({ service, profile: loadProfile("baseline"), infra: baseInfra, serviceEnv: { JARVIS_DB_USER: "u", JARVIS_DB_PASSWORD: "p" } });
        expect(env["SYS_GUARD_CANARY_VAR"]).toBeUndefined();
        expect(env["JARVIS_ENV"]).toBe("dev");
        assertEnvAllowed(env, service);
        for (const key of Object.keys(env)) {
          expect(NEVER_IN_RUNTIME.includes(key) && service !== "migrate", `${service} fikk ${key}`).toBe(false);
          expect(TEST_ONLY_ENV).not.toContain(key);
        }
      }
    } finally {
      delete process.env["SYS_GUARD_CANARY_VAR"];
    }
  });

  it("avviser navn utenfor SERVICE_ENV, vault-/admin-hemmeligheter i api/worker og test-only-nøkler", () => {
    const attempt = (service: ServiceName, serviceEnv: Record<string, string>) => () => buildServiceEnv({ service, infra: baseInfra, serviceEnv });
    expect(attempt("api", { SYS_NOT_A_REAL_KEY: "1" })).toThrow(/flag_key_not_in_service_env:api:SYS_NOT_A_REAL_KEY/);
    expect(attempt("worker", { JARVIS_DB_ADMIN_PASSWORD: "x" })).toThrow(/flag_key_not_in_service_env:worker:JARVIS_DB_ADMIN_PASSWORD/);
    expect(attempt("api", { INFISICAL_ENCRYPTION_KEY: "x" })).toThrow(/flag_key_not_in_service_env:api:INFISICAL_ENCRYPTION_KEY/);
    const testOnly = TEST_ONLY_ENV[0] as string;
    expect(attempt("api", { [testOnly]: "x" })).toThrow(/not_in_service_env|test_only/);
    expect(() => buildServiceEnv({ service: "api", infra: { ...baseInfra, NODE_OPTIONS: "--x" }, serviceEnv: {} })).toThrow(/env_infra_key_invalid:NODE_OPTIONS/);
    // Siste sikring på den ferdige env-en (andre linje etter navnekontrollene i buildServiceEnv): et ukjent navn slipper aldri gjennom.
    expect(() => assertEnvAllowed({ SYS_NOT_A_REAL_KEY: "1" }, "api")).toThrow(/env_key_not_in_service_env:api:SYS_NOT_A_REAL_KEY/);
    expect(() => assertEnvAllowed({ JARVIS_DB_ADMIN_USER: "postgres" }, "api")).toThrow(/env_never_in_runtime:api:JARVIS_DB_ADMIN_USER/);
    expect(() => assertEnvAllowed({ [testOnly]: "x" }, "worker")).toThrow(/env_test_only_key:worker/);
  });

  it("migrate (som compose-tjenesten) får admin-navnene; api/worker aldri", () => {
    expect(SERVICE_ENV.migrate).toContain("JARVIS_DB_ADMIN_USER");
    expect(SERVICE_ENV.api).not.toContain("JARVIS_DB_ADMIN_USER");
    expect(SERVICE_ENV.worker).not.toContain("JARVIS_DB_ADMIN_PASSWORD");
  });

  it("profilparseren avviser ukjent seksjon, duplikat, manglende seksjon og ugyldig nøkkel", () => {
    expect(() => parseProfile("x", "[bogus]\nA=1")).toThrow(/profile_unknown_section/);
    expect(() => parseProfile("x", "[all]\nJARVIS_ENV=a\nJARVIS_ENV=b")).toThrow(/profile_duplicate_key/);
    expect(() => parseProfile("x", "JARVIS_ENV=a")).toThrow(/profile_bad_line/);
    expect(() => parseProfile("x", "[all]\nlower=1")).toThrow(/profile_bad_key/);
    expect(() => buildServiceEnv({ service: "api", infra: baseInfra, profile: parseProfile("x", "[all]\nSYS_NOT_A_REAL_KEY=1") })).toThrow(/profile_key_not_in_service_env:x:api:SYS_NOT_A_REAL_KEY/);
  });

  it("compose-literalene som peker på tjenestenavn (vault, voice-gateway) settes ALDRI av harnessen: de ville gitt DNS-oppslag mot verter som ikke finnes utenfor compose", () => {
    const hostLiterals = ["INFISICAL_URL", "JARVIS_VOICE_URL"];
    for (const key of hostLiterals) {
      expect(Object.values(FIXED_ENV).some((env) => key in env), `${key} er ikke lenger en compose-literal: oppdater vakten`).toBe(true);
      expect(INFRA_KEYS).not.toContain(key);
      const env = buildServiceEnv({ service: "api", profile: loadProfile("baseline"), infra: baseInfra, serviceEnv: {} });
      expect(env[key], `${key} skal ikke settes uten en fake som svarer for verten`).toBeUndefined();
    }
    expect(() => buildServiceEnv({ service: "api", infra: baseInfra, serviceEnv: { INFISICAL_URL: "http://x" } })).toThrow(/not_in_service_env/);
  });
});
