import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DeviceService, IdentityService, OrgSessionService, SessionGrantService, SessionService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ORG_SESSIONS_OFF, OrgSessionsConfigError, assertOrgSessionsConfig, orgSessionsConfigOrExit, orgSessionsOrExit, startOrgSessions } from "../src/org-sessions-wiring.ts";

/**
 * WP-MC3 K9 (HF3 MC-3): oppstarten av org-sesjoner i api og worker.
 *  A. kildevakter: ÉN oppstart i api (etter medlemskap v2, før `SessionGrantService`), ren konfigurasjonskontroll i worker, flagget leses kun i `org-sessions-wiring.ts` (via `orgSessionsEnabled`), `/me/memberships` og switch-ruten har ingen annen vei til identiteten enn grantet.
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), tomme objekter - ethvert annet enn eksakt «true» er AV, også med ugyldig step-up-verdi.
 *  C. flagg PÅ: ugyldig konfigurasjon (uten medlemskap v2, ukjent step-up) nekter oppstart med kun koder; manglende migrasjon 162 nekter; gyldig gir et runtime som bygger `OrgSessionService`.
 *  D. `orgSessionsOrExit`/`orgSessionsConfigOrExit` avslutter prosessen (kode 1) med en tydelig melding uten verdier.
 *  E. compose/miljø: flaggene når kun api og worker.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart etter medlemskap v2 og FØR SessionGrantService; grants- og rutedelen spres inn; flagget leses aldri rått", () => {
    expect(count(MAIN, /const orgSessions = await orgSessionsOrExit\(pool, process\.env, undefined, companyLock\.service\);/g)).toBe(1);
    // WP-MC4b: org-sesjonene får Company Lock-tjenesten som 4. argument (`undefined` for IdP-helsen; tjenesten er `undefined` uten JARVIS_MC_COMPANY_LOCK) - startes derfor etter lock-oppstarten.
    expect(MAIN.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);")).toBeLessThan(MAIN.indexOf("const orgSessions = await orgSessionsOrExit(pool, process.env, undefined, companyLock.service);"));
    expect(MAIN.indexOf("const orgSessions = await orgSessionsOrExit(pool, process.env, undefined, companyLock.service);")).toBeLessThan(MAIN.indexOf("new SessionGrantService("));
    // WP-MC4a la til `...deviceTrust.grants` (tomt objekt med flagget AV) sist i den samme opsjonslisten; WP-MC7 la til `...authorityV2.grants` (policy_version-kilden, tomt objekt uten `enforce`) etter den.
    expect(count(MAIN, /new SessionGrantService\(pool, \{ channelBindingMode: stepUpGate\.setting\.mode, \.\.\.orgSessions\.grants, \.\.\.deviceTrust\.grants, \.\.\.authorityV2\.grants, \.\.\.companyLock\.grants \}\)/g)).toBe(1);
    expect(count(MAIN, /new SessionGrantService\(/g)).toBe(1);
    // org-switch-tjenesten håndhever SAMME kanalbinding som autoritetene (den delte `authorityDeps`-modusen: ingen fjerde, uavhengig lesing av modusen)
    expect(count(MAIN, /\.\.\.orgSessions\.api\(\{ devices: deviceService, sessions: sessionService, identity: identityService, grants: grantService, channelBindingMode: authorityDeps\.channelBindingMode \}\),/g)).toBe(1);
    expect(MAIN.indexOf("const authorityDeps = {")).toBeLessThan(MAIN.indexOf("...orgSessions.api("));
    expect(MAIN).not.toMatch(/JARVIS_MC_ORG_SESSIONS|JARVIS_MC_SWITCH_STEPUP/);
  });

  it("worker-main.ts: kun den rene konfigurasjonskontrollen (ingen databasebruk, ingen SessionGrantService, ingen OrgSessionService), etter medlemskap v2", () => {
    expect(count(WORKER, /orgSessionsConfigOrExit\(process\.env\);/g)).toBe(1);
    expect(WORKER.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);")).toBeLessThan(WORKER.indexOf("orgSessionsConfigOrExit(process.env);"));
    expect(WORKER).not.toMatch(/new SessionGrantService\(|new OrgSessionService\(|orgSessionsOrExit\(/);
    expect(WORKER).not.toMatch(/JARVIS_MC_ORG_SESSIONS|JARVIS_MC_SWITCH_STEPUP/);
  });

  it("flagget og step-up-valget leses kun via kontraktens hjelpere i `org-sessions-wiring.ts`; ingen annen kildefil i apps/api/src nevner dem i kode", () => {
    const wiring = codeOf(readFileSync(resolve(REPO, "apps/api/src/org-sessions-wiring.ts"), "utf8"));
    expect(wiring).toContain("orgSessionsEnabled(env)");
    expect(wiring).toContain("switchStepUpMode(env)");
    expect(wiring).not.toMatch(/process\.env\["JARVIS_MC_ORG_SESSIONS"\]|env\["JARVIS_MC_ORG_SESSIONS"\]/);
    const offenders = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && f !== "org-sessions-wiring.ts")
      .filter((f) => /JARVIS_MC_ORG_SESSIONS|JARVIS_MC_SWITCH_STEPUP/.test(codeOf(readFileSync(resolve(REPO, "apps/api/src", f), "utf8"))));
    expect(offenders).toEqual([]);
  });

  it("ruten får identiteten KUN fra `resolveGrant` (grantet): ingen lesing av header, kropp eller URL som kan velge tenant; Authorization er den eneste headeren som leses", () => {
    const routes = codeOf(readFileSync(resolve(REPO, "apps/api/src/org-session-routes.ts"), "utf8"));
    expect(routes).not.toMatch(/req\.headers\[|req\.headers\.(?!authorization)/);
    expect(count(routes, /req\.headers\.authorization/g)).toBe(1);
    expect(routes).not.toMatch(/searchParams\.get\(|searchParams\.getAll\(/);
    expect(routes).not.toMatch(/\bslug\b/);
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3-st-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc3_st LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc3_st");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc3_st", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);
afterEach(() => vi.restoreAllMocks());

const ON = { JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true" };
const explode = new Proxy({}, { get() { throw new Error("databasen skal ikke røres uten flagget"); } }) as unknown as pg.Pool;

describe("B: flagg AV leser ingenting og gir tomme objekter", () => {
  it("usatt, tom og `false` er AV: samme frosne tomme runtime, ingen databasebruk, selv med ugyldig step-up-verdi og uten medlemskap v2", async () => {
    const values = ["", "false"];
    for (const env of [{}, ...values.map((v) => ({ JARVIS_MC_ORG_SESSIONS: v, JARVIS_MC_SWITCH_STEPUP: "ugyldig" }))]) {
      const rt = await startOrgSessions({ pool: explode, env });
      expect(rt, JSON.stringify(env)).toBe(ORG_SESSIONS_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.grants).toEqual({});
      expect(rt.api({ devices: {} as never, sessions: {} as never, identity: {} as never, grants: {} as never })).toEqual({});
      expect({ channelBindingMode: "observe", ...rt.grants }).toEqual({ channelBindingMode: "observe" });
      expect(() => assertOrgSessionsConfig(env)).not.toThrow();
    }
    expect(Object.isFrozen(ORG_SESSIONS_OFF)).toBe(true);
    expect(Object.isFrozen(ORG_SESSIONS_OFF.grants)).toBe(true);
  });

  it("alle nesten-sanne verdier STOPPER oppstarten før databasen, i api (startOrgSessions) og worker (assertOrgSessionsConfig) (WP-SECFIX8)", async () => {
    for (const raw of ["TRUE", "True", " true", "true ", "1", "on", "yes"]) {
      const env = { JARVIS_MC_ORG_SESSIONS: raw, JARVIS_MC_MEMBERSHIP_V2: "true" };
      await expect(startOrgSessions({ pool: explode, env }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_MC_ORG_SESSIONS/);
      expect(() => assertOrgSessionsConfig(env), raw).toThrow(/guard_switch_invalid.*JARVIS_MC_ORG_SESSIONS/);
    }
  });

  it("orgSessionsOrExit og orgSessionsConfigOrExit uten flagg avslutter aldri", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    expect(await orgSessionsOrExit(explode, {})).toBe(ORG_SESSIONS_OFF);
    expect(() => orgSessionsConfigOrExit({})).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("C: flagg PÅ", () => {
  it("uten medlemskap v2: ugyldig konfigurasjon (kun kode, aldri verdier), og databasen røres ikke", async () => {
    const err = await startOrgSessions({ pool: explode, env: { JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_SWITCH_STEPUP: "hemmelig" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrgSessionsConfigError);
    expect((err as OrgSessionsConfigError).problems).toEqual(["org_sessions_requires_membership_v2", "switch_stepup_value_invalid"]);
    expect((err as Error).message).not.toContain("hemmelig");
  });

  it("migrasjon 162 mangler: oppstarten feiler (aldri tolket som «alt i orden»)", async () => {
    const withoutColumns = { query: async () => { throw Object.assign(new Error('column "membership_epoch" does not exist'), { code: "42703" }); } } as unknown as pg.Pool;
    await expect(startOrgSessions({ pool: withoutColumns, env: ON, log: () => undefined })).rejects.toThrow("membership_epoch");
  });

  it("gyldig konfigurasjon: runtime PÅ; grants-valget er nøyaktig `orgSessions: true`; rutedelen bygger en ekte OrgSessionService med step-up fra Tool Gateway", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const rt = await startOrgSessions({ pool: app, env: { ...ON, JARVIS_MC_SWITCH_STEPUP: "always" }, log: (l) => logs.push(l) });
    expect(rt.enabled).toBe(true);
    expect(rt.grants).toEqual({ orgSessions: true });
    expect(logs).toEqual([{ msg: "mc_org_sessions_enabled", switch_stepup: "always", idp_health_port: "default_healthy" }]);
    const devices = new DeviceService(app);
    const sessions = new SessionService(app);
    const identity = new IdentityService(app, { membershipV2: true });
    const grants = new SessionGrantService(app, rt.grants);
    const api = rt.api({ devices, sessions, identity, grants });
    expect(api.orgSessions?.service).toBeInstanceOf(OrgSessionService);
    expect(Object.keys(api)).toEqual(["orgSessions"]);
  });

  it("rutedelens tjeneste bruker Tool Gateway sin step-up-regel (`ownerStepUpDenial`): `active` nektes mot en ekstern organisasjon, `signed` fra en eier-kanal passerer (og stopper først på enhetssteget), `signed` fra en ikke-eier-kanal nektes", async () => {
    const [person, home, ext] = ["p-mc3-st-w", "t-mc3-st-home", "t-mc3-st-ext"];
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    for (const t of [home, ext]) {
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, t]);
    }
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('org-mc3-st-ext', $1, 'Ekstern', 'external')", [ext]);
    const rt = await startOrgSessions({ pool: app, env: ON, log: () => undefined });
    const service = rt.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: new IdentityService(app, { membershipV2: true }), grants: new SessionGrantService(app, rt.grants) }).orgSessions?.service;
    expect(service).toBeDefined();
    // (identitet og kilde-grant er ett og samme bevis: kanal og styrke er like i begge; en inkonsistent forespørsel feiler lukket, se `wpmc3-fix1-switch-audit`)
    const grant = (strength: "active" | "signed", channel: "web" | "voice") => ({ tenant_id: home, person_id: person, device_id: "d-x", session_id: "s-x", memory_space: "business", channel, auth_strength: strength, expires_at_ms: Date.now() + 60_000, device_key_fingerprint: "ab".repeat(32) }) as never;
    const identity = (strength: "active" | "signed", channel: "web" | "voice") => ({ person_id: person, tenant_id: home, memory_space_id: "business", session_id: "s-x", device_id: "d-x", channel, auth_strength: strength }) as never;
    expect(await service?.switchOrg({ identity: identity("active", "web"), grant: grant("active", "web"), target_tenant_id: ext })).toEqual({ ok: false, code: "step_up_required" });
    expect(await service?.switchOrg({ identity: identity("signed", "web"), grant: grant("signed", "web"), target_tenant_id: ext })).toEqual({ ok: false, code: "target_device_not_enrolled" });
    expect(await service?.switchOrg({ identity: identity("signed", "voice"), grant: grant("signed", "voice"), target_tenant_id: ext })).toEqual({ ok: false, code: "step_up_required" });
  });

  it("en injisert IdP-helsekilde (porten) gir seg til grants-valget; uten den er porten standard `healthy`", async () => {
    const source = { current: () => "degraded_short" as const };
    const rt = await startOrgSessions({ pool: app, env: ON, idpHealth: source, log: () => undefined });
    expect(rt.grants).toEqual({ orgSessions: true, idpHealth: source });
  });
});

describe("D: avslutning", () => {
  it("orgSessionsOrExit: ugyldig konfigurasjon avslutter med kode 1 og en melding med kun problemkoder; en manglende migrasjon avslutter også", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(orgSessionsOrExit(explode, { JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_SWITCH_STEPUP: "hemmelig" })).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line["msg"]).toBe("mc_org_sessions_config_invalid_refusing_to_start");
    expect(line["problems"]).toEqual(["org_sessions_requires_membership_v2", "switch_stepup_value_invalid"]);
    expect(JSON.stringify(line)).not.toContain("hemmelig");
    const noColumns = { query: async () => { throw new Error("column does not exist"); } } as unknown as pg.Pool;
    await expect(orgSessionsOrExit(noColumns, ON)).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[1]?.[0]))).toMatchObject({ msg: "mc_org_sessions_startup_failed_refusing_to_start" });
  });

  it("orgSessionsConfigOrExit (worker): PÅ uten medlemskap v2 avslutter med kode 1; gyldig PÅ avslutter ikke", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => orgSessionsConfigOrExit({ JARVIS_MC_ORG_SESSIONS: "true" })).toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "mc_org_sessions_config_invalid_refusing_to_start", problems: ["org_sessions_requires_membership_v2"] });
    exit.mockClear();
    expect(() => orgSessionsConfigOrExit(ON)).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("E: miljø og compose", () => {
  it("de to flaggene når KUN api og worker (aldri migrate, voice eller browser), og compose har dem i begge", async () => {
    // (service-env.mjs har ingen typedeklarasjon: dynamisk import, typet her)
    const { SERVICE_ENV } = (await import(pathToFileURL(resolve(REPO, "infra/local/service-env.mjs")).href)) as { SERVICE_ENV: Record<string, readonly string[]> };
    const compose = readFileSync(resolve(REPO, "infra/local/docker-compose.yml"), "utf8");
    for (const name of ["JARVIS_MC_ORG_SESSIONS", "JARVIS_MC_SWITCH_STEPUP"]) {
      expect(SERVICE_ENV.api, name).toContain(name);
      expect(SERVICE_ENV.worker, name).toContain(name);
      for (const service of Object.keys(SERVICE_ENV).filter((s) => s !== "api" && s !== "worker")) expect(SERVICE_ENV[service], `${service}:${name}`).not.toContain(name);
      expect(count(compose, new RegExp(`${name}: "\\$\\{${name}:-\\}"`, "g")), name).toBe(2);
    }
    const envExample = readFileSync(resolve(REPO, ".env.example"), "utf8");
    expect(envExample).toContain("# JARVIS_MC_ORG_SESSIONS=true");
    expect(envExample).toContain("# JARVIS_MC_SWITCH_STEPUP=always");
    // standarden er AV: ingen aktiv (ukommentert) linje i .env.example
    expect(envExample).not.toMatch(/^JARVIS_MC_ORG_SESSIONS=/m);
    expect(envExample).not.toMatch(/^JARVIS_MC_SWITCH_STEPUP=/m);
  });
});
