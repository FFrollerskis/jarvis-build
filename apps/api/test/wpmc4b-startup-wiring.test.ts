import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recoveryContactSecretKey } from "@jarvis/contracts";
import { DeviceTrustService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import {
  COMPANY_LOCK_OFF, CompanyLockConfigError, LoggingCompanyLockSignalSink, assertCompanyLockConfig, startCompanyLock
} from "../src/company-lock-wiring.ts";
import {
  ProviderRecoverySecretReader, RECOVERY_OFF, RecoveryConfigError, LoggingRecoverySignalSink, UnavailableIdentityRecoveryPort, assertRecoveryConfig, startRecovery
} from "../src/recovery-wiring.ts";

/**
 * WP-MC4b K11/K8: oppstarten av Company Lock og recovery i api og worker.
 *  A. kildevakter: ÉN oppstart hver i api (lock FØR org-sesjonene, recovery etter MC-13a), grants-valget spres inn sist, prompt-ledgeren når begge `ConfirmationStore`, worker har kun den rene kontrollen (recovery) og lock-parity, flaggene leses aldri rått, ingen succession-rute.
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), frosne tomme objekter.
 *  C. ukjent verdi og manglende forutsetninger: kun koden i meldingen (aldri verdien); en skrivefeil er aldri en stille AV eller enforce.
 *  D. observe/enforce/on mot EKTE Postgres: tjenestene, andre-enhet-kilden kun i api med enforce; manglende migrasjon nekter.
 *  E. compose/miljø: flaggene når kun api og worker. F. signalmottakerne og hemmelighetsleseren.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const read = (path: string): string => readFileSync(resolve(REPO, path), "utf8");
const MAIN = codeOf(read("apps/api/src/main.ts"));
const WORKER = codeOf(read("apps/api/src/worker-main.ts"));
const SERVER = codeOf(read("apps/api/src/server.ts"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const FLAGS = ["JARVIS_MC_COMPANY_LOCK", "JARVIS_MC_RECOVERY"];
/** Et oppdiktet SMS-nummer (bygget ved kjøring; ingen ekte kontaktinfo i repoet). */
const FAKE_SMS_NUMBER = `+47${"9".repeat(8)}`;
const throwingPool = (): pg.Pool => ({ query: () => { throw new Error("pool_used"); } }) as unknown as pg.Pool;

describe("A: kildevakter", () => {
  it("main.ts: lock-oppstarten FØR org-sesjonene (som får tjenesten), recovery etter MC-13a, grants-valget spres inn sist, andre-enhet-valget til authority v2, prompt-ledgeren til ConfirmationStore, ruten via `recovery.api()`", () => {
    expect(count(MAIN, /const companyLock = await companyLockOrExit\(pool, process\.env\);/g)).toBe(1);
    expect(count(MAIN, /const orgSessions = await orgSessionsOrExit\(pool, process\.env, undefined, companyLock\.service\);/g)).toBe(1);
    expect(MAIN.indexOf("const companyLock = await companyLockOrExit(")).toBeLessThan(MAIN.indexOf("const orgSessions = await orgSessionsOrExit("));
    expect(count(MAIN, /\.\.\.orgSessions\.grants, \.\.\.deviceTrust\.grants, \.\.\.authorityV2\.grants, \.\.\.companyLock\.grants \}\)/g)).toBe(1);
    expect(count(MAIN, /\.\.\.companyLock\.secondDevice\(deviceTrust\.service\?\.policy\)/g)).toBe(1);
    expect(count(MAIN, /new ConfirmationStore\(pool, undefined, companyLock\.promptGuard\)/g)).toBe(1);
    expect(count(MAIN, /new ConfirmationStore\(/g)).toBe(1);
    expect(count(MAIN, /const recovery = await recoveryOrExit\(pool, deviceTrust, readSecretProvider\);/g)).toBe(1);
    expect(MAIN.indexOf("await mcSecurityEventsOrExit(")).toBeLessThan(MAIN.indexOf("const recovery = await recoveryOrExit("));
    expect(count(MAIN, /\.\.\.recovery\.api\(\),/g)).toBe(1);
    for (const flag of FLAGS) expect(MAIN).not.toContain(flag);
  });

  it("worker-main.ts: recovery har kun den rene konfigurasjonskontrollen (ingen database, ingen timer, ingen tjeneste), lock-paritet (config + ledger for agent-stien), og ConfirmationStore får SAMME ledger", () => {
    expect(count(WORKER, /recoveryConfigOrExit\(process\.env\);/g)).toBe(1);
    expect(count(WORKER, /const companyLock = await companyLockOrExit\(pool, process\.env, "worker"\);/g)).toBe(1);
    expect(count(WORKER, /new ConfirmationStore\(pool, undefined, companyLock\.promptGuard\)/g)).toBe(1);
    expect(count(WORKER, /new ConfirmationStore\(/g)).toBe(1);
    expect(WORKER.indexOf("deviceTrustConfigOrExit(process.env);")).toBeLessThan(WORKER.indexOf("recoveryConfigOrExit(process.env);"));
    expect(WORKER).not.toMatch(/recoveryOrExit\(|startRecovery\(|RecoveryService|SuccessionService|composeRecovery|new SessionGrantService\(/);
    for (const flag of FLAGS) expect(WORKER).not.toContain(flag);
  });

  it("flaggene leses kun via kontraktens hjelpere i wiring-filene (aldri rått), og ingen annen kildefil i apps/api/src nevner dem i kode", () => {
    const lock = codeOf(read("apps/api/src/company-lock-wiring.ts"));
    expect(lock).toContain("companyLockMode(env)");
    expect(lock).toContain("companyLockConfigProblems(env)");
    expect(lock).not.toMatch(/env\["JARVIS_MC_COMPANY_LOCK"\]|process\.env\.JARVIS_MC_COMPANY_LOCK/);
    const recovery = codeOf(read("apps/api/src/recovery-wiring.ts"));
    expect(recovery).toContain("recoveryMode(env)");
    expect(recovery).toContain("recoveryConfigProblems(env)");
    expect(recovery).not.toMatch(/env\["JARVIS_MC_RECOVERY"\]|process\.env\.JARVIS_MC_RECOVERY/);
    // Ops-CLI-ens prosess-inngang leser modusen kun via kontraktens `recoveryMode(env)` og nevner flaggnavnet kun i en melding til operatøren (aldri en rå lesing).
    const main = codeOf(read("apps/api/src/recovery-main.ts"));
    expect(main).toContain("recoveryMode(env)");
    expect(main).not.toMatch(/env\["JARVIS_MC_RECOVERY"\]|process\.env\.JARVIS_MC_RECOVERY|env\.JARVIS_MC_RECOVERY/);
    const offenders = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !["company-lock-wiring.ts", "recovery-wiring.ts", "company-lock-cli.ts", "recovery-cli.ts", "recovery-main.ts"].includes(f))
      .filter((f) => FLAGS.some((flag) => codeOf(read(`apps/api/src/${f}`)).includes(flag)));
    expect(offenders).toEqual([]);
  });

  it("succession har INGEN rute: hverken server.ts eller rutefilen nevner succession-tjenesten, `createRequest` eller en /succession-sti, og rutene godtar kun de tre selvbetjente kindene", () => {
    const routes = codeOf(read("apps/api/src/recovery-routes.ts"));
    for (const source of [SERVER, routes]) expect(source).not.toMatch(/SuccessionService|createRequest|\/succession|succession-/i);
    expect(routes).toContain("isSelfServiceRecoveryKind(kind)");
    expect(routes).not.toMatch(/recordApproval|operatorDecision|\.complete\(|RecoveryAdminService|createEnrollmentTicket/);
    expect(count(SERVER, /handleRecoveryRoute\(/g)).toBe(1);
    expect(count(SERVER, /deps\.recovery\b/g)).toBeGreaterThanOrEqual(2);
  });

  it("CLI-ene og wiring skriver aldri en hemmelighet: ingen `console.log` av token, ticket-secret eller kontaktverdi utenom den ene linjen med billetten", () => {
    const cli = codeOf(read("apps/api/src/recovery-cli.ts"));
    expect(count(cli, /out\.ticket\.secret/g)).toBe(1);
    expect(cli).not.toMatch(/cancel_token|test_code|secret_value/);
  });
});

describe("B: flagg AV = main", () => {
  it("usatt, tom og `off`: ingen databaselesing (en pool som kaster beviser det), frosne tomme objekter", async () => {
    for (const value of [undefined, "", "off"]) {
      const env = value === undefined ? {} : { JARVIS_MC_COMPANY_LOCK: value, JARVIS_MC_RECOVERY: value };
      const lock = await startCompanyLock({ pool: throwingPool(), env });
      expect(lock).toBe(COMPANY_LOCK_OFF);
      expect(Object.isFrozen(lock)).toBe(true);
      expect(lock.service).toBeUndefined();
      expect(lock.promptGuard).toBeUndefined();
      expect(lock.grants).toEqual({});
      expect(lock.secondDevice()).toEqual({});
      const recovery = await startRecovery({ pool: throwingPool(), env, deviceTrust: { service: undefined } });
      expect(recovery).toBe(RECOVERY_OFF);
      expect(recovery.api()).toEqual({});
      expect(recovery.service).toBeUndefined();
    }
  });
});

describe("C: ukjent verdi og manglende forutsetninger", () => {
  it("Company Lock: en ukjent verdi eller PÅ uten org-sesjoner nekter (kun kodene, aldri verdien); AV kaster aldri", () => {
    for (const bad of ["Enforce", "ON", "true", "1", " observe", "observe ", "enforce\n", "yes"]) {
      let thrown: unknown;
      try {
        assertCompanyLockConfig({ JARVIS_MC_COMPANY_LOCK: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, bad).toBeInstanceOf(CompanyLockConfigError);
      expect((thrown as CompanyLockConfigError).problems).toEqual(["company_lock_mode_invalid"]);
      expect((thrown as Error).message).not.toContain(bad.trim() === "" ? "§" : bad.trim());
    }
    for (const mode of ["observe", "enforce"]) {
      expect(() => assertCompanyLockConfig({ JARVIS_MC_COMPANY_LOCK: mode })).toThrow(/company_lock_requires_org_sessions/);
      expect(() => assertCompanyLockConfig({ JARVIS_MC_COMPANY_LOCK: mode, JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true" })).not.toThrow();
    }
    expect(() => assertCompanyLockConfig({})).not.toThrow();
  });

  it("recovery: en ukjent verdi, PÅ uten medlemskap v2, uten device trust eller med en ugyldig nedkjøling nekter (kodene i meldingen); startRecovery uten trust-tjeneste nekter også", async () => {
    for (const bad of ["ON", "true", "1", " on", "yes"]) expect(() => assertRecoveryConfig({ JARVIS_MC_RECOVERY: bad }), bad).toThrow(/recovery_mode_invalid/);
    expect(() => assertRecoveryConfig({ JARVIS_MC_RECOVERY: "on" })).toThrow(/recovery_requires_membership_v2.*recovery_requires_device_trust|recovery_requires_device_trust/);
    const base = { JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "observe" };
    expect(() => assertRecoveryConfig(base)).not.toThrow();
    for (const bad of ["59", "3599", "2592001", "abc", "-1", "1.5"]) expect(() => assertRecoveryConfig({ ...base, JARVIS_MC_RECOVERY_COOLING_OFF_S: bad }), bad).toThrow(/recovery_cooling_off_invalid/);
    expect(() => assertRecoveryConfig({ ...base, JARVIS_MC_RECOVERY_COOLING_OFF_S: "3600" })).not.toThrow();
    expect(() => assertRecoveryConfig({ ...base, JARVIS_MC_DEVICE_TRUST: "off" })).toThrow(/recovery_requires_device_trust/);
    // fiks-runde 1: bekreftelsesfristen for en uautentisert start (3600 til 604800 s) og serverhemmeligheten (minst 32 synlige tegn) valideres også, med kun koden i meldingen (aldri verdien)
    for (const bad of ["3599", "604801", "abc", "-1", "1.5", "0", "1e5"]) expect(() => assertRecoveryConfig({ ...base, JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S: bad }), bad).toThrow(/recovery_confirm_window_invalid/);
    for (const ok of ["3600", "86400", "604800", ""]) expect(() => assertRecoveryConfig({ ...base, JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S: ok }), ok).not.toThrow();
    const shortKey = "kort-nokkel";
    let thrown: unknown;
    try {
      assertRecoveryConfig({ ...base, JARVIS_RECOVERY_SOURCE_KEY: shortKey });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RecoveryConfigError);
    expect((thrown as RecoveryConfigError).problems).toEqual(["recovery_source_key_invalid"]);
    expect((thrown as Error).message).not.toContain(shortKey);
    for (const bad of ["x".repeat(31), `${"x".repeat(32)} med mellomrom`, `${"x".repeat(31)}æ`]) expect(() => assertRecoveryConfig({ ...base, JARVIS_RECOVERY_SOURCE_KEY: bad })).toThrow(/recovery_source_key_invalid/);
    for (const ok of ["k".repeat(32), "k".repeat(200), ""]) expect(() => assertRecoveryConfig({ ...base, JARVIS_RECOVERY_SOURCE_KEY: ok })).not.toThrow();
    // AV: begge er uten virkning (en ugyldig verdi stopper aldri en prosess uten recovery)
    expect(() => assertRecoveryConfig({ JARVIS_RECOVERY_SOURCE_KEY: "x", JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S: "1" })).not.toThrow();
    await expect(startRecovery({ pool: throwingPool(), env: base, deviceTrust: { service: undefined } })).rejects.toBeInstanceOf(RecoveryConfigError);
    await expect(startRecovery({ pool: throwingPool(), env: { JARVIS_MC_RECOVERY: "Maybe" }, deviceTrust: { service: undefined } })).rejects.toBeInstanceOf(RecoveryConfigError);
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let bare: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4b-st-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc4b_st LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc4b_st");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc4b_st", password: "pw2" });
  // en database UTEN migrasjonene (skjemaet mangler: nektes)
  await leased.postgres.createDatabase("jarvis_empty");
  bare = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_empty", user: "postgres", password: "pw" });
  bare.on("error", () => undefined);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await bare?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const LOCK_ENV = { JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true" };

describe("D: PÅ mot ekte Postgres", () => {
  it("Company Lock observe/enforce: tjenesten, prompt-ledgeren og grants-valget (kun api); andre-enhet-kilden KUN i api med enforce; worker får ledgeren men ingen grants og ingen kilde", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = (line: Record<string, unknown>): void => void lines.push(line);
    const observe = await startCompanyLock({ pool: app, env: { ...LOCK_ENV, JARVIS_MC_COMPANY_LOCK: "observe" }, log });
    expect(observe.enabled).toBe(true);
    expect(observe.mode).toBe("observe");
    expect(observe.service?.mode).toBe("observe");
    expect(observe.promptGuard).toBeDefined();
    expect(observe.grants.companyLock).toBe(observe.service);
    expect(observe.secondDevice()).toEqual({});
    const enforce = await startCompanyLock({ pool: app, env: { ...LOCK_ENV, JARVIS_MC_COMPANY_LOCK: "enforce" }, log });
    expect(enforce.service?.mode).toBe("enforce");
    const wired = enforce.secondDevice(new DeviceTrustService(app, { mode: "enforce" }).policy).secondDevice;
    expect(Object.keys(wired ?? {}).sort()).toEqual(["initiator", "verifier"]);
    const worker = await startCompanyLock({ pool: app, env: { ...LOCK_ENV, JARVIS_MC_COMPANY_LOCK: "enforce" }, role: "worker", log });
    expect(worker.promptGuard).toBeDefined();
    expect(worker.grants).toEqual({});
    expect(worker.secondDevice()).toEqual({});
    expect(lines.filter((l) => l["msg"] === "mc_company_lock_enabled").map((l) => [l["mode"], l["role"]])).toEqual([["observe", "api"], ["enforce", "api"], ["enforce", "worker"]]);
    // en manglende migrasjon nekter (aldri tolket som «alt i orden»)
    await expect(startCompanyLock({ pool: bare, env: { ...LOCK_ENV, JARVIS_MC_COMPANY_LOCK: "enforce" }, log })).rejects.toBeDefined();
    // konfigurasjonen kontrolleres FØR databasen
    await expect(startCompanyLock({ pool: throwingPool(), env: { JARVIS_MC_COMPANY_LOCK: "enforce" } })).rejects.toBeInstanceOf(CompanyLockConfigError);
  });

  it("recovery PÅ: tjenestene, ruten via api() og sveipet som kan stoppes; en manglende migrasjon nekter", async () => {
    const env = { JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "observe", JARVIS_MC_RECOVERY_COOLING_OFF_S: "7200" };
    const lines: Record<string, unknown>[] = [];
    const trust = new DeviceTrustService(app, { mode: "observe" });
    const runtime = await startRecovery({ pool: app, env, deviceTrust: { service: trust }, log: (line) => void lines.push(line), sweepIntervalMs: 60_000, routes: { minResponseMs: 0 } });
    try {
      expect(runtime.enabled).toBe(true);
      expect(runtime.service).toBeDefined();
      expect(runtime.contacts).toBeDefined();
      expect(Object.keys(runtime.api())).toEqual(["recovery"]);
      expect(runtime.api().recovery?.minResponseMs).toBe(0);
      // kontaktbytte-avbruddet (`POST /recovery/contact/cancel`) er koblet til den SAMME tjenesten som sveipet bruker
      expect(runtime.api().recovery?.contacts).toBe(runtime.contacts);
      expect(lines.find((l) => l["msg"] === "mc_recovery_enabled")).toEqual({ msg: "mc_recovery_enabled", cooling_off_s: 7200, confirm_window_s: "default" });
    } finally {
      runtime.stop();
    }
    await expect(startRecovery({ pool: bare, env, deviceTrust: { service: trust }, log: () => undefined })).rejects.toBeDefined();
  });
});

describe("E: compose og miljø", () => {
  it("flaggene når KUN api og worker (aldri migrate, voice eller browser), og er dokumentert som kommenterte linjer i .env.example", async () => {
    const mod = (await import(pathToFileURL(resolve(REPO, "infra/local/service-env.mjs")).href)) as { SERVICE_ENV: Record<string, readonly string[]> };
    for (const name of ["JARVIS_MC_COMPANY_LOCK", "JARVIS_MC_RECOVERY", "JARVIS_MC_RECOVERY_COOLING_OFF_S", "JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S"]) {
      expect(mod.SERVICE_ENV["api"], name).toContain(name);
      expect(mod.SERVICE_ENV["worker"], name).toContain(name);
      for (const other of ["migrate", "voice", "browser"]) expect(mod.SERVICE_ENV[other], `${other}:${name}`).not.toContain(name);
    }
    // serverhemmeligheten for kilde-/subjektreferansene (HMAC) er en HEMMELIGHET: kun api (workeren har ingen recovery-rute), aldri migrate, voice eller browser
    expect(mod.SERVICE_ENV["api"]).toContain("JARVIS_RECOVERY_SOURCE_KEY");
    for (const other of ["worker", "migrate", "voice", "browser"]) expect(mod.SERVICE_ENV[other], `${other}:JARVIS_RECOVERY_SOURCE_KEY`).not.toContain("JARVIS_RECOVERY_SOURCE_KEY");
    const example = read(".env.example");
    for (const line of ["# JARVIS_MC_COMPANY_LOCK=observe", "# JARVIS_MC_RECOVERY=on", "# JARVIS_MC_RECOVERY_COOLING_OFF_S=86400", "# JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S=86400", "# JARVIS_RECOVERY_SOURCE_KEY="]) expect(example).toContain(line);
    expect(example).not.toMatch(/^JARVIS_MC_(COMPANY_LOCK|RECOVERY)/m);
    expect(example).not.toMatch(/^JARVIS_RECOVERY_SOURCE_KEY/m);
  });
});

describe("F: signalmottakere og hemmelighetsleser", () => {
  it("signalene blir strukturerte logglinjer med KUN id-er og faste koder (aldri ekstra felt)", () => {
    const lines: Record<string, unknown>[] = [];
    new LoggingCompanyLockSignalSink((line) => void lines.push(line)).emit({ kind: "lock_denied", tenant_id: "t1", at_ms: 5, code: "idle_lock", person_id: "p1", device_id: "d1", count: 3 });
    new LoggingCompanyLockSignalSink((line) => void lines.push(line)).emit({ kind: "policy_unreadable", tenant_id: "t1", at_ms: 6, code: "org_lock_policy_unreadable" });
    new LoggingRecoverySignalSink((line) => void lines.push(line)).emit({ kind: "recovery_started", tenant_id: "t1", at_ms: 7, code: "recovery_started", recovery_id: "rec-x", person_id: "p1", count: 1 });
    expect(lines).toEqual([
      { msg: "mc_company_lock_signal", kind: "lock_denied", tenant_id: "t1", code: "idle_lock", at_ms: 5, person_id: "p1", device_id: "d1", count: 3 },
      { msg: "mc_company_lock_signal", kind: "policy_unreadable", tenant_id: "t1", code: "org_lock_policy_unreadable", at_ms: 6 },
      { msg: "mc_recovery_signal", kind: "recovery_started", tenant_id: "t1", code: "recovery_started", at_ms: 7, recovery_id: "rec-x", person_id: "p1", count: 1 }
    ]);
  });

  it("hemmelighetsleseren leser KUN avledede `RECOVERY_CONTACT_<16 store hex>`-navn (en peker i databasen kan aldri lese en vilkårlig hemmelighet), skiller manglende fra utilgjengelig og trimmer aldri verdien", async () => {
    const asked: string[] = [];
    const [ok, empty, throws, absent] = [0, 1, 2, 3].map((slot) => recoveryContactSecretKey("t-leser", "p-leser", slot)) as [string, string, string, string];
    const provider = {
      get: (ref: string): Promise<string | null | undefined> => {
        asked.push(ref);
        if (ref === throws) return Promise.reject(new Error("nede"));
        return Promise.resolve(ref === ok ? FAKE_SMS_NUMBER : ref === empty ? "   " : ref === "ANNEN_HEMMELIGHET" ? "hemmelig" : undefined);
      }
    };
    const reader = new ProviderRecoverySecretReader(provider);
    expect(await reader.read("/recovery/contacts", ok)).toEqual({ status: "found", value: FAKE_SMS_NUMBER });
    expect(await reader.read("/hvilken-som-helst", absent)).toEqual({ status: "missing" });
    expect(await reader.read("/recovery/contacts", empty)).toEqual({ status: "missing" });
    expect(await reader.read("/recovery/contacts", throws)).toEqual({ status: "unavailable" });
    // alt som ikke er et avledet navn (gamle frie navn, feil lengde, små bokstaver, ikke-hex) er `missing` og slår ALDRI opp i leverandøren
    const before = asked.length;
    for (const key of ["ANNEN_HEMMELIGHET", "JARVIS_DB_PASSWORD", "RECOVERY_CONTACT_OK", ok.toLowerCase(), "RECOVERY_CONTACT_", `RECOVERY_CONTACT_${"X".repeat(41)}`, `RECOVERY_CONTACT_${"X".repeat(16)}`, ok.slice(0, -1), `${ok}0`]) {
      expect(await reader.read("/recovery/contacts", key), key).toEqual({ status: "missing" });
    }
    expect(asked.length).toBe(before);
    expect(asked).not.toContain("ANNEN_HEMMELIGHET");
    expect(asked).not.toContain("JARVIS_DB_PASSWORD");
  });

  it("IdP-porten i produksjon er ærlig `idp_unavailable` (BLOCKED_EXTERNAL: ingen leverandøradapter)", async () => {
    expect(await new UnavailableIdentityRecoveryPort().resetPasskey()).toEqual({ ok: false, code: "idp_unavailable" });
  });
});
