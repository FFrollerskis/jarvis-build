import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NETWORK_GUARD_CHECK_INTERVAL_S, NETWORK_GUARD_MAX_AGE_CEILING_S, NETWORK_GUARD_MAX_AGE_DEFAULT_S, NETWORK_GUARD_MAX_AGE_FLOOR_S,
  networkGuardPathProblem, validateConfig
} from "../lib/config.mjs";
import { GUARD_PATH_TABLE, NON_STRING_GUARD_VALUES, guardPathCases } from "./support/guard-path-cases.mjs";

/**
 * SECFIX11-fix1 F5: tre hull i konfigvalideringen som gjennomgangene fant.
 *   (1) `min_docker_version` med ledende nuller (`00.0.0`) ble lest som 0.0.0 av sammenligningen og slapp forbi plassholdersjekken.
 *   (2) `network_guard_file` kunne ha en avsluttende «/» i config.mjs mens setup-network.sh nektet den (to regler for samme sti).
 *   (3) `network_guard_max_age_s` kunne settes til 60 s mens timeren bare kjører hvert 2. minutt (en frisk vaktfil ville utløpt mellom kjøringene).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const example = JSON.parse(readFileSync(join(ROOT, "infra/job-runner/job-runner.example.json"), "utf8"));

/** Eksempelkonfigen med image-plassholderen byttet ut og en gyldig min_docker_version: eneste mulige feil er det som overstyres. @param {Record<string, unknown>} runner */
const config = (runner = {}) => ({ ...example, runner: { ...example.runner, image: `sha256:${"a".repeat(64)}`, min_docker_version: "1.2.3", ...runner } });
const parse = (/** @type {Record<string, unknown>} */ runner = {}) => validateConfig(config(runner), { require: ["runner"] }).runner;
/** Feilteksten (`config_invalid:runner.<nøkkel>:<årsak>`), eller «ok». */
const outcome = (/** @type {Record<string, unknown>} */ runner) => {
  try {
    parse(runner);
    return "ok";
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
};

describe("F5.1 (A-L6): min_docker_version - ledende nuller og null-versjoner", () => {
  const LEADING_ZERO = ["00.0.0", "0.00.0", "0.0.00", "00.0", "0.00", "000.000.000", "01.2.3", "1.02.3", "1.2.03", "10.01", "007.0.0", "0.0.01", "00.1.2"];

  it("ledende nuller i en hvilken som helst komponent avvises med egen årsak `leading_zero` (de leses som 0.0.0 av sammenligningen og ga ingen nedre grense)", () => {
    for (const value of LEADING_ZERO) {
      expect(outcome({ min_docker_version: value }), value).toBe("config_invalid:runner.min_docker_version:leading_zero");
    }
  });

  it("selve null-versjonen 0.0 / 0.0.0 avvises som plassholder (årsak `placeholder_not_replaced`, uendret)", () => {
    for (const value of ["0.0", "0.0.0"]) {
      expect(outcome({ min_docker_version: value }), value).toBe("config_invalid:runner.min_docker_version:placeholder_not_replaced");
    }
  });

  it("formatfeil har fortsatt sin egen årsak og kommer før de to andre", () => {
    for (const value of ["27", "27.", "v27.3", "27.3.1.2", "27.3-beta", "", " 27.3", "27.3 ", "1000.1", "0000.0.0", 27, null, true, ["1.2.3"]]) {
      expect(outcome({ min_docker_version: value }), JSON.stringify(value)).toBe("config_invalid:runner.min_docker_version:major.minor[.patch]");
    }
  });

  it("gyldige versjoner godtas uendret, også de som inneholder tallet 0 uten å ha ledende null", () => {
    for (const value of ["0.1", "0.0.1", "0.10", "1.0", "1.0.0", "1.2", "10.20.30", "100.100.100", "999.999.999", "20.10.0", "10.0"]) {
      expect(parse({ min_docker_version: value }).minDockerVersion, value).toBe(value);
    }
  });

  it("uten nøkkelen står grensen udefinert (runneren logger da en advarsel ved oppstart)", () => {
    const runner = { ...config().runner };
    delete runner.min_docker_version;
    expect(validateConfig({ ...config(), runner }, { require: ["runner"] }).runner.minDockerVersion).toBeUndefined();
  });
});

describe("F5.2 (A-L7): network_guard_file - config.mjs følger samme regel som setup-network.sh", () => {
  const ROOT_DIR = "/srv/jr-test";

  it("hver rad i den delte tabellen gir riktig verdikt og riktig årsak i config.mjs (setup-network.sh kjøres mot SAMME tabell i infra.test.mjs)", () => {
    for (const c of guardPathCases(ROOT_DIR)) {
      expect(networkGuardPathProblem(c.path), `${c.note}: ${JSON.stringify(c.path)}`).toBe(c.reason);
      const result = outcome({ network_guard_file: c.path });
      if (c.reason === undefined) expect(result, c.note).toBe("ok");
      else expect(result, `${c.note}: ${JSON.stringify(c.path)}`).toBe(`config_invalid:runner.network_guard_file:${c.reason}`);
    }
  });

  it("den avsluttende «/» har en egen, tydelig årsak (`trailing_slash`) og gir en konfigfeil ved oppstart", () => {
    expect(outcome({ network_guard_file: "/run/jarvis-network-guard/" })).toBe("config_invalid:runner.network_guard_file:trailing_slash");
    expect(outcome({ network_guard_file: "/run/jarvis-network-guard/job-network.ok/" })).toBe("config_invalid:runner.network_guard_file:trailing_slash");
    expect(() => parse({ network_guard_file: "/tmp/guard/" })).toThrow(/trailing_slash/);
  });

  it("verdier som ikke er tekst nektes (null og manglende nøkkel gir standardplasseringen, som i scriptet)", () => {
    for (const value of NON_STRING_GUARD_VALUES) {
      expect(outcome({ network_guard_file: value }), JSON.stringify(value)).toBe("config_invalid:runner.network_guard_file:absolute_safe_path");
    }
    expect(networkGuardPathProblem(undefined)).toBe("absolute_safe_path");
    expect(networkGuardPathProblem(null)).toBe("absolute_safe_path");
    expect(parse({}).networkGuardFile).toBe("/run/jarvis-network-guard/job-network.ok");
    expect(parse({ network_guard_file: null }).networkGuardFile).toBe("/run/jarvis-network-guard/job-network.ok");
    expect(parse({ network_guard_file: "/run/custom/guard.ok" }).networkGuardFile).toBe("/run/custom/guard.ok");
  });

  it("standardplasseringen oppfyller selv regelen", () => {
    expect(networkGuardPathProblem("/run/jarvis-network-guard/job-network.ok")).toBeUndefined();
  });

  it("tabellen dekker alle tre årsakene og både gyldige og ugyldige stier (ingen tom tabell som «bestå» uten å teste noe)", () => {
    const reasons = new Set(GUARD_PATH_TABLE.map((c) => c.reason));
    expect([...reasons].sort()).toEqual(["absolute_safe_path", "not_normalized", "trailing_slash", undefined].sort());
    expect(GUARD_PATH_TABLE.filter((c) => c.reason === undefined).length).toBeGreaterThanOrEqual(5);
    expect(GUARD_PATH_TABLE.filter((c) => c.reason !== undefined).length).toBeGreaterThanOrEqual(30);
  });
});

describe("F5.3 (A-L8): network_guard_max_age_s - gulv (3 x timerintervallet) og tak", () => {
  it("gulvet er tre timerintervaller, intervallet er 120 s (låst mot timerenheten i infra.test.mjs), taket 3600 og standarden 600", () => {
    expect(NETWORK_GUARD_CHECK_INTERVAL_S).toBe(120);
    expect(NETWORK_GUARD_MAX_AGE_FLOOR_S).toBe(3 * NETWORK_GUARD_CHECK_INTERVAL_S);
    expect(NETWORK_GUARD_MAX_AGE_FLOOR_S).toBe(360);
    expect(NETWORK_GUARD_MAX_AGE_CEILING_S).toBe(3_600);
    expect(NETWORK_GUARD_MAX_AGE_DEFAULT_S).toBe(600);
    expect(NETWORK_GUARD_MAX_AGE_DEFAULT_S).toBeGreaterThanOrEqual(NETWORK_GUARD_MAX_AGE_FLOOR_S);
    expect(NETWORK_GUARD_MAX_AGE_DEFAULT_S).toBeLessThanOrEqual(NETWORK_GUARD_MAX_AGE_CEILING_S);
  });

  it("gulv og tak godtas (grenseverdiene selv og noe imellom), og uten nøkkel gjelder standarden", () => {
    for (const value of [360, 361, 480, 600, 3_599, 3_600]) {
      expect(parse({ network_guard_max_age_s: value }).networkGuardMaxAgeS, String(value)).toBe(value);
    }
    expect(parse({}).networkGuardMaxAgeS).toBe(NETWORK_GUARD_MAX_AGE_DEFAULT_S);
    expect(parse({}).networkGuardMaxAgeS).toBe(600);
  });

  it("alt under gulvet og over taket avvises (359 er rett under; 60 var det gamle gulvet; 999999 og 0 er mutantene gjennomgangen fant)", () => {
    for (const value of [359, 300, 240, 241, 120, 60, 59, 1, 0, -1, 3_601, 7_200, 999_999, Number.MAX_SAFE_INTEGER]) {
      expect(outcome({ network_guard_max_age_s: value }), String(value)).toBe("config_invalid:runner.network_guard_max_age_s:integer_360_3600");
    }
  });

  it("ikke-heltall og feil typer avvises også", () => {
    for (const value of [360.5, 600.1, "600", "360", null, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(outcome({ network_guard_max_age_s: value }), String(value)).toBe("config_invalid:runner.network_guard_max_age_s:integer_360_3600");
    }
  });
});
