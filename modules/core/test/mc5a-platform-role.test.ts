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
  const pool = {
    query: async (text: string, params?: unknown[]) => {
      sql.push(`${text}${params ? ` /* ${JSON.stringify(params)} */` : ""}`);
      const a = answers[Math.min(i, answers.length - 1)] ?? { rowCount: 0, rows: [] };
      i += 1;
      return { rowCount: a.rowCount, rows: a.rows ?? [] };
    }
  } as unknown as pg.Pool;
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

  it("fjerner et utilsiktet medlemskap i jarvis_app/jarvis_definer (separasjon haandheves ogsaa mot en eksisterende rolle)", async () => {
    await admin.query("CREATE ROLE jarvis_platform_dirty LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS");
    await admin.query("GRANT jarvis_app TO jarvis_platform_dirty");
    await admin.query("GRANT jarvis_definer TO jarvis_platform_dirty");
    const result = await ensurePlatformRole(admin, { user: "jarvis_platform_dirty", password: "DirtyPassw0rd-EEEEEEEEEEEEEEEE" });
    expect(result).toEqual({ role: "jarvis_platform_dirty", created: false, revoked: ["jarvis_app", "jarvis_definer"] });
    const parents = await admin.query("SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member WHERE mm.rolname = 'jarvis_platform_dirty' ORDER BY 1");
    expect(parents.rows.map((x: { rolname: string }) => x.rolname)).toEqual(["jarvis_platform"]);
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
    expect(problems({ JARVIS_PLATFORM_DB_USER: "jarvis_runtime", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM })).toEqual(["JARVIS_PLATFORM_DB_USER:equals_runtime_user"]);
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
