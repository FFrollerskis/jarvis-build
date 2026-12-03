import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureRuntimeRole, runMigrations } from "@jarvis/core";
import { assertPlatformRoleSafe, checkPlatformRoleStatus, ensurePlatformRole, platformDbConfigFromEnv, PLATFORM_DB_RESERVED_USERS } from "../src/services/platform-role.ts";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC5a (K2): den egne DB-rollen for plattformen. `jarvis_platform` (NOLOGIN gruppe, migrasjon 172) er rettighetene; `ensurePlatformRole` lager et LOGIN-MEDLEM med eget passord
 * (aldri samme rolle/passord som runtime eller admin), og `assertPlatformRoleSafe` er vakten en plattformprosess kjoerer for den gjoer noe. Moenster: `ensureRuntimeRole`/`assertRuntimeRoleSafe` (Q-21).
 * Passord havner ALDRI i klartekst i DDL (SCRAM-verifier), og ingen feilmelding bar passordet eller en verdi.
 */
let PORT = 0;
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let admin: pg.Pool;

const PW_PLATFORM = "PlatformPassw0rd-AAAAAAAAAAAAAA"; // 31 tegn, syntetisk
const PW_RUNTIME = "RuntimePassw0rd-BBBBBBBBBBBBBBBB";

function connectAs(user: string, password: string): pg.Pool {
  const pool = new pg.Pool({ host: "127.0.0.1", port: PORT, database: "jarvis_test", user, password, max: 2 });
  pool.on("error", () => undefined);
  return pool;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-role-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopEmbeddedPostgres = leased.stop;
  PORT = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = connectAs("postgres", "pw");
  await runMigrations(admin);
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await stopEmbeddedPostgres?.();
}, 120_000);

/** En pool som tar opp ALT som sendes til databasen (SQL + parametre) og svarer fra en liste - for aa bevise hva som (ikke) sendes. */
function recordingPool(answers: Array<{ rowCount: number; rows?: unknown[] }>): { pool: pg.Pool; sql: string[] } {
  const sql: string[] = [];
  let i = 0;
  const query = async (text: string, params?: unknown[]) => {
    sql.push(`${text}${params ? ` /* ${JSON.stringify(params)} */` : ""}`);
    const a = answers[Math.min(i, answers.length - 1)] ?? { rowCount: 0, rows: [] };
    i += 1;
    return { rowCount: a.rowCount, rows: a.rows ?? [] };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
  return { pool, sql };
}

describe("ensurePlatformRole: LOGIN-medlem av jarvis_platform, aldri av jarvis_app", () => {
  it("lager en ekte LOGIN-rolle uten superuser/BYPASSRLS/CREATEDB/CREATEROLE/REPLICATION, medlem av KUN jarvis_platform, som kan koble til og lese registeret men ikke tenant-data", async () => {
    const result = await ensurePlatformRole(admin, { user: "jarvis_platform_svc", password: PW_PLATFORM });
    expect(result).toEqual({ role: "jarvis_platform_svc", created: true, revoked: [] });
    const attrs = await admin.query("SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname = 'jarvis_platform_svc'");
    expect(attrs.rows[0]).toEqual({ rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
    const parents = await admin.query("SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member WHERE mm.rolname = 'jarvis_platform_svc' ORDER BY 1");
    expect(parents.rows.map((x: { rolname: string }) => x.rolname)).toEqual(["jarvis_platform"]);
    const platform = connectAs("jarvis_platform_svc", PW_PLATFORM);
    try {
      expect((await platform.query("SELECT count(*)::int AS n FROM platform_secret_registry")).rows[0]).toEqual({ n: 0 });
      await expect(platform.query("SELECT 1 FROM tenants")).rejects.toThrow(/permission denied/);
      await expect(platform.query("SELECT 1 FROM audit_events")).rejects.toThrow(/permission denied/);
      const status = await assertPlatformRoleSafe(platform);
      expect(status).toMatchObject({ role: "jarvis_platform_svc", superuser: false, bypassrls: false, canLogin: true, isPlatformMember: true, isAppMember: false, isDefinerMember: false });
    } finally {
      await platform.end();
    }
  }, 30_000);

  it("idempotent: andre kall oppdaterer passordet (det gamle slutter aa virke), ingen duplikat, created=false", async () => {
    const first = await ensurePlatformRole(admin, { user: "jarvis_platform_idem", password: "FirstPassw0rd-CCCCCCCCCCCCCCCC" });
    expect(first.created).toBe(true);
    const second = await ensurePlatformRole(admin, { user: "jarvis_platform_idem", password: "SecondPassw0rd-DDDDDDDDDDDDDDD" });
    expect(second).toMatchObject({ created: false, revoked: [] });
    await expect(connectAs("jarvis_platform_idem", "FirstPassw0rd-CCCCCCCCCCCCCCCC").query("SELECT 1")).rejects.toBeDefined();
    const ok = connectAs("jarvis_platform_idem", "SecondPassw0rd-DDDDDDDDDDDDDDD");
    try {
      await expect(ok.query("SELECT 1")).resolves.toBeDefined();
    } finally {
      await ok.end();
    }
    const count = await admin.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'jarvis_platform_idem'");
    expect((count.rows[0] as { n: number }).n).toBe(1);
  }, 30_000);

  it("NEKTER (kaprer ikke) en eksisterende rolle som er medlem av jarvis_app/jarvis_definer: ingenting endres (A-L2, separasjon haandheves ogsaa mot en eksisterende rolle)", async () => {
    await admin.query("CREATE ROLE jarvis_platform_dirty LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS");
    await admin.query("GRANT jarvis_app TO jarvis_platform_dirty");
    await admin.query("GRANT jarvis_definer TO jarvis_platform_dirty");
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_dirty", password: "DirtyPassw0rd-EEEEEEEEEEEEEEEE" })).rejects.toThrow(/platform_role_user_in_app_role/);
    const parents = await admin.query("SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member WHERE mm.rolname = 'jarvis_platform_dirty' ORDER BY 1");
    expect(parents.rows.map((x: { rolname: string }) => x.rolname)).toEqual(["jarvis_app", "jarvis_definer"]);
    const old = connectAs("jarvis_platform_dirty", "x");
    try {
      await expect(old.query("SELECT 1")).resolves.toBeDefined(); // passordet er IKKE endret
    } finally {
      await old.end();
    }
  }, 30_000);

  it("NEKTER en eksisterende rolle som ikke allerede er en plattformrolle (runtime-rollen, en superuser, en vanlig LOGIN-rolle): hverken passord, attributter eller medlemskap endres (A-L2, S3/S4)", async () => {
    await ensureRuntimeRole(admin, { user: "jarvis_runtime_mc5a_victim", password: PW_RUNTIME });
    await admin.query("CREATE ROLE jarvis_platform_plain LOGIN PASSWORD 'plain-pw-1' NOSUPERUSER");
    await admin.query("CREATE ROLE jarvis_platform_super LOGIN PASSWORD 'super-pw-1' SUPERUSER");
    for (const [user, code] of [["jarvis_runtime_mc5a_victim", /platform_role_user_in_app_role/], ["jarvis_platform_plain", /platform_role_user_exists_not_platform/], ["jarvis_platform_super", /platform_role_user_exists_not_platform/]] as const) {
      await expect(ensurePlatformRole(admin, { user, password: PW_PLATFORM }), user).rejects.toThrow(code);
    }
    const attrs = await admin.query("SELECT rolname, rolsuper FROM pg_roles WHERE rolname IN ('jarvis_platform_super', 'jarvis_platform_plain') ORDER BY 1");
    expect(attrs.rows).toEqual([{ rolname: "jarvis_platform_plain", rolsuper: false }, { rolname: "jarvis_platform_super", rolsuper: true }]);
    const runtime = connectAs("jarvis_runtime_mc5a_victim", PW_RUNTIME);
    try {
      expect((await runtime.query("SELECT pg_has_role(current_user, 'jarvis_app', 'MEMBER') AS app, pg_has_role(current_user, 'jarvis_platform', 'MEMBER') AS platform")).rows[0]).toEqual({ app: true, platform: false });
    } finally {
      await runtime.end();
    }
  }, 30_000);

  it("A-L1: ekstra medlemskap (pg_read_all_data, pg_write_all_data) paa en eksisterende PLATTFORMrolle fjernes av ensurePlatformRole og er oppdaget av vakten for det", async () => {
    await ensurePlatformRole(admin, { user: "jarvis_platform_extra", password: "ExtraPassw0rd-GGGGGGGGGGGGGGGG" });
    await admin.query("GRANT pg_read_all_data TO jarvis_platform_extra");
    await admin.query("GRANT pg_write_all_data TO jarvis_platform_extra");
    const dirty = connectAs("jarvis_platform_extra", "ExtraPassw0rd-GGGGGGGGGGGGGGGG");
    try {
      expect((await checkPlatformRoleStatus(dirty)).extraRoles).toEqual(["pg_read_all_data", "pg_write_all_data"]);
      await expect(assertPlatformRoleSafe(dirty)).rejects.toThrow(/platform_db_role_unsafe.*extra_membership:pg_read_all_data\|pg_write_all_data/s);
      await expect(dirty.query("SELECT 1 FROM tenants")).resolves.toBeDefined(); // det er nettopp farene: pg_read_all_data gir lesing av tenant-skjemaet
    } finally {
      await dirty.end();
    }
    const result = await ensurePlatformRole(admin, { user: "jarvis_platform_extra", password: "ExtraPassw0rd-GGGGGGGGGGGGGGGG" });
    expect(result).toEqual({ role: "jarvis_platform_extra", created: false, revoked: ["pg_read_all_data", "pg_write_all_data"] });
    const clean = connectAs("jarvis_platform_extra", "ExtraPassw0rd-GGGGGGGGGGGGGGGG");
    try {
      expect((await assertPlatformRoleSafe(clean)).extraRoles).toEqual([]);
      await expect(clean.query("SELECT 1 FROM tenants")).rejects.toThrow(/permission denied/);
    } finally {
      await clean.end();
    }
  }, 60_000);

  it("A-L1: et medlemskap ARVET via en annen rolle teller ogsaa (effektivt medlemskap)", async () => {
    await admin.query("CREATE ROLE jarvis_platform_mid NOLOGIN");
    await admin.query("GRANT pg_read_all_data TO jarvis_platform_mid");
    await ensurePlatformRole(admin, { user: "jarvis_platform_inh", password: "InhPassw0rd-HHHHHHHHHHHHHHHHHHH" });
    await admin.query("GRANT jarvis_platform_mid TO jarvis_platform_inh");
    const pool = connectAs("jarvis_platform_inh", "InhPassw0rd-HHHHHHHHHHHHHHHHHHH");
    try {
      const status = await checkPlatformRoleStatus(pool);
      expect(status.extraRoles).toEqual(["jarvis_platform_mid", "pg_read_all_data"]);
      await expect(assertPlatformRoleSafe(pool)).rejects.toThrow(/extra_membership:jarvis_platform_mid\|pg_read_all_data/);
    } finally {
      await pool.end();
    }
  }, 30_000);

  it("nekter reserverte navn og navn som er lik runtime-/admin-brukeren; ugyldige navn; for kort passord; passord lik runtime-/admin-passordet", async () => {
    for (const user of PLATFORM_DB_RESERVED_USERS) {
      await expect(ensurePlatformRole(admin, { user, password: PW_PLATFORM }), user).rejects.toThrow(/platform_role_user_reserved/);
    }
    await expect(ensurePlatformRole(admin, { user: "my_runtime", password: PW_PLATFORM, runtimeUser: "my_runtime" })).rejects.toThrow(/platform_role_user_equals_runtime_user/);
    await expect(ensurePlatformRole(admin, { user: "my_admin", password: PW_PLATFORM, adminUser: "my_admin" })).rejects.toThrow(/platform_role_user_equals_admin_user/);
    for (const user of ["", "  ", "Has-Dash", "UPPER", "a", "x".repeat(64), "pg_sneaky", "1abc", "a b", "a;b", "a\"b"]) {
      await expect(ensurePlatformRole(admin, { user, password: PW_PLATFORM }), JSON.stringify(user)).rejects.toThrow(/platform_role_user_invalid|platform_role_user_reserved|platform_role_user_required/);
    }
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_short", password: "short" })).rejects.toThrow(/platform_role_password_too_short/);
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_same", password: PW_RUNTIME, runtimePassword: PW_RUNTIME })).rejects.toThrow(/platform_role_password_reused/);
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_same2", password: PW_RUNTIME, adminPassword: PW_RUNTIME })).rejects.toThrow(/platform_role_password_reused/);
    const none = await admin.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'jarvis_platform_sh%' OR rolname LIKE 'jarvis_platform_same%' OR rolname LIKE 'my_%'");
    expect((none.rows[0] as { n: number }).n).toBe(0);
  });

  it("feilmeldingene baerer aldri passordet", async () => {
    for (const bad of [{ user: "UPPER", password: PW_PLATFORM }, { user: "postgres", password: PW_PLATFORM }, { user: "jarvis_platform_msg", password: "Q9z!t" }]) {
      const err = await ensurePlatformRole(admin, bad).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(PW_PLATFORM);
      expect((err as Error).message).not.toContain("Q9z!t");
    }
  });

  it("fail closed uten gruppe-rollen (migrasjon 172 ikke kjoert): ingenting opprettes", async () => {
    const { pool, sql } = recordingPool([{ rowCount: 0 }]);
    await expect(ensurePlatformRole(pool, { user: "jarvis_platform_nogroup", password: PW_PLATFORM })).rejects.toThrow(/platform_group_role_missing/);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatch(/pg_roles/);
    expect(sql.join("\n")).not.toMatch(/CREATE ROLE|ALTER ROLE|GRANT/);
  });

  it("passordet sendes ALDRI i klartekst i DDL: kun et SCRAM-SHA-256-verifier, og rekkefoelgen er rolle -> GRANT jarvis_platform", async () => {
    const { pool, sql } = recordingPool([{ rowCount: 1 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }, { rowCount: 0 }]);
    await ensurePlatformRole(pool, { user: "jarvis_platform_rec", password: PW_PLATFORM });
    const joined = sql.join("\n");
    expect(joined).not.toContain(PW_PLATFORM);
    expect(joined).toMatch(/PASSWORD 'SCRAM-SHA-256\$4096:/);
    expect(joined).toMatch(/CREATE ROLE "jarvis_platform_rec" LOGIN PASSWORD .* NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION/);
    expect(sql.findIndex((s) => /CREATE ROLE/.test(s))).toBeLessThan(sql.findIndex((s) => /GRANT jarvis_platform TO/.test(s)));
  });
});

describe("assertPlatformRoleSafe: vakten foer en plattformprosess gjoer noe", () => {
  it("kaster for en superbruker-tilkobling (admin)", async () => {
    await expect(assertPlatformRoleSafe(admin)).rejects.toThrow(/platform_db_role_unsafe/);
  });

  it("A-L6: hver grunn har sin EGEN gren: superuser (for en rolle som ellers er en gyldig plattformrolle) og not_platform_member (for en rolle uten noen medlemskap) navngis", async () => {
    await ensurePlatformRole(admin, { user: "jarvis_platform_su", password: "SuperPassw0rd-IIIIIIIIIIIIIIIIIII" });
    await admin.query("ALTER ROLE jarvis_platform_su SUPERUSER");
    const su = connectAs("jarvis_platform_su", "SuperPassw0rd-IIIIIIIIIIIIIIIIIII");
    try {
      const err = await assertPlatformRoleSafe(su).catch((e: Error) => e);
      // en superuser er «medlem av alt» i katalogens øyne: superuser staar foerst, og de andre aarsakene foelger
      expect((err as Error).message).toMatch(/platform_db_role_unsafe:jarvis_platform_su \(superuser[,)]/);
    } finally {
      await su.end();
    }
    await admin.query("CREATE ROLE jarvis_platform_nobody LOGIN PASSWORD 'nobody-pw-123456789012345' NOSUPERUSER");
    const nobody = connectAs("jarvis_platform_nobody", "nobody-pw-123456789012345");
    try {
      const err = await assertPlatformRoleSafe(nobody).catch((e: Error) => e);
      expect((err as Error).message).toMatch(/platform_db_role_unsafe:jarvis_platform_nobody \(not_platform_member\)/);
    } finally {
      await nobody.end();
    }
    await ensureRuntimeRole(admin, { user: "jarvis_runtime_mc5a_role", password: PW_RUNTIME });
    const runtime = connectAs("jarvis_runtime_mc5a_role", PW_RUNTIME);
    try {
      const err = await assertPlatformRoleSafe(runtime).catch((e: Error) => e);
      expect((err as Error).message).toMatch(/\(not_platform_member,app_member\)/);
    } finally {
      await runtime.end();
    }
  }, 60_000);

  it("B-L11/A-L2: jarvis_runtime er reservert; ensureRuntimeRole nekter gruppe-rollen jarvis_platform og et eksisterende jarvis_platform-medlem (symmetri)", async () => {
    expect(PLATFORM_DB_RESERVED_USERS).toEqual(expect.arrayContaining(["jarvis_app", "jarvis_platform", "jarvis_definer", "jarvis_runtime", "postgres", "infisical_app", "langfuse_app", "public"]));
    await expect(ensurePlatformRole(admin, { user: "jarvis_runtime", password: PW_PLATFORM })).rejects.toThrow(/platform_role_user_reserved/);
    expect(platformDbConfigFromEnv({ JARVIS_PLATFORM_DB_USER: "jarvis_runtime", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual({ ok: false, problems: ["JARVIS_PLATFORM_DB_USER:reserved"] });
    await expect(ensureRuntimeRole(admin, { user: "jarvis_platform", password: PW_RUNTIME })).rejects.toThrow(/runtime_user_cannot_be_jarvis_platform_group_role/);
    await ensurePlatformRole(admin, { user: "jarvis_platform_sym", password: "SymPassw0rd-JJJJJJJJJJJJJJJJJJJJ" });
    await expect(ensureRuntimeRole(admin, { user: "jarvis_platform_sym", password: PW_RUNTIME })).rejects.toThrow(/runtime_role_is_platform_member/);
    const after = await admin.query("SELECT pg_has_role('jarvis_platform_sym', 'jarvis_app', 'MEMBER') AS app");
    expect(after.rows[0]).toEqual({ app: false });
    // regresjon: en ny runtime-bruker virker som foer
    await expect(ensureRuntimeRole(admin, { user: "jarvis_runtime_mc5a_new", password: PW_RUNTIME })).resolves.toMatchObject({ role: "jarvis_runtime_mc5a_new", created: true });
  }, 60_000);

  it("A-L6: passordgulvet er 24 tegn (23 avvises, 24 godtas) og kun skrivbar ASCII (ikke-ASCII og kontrolltegn avvises)", async () => {
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_pw", password: "x".repeat(23) })).rejects.toThrow(/platform_role_password_too_short:min_24/);
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_pw", password: `${"x".repeat(23)}æ` })).rejects.toThrow(/platform_role_password_invalid/);
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_pw", password: `${"x".repeat(23)}\n` })).rejects.toThrow(/platform_role_password_invalid/);
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_pw", password: "x".repeat(24) })).resolves.toMatchObject({ created: true });
  }, 30_000);

  it("kaster for en runtime-tilkobling (medlem av jarvis_app, ikke av jarvis_platform): plattformprosessen kan aldri kjoere som tenant-runtime", async () => {
    await ensureRuntimeRole(admin, { user: "jarvis_runtime_mc5a_role", password: PW_RUNTIME });
    const runtime = connectAs("jarvis_runtime_mc5a_role", PW_RUNTIME);
    try {
      const status = await checkPlatformRoleStatus(runtime);
      expect(status).toMatchObject({ isPlatformMember: false, isAppMember: true });
      await expect(assertPlatformRoleSafe(runtime)).rejects.toThrow(/platform_db_role_unsafe.*(not_platform_member|app_member)/s);
    } finally {
      await runtime.end();
    }
  });

  it("kaster for en platform-rolle som OGSAA er medlem av jarvis_app eller jarvis_definer (tvetydig blast radius), og for BYPASSRLS/CREATEDB/CREATEROLE/REPLICATION", async () => {
    await ensurePlatformRole(admin, { user: "jarvis_platform_both", password: "BothPassw0rd-FFFFFFFFFFFFFFFFF" });
    await admin.query("GRANT jarvis_app TO jarvis_platform_both");
    const both = connectAs("jarvis_platform_both", "BothPassw0rd-FFFFFFFFFFFFFFFFF");
    try {
      await expect(assertPlatformRoleSafe(both)).rejects.toThrow(/platform_db_role_unsafe.*app_member/s);
    } finally {
      await both.end();
    }
    await admin.query("REVOKE jarvis_app FROM jarvis_platform_both");
    await admin.query("GRANT jarvis_definer TO jarvis_platform_both");
    const definer = connectAs("jarvis_platform_both", "BothPassw0rd-FFFFFFFFFFFFFFFFF");
    try {
      await expect(assertPlatformRoleSafe(definer)).rejects.toThrow(/platform_db_role_unsafe.*definer_member/s);
    } finally {
      await definer.end();
    }
    await admin.query("REVOKE jarvis_definer FROM jarvis_platform_both");
    for (const attr of ["BYPASSRLS", "CREATEDB", "CREATEROLE", "REPLICATION"]) {
      await admin.query(`ALTER ROLE jarvis_platform_both ${attr}`);
      const pool = connectAs("jarvis_platform_both", "BothPassw0rd-FFFFFFFFFFFFFFFFF");
      try {
        await expect(assertPlatformRoleSafe(pool), attr).rejects.toThrow(/platform_db_role_unsafe/);
      } finally {
        await pool.end();
      }
      await admin.query(`ALTER ROLE jarvis_platform_both NO${attr}`);
    }
    const clean = connectAs("jarvis_platform_both", "BothPassw0rd-FFFFFFFFFFFFFFFFF");
    try {
      await expect(assertPlatformRoleSafe(clean)).resolves.toMatchObject({ isPlatformMember: true });
    } finally {
      await clean.end();
    }
  }, 60_000);
});

describe("platformDbConfigFromEnv: egen konfig (aldri samme bruker/passord som runtime eller admin)", () => {
  const base = { JARVIS_DB_USER: "jarvis_runtime", JARVIS_DB_PASSWORD: PW_RUNTIME, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "AdminPassw0rd-GGGGGGGGGGGGGGGGGG" };

  it("gyldig: egen bruker + passord, samme vert/port/database som runtime (defaults som configFromEnv)", () => {
    const r = platformDbConfigFromEnv({ ...base, JARVIS_PLATFORM_DB_USER: "jarvis_platform_svc", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM, JARVIS_DB_HOST: "postgres", JARVIS_DB_PORT: "5433", JARVIS_DB_NAME: "jarvis" });
    expect(r).toEqual({ ok: true, config: { host: "postgres", port: 5433, database: "jarvis", user: "jarvis_platform_svc", password: PW_PLATFORM } });
    const d = platformDbConfigFromEnv({ ...base, JARVIS_PLATFORM_DB_USER: "jarvis_platform_svc", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM });
    expect(d).toMatchObject({ ok: true, config: { host: "127.0.0.1", port: 5432, database: "jarvis" } });
  });

  it("mangler/ugyldig: rapporterer KODER (aldri verdier): manglende bruker/passord, lik runtime/admin, reservert, for kort, passord-gjenbruk", () => {
    const problems = (env: Record<string, string>): string[] => {
      const r = platformDbConfigFromEnv({ ...base, ...env });
      expect(r.ok).toBe(false);
      return r.ok ? [] : r.problems;
    };
    expect(problems({})).toEqual(["JARVIS_PLATFORM_DB_USER:missing", "JARVIS_PLATFORM_DB_PASSWORD:missing"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "  ", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual(["JARVIS_PLATFORM_DB_USER:missing"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_runtime", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual(["JARVIS_PLATFORM_DB_USER:equals_runtime_user", "JARVIS_PLATFORM_DB_USER:reserved"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "postgres", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual(["JARVIS_PLATFORM_DB_USER:equals_admin_user", "JARVIS_PLATFORM_DB_USER:reserved"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_app", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual(["JARVIS_PLATFORM_DB_USER:reserved"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_platform_svc", JARVIS_PLATFORM_DB_PASSWORD: "short" })).toEqual(["JARVIS_PLATFORM_DB_PASSWORD:too_short"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_platform_svc", JARVIS_PLATFORM_DB_PASSWORD: PW_RUNTIME })).toEqual(["JARVIS_PLATFORM_DB_PASSWORD:reused"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_platform_svc", JARVIS_PLATFORM_DB_PASSWORD: "AdminPassw0rd-GGGGGGGGGGGGGGGGGG" })).toEqual(["JARVIS_PLATFORM_DB_PASSWORD:reused"]);
    expect(problems({ JARVIS_PLATFORM_DB_USER: "Bad-Name", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual(["JARVIS_PLATFORM_DB_USER:invalid"]);
    const all = JSON.stringify(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_runtime", JARVIS_PLATFORM_DB_PASSWORD: PW_RUNTIME }));
    expect(all).not.toContain(PW_RUNTIME);
  });

  it("standardbruker for admin er postgres (som assertRuntimeCredentialsConfigured): en platform-bruker `postgres` nektes selv uten JARVIS_DB_ADMIN_USER", () => {
    const r = platformDbConfigFromEnv({ JARVIS_DB_USER: "jarvis_runtime", JARVIS_PLATFORM_DB_USER: "postgres", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM });
    expect(r).toEqual({ ok: false, problems: ["JARVIS_PLATFORM_DB_USER:equals_admin_user", "JARVIS_PLATFORM_DB_USER:reserved"] });
  });
});

describe("fiks-runde 2: ensureRuntimeRole (N1), atomisk ensurePlatformRole (A-N3), ADMIN OPTION (A-N4) og medlemskapsgrafen (M56/M57)", () => {
  const PW = "Fix2Passw0rd-KKKKKKKKKKKKKKKKKK";
  const attrs = async (role: string): Promise<Record<string, unknown>> =>
    (await admin.query("SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin, pg_has_role(rolname, 'jarvis_app', 'MEMBER') AS app FROM pg_roles WHERE rolname = $1", [role])).rows[0] as Record<string, unknown>;

  it("N1: ensureRuntimeRole REPARERER en eksisterende superuser-/BYPASSRLS-runtime-rolle (pg_has_role er sann for en superuser og var feil sjekk); resultatet er identisk med 2ad398a0-atferden (differensial mot den gamle SQL-en)", async () => {
    // Referanse = ensureRuntimeRole slik den var FOER MC5a (2ad398a0): ALTER ROLE ... NOSUPERUSER ... + GRANT jarvis_app.
    const reference = async (user: string): Promise<void> => {
      await admin.query(`ALTER ROLE "${user}" WITH LOGIN PASSWORD '${PW}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await admin.query(`GRANT jarvis_app TO "${user}"`);
    };
    for (const [name, create] of [
      ["jarvis_rt_super_a", "LOGIN SUPERUSER BYPASSRLS CREATEDB CREATEROLE"], ["jarvis_rt_super_b", "LOGIN SUPERUSER BYPASSRLS CREATEDB CREATEROLE"], ["jarvis_rt_byp_a", "LOGIN BYPASSRLS CREATEDB"], ["jarvis_rt_byp_b", "LOGIN BYPASSRLS CREATEDB"],
      ["jarvis_rt_plain_a", "LOGIN"], ["jarvis_rt_plain_b", "LOGIN"]
    ] as const) await admin.query(`CREATE ROLE "${name}" ${create} PASSWORD '${PW}'`);
    for (const [viaCode, viaReference] of [["jarvis_rt_super_a", "jarvis_rt_super_b"], ["jarvis_rt_byp_a", "jarvis_rt_byp_b"], ["jarvis_rt_plain_a", "jarvis_rt_plain_b"]] as const) {
      expect(await ensureRuntimeRole(admin, { user: viaCode, password: PW })).toEqual({ role: viaCode, created: false });
      await reference(viaReference);
      expect(await attrs(viaCode)).toEqual(await attrs(viaReference));
      expect(await attrs(viaCode)).toEqual({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true, app: true });
    }
  }, 60_000);

  it("N1: et ekte plattformmedlem nektes fortsatt (ogsaa en SUPERUSER som er medlem, og et medlem via en annen rolle); en superuser UTEN medlemskap er ikke et plattformmedlem", async () => {
    await admin.query(`CREATE ROLE jarvis_rt_super_member LOGIN SUPERUSER PASSWORD '${PW}'`);
    await admin.query("GRANT jarvis_platform TO jarvis_rt_super_member");
    await expect(ensureRuntimeRole(admin, { user: "jarvis_rt_super_member", password: PW })).rejects.toThrow(/runtime_role_is_platform_member/);
    expect((await attrs("jarvis_rt_super_member"))["rolsuper"]).toBe(true); // uendret: nektelsen skjer FOER ALTER ROLE
    await admin.query("CREATE ROLE jarvis_rt_parent NOLOGIN");
    await admin.query("GRANT jarvis_platform TO jarvis_rt_parent");
    await admin.query(`CREATE ROLE jarvis_rt_child LOGIN PASSWORD '${PW}'`);
    await admin.query("GRANT jarvis_rt_parent TO jarvis_rt_child");
    await expect(ensureRuntimeRole(admin, { user: "jarvis_rt_child", password: PW })).rejects.toThrow(/runtime_role_is_platform_member/);
  }, 60_000);

  it("A-N3: ensurePlatformRole er ATOMISK: svikter GRANT etter CREATE ROLE, rulles rollen tilbake (ingen foreldreloes LOGIN-rolle som nektes for alltid), og et nytt forsoek virker", async () => {
    const failing = {
      query: (text: string, params?: unknown[]) => (/^GRANT jarvis_platform TO/.test(text) ? Promise.reject(new Error("simulert brudd")) : admin.query(text, params)),
      connect: async () => {
        const client = await admin.connect();
        return { query: (text: string, params?: unknown[]) => (/^GRANT jarvis_platform TO/.test(text) ? Promise.reject(new Error("simulert brudd")) : client.query(text, params)), release: () => client.release() };
      }
    } as unknown as pg.Pool;
    await expect(ensurePlatformRole(failing, { user: "jarvis_platform_atomic", password: PW })).rejects.toThrow(/simulert brudd/);
    expect((await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'jarvis_platform_atomic'")).rowCount).toBe(0);
    await expect(ensurePlatformRole(admin, { user: "jarvis_platform_atomic", password: PW })).resolves.toMatchObject({ role: "jarvis_platform_atomic", created: true });
  }, 60_000);

  it("A-N4: ADMIN OPTION paa jarvis_platform oppdages av vakten (group_admin_option) og fjernes av ensurePlatformRole (ogsaa naar en annen rolle ga den); uten ADMIN OPTION er vakten gronn", async () => {
    await ensurePlatformRole(admin, { user: "jarvis_platform_adm", password: PW });
    const pool = connectAs("jarvis_platform_adm", PW);
    try {
      await expect(assertPlatformRoleSafe(pool)).resolves.toMatchObject({ role: "jarvis_platform_adm" });
      await admin.query("GRANT jarvis_platform TO jarvis_platform_adm WITH ADMIN OPTION");
      expect((await checkPlatformRoleStatus(pool)).adminOption).toBe(true);
      await expect(assertPlatformRoleSafe(pool)).rejects.toThrow(/group_admin_option/);
      await ensurePlatformRole(admin, { user: "jarvis_platform_adm", password: PW });
      expect((await checkPlatformRoleStatus(pool)).adminOption).toBe(false);
      await expect(assertPlatformRoleSafe(pool)).resolves.toMatchObject({ role: "jarvis_platform_adm" });
      // gitt av en ANNEN administrator (GRANTED BY; grantoren maa selv ha ADMIN OPTION): vanlig REVOKE uten GRANTED BY ville ikke fjernet den
      await admin.query("CREATE ROLE jarvis_other_admin NOLOGIN");
      await admin.query("GRANT jarvis_platform TO jarvis_other_admin WITH ADMIN OPTION");
      await admin.query("GRANT jarvis_platform TO jarvis_platform_adm WITH ADMIN OPTION GRANTED BY jarvis_other_admin");
      expect((await checkPlatformRoleStatus(pool)).adminOption).toBe(true);
      await ensurePlatformRole(admin, { user: "jarvis_platform_adm", password: PW });
      expect((await checkPlatformRoleStatus(pool)).adminOption).toBe(false);
    } finally {
      await pool.end();
    }
  }, 60_000);

  it("M56/M57: ensurePlatformRole nekter en eksisterende rolle som er medlem av jarvis_app VIA en annen rolle og en som er medlem av jarvis_definer (grafen, ikke bare direkte medlemskap); rollen er uendret", async () => {
    await admin.query("CREATE ROLE jarvis_fx2_parent NOLOGIN");
    await admin.query("GRANT jarvis_app TO jarvis_fx2_parent");
    await admin.query(`CREATE ROLE jarvis_fx2_viaparent LOGIN PASSWORD '${PW}'`);
    await admin.query("GRANT jarvis_fx2_parent TO jarvis_fx2_viaparent");
    await expect(ensurePlatformRole(admin, { user: "jarvis_fx2_viaparent", password: PW })).rejects.toThrow(/platform_role_user_in_app_role/);
    await admin.query(`CREATE ROLE jarvis_fx2_definer LOGIN PASSWORD '${PW}'`);
    await admin.query("GRANT jarvis_definer TO jarvis_fx2_definer");
    await expect(ensurePlatformRole(admin, { user: "jarvis_fx2_definer", password: PW })).rejects.toThrow(/platform_role_user_in_app_role/);
    for (const role of ["jarvis_fx2_viaparent", "jarvis_fx2_definer"]) {
      expect((await admin.query("SELECT pg_has_role($1, 'jarvis_platform', 'MEMBER') AS platform", [role])).rows[0]).toEqual({ platform: false });
    }
  }, 60_000);

  it("A-N4 (CASCADE): fjernes ADMIN OPTION fra plattformrollen, fjernes ogsaa medlemskapet den rakk aa gi videre med den (uten CASCADE feiler REVOKE og ADMIN OPTION blir staaende)", async () => {
    await ensurePlatformRole(admin, { user: "jarvis_platform_casc", password: PW });
    await admin.query("GRANT jarvis_platform TO jarvis_platform_casc WITH ADMIN OPTION");
    await admin.query("CREATE ROLE jarvis_casc_target NOLOGIN");
    const pool = connectAs("jarvis_platform_casc", PW);
    try {
      await pool.query("GRANT jarvis_platform TO jarvis_casc_target");
      expect((await admin.query("SELECT pg_has_role('jarvis_casc_target', 'jarvis_platform', 'MEMBER') AS m")).rows[0]).toEqual({ m: true });
      const result = await ensurePlatformRole(admin, { user: "jarvis_platform_casc", password: PW });
      expect(result.revoked).toContain("jarvis_platform:admin_option");
      expect((await admin.query("SELECT pg_has_role('jarvis_casc_target', 'jarvis_platform', 'MEMBER') AS m")).rows[0]).toEqual({ m: false });
      expect((await checkPlatformRoleStatus(pool)).adminOption).toBe(false);
    } finally {
      await pool.end();
    }
  }, 60_000);

  it("A-N3 (release): en tapt forbindelse (ROLLBACK feiler) kastes med release(true) i stedet for aa gjenbrukes midt i en ukjent transaksjon; er ROLLBACK ok, frigjoeres klienten vanlig (uten true)", async () => {
    const run = async (rollbackWorks: boolean): Promise<unknown[]> => {
      const releases: unknown[] = [];
      const client = {
        query: (text: string) => (text === "BEGIN" || (rollbackWorks && text === "ROLLBACK") ? Promise.resolve({ rows: [], rowCount: 0 }) : Promise.reject(new Error("tapt forbindelse"))),
        release: (arg?: unknown) => { releases.push(arg); }
      };
      const pool = { query: () => Promise.resolve({ rows: [{ one: 1 }], rowCount: 1 }), connect: async () => client } as unknown as pg.Pool;
      await expect(ensurePlatformRole(pool, { user: "jarvis_platform_rel", password: PW })).rejects.toThrow(/tapt forbindelse/);
      return releases;
    };
    expect(await run(false)).toEqual([true]);
    expect(await run(true)).toEqual([undefined]);
  }, 60_000);
});
