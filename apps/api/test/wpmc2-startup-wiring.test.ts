import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ExternalTenantInOwnerTenantsError, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import { IdentityService, OrgLifecycleService, createPool, runMigrations, setBusinessTenantCatalogFilter } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { MC_MEMBERSHIP_OFF, mcMembershipV2OrExit, startMcMembershipV2 } from "../src/mc-membership.ts";

/**
 * WP-MC2 (HF3 MC-2): oppstarten av organisasjonsmodellen i api og worker.
 *  A. kildevakter: nøyaktig ÉN oppstartskall i hver prosess, plassert etter runtime-rolle-sjekken og FØR gatewayen; flagget leses kun via `membershipV2Enabled`; worker har ingen IdentityService.
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), tomme objekter - ethvert annet enn eksakt «true» er AV.
 *  C. flagg PÅ: vakten (ekstern tenant i owner_tenants -> ExternalTenantInOwnerTenantsError), fail closed ved databasefeil, dekningsvarsel, og `mcMembershipV2OrExit` avslutter prosessen med kode 1 og en tydelig melding.
 *  D. det startede runtime-et virker sammen: IdentityService (membership v2) og ToolGateway (skriveporten) følger samme livssyklus.
 */
const REPO = resolve(import.meta.dirname, "../../..");
/** Kun kodelinjer (kommentarer nevner flagget ved navn, og det er riktig - men koden skal aldri lese det rått). */
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart etter assertRuntimeRoleSafe og før ToolGateway; gateway-, identitets- og rute-delen spres inn; flagget leses aldri rått", () => {
    expect(count(MAIN, /const mcMembership = await mcMembershipV2OrExit\(pool, ownerTenants\);/g)).toBe(1);
    expect(MAIN.indexOf("await assertRuntimeRoleSafe(pool);")).toBeLessThan(MAIN.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);"));
    expect(MAIN.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);")).toBeLessThan(MAIN.indexOf("new ToolGateway("));
    expect(count(MAIN, /\.\.\.mcMembership\.gateway\b/g)).toBe(1);
    expect(count(MAIN, /new IdentityService\(pool, mcMembership\.identity\)/g)).toBe(1);
    // fiks-runde 1 (M1): klasse D-godkjenneren (registeret) og enhetsregistreringen får SAMME flagg-objekt (`{}` med AV = ordrett main-SQL)
    expect(count(MAIN, /new PgDeviceRegistry\(pool, owner\.tenant_id, mcMembership\.identity\)/g)).toBe(1);
    expect(count(MAIN, /new DeviceEnrollmentService\(\{[^}]*\.\.\.mcMembership\.identity,/g)).toBe(1);
    expect(count(MAIN, /mcMembership\.identity/g)).toBe(3);
    expect(count(MAIN, /\.\.\.mcMembership\.api\b/g)).toBe(1);
    expect(MAIN).not.toMatch(/JARVIS_MC_MEMBERSHIP_V2/);
    // provisjoneringsflagget er uendret og står ikke i veien (wpd2-business-tenant-route vokter linjen ordrett)
    expect(MAIN).toContain('...(process.env["JARVIS_BUSINESS_TENANT_PROVISIONING"] === "true" ? { businessTenants: { pool } } : {}),');
  });

  it("worker-main.ts: samme oppstart og skriveport (API/worker-parity), ingen IdentityService, flagget leses aldri rått", () => {
    expect(count(WORKER, /const mcMembership = await mcMembershipV2OrExit\(pool, ownerTenants\);/g)).toBe(1);
    expect(WORKER.indexOf("await assertRuntimeRoleSafe(pool);")).toBeLessThan(WORKER.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);"));
    expect(WORKER.indexOf("const mcMembership = await mcMembershipV2OrExit(pool, ownerTenants);")).toBeLessThan(WORKER.indexOf("new ToolGateway("));
    expect(count(WORKER, /\.\.\.mcMembership\.gateway\b/g)).toBe(1);
    // fiks-runde 1 (M1): også workerens klasse D-register følger medlemskap v2 med flagget PÅ (parity med api)
    expect(count(WORKER, /new PgDeviceRegistry\(pool, owner\.tenant_id, mcMembership\.identity\)/g)).toBe(1);
    expect(WORKER).not.toMatch(/new IdentityService\(/);
    expect(WORKER).not.toMatch(/JARVIS_MC_MEMBERSHIP_V2/);
  });

  it("flagget leses kun i mc-membership.ts (via membershipV2Enabled) og i de to eier-CLI-ene; ingen annen kildefil i apps/api/src nevner det rått", () => {
    const flagReaders = ["mc-membership.ts", "provision-business-tenant-main.ts", "provision-business-tenant-cli.ts"].map((f) => codeOf(readFileSync(resolve(REPO, "apps/api/src", f), "utf8")));
    expect(flagReaders[0]).toContain("membershipV2Enabled(");
    expect(flagReaders[1]).toContain("membershipV2Enabled(process.env)");
    for (const src of flagReaders) expect(src).not.toMatch(/process\.env\["JARVIS_MC_MEMBERSHIP_V2"\]/);
    // ingen annen kildefil i apps/api/src nevner flagget i kode (fanger en ny, rå lesing). `org-admin-cli.ts` nevner navnet kun i en melding til eieren (aldri en lesing; `org-admin-main.ts` gir verdien via membershipV2Enabled).
    const offenders = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => !["mc-membership.ts", "provision-business-tenant-main.ts", "provision-business-tenant-cli.ts", "org-admin-cli.ts"].includes(f))
      .filter((f) => /JARVIS_MC_MEMBERSHIP_V2/.test(codeOf(readFileSync(resolve(REPO, "apps/api/src", f), "utf8"))));
    expect(offenders).toEqual([]);
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const OWNER = "person-mc2-st-owner";
const MEMBER = "person-mc2-st-member";
const TEN = { own: "tenant-mc2-st-own", ext: "tenant-mc2-st-ext", plain: "tenant-mc2-st-plain" };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-st-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc2_st LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc2_st");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier'), ($2, 'Medlem')", [OWNER, MEMBER]);
  for (const t of Object.values(TEN)) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner'), ($3, $2, 'member')", [OWNER, t, MEMBER]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${t}`, t]);
  }
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, owner_person_id) VALUES ('org-own', $1, 'Eier-kontrollert', 'owner_controlled', $3), ('org-ext', $2, 'Ekstern', 'external', $3)", [TEN.own, TEN.ext, OWNER]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc2_st", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);
afterEach(() => {
  vi.restoreAllMocks();
  // `startMcMembershipV2` med flagget PÅ installerer tenant-katalogfilteret for prosessen: hver test starter uten det
  setBusinessTenantCatalogFilter(undefined);
});

const ON = { JARVIS_MC_MEMBERSHIP_V2: "true" };

describe("B: flagg AV leser ingenting og gir tomme objekter", () => {
  const explode = new Proxy({}, { get() { throw new Error("databasen skal ikke røres uten flagget"); } }) as unknown as pg.Pool;

  it("usatt, tom og `false` er AV: samme frosne tomme runtime, ingen databasebruk", async () => {
    for (const env of [{}, { JARVIS_MC_MEMBERSHIP_V2: "" }, { JARVIS_MC_MEMBERSHIP_V2: "false" }]) {
      const rt = await startMcMembershipV2({ pool: explode, ownerTenants: [TEN.ext], env });
      expect(rt, JSON.stringify(env)).toBe(MC_MEMBERSHIP_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.identity).toEqual({});
      expect(rt.gateway).toEqual({});
      expect(rt.api).toEqual({});
      // spredt inn i konstruktørene gir `{}` nøyaktig dagens objekter
      expect({ a: 1, ...rt.gateway }).toEqual({ a: 1 });
    }
    expect(Object.isFrozen(MC_MEMBERSHIP_OFF)).toBe(true);
    expect(Object.isFrozen(MC_MEMBERSHIP_OFF.gateway)).toBe(true);
  });

  it("alle nesten-sanne verdier STOPPER oppstarten før databasen (WP-SECFIX8: aldri stille AV)", async () => {
    for (const raw of ["TRUE", "True", " true", "true ", "1", "on", "yes"]) {
      await expect(startMcMembershipV2({ pool: explode, ownerTenants: [TEN.ext], env: { JARVIS_MC_MEMBERSHIP_V2: raw } }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_MC_MEMBERSHIP_V2/);
    }
  });

  it("mcMembershipV2OrExit uten flagg avslutter aldri og returnerer det tomme runtime-et", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    expect(await mcMembershipV2OrExit(explode, [TEN.ext], {})).toBe(MC_MEMBERSHIP_OFF);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("C: flagg PÅ", () => {
  it("uten ekstern tenant i owner_tenants: runtime-et er PÅ (identitet, skriveport og rutedel), og en eier-kontrollert tenant eller en tenant uten profil i listen er lov", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const rt = await startMcMembershipV2({ pool: app, ownerTenants: [TEN.own, TEN.plain], env: ON, log: (l) => logs.push(l) });
    expect(rt.enabled).toBe(true);
    expect(rt.identity).toEqual({ membershipV2: true });
    expect(typeof rt.gateway.orgWriteGate).toBe("function");
    // rutedelen bærer SAMME skriveport som verktøykallene (brukes av /tasks/submit)
    expect(rt.api).toEqual({ orgMembershipV2: { ownerTenants: [TEN.own, TEN.plain], orgWriteGate: rt.gateway.orgWriteGate } });
    expect(logs.map((l) => l["msg"])).toContain("mc_membership_v2_enabled");
  });

  it("VAKTEN: en EKSTERN tenant i owner_tenants kaster ExternalTenantInOwnerTenantsError med tenant-id-en og en tydelig melding", async () => {
    const err = await startMcMembershipV2({ pool: app, ownerTenants: [TEN.own, TEN.ext], env: ON, log: () => undefined }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExternalTenantInOwnerTenantsError);
    expect((err as ExternalTenantInOwnerTenantsError).tenants).toEqual([TEN.ext]);
    expect((err as Error).message).toContain("JARVIS_OWNER_EXTRA_TENANTS");
    expect((err as Error).message).toContain(TEN.ext);
    // primær-tenanten (første i listen) er også omfattet
    expect(await startMcMembershipV2({ pool: app, ownerTenants: [TEN.ext], env: ON, log: () => undefined }).catch((e: unknown) => e)).toBeInstanceOf(ExternalTenantInOwnerTenantsError);
  });

  it("FAIL CLOSED: en databasefeil under kontrollen avviser oppstarten (aldri tolket som «ingen eksterne»)", async () => {
    const broken = new pg.Pool({ host: "127.0.0.1", port: 1, user: "x", password: "x", database: "x", connectionTimeoutMillis: 300 });
    broken.on("error", () => undefined);
    await expect(startMcMembershipV2({ pool: broken, ownerTenants: [TEN.ext], env: ON, log: () => undefined })).rejects.toThrow();
    await broken.end().catch(() => undefined);
  });

  it("dekningsvarsel: business-tenants uten organisasjonsprofil meldes (antall), uten å stoppe oppstarten", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const rt = await startMcMembershipV2({ pool: app, ownerTenants: [TEN.own], env: ON, log: (l) => logs.push(l) });
    expect(rt.enabled).toBe(true);
    const warn = logs.find((l) => l["msg"] === "mc_membership_v2_business_tenants_without_org_profile");
    expect(warn).toMatchObject({ count: 1 });
    expect(JSON.stringify(warn)).not.toContain(TEN.plain); // antall, ikke tenant-id-er
  });

  it("mcMembershipV2OrExit: et brudd på vakten avslutter med kode 1 og en tydelig melding (tenant-id og variabelnavn, ingen hemmeligheter); en databasefeil avslutter også", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(mcMembershipV2OrExit(app, [TEN.own, TEN.ext], ON)).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line["msg"]).toBe("external_tenant_in_owner_tenants_refusing_to_start");
    expect(line["tenants"]).toEqual([TEN.ext]);
    expect(String(line["detail"])).toContain("JARVIS_OWNER_EXTRA_TENANTS");
    const broken = new pg.Pool({ host: "127.0.0.1", port: 1, user: "x", password: "x", database: "x", connectionTimeoutMillis: 300 });
    broken.on("error", () => undefined);
    await expect(mcMembershipV2OrExit(broken, [TEN.ext], ON)).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[1]?.[0]))).toMatchObject({ msg: "mc_membership_v2_startup_failed_refusing_to_start" });
    await broken.end().catch(() => undefined);
  });
});

describe("D: det startede runtime-et virker sammen (identitet + skriveport følger samme livssyklus)", () => {
  class Recording implements ToolTransport {
    calls = 0;
    async invoke(): Promise<{ data?: JsonValue }> { this.calls += 1; return { data: { ok: true } }; }
  }
  const identityFor = (person: string, tenant: string): IdentityContext => ({ person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: "sess-mc2-st", device_id: "dev-pc", channel: "api", auth_strength: "active" });

  it("suspendert: identiteten oppløses fortsatt (lesing), skriving nektes av porten; arkivert: identiteten nektes (unknown_membership + detalj i revisjon); uten flagg = som før", async () => {
    const lifecycle = new OrgLifecycleService(admin);
    const rt = await startMcMembershipV2({ pool: app, ownerTenants: [TEN.own], env: ON, log: () => undefined });
    const identityOn = new IdentityService(app, rt.identity);
    const identityOff = new IdentityService(app, MC_MEMBERSHIP_OFF.identity);
    const transport = new Recording();
    const def = {
      tool_id: "mc2st", action: "write", description: "t", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v }) }, capability_class: "B", scopes: [], reversible: true,
      rollback_procedure: "manuell", idempotent_external: true, timeout_ms: 5000, rate_limit_per_minute: 600, credential_ref: "", output_trust: "internal", transport
    } as unknown as ToolDefinition;
    const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TEN.own] } });
    const gwOn = new ToolGateway(app, policy, { name: "t", get: async () => "cred" }, undefined, undefined, { ...rt.gateway });
    const gwOff = new ToolGateway(app, policy, { name: "t", get: async () => "cred" }, undefined, undefined, { ...MC_MEMBERSHIP_OFF.gateway });
    gwOn.register(def);
    gwOff.register(def);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('dev-pc', $1, $2, 'web') ON CONFLICT DO NOTHING", [TEN.own, MEMBER]);
    const ask = (service: IdentityService) => service.resolveIdentity({ person_id: MEMBER, tenant_id: TEN.own, memory_space: "business", session_id: "sess-mc2-st", device_id: "dev-pc", channel: "api", auth_strength: "active" });
    const write = (gw: ToolGateway) => gw.execute({ identity: identityFor(OWNER, TEN.own), tool_id: "mc2st", action: "write", parameters: {}, idempotency_key: `mc2-st-${Math.random()}` });

    expect((await ask(identityOn)).ok).toBe(true);
    expect((await write(gwOn)).ok).toBe(true);

    const move = async (to: string) => expect((await lifecycle.transition({ tenant_id: TEN.own, to, reason: "test", actor_person_id: OWNER, facts: { owner_confirmed: true, connections_revoked: true, export_handled: true, retention_evaluated: true, legal_hold_clear: true } })).ok).toBe(true);
    await move("suspended");
    expect((await ask(identityOn)).ok, "suspendert: sesjoner er tillatt (lesing)").toBe(true);
    transport.calls = 0;
    expect(await write(gwOn)).toEqual({ ok: false, reason: "org_write_denied:suspended" });
    expect(transport.calls).toBe(0);

    await move("offboarding");
    await move("archived");
    const denied = await ask(identityOn);
    expect(denied).toMatchObject({ ok: false, reason: "unknown_membership" });
    // flagg AV (samme database, samme tilstand): som main - verken identitet eller skriving berøres
    expect((await ask(identityOff)).ok).toBe(true);
    expect((await write(gwOff)).ok).toBe(true);
    const detail = await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'identity.denied' ORDER BY audit_id DESC LIMIT 1", [TEN.own]);
    expect(JSON.stringify(detail.rows[0]?.payload ?? {})).toContain("org_archived");
  });
});
