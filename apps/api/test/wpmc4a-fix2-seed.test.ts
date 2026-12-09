import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEVICE_ID_MAX_LENGTH } from "@jarvis/contracts";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-MC4a fiks-runde 2 (N-H1): to eierveier som skriver eller binder en enhets-id uten innrullingsskjemaet: seeden (under) og eierens billett-CLI (`enroll-ticket-main.ts --device`, nederst). Seeden skriver `devices` med rå SQL (ikke via `DeviceService.registerDeviceOn`). En konfigurert `JARVIS_VOICE_DEVICE_ID` utenfor 1-512 tegn (tom eller over 512 tegn) kunne gitt en seedet enhet som aldri kan tilbakekalles (btree-radgrensen); seeden avviser den FØR noe skrives, og
 * meldingen bærer aldri verdien. En id på nøyaktig 512 tegn og standardverdien går gjennom. Ingen database trengs: poolen er en opptaker.
 */
const owner = { tenant_id: "tenant-fix2seed", owner_person_id: "person-fix2seed", owner_display_name: "Seed Owner" };
const before = process.env["JARVIS_VOICE_DEVICE_ID"];
afterEach(() => {
  if (before === undefined) delete process.env["JARVIS_VOICE_DEVICE_ID"]; else process.env["JARVIS_VOICE_DEVICE_ID"] = before;
});

function recorder(): { pool: pg.Pool; calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = { query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return { rows: [], rowCount: 0 }; } } as unknown as pg.Pool;
  return { pool, calls };
}
async function seedWith(value: string | undefined): Promise<{ calls: Array<{ sql: string; params: unknown[] }>; error: Error | undefined }> {
  if (value === undefined) delete process.env["JARVIS_VOICE_DEVICE_ID"]; else process.env["JARVIS_VOICE_DEVICE_ID"] = value;
  const { pool, calls } = recorder();
  try {
    await seedOwner(pool, owner);
    return { calls, error: undefined };
  } catch (err) {
    return { calls, error: err as Error };
  }
}

describe("N-H1: seeden avviser en ugyldig JARVIS_VOICE_DEVICE_ID før noe skrives", () => {
  it("513 tegn og tom streng kaster uten en eneste spørring, og meldingen bærer aldri verdien (NUL kan aldri stå i en miljøvariabel: prosessen kutter ved det)", async () => {
    for (const bad of ["v".repeat(DEVICE_ID_MAX_LENGTH + 1), "v".repeat(2672), "v".repeat(5000), ""]) {
      const result = await seedWith(bad);
      expect(result.error?.message, `${bad.length}`).toBe("JARVIS_VOICE_DEVICE_ID må være en enhets-id på 1 til 512 tegn");
      expect(result.calls, `${bad.length}`).toEqual([]);
    }
  });

  it("512 tegn og standardverdien (usatt) går gjennom: enhetsradene skrives (jarvis-core og talegatewayen), med talegateway-id-en som parameter", async () => {
    const max = "v".repeat(DEVICE_ID_MAX_LENGTH);
    const withMax = await seedWith(max);
    expect(withMax.error).toBeUndefined();
    const deviceInserts = withMax.calls.filter((c) => /INSERT INTO devices/.test(c.sql));
    expect(deviceInserts.length).toBeGreaterThanOrEqual(2);
    expect(deviceInserts.some((c) => c.params[0] === max)).toBe(true);
    const withDefault = await seedWith(undefined);
    expect(withDefault.error).toBeUndefined();
    expect(withDefault.calls.some((c) => c.params[0] === "jarvis-voice-live")).toBe(true);
    expect(withDefault.calls.filter((c) => /INSERT INTO devices/.test(c.sql)).length).toBeGreaterThanOrEqual(2);
  });
});

describe("N-H1: eierens billett-CLI avviser en ugyldig --device FØR databasen røres (kode 2), og en gyldig id passerer valideringen", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = join(here, "..", "src", "enroll-ticket-main.ts");
  function runCli(args: readonly string[]): { status: number | null; stderr: string; stdout: string } {
    const result = spawnSync(process.execPath, ["--experimental-transform-types", script, ...args], {
      cwd: join(here, ".."),
      // minimalt miljø: gyldig eier-konfig og en LUKKET databaseport, så ingen billett kan opprettes selv om validering skulle passere
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "/tmp", JARVIS_TENANT_ID: "tenant-fix2tk", JARVIS_OWNER_PERSON_ID: "person-fix2tk", JARVIS_OWNER_NAME: "Test Owner", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: "1" },
      encoding: "utf8",
      timeout: 60_000
    });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  }

  for (const [label, bad] of [["513 tegn", "d".repeat(DEVICE_ID_MAX_LENGTH + 1)], ["2672 tegn (btree-vinduet)", "d".repeat(2672)], ["tom streng", ""]] as const) {
    it(`--device ${label}: kode 2 og en melding uten verdien; ingen billett skrives ut`, () => {
      const r = runCli(["--kind", "iphone", "--device", bad]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("ugyldig --device (1 til 512 tegn)");
      expect(r.stderr).not.toContain("ddddd");
      expect(r.stdout).not.toContain("enr_");
    }, 90_000);
  }

  it("--device på nøyaktig 512 tegn passerer valideringen (og feiler først på databasen, hvis port er lukket): aldri kode 2 eller en ugyldig-device-melding", () => {
    const r = runCli(["--kind", "iphone", "--device", "d".repeat(DEVICE_ID_MAX_LENGTH)]);
    expect(r.status).not.toBe(2);
    expect(r.stderr).not.toContain("ugyldig --device");
    expect(r.stdout).not.toContain("enr_");
  }, 90_000);
});
