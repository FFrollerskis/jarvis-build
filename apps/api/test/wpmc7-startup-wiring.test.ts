import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEVICE_TRUST_POLICY, ExternalTenantInOwnerTenantsError, type AuthoritySignal, type IdentityContext } from "@jarvis/contracts";
import { PgDeviceRegistry, PgPolicyVersionSource, SessionGrantService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { AuthorityV2Gate, KillSwitch, PolicyGateway, type AuthorityConfig } from "@jarvis/policy";
import {
  AUTHORITY_V2_OFF, AuthorityV2ConfigError, assertAuthorityV2Config, authorityV2ForProcess, authorityV2OrExit, loggingAuthoritySignalSink, startAuthorityV2
} from "../src/authority-v2-wiring.ts";

/**
 * WP-MC7 K8/K9: oppstarten av authority v2 i api og worker.
 *  A. kildevakter: ÉN oppstart i api (etter device trust, FØR SessionGrantService) og i worker (etter device trust), delene spres inn, flagget leses aldri rått utenfor wiring-filen.
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), frosne tomme objekter, `applyToDevices` er en no-op.
 *  C. ukjent verdi: api OG worker nekter å starte, kun koden i meldingen (aldri verdien).
 *  D. observe/enforce: gaten i riktig modus; grants/varsel kun i enforce; manglende migrasjon nekter.
 *  E. AU6: en ekstern organisasjon i owner_tenants (enforce nekter, observe måler); to tenants og flere personer.
 *  F. compose/miljø: flagget når kun api og worker.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
// Klasse D-valget og credential-bindingen settes i den beskyttede `security-gateway-wiring.ts`; rotfilene sender `authorityV2.classD` inn der.
const GATEWAY_WIRING = codeOf(readFileSync(resolve(REPO, "apps/api/src/security-gateway-wiring.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const FLAG = "JARVIS_MC_AUTHORITY_V2";
const OWNER = "p-mc7w-owner";
const A = "t-mc7w-a";
const B = "t-mc7w-b";
const AUTHORITY: AuthorityConfig = { owner_person_id: OWNER, owner_tenants: [A] };

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart, etter device trust og FØR SessionGrantService; grants-valget spres inn sist; policy/klasse D-valget spres inn; MC-4a-tilliten kobles på registeret; flagget leses aldri rått", () => {
    // eierlisten gis som `tenants: ownerTenants` (ikke `owner_tenants: ownerTenants`): kildevakten wpd2 teller de to bokstavelige i policy-autoritet og credentialBinding
    // WP-MC4b la til `...companyLock.secondDevice(deviceTrust.service?.policy)` (tomt objekt uten `JARVIS_MC_COMPANY_LOCK=enforce`) sist i den samme argumentlisten.
    expect(count(MAIN, /const authorityV2 = await authorityV2ForProcess\(pool, \{ owner_person_id: owner\.owner_person_id, tenants: ownerTenants, deviceTrust, \.\.\.companyLock\.secondDevice\(deviceTrust\.service\?\.policy\) \}\);/g)).toBe(1);
    expect(count(MAIN, /owner_tenants:\s*ownerTenants\b/g)).toBe(2);
    expect(MAIN.indexOf("const deviceTrust = await deviceTrustOrExit(pool, process.env);")).toBeLessThan(MAIN.indexOf("const authorityV2 = await authorityV2ForProcess("));
    expect(MAIN.indexOf("const authorityV2 = await authorityV2ForProcess(")).toBeLessThan(MAIN.indexOf("new SessionGrantService("));
    // WP-MC4b: `...companyLock.grants` (tomt uten `JARVIS_MC_COMPANY_LOCK`) er sist i grants-listen, etter authority v2.
    expect(count(MAIN, /\.\.\.deviceTrust\.grants, \.\.\.authorityV2\.grants, \.\.\.companyLock\.grants \}\)/g)).toBe(1);
    expect(count(MAIN, /\.\.\.authorityV2\.policy,/g)).toBe(1);
    expect(count(MAIN, /\.\.\.securityGatewayOptions\(\{ classD: authorityV2\.classD, /g)).toBe(1);
    expect(count(GATEWAY_WIRING, /classDPipeline: \{ \.\.\.input\.classD, enforce: true \}/g)).toBe(1);
    expect(count(MAIN, /authorityV2\.applyToDevices\(deviceRegistry\);/g)).toBe(1);
    expect(MAIN.indexOf("new PgDeviceRegistry(pool, owner.tenant_id, mcMembership.identity)")).toBeLessThan(MAIN.indexOf("authorityV2.applyToDevices(deviceRegistry);"));
    // grants, policy, classD, applyToDevices + WP-MC7b sin signeringsinngang (kun modusen, kun `enforce`) - ingen annen bruk (ingen rå lesing av delene andre steder)
    expect(count(MAIN, /\.\.\.\(authorityV2\.mode === "enforce" \? \{ signedApprovalIngress: true as const \} : \{\}\),/g)).toBe(1);
    expect(count(MAIN, /authorityV2\./g)).toBe(5);
    expect(MAIN).not.toContain(FLAG);
  });

  it("worker-main.ts: SAMME oppstart (workeren bygger også en PolicyGateway), etter device trust; delene spres inn; ingen SessionGrantService; flagget leses aldri rått", () => {
    expect(count(WORKER, /const authorityV2 = await authorityV2ForProcess\(pool, \{ owner_person_id: owner\.owner_person_id, tenants: ownerTenants \}\);/g)).toBe(1);
    expect(count(WORKER, /owner_tenants:\s*ownerTenants\b/g)).toBe(2);
    expect(WORKER.indexOf("deviceTrustConfigOrExit(process.env);")).toBeLessThan(WORKER.indexOf("const authorityV2 = await authorityV2ForProcess("));
    expect(count(WORKER, /\.\.\.authorityV2\.policy,/g)).toBe(1);
    expect(count(WORKER, /\.\.\.securityGatewayOptions\(\{ classD: authorityV2\.classD, /g)).toBe(1);
    expect(count(WORKER, /authorityV2\.applyToDevices\(deviceRegistry\);/g)).toBe(1);
    // policy, classD, applyToDevices (workeren utsteder aldri grants)
    expect(count(WORKER, /authorityV2\./g)).toBe(3);
    expect(WORKER).not.toMatch(/new SessionGrantService\(|startAuthorityV2\(/);
    expect(WORKER).not.toContain(FLAG);
  });

  it("oppstarten er i konstruktørkallets REKKEFØLGE: PgDeviceRegistry-kallet er ordrett som før (wpmc2-vaktene), og PolicyGateway får gaten FØR sink-valget", () => {
    expect(count(MAIN, /new PgDeviceRegistry\(pool, owner\.tenant_id, mcMembership\.identity\)/g)).toBe(1);
    expect(count(WORKER, /new PgDeviceRegistry\(pool, owner\.tenant_id, mcMembership\.identity\)/g)).toBe(1);
    expect(MAIN.indexOf("...authorityV2.policy,")).toBeLessThan(MAIN.indexOf("...(policyAuditSink ? { auditSink: policyAuditSink.write } : {})\n  });\n  const queue"));
  });

  it("flagget leses kun via kontraktens hjelpere i `authority-v2-wiring.ts`; ingen annen kildefil i apps/api/src nevner det i kode, og wiring-filen leser det aldri rått", () => {
    const wiring = codeOf(readFileSync(resolve(REPO, "apps/api/src/authority-v2-wiring.ts"), "utf8"));
    expect(wiring).toContain("authorityV2Mode(env)");
    expect(wiring).toContain("authorityV2ConfigProblems(env)");
    expect(wiring).not.toMatch(/env\["JARVIS_MC_AUTHORITY_V2"\]|process\.env\.JARVIS_MC_AUTHORITY_V2/);
    const offenders = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && f !== "authority-v2-wiring.ts")
      .filter((f) => codeOf(readFileSync(resolve(REPO, "apps/api/src", f), "utf8")).includes(FLAG));
    expect(offenders).toEqual([]);
  });

  it("A-F4 (fiks-runde 1): flagget LESES (authorityV2Mode/authorityV2ConfigProblems) kun i `authority-v2-wiring.ts` (api og worker): policy-CLI-en kjører i migrate-tjenesten der flagget aldri settes, og leser det ikke", () => {
    const readers = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /\bauthorityV2Mode\(|\bauthorityV2ConfigProblems\(/.test(codeOf(readFileSync(resolve(REPO, "apps/api/src", f), "utf8"))));
    expect(readers).toEqual(["authority-v2-wiring.ts"]);
    const cli = codeOf(readFileSync(resolve(REPO, "apps/api/src/authority-policy-cli.ts"), "utf8"));
    const cliMain = codeOf(readFileSync(resolve(REPO, "apps/api/src/authority-policy-main.ts"), "utf8"));
    for (const source of [cli, cliMain]) expect(source).not.toMatch(/process\.env|authorityV2Mode|authorityV2ConfigProblems/);
  });

  it("ingen ny HTTP-rute for authority v2 i denne pakken (policyer styres kun av eier-CLI-en på NAS; ingen rute kan publisere en policy)", () => {
    const server = codeOf(readFileSync(resolve(REPO, "apps/api/src/server.ts"), "utf8"));
    expect(server).not.toMatch(/\/authority|authority_policies|AuthorityPolicyService|AuthorityV2Gate/);
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc7-st-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc7_st LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc7_st");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc7_st", password: "pw2" });
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ('p-mc7w-other', 'o')", [OWNER]);
  for (const [tenant, relation] of [[A, "owner_controlled"], [B, "external"]] as const) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, $2, $3, 'active')", [`org-${tenant}`, tenant, relation]);
    for (const person of [OWNER, "p-mc7w-other"]) await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, 'member', 'active')", [person, tenant]);
  }
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);
afterEach(() => vi.restoreAllMocks());

const explode = new Proxy({}, { get() { throw new Error("databasen skal ikke røres uten flagget"); } }) as unknown as pg.Pool;

describe("B: flagg AV leser ingenting og gir frosne tomme objekter", () => {
  it("usatt, tom og `off`: samme frosne runtime, ingen databasebruk; spredningen gir ingen nøkler; applyToDevices er en no-op", async () => {
    for (const env of [{}, { [FLAG]: "" }, { [FLAG]: "off" }]) {
      const rt = await startAuthorityV2({ pool: explode, authority: AUTHORITY, env });
      expect(rt, JSON.stringify(env)).toBe(AUTHORITY_V2_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.mode).toBe("off");
      expect(rt.gate).toBeUndefined();
      expect(rt.policies).toBeUndefined();
      expect(rt.policy).toEqual({});
      expect(rt.grants).toEqual({});
      expect(rt.classD).toEqual({});
      expect({ enforce: true, ...rt.classD }).toEqual({ enforce: true });
      expect({ authority: AUTHORITY, ...rt.policy }).toEqual({ authority: AUTHORITY });
      expect(() => assertAuthorityV2Config(env)).not.toThrow();
      const registry = { setApproverTrust: vi.fn() } as unknown as PgDeviceRegistry;
      rt.applyToDevices(registry);
      expect((registry as unknown as { setApproverTrust: ReturnType<typeof vi.fn> }).setApproverTrust).not.toHaveBeenCalled();
    }
    expect(Object.isFrozen(AUTHORITY_V2_OFF)).toBe(true);
    for (const part of [AUTHORITY_V2_OFF.policy, AUTHORITY_V2_OFF.grants, AUTHORITY_V2_OFF.classD]) expect(Object.isFrozen(part)).toBe(true);
  });

  it("authorityV2OrExit uten flagg avslutter aldri", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    expect(await authorityV2OrExit(explode, { authority: AUTHORITY }, {})).toBe(AUTHORITY_V2_OFF);
    expect(await authorityV2OrExit(explode, { authority: AUTHORITY }, { [FLAG]: "off" })).toBe(AUTHORITY_V2_OFF);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("C: en ukjent verdi nekter oppstart (api og worker), kun koden i meldingen", () => {
  const BAD = ["Enforce", "ENFORCE", "enforce ", " enforce", "observer", "Observe", "true", "false", "1", "0", "on", "yes", "OFF", " off", "off ", "enforced", "x"];

  it("hver ugyldig verdi gir AuthorityV2ConfigError med nøyaktig koden, uten verdien i meldingen, og databasen røres ikke", async () => {
    for (const value of BAD) {
      const err = await startAuthorityV2({ pool: explode, authority: AUTHORITY, env: { [FLAG]: value } }).catch((e: unknown) => e);
      expect(err, value).toBeInstanceOf(AuthorityV2ConfigError);
      expect((err as AuthorityV2ConfigError).problems, value).toEqual(["authority_v2_mode_invalid"]);
      expect((err as Error).message, value).toBe("authority_v2_config_invalid: authority_v2_mode_invalid");
      expect(() => assertAuthorityV2Config({ [FLAG]: value }), value).toThrow(AuthorityV2ConfigError);
    }
  });

  it("authorityV2OrExit avslutter med kode 1 og en melding med kun problemkoden (aldri verdien)", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(authorityV2OrExit(explode, { authority: AUTHORITY }, { [FLAG]: "hemmelig-verdi" })).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line["msg"]).toBe("mc_authority_v2_config_invalid_refusing_to_start");
    expect(line["problems"]).toEqual(["authority_v2_mode_invalid"]);
    expect(JSON.stringify(line)).not.toContain("hemmelig-verdi");
  });
});

describe("D: observe/enforce", () => {
  it("runtime PÅ: gaten er i riktig modus; observe gir INGEN grants-/klasse D-valg (ingen atferdsendring), enforce gir dem; oppstarten logger kun modus og tall", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const logs: Array<Record<string, unknown>> = [];
      const rt = await startAuthorityV2({ pool: app, authority: AUTHORITY, env: { [FLAG]: mode }, log: (l) => logs.push(l) });
      expect(rt.enabled).toBe(true);
      expect(rt.mode).toBe(mode);
      expect(rt.gate).toBeInstanceOf(AuthorityV2Gate);
      expect(rt.gate?.mode).toBe(mode);
      expect(rt.policy).toEqual({ authorityV2: rt.gate });
      expect(rt.policies).toBeDefined();
      if (mode === "enforce") {
        expect(rt.grants.policyVersion).toBeInstanceOf(PgPolicyVersionSource);
        expect(rt.classD).toEqual({ approvalSummary: true });
      } else {
        expect(rt.grants).toEqual({});
        expect(rt.classD).toEqual({});
      }
      expect(logs).toEqual([{ msg: "mc_authority_v2_enabled", mode, owner_tenants: 1, external_owner_tenants: 0 }]);
      // spredt inn i en ekte SessionGrantService og PolicyGateway (typene og formene stemmer)
      expect(new SessionGrantService(app, { channelBindingMode: "observe", ...rt.grants })).toBeInstanceOf(SessionGrantService);
      expect(new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: AUTHORITY, ...rt.policy })).toBeInstanceOf(PolicyGateway);
    }
  });

  it("applyToDevices kobler MC-4a-tilliten på registeret i riktig modus (policy: standard uten device trust; ellers den konfigurerte)", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const rt = await startAuthorityV2({ pool: app, authority: AUTHORITY, env: { [FLAG]: mode }, log: () => undefined });
      const setApproverTrust = vi.fn();
      rt.applyToDevices({ setApproverTrust } as unknown as PgDeviceRegistry);
      expect(setApproverTrust).toHaveBeenCalledTimes(1);
      expect(setApproverTrust).toHaveBeenCalledWith({ mode, policy: DEFAULT_DEVICE_TRUST_POLICY });
    }
    const custom = { ...DEFAULT_DEVICE_TRUST_POLICY, min_app_version: "9.9.9" };
    const rt = await startAuthorityV2({ pool: app, authority: AUTHORITY, deviceTrust: { service: { mode: "enforce", policy: custom, readFactsOn: async () => null } }, env: { [FLAG]: "enforce" }, log: () => undefined });
    const setApproverTrust = vi.fn();
    rt.applyToDevices({ setApproverTrust } as unknown as PgDeviceRegistry);
    expect(setApproverTrust).toHaveBeenCalledWith({ mode: "enforce", policy: custom });
  });

  it("en ekte PgDeviceRegistry tar imot koblingen (v1-godkjenneren vurderes mot tilliten)", async () => {
    const rt = await startAuthorityV2({ pool: app, authority: AUTHORITY, env: { [FLAG]: "enforce" }, log: () => undefined });
    const registry = new PgDeviceRegistry(app);
    expect(() => rt.applyToDevices(registry)).not.toThrow();
    expect(await registry.approverFor("d-finnes-ikke", A)).toBeUndefined();
  });

  it("migrasjon mangler (hver av de fem probene): oppstarten feiler (aldri tolket som «alt i orden»), også via authorityV2OrExit (kode 1)", async () => {
    for (let failAt = 1; failAt <= 5; failAt += 1) {
      let calls = 0;
      const pool = { query: async () => { calls += 1; if (calls === failAt) throw Object.assign(new Error(`probe_${failAt}_mangler`), { code: "42P01" }); return { rows: [] }; } } as unknown as pg.Pool;
      await expect(startAuthorityV2({ pool, authority: AUTHORITY, env: { [FLAG]: "enforce" }, log: () => undefined }), `probe ${failAt}`).rejects.toThrow(`probe_${failAt}_mangler`);
    }
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { query: async () => { throw new Error("relation \"authority_policies\" does not exist"); } } as unknown as pg.Pool;
    await expect(authorityV2OrExit(broken, { authority: AUTHORITY }, { [FLAG]: "enforce" })).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "mc_authority_v2_startup_failed_refusing_to_start" });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("fiks-runde 1 (B-L6/W06): hver av de fem oppstartsprobene spør FAKTISK etter riktig tabell og kolonnene migrasjonen innfører, uten å lese rader (en probe byttet til `SELECT 1` ville latt en manglende migrasjon passere)", async () => {
    const seen: string[] = [];
    const client = { query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined };
    const pool = { query: async (sql: string) => { seen.push(sql); return { rows: [], rowCount: 0 }; }, connect: async () => client } as unknown as pg.Pool;
    await startAuthorityV2({ pool, authority: AUTHORITY, env: { [FLAG]: "observe" }, log: () => undefined });
    expect(seen).toHaveLength(5);
    const expected: Array<[RegExp, string[]]> = [
      [/FROM person_tenants/, ["status", "org_roles", "limits", "valid_from", "valid_to", "membership_epoch"]],
      [/FROM devices/, ["trust_state", "device_kind_source"]],
      [/FROM device_posture_evidence/, ["evidence_kind"]],
      [/FROM authority_policies/, ["tenant_id", "version", "policy", "policy_digest"]],
      [/FROM approvals/, ["contract_version", "policy_version", "request_digest", "amount_minor", "currency", "target", "approver_epoch"]]
    ];
    expected.forEach(([table, columns], index) => {
      expect(seen[index], `probe ${index + 1}`).toMatch(table);
      for (const column of columns) expect(seen[index], `probe ${index + 1} ${column}`).toContain(column);
      expect(seen[index], `probe ${index + 1}`).toMatch(/LIMIT 0$/);
    });
  });
});

describe("E: AU6-vakten (ekstern tenant i owner_tenants)", () => {
  const withExternal: AuthorityConfig = { owner_person_id: OWNER, owner_tenants: [A, B] };

  it("enforce: en ekstern organisasjon i owner_tenants nekter oppstart (ExternalTenantInOwnerTenantsError med tenanten), også via authorityV2OrExit (kode 1)", async () => {
    const err = await startAuthorityV2({ pool: app, authority: withExternal, env: { [FLAG]: "enforce" }, log: () => undefined }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExternalTenantInOwnerTenantsError);
    expect((err as ExternalTenantInOwnerTenantsError).tenants).toEqual([B]);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(authorityV2OrExit(app, { authority: withExternal }, { [FLAG]: "enforce" })).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "external_tenant_in_owner_tenants_refusing_to_start", tenants: [B] });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("prosess-inngangen (`authorityV2ForProcess`, det api og worker kaller) gir eierlisten videre som `owner_tenants`: AU6 nekter en ekstern tenant i listen, og device trust-valget (policy) når `applyToDevices`", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(authorityV2ForProcess(app, { owner_person_id: OWNER, tenants: [A, B] }, { [FLAG]: "enforce" })).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "external_tenant_in_owner_tenants_refusing_to_start", tenants: [B] });
    expect(exit).toHaveBeenCalledWith(1);
    // uten flagg: ingenting leses og prosessen avsluttes aldri
    expect(await authorityV2ForProcess(explode, { owner_person_id: OWNER, tenants: [A, B] }, {})).toBe(AUTHORITY_V2_OFF);
    // eierlisten uten ekstern tenant og et device trust-valg: PÅ, og tilliten bruker den konfigurerte policyen
    const custom = { ...DEFAULT_DEVICE_TRUST_POLICY, min_app_version: "8.8.8" };
    const rt = await authorityV2ForProcess(app, { owner_person_id: OWNER, tenants: [A], deviceTrust: { service: { mode: "enforce", policy: custom, readFactsOn: async () => null } } }, { [FLAG]: "enforce" });
    expect(rt.enabled).toBe(true);
    const setApproverTrust = vi.fn();
    rt.applyToDevices({ setApproverTrust } as unknown as PgDeviceRegistry);
    expect(setApproverTrust).toHaveBeenCalledWith({ mode: "enforce", policy: custom });
  });

  it("observe: starter, men loggfører og sender signalet `external_tenant_in_owner_tenants` for tenanten (kun id og fast kode); en sink som kaster stopper ikke oppstarten", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const signals: AuthoritySignal[] = [];
    const rt = await startAuthorityV2({ pool: app, authority: withExternal, env: { [FLAG]: "observe" }, log: (l) => logs.push(l), signals: { emit: (s) => { signals.push(s); } } });
    expect(rt.enabled).toBe(true);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: "external_tenant_in_owner_tenants", tenant_id: B, code: "external_tenant_in_owner_tenants" });
    expect(logs.map((l) => l["msg"])).toEqual(["authority_v2_external_tenant_in_owner_tenants_observed", "mc_authority_v2_enabled"]);
    expect(logs[1]).toMatchObject({ external_owner_tenants: 1 });
    const flaky = await startAuthorityV2({ pool: app, authority: withExternal, env: { [FLAG]: "observe" }, log: () => undefined, signals: { emit: () => { throw new Error("sink_down"); } } });
    expect(flaky.enabled).toBe(true);
  });

  it("ingen ekstern tenant: ingen signal og ingen logglinje om AU6; en tenant uten organisasjonsprofil regnes ikke som ekstern", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const signals: AuthoritySignal[] = [];
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc7w-noprofile', 'x', 'person')");
    await startAuthorityV2({ pool: app, authority: { owner_person_id: OWNER, owner_tenants: [A, "t-mc7w-noprofile"] }, env: { [FLAG]: "enforce" }, log: (l) => logs.push(l), signals: { emit: (s) => { signals.push(s); } } });
    expect(signals).toEqual([]);
    expect(logs.map((l) => l["msg"])).toEqual(["mc_authority_v2_enabled"]);
  });

  it("den loggende signalmottakeren skriver kun id-er og faste koder (ingen parametre/beløp), og en feil i loggen er bare en feil i mottakeren", () => {
    const lines: Array<Record<string, unknown>> = [];
    const sink = loggingAuthoritySignalSink((l) => lines.push(l));
    sink.emit({ kind: "approval_denied", tenant_id: A, at_ms: 1, code: "invalid_signature", person_id: OWNER, device_id: "d-1" });
    expect(lines).toEqual([{ msg: "authority_signal", kind: "approval_denied", tenant_id: A, at_ms: 1, code: "invalid_signature", person_id: OWNER, device_id: "d-1" }]);
  });
});

describe("F: wiring ende til ende (to tenants, flere personer)", () => {
  it("en gate fra oppstarten håndhever: ekstern tenant uten policy nektes B/C/D, eierens tenant beholder dagens oppførsel; observe endrer ingenting", async () => {
    const identity = (person: string, tenant: string): IdentityContext => ({ person_id: person, tenant_id: tenant, memory_space_id: "home", session_id: `s-${person}-${tenant}`, device_id: `d-${person}-${tenant}`, channel: "web", auth_strength: "active" } as IdentityContext);
    const call = { tool_id: "tasks", action: "create_note", capability_class: "B", parameters: {} } as const;
    for (const mode of ["observe", "enforce"] as const) {
      const rt = await startAuthorityV2({ pool: app, authority: AUTHORITY, env: { [FLAG]: mode }, log: () => undefined });
      const gateway = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: AUTHORITY, ...rt.policy });
      const own = await gateway.authorize({ identity: identity(OWNER, A), toolCall: call });
      const otherInOwn = await gateway.authorize({ identity: identity("p-mc7w-other", A), toolCall: call });
      const externalMember = await gateway.authorize({ identity: identity("p-mc7w-other", B), toolCall: call });
      expect(own.reason).toBe("class_b_reversible_internal");
      expect(otherInOwn.reason).toBe("class_b_reversible_internal");
      // utad er v2-avslaget den grove, klientsikre koden (B-M1); den fulle koden står i policy-journalen
      expect(externalMember.reason).toBe(mode === "enforce" ? "action_not_permitted" : "class_b_reversible_internal");
      if (mode === "enforce") expect(gateway.auditLog.find((event) => event.decision_id === externalMember.decision_id)?.reason).toBe("authority_v2_no_policy_external_tenant");
    }
  });
});

describe("G: miljø og compose", () => {
  it("flagget når KUN api og worker (aldri migrate, voice eller browser), compose har det i begge, .env.example har det kommentert (standarden er AV)", async () => {
    const { SERVICE_ENV } = (await import(pathToFileURL(resolve(REPO, "infra/local/service-env.mjs")).href)) as { SERVICE_ENV: Record<string, readonly string[]> };
    const compose = readFileSync(resolve(REPO, "infra/local/docker-compose.yml"), "utf8");
    expect(SERVICE_ENV.api).toContain(FLAG);
    expect(SERVICE_ENV.worker).toContain(FLAG);
    for (const service of Object.keys(SERVICE_ENV).filter((s) => s !== "api" && s !== "worker")) expect(SERVICE_ENV[service], service).not.toContain(FLAG);
    expect(count(compose, new RegExp(`${FLAG}: "\\$\\{${FLAG}:-\\}"`, "g"))).toBe(2);
    expect(count(compose, new RegExp(FLAG, "g"))).toBe(4);
    const envExample = readFileSync(resolve(REPO, ".env.example"), "utf8");
    expect(envExample).toContain(`# ${FLAG}=observe`);
    expect(envExample).not.toMatch(new RegExp(`^${FLAG}=`, "m"));
  });
});
