import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DevicePostureService, DeviceTrustService, SessionGrantService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DEVICE_TRUST_OFF, DeviceTrustConfigError, assertDeviceTrustConfig, deviceTrustConfigOrExit, deviceTrustOrExit, startDeviceTrust } from "../src/device-trust-wiring.ts";

/**
 * WP-MC4a K8: oppstarten av device trust i api og worker.
 *  A. kildevakter: ÉN oppstart i api (etter org-sesjoner, FØR SessionGrantService), grants- og verktøydelen spres inn, ren konfigurasjonskontroll i worker, flagget leses aldri rått utenfor wiring-filen.
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), frosne tomme objekter.
 *  C. ukjent verdi: api OG worker nekter å starte, kun koden i meldingen (aldri verdien); en skrivefeil er aldri en stille AV eller enforce.
 *  D. observe/enforce: runtime PÅ (gaten, grants-valget, verktøyvalget); manglende migrasjon 163 nekter.
 *  E. compose/miljø: flagget når kun api og worker.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const FLAG = "JARVIS_MC_DEVICE_TRUST";

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart, etter org-sesjoner og FØR SessionGrantService; grants-valget spres inn sist; verktøyvalget til både executive og owner_controls; flagget leses aldri rått", () => {
    expect(count(MAIN, /const deviceTrust = await deviceTrustOrExit\(pool, process\.env\);/g)).toBe(1);
    expect(MAIN.indexOf("const orgSessions = await orgSessionsOrExit(pool, process.env, undefined, companyLock.service);")).toBeLessThan(MAIN.indexOf("const deviceTrust = await deviceTrustOrExit(pool, process.env);"));
    expect(MAIN.indexOf("const deviceTrust = await deviceTrustOrExit(pool, process.env);")).toBeLessThan(MAIN.indexOf("new SessionGrantService("));
    // WP-MC7 la til `...authorityV2.grants` (tomt objekt uten `enforce`) etter `...deviceTrust.grants` i den samme opsjonslisten.
    // WP-MC4b la til `...companyLock.grants` (tomt objekt uten JARVIS_MC_COMPANY_LOCK) sist i den samme opsjonslisten.
    expect(count(MAIN, /\.\.\.orgSessions\.grants, \.\.\.deviceTrust\.grants, \.\.\.authorityV2\.grants, \.\.\.companyLock\.grants \}\)/g)).toBe(1);
    expect(count(MAIN, /\.\.\.deviceTrust\.tools/g)).toBe(1);
    expect(count(MAIN, /\.length > 0\)\), deviceTrust\.tools\),/g)).toBe(1);
    // Fiks-runde 1 (B-H1): `DeviceEnrollmentService` får SAMME gate (`...deviceTrust.grants`), én gang og kun der, etter medlemskaps-valget og før typevalget
    expect(count(MAIN, /new DeviceEnrollmentService\(\{[^}]*\.\.\.mcMembership\.identity,\s*\.\.\.deviceTrust\.grants,\s*channelBindingMode: stepUpGate\.setting\.mode\s*\}\)/g)).toBe(1);
    // WP-MC4b: `companyLock.secondDevice(deviceTrust.service?.policy)` gir andre-enhet-kilden den SAMME tillitspolicyen som grants-gaten (én referanse til).
    expect(count(MAIN, /deviceTrust\./g)).toBe(5);
    expect(MAIN).not.toContain(FLAG);
  });

  it("worker-main.ts: kun den rene konfigurasjonskontrollen (ingen database, ingen gate, ingen SessionGrantService), etter medlemskap v2", () => {
    expect(count(WORKER, /deviceTrustConfigOrExit\(process\.env\);/g)).toBe(1);
    expect(WORKER.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);")).toBeLessThan(WORKER.indexOf("deviceTrustConfigOrExit(process.env);"));
    expect(WORKER).not.toMatch(/new SessionGrantService\(|deviceTrustOrExit\(|startDeviceTrust\(|DeviceTrustService/);
    expect(WORKER).not.toContain(FLAG);
  });

  it("flagget leses kun via kontraktens hjelpere i `device-trust-wiring.ts`; ingen annen kildefil i apps/api/src nevner det i kode, og wiring-filen leser det aldri rått (`env[...]`)", () => {
    const wiring = codeOf(readFileSync(resolve(REPO, "apps/api/src/device-trust-wiring.ts"), "utf8"));
    expect(wiring).toContain("deviceTrustMode(env)");
    expect(wiring).toContain("deviceTrustConfigProblems(env)");
    expect(wiring).not.toMatch(/env\["JARVIS_MC_DEVICE_TRUST"\]|process\.env\.JARVIS_MC_DEVICE_TRUST/);
    const offenders = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && f !== "device-trust-wiring.ts")
      .filter((f) => codeOf(readFileSync(resolve(REPO, "apps/api/src", f), "utf8")).includes(FLAG));
    expect(offenders).toEqual([]);
  });

  it("ingen ny rute i server.ts: device trust har ingen HTTP-flate i denne pakken (posture-innsamling er en intern tjeneste; PARTIAL)", () => {
    const server = codeOf(readFileSync(resolve(REPO, "apps/api/src/server.ts"), "utf8"));
    expect(server).not.toMatch(/\/device-trust|\/posture|DevicePostureService|DeviceTrustService/);
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4a-st-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc4a_st LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc4a_st");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc4a_st", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);
afterEach(() => vi.restoreAllMocks());

const explode = new Proxy({}, { get() { throw new Error("databasen skal ikke røres uten flagget"); } }) as unknown as pg.Pool;

describe("B: flagg AV leser ingenting og gir frosne tomme objekter", () => {
  it("usatt, tom og `off`: samme frosne runtime, ingen databasebruk; spredningen gir ingen nøkler", async () => {
    for (const env of [{}, { [FLAG]: "" }, { [FLAG]: "off" }]) {
      const rt = await startDeviceTrust({ pool: explode, env });
      expect(rt, JSON.stringify(env)).toBe(DEVICE_TRUST_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.mode).toBe("off");
      expect(rt.service).toBeUndefined();
      expect(rt.posture).toBeUndefined();
      expect(rt.grants).toEqual({});
      expect(rt.tools).toEqual({});
      expect({ channelBindingMode: "observe", ...rt.grants }).toEqual({ channelBindingMode: "observe" });
      expect(() => assertDeviceTrustConfig(env)).not.toThrow();
    }
    expect(Object.isFrozen(DEVICE_TRUST_OFF)).toBe(true);
    expect(Object.isFrozen(DEVICE_TRUST_OFF.grants)).toBe(true);
    expect(Object.isFrozen(DEVICE_TRUST_OFF.tools)).toBe(true);
  });

  it("deviceTrustOrExit og deviceTrustConfigOrExit uten flagg avslutter aldri", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    expect(await deviceTrustOrExit(explode, {})).toBe(DEVICE_TRUST_OFF);
    expect(() => deviceTrustConfigOrExit({})).not.toThrow();
    expect(() => deviceTrustConfigOrExit({ [FLAG]: "off" })).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("C: en ukjent verdi nekter oppstart (api og worker), kun koden i meldingen", () => {
  const BAD = ["Enforce", "ENFORCE", "enforce ", " enforce", "observer", "Observe", "true", "false", "1", "0", "on", "yes", "OFF", " off", "off ", "enforced", "x"];

  it("startDeviceTrust: hver ugyldig verdi gir DeviceTrustConfigError med nøyaktig koden, uten verdien i meldingen, og databasen røres ikke", async () => {
    for (const value of BAD) {
      const err = await startDeviceTrust({ pool: explode, env: { [FLAG]: value } }).catch((e: unknown) => e);
      expect(err, value).toBeInstanceOf(DeviceTrustConfigError);
      expect((err as DeviceTrustConfigError).problems, value).toEqual(["device_trust_mode_invalid"]);
      expect((err as Error).message, value).toBe("device_trust_config_invalid: device_trust_mode_invalid");
      expect(() => assertDeviceTrustConfig({ [FLAG]: value }), value).toThrow(DeviceTrustConfigError);
    }
  });

  it("api: deviceTrustOrExit avslutter med kode 1 og en melding med kun problemkoden (aldri verdien)", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(deviceTrustOrExit(explode, { [FLAG]: "hemmelig-verdi" })).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line["msg"]).toBe("mc_device_trust_config_invalid_refusing_to_start");
    expect(line["problems"]).toEqual(["device_trust_mode_invalid"]);
    expect(JSON.stringify(line)).not.toContain("hemmelig-verdi");
  });

  it("worker: deviceTrustConfigOrExit avslutter med kode 1 og samme melding; gyldige verdier avslutter ikke", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => deviceTrustConfigOrExit({ [FLAG]: "Enforce" })).toThrow("exit:1");
    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line).toMatchObject({ msg: "mc_device_trust_config_invalid_refusing_to_start", problems: ["device_trust_mode_invalid"] });
    expect(JSON.stringify(line)).not.toContain("Enforce");
    exit.mockClear();
    for (const value of ["observe", "enforce", "off", ""]) expect(() => deviceTrustConfigOrExit({ [FLAG]: value }), value).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("D: observe/enforce", () => {
  it("runtime PÅ: gaten er DeviceTrustService i riktig modus, grants-valget er nøyaktig `{ deviceTrust: service }`, verktøyvalget er `{ deviceTrust: true }`, og oppstarten logger kun modusen", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const logs: Array<Record<string, unknown>> = [];
      const rt = await startDeviceTrust({ pool: app, env: { [FLAG]: mode }, log: (l) => logs.push(l) });
      expect(rt.enabled).toBe(true);
      expect(rt.mode).toBe(mode);
      expect(rt.service).toBeInstanceOf(DeviceTrustService);
      expect(rt.service?.mode).toBe(mode);
      expect(rt.posture).toBeInstanceOf(DevicePostureService);
      expect(rt.grants).toEqual({ deviceTrust: rt.service });
      expect(rt.grants.deviceTrust).toBe(rt.service);
      expect(rt.tools).toEqual({ deviceTrust: true });
      expect(logs).toEqual([{ msg: "mc_device_trust_enabled", mode }]);
      // spredt inn i en ekte SessionGrantService (typen og formen stemmer)
      expect(new SessionGrantService(app, { channelBindingMode: "observe", ...rt.grants })).toBeInstanceOf(SessionGrantService);
    }
  });

  it("migrasjon 163 mangler (kolonner eller evidenstabell): oppstarten feiler (aldri tolket som «alt i orden»), også via deviceTrustOrExit (kode 1)", async () => {
    const noColumns = { query: async () => { throw Object.assign(new Error('column "trust_state" does not exist'), { code: "42703" }); } } as unknown as pg.Pool;
    await expect(startDeviceTrust({ pool: noColumns, env: { [FLAG]: "enforce" }, log: () => undefined })).rejects.toThrow("trust_state");
    let calls = 0;
    const noTable = { query: async () => { calls += 1; if (calls === 2) throw Object.assign(new Error('relation "device_posture_evidence" does not exist'), { code: "42P01" }); return { rows: [] }; } } as unknown as pg.Pool;
    await expect(startDeviceTrust({ pool: noTable, env: { [FLAG]: "observe" }, log: () => undefined })).rejects.toThrow("device_posture_evidence");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(deviceTrustOrExit(noColumns, { [FLAG]: "enforce" })).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "mc_device_trust_startup_failed_refusing_to_start" });
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("W07 (fiks-runde 1): en ukjent verdi er ALDRI `enforce` og aldri en stille `off` ved oppstart", () => {
  it("den rene modusfunksjonen gir `off` for alt som ikke er eksakt `observe`/`enforce` (aldri `enforce` for `true`, `1`, `on`, `ENFORCE`...), og oppstartskontrollen stopper nettopp disse verdiene før modusen brukes", async () => {
    const { deviceTrustMode } = await import("@jarvis/contracts");
    for (const raw of ["true", "1", "on", "yes", "Enforce", "ENFORCE", " enforce", "enforce ", "observe\n", "enable", "enforced", "Observe", "false", "0", "disabled"]) {
      expect(deviceTrustMode({ [FLAG]: raw }), raw).toBe("off");
      expect(() => assertDeviceTrustConfig({ [FLAG]: raw }), raw).toThrow(DeviceTrustConfigError);
      await expect(startDeviceTrust({ pool: { query: () => { throw new Error("skal aldri leses"); } } as unknown as pg.Pool, env: { [FLAG]: raw }, log: () => undefined }), raw).rejects.toBeInstanceOf(DeviceTrustConfigError);
    }
    for (const raw of ["observe", "enforce"]) expect(deviceTrustMode({ [FLAG]: raw }), raw).toBe(raw);
  });
});

describe("E: miljø og compose", () => {
  it("flagget når KUN api og worker (aldri migrate, voice eller browser), compose har det i begge, .env.example har det kommentert (standarden er AV)", async () => {
    const { SERVICE_ENV } = (await import(pathToFileURL(resolve(REPO, "infra/local/service-env.mjs")).href)) as { SERVICE_ENV: Record<string, readonly string[]> };
    const compose = readFileSync(resolve(REPO, "infra/local/docker-compose.yml"), "utf8");
    expect(SERVICE_ENV.api).toContain(FLAG);
    expect(SERVICE_ENV.worker).toContain(FLAG);
    for (const service of Object.keys(SERVICE_ENV).filter((s) => s !== "api" && s !== "worker")) expect(SERVICE_ENV[service], service).not.toContain(FLAG);
    expect(count(compose, new RegExp(`${FLAG}: "\\$\\{${FLAG}:-\\}"`, "g"))).toBe(2);
    // (hver oppføring nevner navnet to ganger: nøkkelen og `${...}`; to tjenester = fire treff, ingen andre steder)
    expect(count(compose, new RegExp(FLAG, "g"))).toBe(4);
    const envExample = readFileSync(resolve(REPO, ".env.example"), "utf8");
    expect(envExample).toContain(`# ${FLAG}=observe`);
    expect(envExample).not.toMatch(new RegExp(`^${FLAG}=`, "m"));
  });
});
