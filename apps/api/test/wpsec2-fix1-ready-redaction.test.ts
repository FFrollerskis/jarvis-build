import { describe, expect, it } from "vitest";
import { makeReadiness } from "../src/server.ts";

/**
 * WP-SEC2 fiks-runde 1 (review B, L2) + WP-SYSFIX1: `/ready` (og `/health`) er HTTP-synlig og uautentisert. Komponentstatusen er en lukket kode eller klasse, aldri driverens feiltekst (den kan nevne token, vert, port og rollenavn).
 * Token-eksempelet er bygget sammensatt ved kjøring.
 */
const TOKEN = ["gh", "p_"].join("") + "Zx3Qk9Lm2Vb7Nc4Rt8Wy1Hd5Fs6Jg0Pa8TnX";

const failing = async (error: unknown): Promise<string> => {
  const result = await makeReadiness({ database: async () => { throw error; } })();
  expect(result.ready).toBe(false);
  return String(result.checks["database"]);
};

describe("/ready: en feil fra en sonde vises kun som kode eller klasse", () => {
  it("fritekst (også med token, rundt kuttgrensen eller ikke) gir bare klassen", async () => {
    for (const message of [`connect failed ${TOKEN}`, `${"x".repeat(50)} ${TOKEN}`, "connection refused"]) {
      expect(await failing(new Error(message))).toBe("unavailable:error");
    }
  });

  it("system- og databasefeilkoder vises, men aldri vert, port eller rollenavn fra meldingen", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.11.12.13:5432"), { code: "ECONNREFUSED" });
    const role = Object.assign(new Error('password authentication failed for user "jarvis_runtime_role"'), { code: "28P01" });
    expect(await failing(refused)).toBe("unavailable:ECONNREFUSED");
    expect(await failing(role)).toBe("unavailable:28P01");
  });

  it("en kode som ikke er en kort kode (kunne båret innhold) vises ikke", async () => {
    for (const code of ["ECONNREFUSED 10.11.12.13:5432", "role jarvis_runtime_role", "X".repeat(41), "", 28_001]) {
      expect(await failing(Object.assign(new Error("x"), { code }))).toBe("unavailable:error");
    }
    expect(await failing(undefined)).toBe("unavailable:error");
    expect(await failing("ren streng med 10.11.12.13")).toBe("unavailable:error");
  });

  it("sondens egen frist gir `timeout`", async () => {
    const result = await makeReadiness({ database: () => new Promise(() => undefined) }, { timeoutMs: 15 })();
    expect(result.checks["database"]).toBe("unavailable:timeout");
  });
});
