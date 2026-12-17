import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROFILES_DIR } from "../../src/paths.ts";
import {
  FIXED_ENV, INFRA_KEYS, NEVER_IN_RUNTIME, SERVICE_ENV, TEST_ONLY_ENV, assertEnvAllowed, buildServiceEnv, loadProfile, parseProfile, type EnvRules, type ServiceName
} from "../../src/profile.ts";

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

describe("buildServiceEnv og loadProfile: grensene som holder profiler og flagg innenfor kontrakten", () => {
  /** Et navn bare denne tjenesten får (ingen av de to andre): beviser at en seksjon kun gjelder sin egen tjeneste. */
  const exclusiveKey = (service: ServiceName): string => {
    const others = SERVICES.filter((s) => s !== service);
    const key = SERVICE_ENV[service].find((name) => others.every((other) => !SERVICE_ENV[other].includes(name)));
    if (key === undefined) throw new Error(`ingen eksklusiv nøkkel for ${service}: oppdater vakten`);
    return key;
  };

  it("en profil kan ikke overstyre infra-nøklene (PATH, HOME, db-vert/-port/-navn), verken i [all] eller i tjenestens egen seksjon", () => {
    for (const key of INFRA_KEYS) {
      for (const section of ["all", "api"]) {
        const profile = parseProfile("x", `[${section}]\n${key}=/evil`);
        expect(() => buildServiceEnv({ service: "api", profile, infra: baseInfra }), `${key} i [${section}]`).toThrow(new RegExp(`profile_key_not_in_service_env:x:api:${key}`));
      }
    }
  });

  it("flyt-flagg kan ikke overstyre infra-nøklene heller", () => {
    for (const key of INFRA_KEYS) {
      expect(() => buildServiceEnv({ service: "worker", infra: baseInfra, serviceEnv: { [key]: "/evil" } }), key).toThrow(new RegExp(`flag_key_not_in_service_env:worker:${key}`));
    }
  });

  it("en seksjon gjelder kun sin egen tjeneste: [api], [worker] og [migrate] lekker aldri inn i en annen tjenestes env", () => {
    const keys = Object.fromEntries(SERVICES.map((service) => [service, exclusiveKey(service)])) as Record<ServiceName, string>;
    const profile = parseProfile("x", ["[all]", "JARVIS_ENV=dev", ...SERVICES.flatMap((service) => [`[${service}]`, `${keys[service]}=${service}`])].join("\n"));
    for (const service of SERVICES) {
      const env = buildServiceEnv({ service, profile, infra: baseInfra });
      expect(env[keys[service]], `${service} fikk ikke sin egen seksjon`).toBe(service);
      expect(env["JARVIS_ENV"], `[all] gjelder alle tjenester`).toBe("dev");
      for (const other of SERVICES.filter((s) => s !== service)) expect(env[keys[other]], `${service} fikk nøkkelen til [${other}]`).toBeUndefined();
    }
  });

  it("profilnavn er smale (liten bokstav først, kun a-z, 0-9 og bindestrek, maks 31 tegn): ingen sti kan snike seg inn", () => {
    for (const name of ["../baseline", "Baseline", "base line", "-base", "1base", "base/x", "base.env", "", "a".repeat(32), "base_x"]) {
      expect(() => loadProfile(name), JSON.stringify(name)).toThrow(/profile_name_invalid/);
    }
    for (const name of ["a", "zz-not-there", `a${"b".repeat(30)}`]) expect(() => loadProfile(name), name).toThrow(/profile_missing/);
  });

  it("siste sjekk på den ferdige env-en (dybdeforsvar): en forbudt nøkkel stoppes selv om kontrakten for tjenesten tillater den", () => {
    const forbidden = "JARVIS_DB_ADMIN_USER";
    const testOnly = TEST_ONLY_ENV[0] as string;
    expect(NEVER_IN_RUNTIME, "forutsetning: admin-brukeren er forbudt i api/worker").toContain(forbidden);
    const loose: EnvRules = {
      serviceEnv: { api: [...SERVICE_ENV.api, forbidden, testOnly], worker: [...SERVICE_ENV.worker, forbidden, testOnly], migrate: [...SERVICE_ENV.migrate, testOnly] },
      neverInRuntime: NEVER_IN_RUNTIME,
      testOnly: TEST_ONLY_ENV
    };
    const build = (service: ServiceName, key: string) => () => buildServiceEnv({ service, infra: baseInfra, serviceEnv: { [key]: "x" }, rules: loose });
    expect(build("api", forbidden)).toThrow(new RegExp(`env_never_in_runtime:api:${forbidden}`));
    expect(build("worker", forbidden)).toThrow(new RegExp(`env_never_in_runtime:worker:${forbidden}`));
    expect(build("api", testOnly)).toThrow(new RegExp(`env_test_only_key:api:${testOnly}`));
    expect(build("migrate", testOnly)).toThrow(new RegExp(`env_test_only_key:migrate:${testOnly}`));
    // migrate er den ene tjenesten som SKAL få admin-/plattformnavnene (kontrakten sier det): kun test-only er forbudt der.
    expect(SERVICE_ENV.migrate).toContain(forbidden);
    expect(() => buildServiceEnv({ service: "migrate", infra: baseInfra, serviceEnv: { [forbidden]: "x" } })).not.toThrow();
  });
});
