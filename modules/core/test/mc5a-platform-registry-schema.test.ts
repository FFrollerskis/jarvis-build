import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLATFORM_SERVICES, TENANT_RUNTIME_SERVICES, ensureRuntimeRole, runMigrations } from "@jarvis/core";
import { analyzeMigrations, loadManifest, readMigrationFiles, resolveClasses, startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC5a (HF3 MC-5 del a, D-MC-33, D-MC-36): PLATFORM SECRET REGISTRY - skjema, DB-rolle og isolasjon mot EKTE Postgres.
 *  A. rollen `jarvis_platform` (NOLOGIN gruppe) er minste privilegium og uten foreldre/medlemmer i appens rolle-grafer,
 *  B. de tre tabellene er klassifisert PLATFORM (MC8a) og har INGEN RLS (privilegier er isolasjonen),
 *  C. K2: runtime-rollen (`jarvis_app`/`jarvis_runtime`) har INGEN tilgang (ikke SELECT, ikke via kolonne, ikke via DEFINER, ikke via SET ROLE),
 *  D. platform-rollen kan KUN det den skal (og ingenting i tenant-skjemaet),
 *  E. K1: skjemaet kan ikke holde en hemmelighetsverdi (ingen bytea/json, hver tekstkolonne er monster-/enum-begrenset, kjent kolonnesett),
 *  F. invarianter (CHECK) avviser ugyldige og farlige rader.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const TABLES = ["platform_rotation_policy", "platform_secret_registry", "platform_secret_audit"] as const;

let stop: (() => Promise<void>) | undefined;
let leasedPg: { createDatabase(name: string): Promise<void> } | undefined;
let admin: pg.Pool;
let runtimePool: pg.Pool;
let platformPool: pg.Pool;
let port = 0;

const RUNTIME_USER = "jarvis_runtime_mc5a";
const PLATFORM_USER = "jarvis_platform_mc5a";

function connectAs(user: string, password: string, database = "jarvis_test"): pg.Pool {
  const pool = new pg.Pool({ host: "127.0.0.1", port, database, user, password, max: 2 });
  pool.on("error", () => undefined);
  return pool;
}

/** Gyldig rad (bygget ved kjoering): verdiene er syntetiske identifikatorer, aldri hemmeligheter. */
function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    platform_secret_id: "prod.example-token",
    environment: "prod",
    category: "dns",
    display_name: "Example token",
    purpose: "Syntetisk testoppforing",
    owner_role: "platform_owner",
    storage: "platform_vault",
    vault_path: "/dns",
    vault_key: "EXAMPLE_TOKEN",
    legacy_ref: "JARVIS_EXAMPLE_TOKEN",
    allowed_services: ["platform-plane"],
    risk_class: "D",
    rotation_policy: "max_age",
    break_glass_policy: "none",
    status: "not_migrated",
    created_by: "system:test",
    updated_by: "system:test",
    ...over
  };
}

/** Setter inn en registerrad MED revisjonsraden for versjon 1 i samme transaksjon (revisjon er paakrevd ved konstruksjon, se 173). */
async function insertRow(pool: pg.Pool, values: Record<string, unknown>, withAudit = true): Promise<void> {
  const keys = Object.keys(values);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO platform_secret_registry (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
      keys.map((k) => values[k])
    );
    if (withAudit) {
      await client.query(
        "INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('registered', $1, 1, 'system', 'test', 'test')",
        [values["platform_secret_id"]]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Endrer policyen for en klasse med revisjonsraden `rotation_policy_changed` i samme transaksjon (kreves av 173). */
async function updatePolicy(pool: pg.Pool, riskClass: string, days: number, audit = true): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE platform_rotation_policy SET max_age_days = $2, updated_by = 'system:test', updated_at = now() WHERE risk_class = $1", [riskClass, days]);
    if (audit) {
      await client.query(
        "INSERT INTO platform_secret_audit (event_type, reason_code, changed_fields, actor_kind, actor_id, source) VALUES ('rotation_policy_changed', $1, ARRAY['max_age_days'], 'system', 'test', 'test')", [`class_${riskClass.toLowerCase()}`]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** UPDATE av en registerrad med versjonsoekning og revisjonsrad i samme transaksjon. Hendelsestypen maa passe til statusovergangen (fiks-runde 2, A-N5): `updated` kun naar status er uendret. */
async function updateRow(pool: pg.Pool, id: string, set: string, nextVersion: number, audit = true, event = "updated"): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE platform_secret_registry SET ${set}, updated_by = 'system:test', version = ${nextVersion}, updated_at = now() WHERE platform_secret_id = $1`, [id]);
    if (audit) {
      await client.query(
        "INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ($3, $1, $2, 'system', 'test', 'test')", [id, nextVersion, event]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  leasedPg = leased.postgres;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = connectAs("postgres", "pw");
  await runMigrations(admin);
  await ensureRuntimeRole(admin, { user: RUNTIME_USER, password: "pw-runtime-mc5a" });
  await admin.query(`CREATE ROLE ${PLATFORM_USER} LOGIN PASSWORD 'pw-platform-mc5a' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
  await admin.query(`GRANT jarvis_platform TO ${PLATFORM_USER}`);
  runtimePool = connectAs(RUNTIME_USER, "pw-runtime-mc5a");
  platformPool = connectAs(PLATFORM_USER, "pw-platform-mc5a");
}, 240_000);

afterAll(async () => {
  await runtimePool?.end();
  await platformPool?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("A: rollen jarvis_platform er minste privilegium", () => {
  it("NOLOGIN, NOSUPERUSER, NOBYPASSRLS, uten CREATEDB/CREATEROLE/REPLICATION", async () => {
    const r = await admin.query("SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname = 'jarvis_platform'");
    expect(r.rows[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
  });

  it("rolle-grafen er adskilt: ingen foreldre, ikke medlem av jarvis_app/jarvis_definer, og ingen av dem er medlem av jarvis_platform", async () => {
    const parents = await admin.query(
      `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member WHERE mm.rolname = 'jarvis_platform'`
    );
    expect(parents.rows).toEqual([]);
    const members = await admin.query(
      `SELECT mm.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member WHERE r.rolname = 'jarvis_platform' ORDER BY 1`
    );
    expect(members.rows.map((x: { rolname: string }) => x.rolname)).toEqual([PLATFORM_USER]);
    const platformLoginParents = await admin.query(
      `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member WHERE mm.rolname = $1 ORDER BY 1`, [PLATFORM_USER]
    );
    expect(platformLoginParents.rows.map((x: { rolname: string }) => x.rolname)).toEqual(["jarvis_platform"]);
    for (const [member, role] of [[RUNTIME_USER, "jarvis_platform"], ["jarvis_app", "jarvis_platform"], ["jarvis_definer", "jarvis_platform"], [PLATFORM_USER, "jarvis_app"], [PLATFORM_USER, "jarvis_definer"], ["jarvis_platform", "jarvis_app"]] as const) {
      const r = await admin.query("SELECT pg_has_role($1, $2, 'MEMBER') AS m", [member, role]);
      expect((r.rows[0] as { m: boolean }).m, `${member} -> ${role}`).toBe(false);
    }
  });

  it("kan ikke opprette objekter i public eller databasen, og eier ingen tabell", async () => {
    for (const role of ["jarvis_platform", PLATFORM_USER]) {
      const r = await admin.query("SELECT has_schema_privilege($1, 'public', 'CREATE') AS c, has_database_privilege($1, current_database(), 'CREATE') AS d", [role]);
      expect(r.rows[0], role).toEqual({ c: false, d: false });
    }
    const owned = await admin.query("SELECT count(*)::int AS n FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE o.rolname IN ('jarvis_platform', $1)", [PLATFORM_USER]);
    expect((owned.rows[0] as { n: number }).n).toBe(0);
    await expect(platformPool.query("CREATE TABLE platform_probe_table (id int)")).rejects.toThrow(/permission denied/);
  });
});

describe("B: klassifisering (MC8a) og ingen RLS", () => {
  it("alle tre tabellene er annotert PLATFORM i migrasjonene (statisk analyse)", () => {
    const manifest = loadManifest();
    const analysis = analyzeMigrations(readMigrationFiles(MIGRATIONS), manifest);
    const classes = resolveClasses(manifest, analysis, null).classes;
    for (const t of TABLES) expect(classes.get(t)?.class, t).toBe("PLATFORM");
    expect(analysis.violations.filter((v) => v.table !== null && (TABLES as readonly string[]).includes(v.table))).toEqual([]);
  });

  it("tabellene har ingen RLS og ingen tenant_id-kolonne (isolasjonen er privilegier, ikke policyer)", async () => {
    const r = await admin.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS has_tenant,
              (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) ORDER BY 1`, [TABLES as unknown as string[]]
    );
    expect(r.rows).toHaveLength(3);
    for (const x of r.rows as Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; has_tenant: boolean; policies: number }>) {
      expect(x, x.relname).toMatchObject({ relrowsecurity: false, relforcerowsecurity: false, has_tenant: false, policies: 0 });
    }
  });
});

describe("C: K2 - runtime-rollen har INGEN tilgang (verken direkte, via kolonne, via DEFINER eller via rolle)", () => {
  const PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

  it("has_table_privilege er false for ALLE rettigheter, for jarvis_app, runtime-medlemmet, PUBLIC og jarvis_definer", async () => {
    for (const grantee of ["jarvis_app", RUNTIME_USER, "public", "jarvis_definer"]) {
      for (const t of TABLES) {
        for (const p of PRIVS) {
          const r = await admin.query("SELECT has_table_privilege($1, $2, $3) AS ok", [grantee, t, p]);
          expect((r.rows[0] as { ok: boolean }).ok, `${grantee} ${p} ${t}`).toBe(false);
        }
        const col = await admin.query("SELECT has_any_column_privilege($1, $2, 'SELECT,INSERT,UPDATE,REFERENCES') AS ok", [grantee, t]);
        expect((col.rows[0] as { ok: boolean }).ok, `${grantee} kolonne ${t}`).toBe(false);
      }
    }
  });

  it("katalogen har ingen ACL-oppforing for jarvis_app/PUBLIC/definer/runtime paa tabellene eller kolonnene", async () => {
    const r = await admin.query(
      `SELECT c.relname, a.grantee::regrole::text AS grantee
         FROM pg_class c, LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND (a.grantee = 0 OR a.grantee::regrole::text IN ('jarvis_app', 'jarvis_definer', $2))`,
      [TABLES as unknown as string[], RUNTIME_USER]
    );
    expect(r.rows).toEqual([]);
    const cols = await admin.query(
      `SELECT c.relname, at.attname FROM pg_attribute at JOIN pg_class c ON c.oid = at.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND at.attacl IS NOT NULL AND EXISTS (
          SELECT 1 FROM aclexplode(at.attacl) a WHERE a.grantee = 0 OR a.grantee::regrole::text IN ('jarvis_app', 'jarvis_definer', $2))`,
      [TABLES as unknown as string[], RUNTIME_USER]
    );
    expect(cols.rows).toEqual([]);
  });

  it("ekte setninger som runtime-rollen: SELECT/INSERT/UPDATE/DELETE/TRUNCATE gir permission denied paa alle tre", async () => {
    for (const t of TABLES) {
      const column = t === "platform_secret_audit" ? "source" : "updated_by";
      for (const sql of [`SELECT 1 FROM ${t}`, `SELECT count(*) FROM ${t}`, `INSERT INTO ${t} DEFAULT VALUES`, `UPDATE ${t} SET ${column} = 'x'`, `DELETE FROM ${t}`, `TRUNCATE ${t}`]) {
        await expect(runtimePool.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    }
  });

  it("med tenant-kontekst satt hjelper det heller ikke (ingen RLS-vei), og SET ROLE jarvis_platform feiler", async () => {
    const client = await runtimePool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', 'tenant-x', true)");
      await expect(client.query("SELECT * FROM platform_secret_registry")).rejects.toThrow(/permission denied/);
      await client.query("ROLLBACK");
      await expect(client.query("SET ROLE jarvis_platform")).rejects.toThrow(/permission denied to set role/);
    } finally {
      client.release();
    }
  });

  it("ingen SECURITY DEFINER-funksjon kan nå tabellene: jarvis_definer har ingen rettighet, og DEFINER-listen er nøyaktig den pinnede", async () => {
    const fns = await admin.query(
      `SELECT p.proname AS name, p.oid::regprocedure::text AS fn, pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef ORDER BY 1`
    );
    // Navneliste, ikke bare antall: en ny, fjernet eller omdøpt DEFINER-funksjon må bevisst føres inn her.
    expect((fns.rows as Array<{ name: string }>).map((f) => f.name).sort()).toEqual([
      "claim_next_task", "jarvis_list_all_tenant_ids", "jarvis_list_audit_tenant_ids", "jarvis_list_business_tenant_ids",
      "jarvis_session_grant_tenant", "prune_operational_data", "prune_policy_decisions"
    ]);
    for (const f of fns.rows as Array<{ fn: string; def: string }>) {
      for (const t of TABLES) expect(f.def, `${f.fn} nevner ${t}`).not.toContain(t);
    }
    for (const t of TABLES) {
      const held = await admin.query(
        `SELECT has_table_privilege('jarvis_definer', $1, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS tab, has_any_column_privilege('jarvis_definer', $1, 'SELECT,INSERT,UPDATE,REFERENCES') AS col`, [t]
      );
      expect(held.rows[0], `jarvis_definer på ${t}`).toEqual({ tab: false, col: false });
    }
  });

  it("ingen annen funksjon/sekvens i public gir runtime-rollen en vei: ingen funksjon mot tabellene, ingen sekvens eid av dem", async () => {
    const seq = await admin.query(
      `SELECT c.relname FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.deptype IN ('a', 'i') JOIN pg_class t ON t.oid = d.refobjid
        WHERE c.relkind = 'S' AND t.relname = ANY($1)`, [TABLES as unknown as string[]]
    );
    expect(seq.rows).toEqual([]);
    const fns = await admin.query(
      `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosrc ~* 'platform_(secret|rotation)' ORDER BY 1`
    );
    // kun de tre triggerfunksjonene (append-only revisjon, paakrevd revisjon for registeret og for policyen) refererer navnene; ingen er DEFINER og ingen kan kalles av tenant-runtime med virkning (trigger-funksjoner kan kun kjoeres som trigger)
    expect((fns.rows as Array<{ fn: string }>).map((f) => f.fn)).toEqual(["platform_rotation_policy_require_audit()", "platform_secret_audit_forbid_mutation()", "platform_secret_registry_require_audit()"]);
  });
});

describe("D: platform-rollen kan KUN det den skal", () => {
  it("INSERT/SELECT/UPDATE (tillatte kolonner) paa registeret; revisjon kun INSERT/SELECT; policy kun SELECT + UPDATE av max_age_days", async () => {
    await insertRow(platformPool, row({ platform_secret_id: "prod.d-token", vault_key: "D_TOKEN", legacy_ref: "JARVIS_D_TOKEN" }));
    const sel = await platformPool.query("SELECT platform_secret_id, status FROM platform_secret_registry WHERE platform_secret_id = 'prod.d-token'");
    expect(sel.rows).toEqual([{ platform_secret_id: "prod.d-token", status: "not_migrated" }]);
    await updateRow(platformPool, "prod.d-token", "display_name = 'Endret navn'", 2);
    const audit = await platformPool.query("SELECT event_type, registry_version FROM platform_secret_audit WHERE platform_secret_id = 'prod.d-token' ORDER BY registry_version");
    expect(audit.rows).toEqual([{ event_type: "registered", registry_version: 1 }, { event_type: "updated", registry_version: 2 }]);
    const policy = await platformPool.query("SELECT risk_class, max_age_days FROM platform_rotation_policy ORDER BY risk_class");
    expect(policy.rows).toEqual([
      { risk_class: "A", max_age_days: 365 }, { risk_class: "B", max_age_days: 180 }, { risk_class: "C", max_age_days: 90 }, { risk_class: "D", max_age_days: 30 }
    ]);
    // en endring av policyen krever en revisjonsrad for klassen i SAMME transaksjon (fiks-runde 1, A-L3)
    await updatePolicy(platformPool, "A", 300);
    await updatePolicy(platformPool, "A", 365);
  });

  it("nektes: DELETE/TRUNCATE paa alle, UPDATE/DELETE paa revisjon, UPDATE av uforanderlige kolonner, INSERT i policy", async () => {
    const denied = [
      "DELETE FROM platform_secret_registry", "TRUNCATE platform_secret_registry", "UPDATE platform_secret_registry SET platform_secret_id = 'prod.other' WHERE platform_secret_id = 'prod.d-token'",
      "UPDATE platform_secret_registry SET environment = 'dev'", "UPDATE platform_secret_registry SET created_by = 'system:x'", "UPDATE platform_secret_registry SET created_at = now()",
      "UPDATE platform_secret_audit SET source = 'x'", "DELETE FROM platform_secret_audit", "TRUNCATE platform_secret_audit",
      "INSERT INTO platform_rotation_policy (risk_class, max_age_days, updated_by) VALUES ('A', 1, 'system:x')", "DELETE FROM platform_rotation_policy", "TRUNCATE platform_rotation_policy",
      "UPDATE platform_rotation_policy SET risk_class = 'B' WHERE risk_class = 'A'"
    ];
    for (const sql of denied) await expect(platformPool.query(sql), sql).rejects.toThrow(/permission denied/);
  });

  it("revisjonen er append-only ogsaa for en administrator (trigger): UPDATE/DELETE/TRUNCATE avvises", async () => {
    for (const sql of ["UPDATE platform_secret_audit SET source = 'x'", "DELETE FROM platform_secret_audit", "TRUNCATE platform_secret_audit"]) {
      await expect(admin.query(sql), sql).rejects.toThrow(/append_only_table/);
    }
  });

  it("policy-taket er strukturelt: kan stramme (A til 300), men aldri lempe over planens verdier (365/180/90/30)", async () => {
    for (const [cls, over] of [["A", 366], ["B", 181], ["C", 91], ["D", 31]] as const) {
      // A=366 treffer ogsaa den generelle grensen (days_ck, 1..365) som evalueres foer taket (alfabetisk); B/C/D treffer taket.
      await expect(platformPool.query("UPDATE platform_rotation_policy SET max_age_days = $2, updated_by = 'system:test' WHERE risk_class = $1", [cls, over]), `${cls}=${over}`).rejects.toThrow(/platform_rotation_policy_(days_ck|plan_ceiling)/);
    }
    await expect(platformPool.query("UPDATE platform_rotation_policy SET max_age_days = 181, updated_by = 'system:test' WHERE risk_class = 'B'")).rejects.toThrow(/platform_rotation_policy_plan_ceiling/);
    await expect(platformPool.query("UPDATE platform_rotation_policy SET max_age_days = 0, updated_by = 'system:test' WHERE risk_class = 'A'")).rejects.toThrow(/check constraint/);
  });

  it("ingen tilgang til noe annet: alle ikke-platform-tabeller i public er uleselige/uskrivbare for platform-rollen og dens medlem", async () => {
    const tables = await admin.query(
      `SELECT c.relname, c.relkind FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND c.relname <> ALL($1) ORDER BY 1`, [TABLES as unknown as string[]]
    );
    expect(tables.rows.length).toBeGreaterThan(150);
    const offenders: string[] = [];
    for (const { relname, relkind } of tables.rows as Array<{ relname: string; relkind: string }>) {
      for (const grantee of ["jarvis_platform", PLATFORM_USER]) {
        const sql = relkind === "S"
          ? `SELECT has_sequence_privilege($1, $2::regclass, 'USAGE,SELECT,UPDATE') AS t, false AS c`
          : `SELECT has_table_privilege($1, $2::regclass, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS t, has_any_column_privilege($1, $2::regclass, 'SELECT,INSERT,UPDATE,REFERENCES') AS c`;
        const r = await admin.query(sql, [grantee, `public.${relname}`]);
        const x = r.rows[0] as { t: boolean; c: boolean };
        if (x.t || x.c) offenders.push(`${grantee}:${relname}`);
      }
    }
    expect(offenders).toEqual([]);
    await expect(platformPool.query("SELECT 1 FROM tenants")).rejects.toThrow(/permission denied/);
    await expect(platformPool.query("SELECT 1 FROM audit_events")).rejects.toThrow(/permission denied/);
    await expect(platformPool.query("SELECT 1 FROM owner_control_state")).rejects.toThrow(/permission denied/);
  });

  it("ingen EXECUTE paa noen SECURITY DEFINER-funksjon og ingen skjema-CREATE for platform-rollen", async () => {
    const fns = await admin.query("SELECT p.oid::regprocedure::text AS fn FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef ORDER BY 1");
    for (const { fn } of fns.rows as Array<{ fn: string }>) {
      for (const grantee of ["jarvis_platform", PLATFORM_USER]) {
        const r = await admin.query("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS ok", [grantee, fn]);
        expect((r.rows[0] as { ok: boolean }).ok, `${grantee} ${fn}`).toBe(false);
      }
    }
    await expect(platformPool.query("SELECT claim_next_task('w', 30, ARRAY['executive'])")).rejects.toThrow(/permission denied/);
  });
});

describe("E: K1 - skjemaet kan ikke holde en hemmelighetsverdi", () => {
  /** Det KJENTE kolonnesettet: en ny kolonne feiler testen til den er vurdert (og eventuelt monster-begrenset). */
  const KNOWN: Record<string, Record<string, string>> = {
    platform_rotation_policy: { risk_class: "text", max_age_days: "integer", updated_at: "timestamp with time zone", updated_by: "text" },
    platform_secret_registry: {
      platform_secret_id: "text", environment: "text", category: "text", display_name: "text", purpose: "text", owner_role: "text", storage: "text", vault_path: "text", vault_key: "text",
      legacy_ref: "text", legacy_removed_at: "timestamp with time zone", allowed_services: "ARRAY", risk_class: "text", rotation_policy: "text", max_age_days_override: "integer",
      break_glass_policy: "text", status: "text", rotation_due_reason: "text", last_rotated_at: "timestamp with time zone", last_used_at: "timestamp with time zone", last_used_by_service: "text",
      retired_at: "timestamp with time zone", version: "integer", created_at: "timestamp with time zone", updated_at: "timestamp with time zone", created_by: "text", updated_by: "text"
    },
    platform_secret_audit: {
      audit_id: "text", at: "timestamp with time zone", event_type: "text", platform_secret_id: "text", from_status: "text", to_status: "text", reason_code: "text", changed_fields: "ARRAY",
      registry_version: "integer", actor_kind: "text", actor_id: "text", source: "text", service: "text", task_id: "text", session_id: "text"
    }
  };

  it("kolonnesettet og typene er NOYAKTIG de kjente (ingen bytea/json/jsonb/xml/fritekst-blob)", async () => {
    const r = await admin.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1, ordinal_position`, [TABLES as unknown as string[]]
    );
    const actual: Record<string, Record<string, string>> = {};
    for (const x of r.rows as Array<{ table_name: string; column_name: string; data_type: string }>) (actual[x.table_name] ??= {})[x.column_name] = x.data_type;
    expect(actual).toEqual(KNOWN);
    const forbidden = new Set(["bytea", "json", "jsonb", "xml", "bit", "bit varying", "oid", "money", "tsvector", "hstore"]);
    for (const [t, cols] of Object.entries(actual)) for (const [c, type] of Object.entries(cols)) expect(forbidden.has(type), `${t}.${c}: ${type}`).toBe(false);
  });

  it("HVER tekstkolonne (og tekst[]) er dekket av en CHECK som begrenser innholdet (monster, lukket mengde eller lengde)", async () => {
    const checks = await admin.query(
      `SELECT c.conrelid::regclass::text AS tbl, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.contype = 'c' AND c.conrelid = ANY($1::regclass[])`, [TABLES.map((t) => `public.${t}`)]
    );
    const byTable = new Map<string, string[]>();
    for (const x of checks.rows as Array<{ tbl: string; def: string }>) byTable.set(x.tbl, [...(byTable.get(x.tbl) ?? []), x.def]);
    const unconstrained: string[] = [];
    for (const [table, cols] of Object.entries(KNOWN)) {
      for (const [col, type] of Object.entries(cols)) {
        if (type !== "text" && type !== "ARRAY") continue;
        // pg_get_constraintdef normaliserer `IN (...)` til `= ANY (ARRAY[...])`. Begrensningen maa gjelde KOLONNEN selv (ikke en annen kolonne i samme CHECK).
        const restrictsColumn = new RegExp(`(?:\\(|\\b)${col}\\)?(?:::text)? (?:~ |= ANY \\(ARRAY\\[|<@ )|(?:length|char_length|cardinality|array_to_string)\\(${col}\\b`);
        const restricts = (byTable.get(table) ?? []).some((d) => restrictsColumn.test(d));
        if (!restricts) unconstrained.push(`${table}.${col}`);
      }
    }
    expect(unconstrained).toEqual([]);
  });

  it("de frie etikettene (display_name/purpose) har en lengde- og tegnsettbegrensning; nordiske bokstaver virker (UTF8)", async () => {
    const defs = await admin.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'platform_secret_registry'::regclass AND contype = 'c' AND conname IN ('platform_secret_registry_display_name_ck', 'platform_secret_registry_purpose_ck')`
    );
    expect(defs.rowCount).toBe(2);
    for (const d of defs.rows as Array<{ def: string }>) expect(d.def).toMatch(/\{\d+,\d+\}/);
    const enc = await admin.query("SHOW server_encoding");
    expect((enc.rows[0] as { server_encoding: string }).server_encoding).toBe("UTF8");
    await insertRow(platformPool, row({ platform_secret_id: "prod.e-nordic", vault_key: "E_NORDIC", display_name: "Sikkerhetskopinøkkel", purpose: "Brukes av årlig vedlikehold (æøå)" }));
    const back = await admin.query("SELECT display_name FROM platform_secret_registry WHERE platform_secret_id = 'prod.e-nordic'");
    expect((back.rows[0] as { display_name: string }).display_name).toBe("Sikkerhetskopinøkkel");
  });
});

describe("F: invarianter avviser ugyldige og farlige rader", () => {
  const rejects = async (over: Record<string, unknown>, why: RegExp, label: string): Promise<void> => {
    await expect(insertRow(platformPool, row({ platform_secret_id: `prod.f-${label}`, vault_key: `F_${label.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`, ...over })), label).rejects.toThrow(why);
  };

  it("id/miljoe: id-prefiks maa vaere miljoeet, kun lukkede miljoer, slug-monster", async () => {
    await rejects({ environment: "dev" }, /platform_secret_registry_id_env_ck/, "env-mismatch");
    await rejects({ platform_secret_id: "test.x-token", environment: "test" }, /check constraint/, "bad-env");
    await rejects({ platform_secret_id: "prod.Upper" }, /platform_secret_registry_id_ck/, "upper");
    await rejects({ platform_secret_id: "prod.a" }, /platform_secret_registry_id_ck/, "short");
    await rejects({ platform_secret_id: "prod." }, /platform_secret_registry_id_ck/, "empty");
  });

  it("lukkede mengder: kategori, eier-rolle, risikoklasse, rotasjonspolicy, break-glass, status, lagring", async () => {
    await rejects({ category: "tenant" }, /platform_secret_registry_category_ck/, "category");
    await rejects({ owner_role: "root" }, /platform_secret_registry_owner_role_ck/, "owner");
    await rejects({ risk_class: "E" }, /platform_secret_registry_risk_class_ck/, "risk");
    await rejects({ rotation_policy: "never" }, /platform_secret_registry_rotation_policy_ck/, "rotation");
    await rejects({ break_glass_policy: "superadmin" }, /platform_secret_registry_break_glass_ck/, "bg");
    await rejects({ status: "migrated" }, /platform_secret_registry_status_ck/, "status");
    await rejects({ storage: "tenant_vault" }, /platform_secret_registry_storage_ck/, "storage");
  });

  it("special => ingen kalenderrotasjon; max_age => A-D; override kun med max_age og aldri over planens verdi", async () => {
    await rejects({ risk_class: "special", rotation_policy: "max_age" }, /platform_secret_registry_special_no_calendar_ck/, "special-cal");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-special-ok", vault_key: "F_SPECIAL_OK", risk_class: "special", rotation_policy: "runbook_only" }));
    await rejects({ rotation_policy: "event_driven", max_age_days_override: 10 }, /platform_secret_registry_override_ck/, "override-policy");
    await rejects({ risk_class: "D", max_age_days_override: 31 }, /platform_secret_registry_override_ck/, "override-d");
    await rejects({ risk_class: "A", max_age_days_override: 366 }, /platform_secret_registry_override_ck/, "override-a");
    await rejects({ max_age_days_override: 0 }, /platform_secret_registry_override_ck/, "override-zero");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-override-ok", vault_key: "F_OVERRIDE_OK", risk_class: "A", max_age_days_override: 120 }));
  });

  it("status-konsistens: active krever last_rotated_at, rotation_due krever aarsak (og omvendt), retired krever retired_at (og omvendt)", async () => {
    await rejects({ status: "active" }, /platform_secret_registry_active_baseline_ck/, "active-no-rotated");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-active-ok", vault_key: "F_ACTIVE_OK", status: "active", last_rotated_at: new Date() }));
    await rejects({ status: "rotation_due" }, /platform_secret_registry_due_reason_ck/, "due-no-reason");
    await rejects({ status: "not_migrated", rotation_due_reason: "max_age" }, /platform_secret_registry_due_reason_ck/, "reason-no-due");
    await rejects({ status: "rotation_due", rotation_due_reason: "something" }, /check constraint/, "bad-reason");
    await rejects({ status: "retired" }, /platform_secret_registry_retired_ck/, "retired-no-ts");
    await rejects({ status: "not_migrated", retired_at: new Date() }, /platform_secret_registry_retired_ck/, "ts-no-retired");
    await rejects({ legacy_ref: null, legacy_removed_at: new Date() }, /platform_secret_registry_legacy_removed_ck/, "legacy-removed-no-ref");
  });

  it("lagring: platform_vault krever sti+noekkel; host_env/offline_escrow forbyr dem; unik (miljoe, sti, noekkel)", async () => {
    await rejects({ storage: "platform_vault", vault_path: null, vault_key: null }, /platform_secret_registry_storage_refs_ck/, "vault-no-refs");
    await rejects({ storage: "host_env", vault_path: "/dns", vault_key: "F_HOST_ENV" }, /platform_secret_registry_storage_refs_ck/, "host-with-refs");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-host-ok", storage: "host_env", vault_path: null, vault_key: null }));
    await rejects({ vault_path: "/dns", vault_key: "D_TOKEN" }, /platform_secret_registry_vault_ref_uq|duplicate key/, "dup-vault-ref");
  });

  it("B-L3: den unike vault-referansen er PARTIELL (WHERE status <> 'retired'): en avviklet oppfoering frigjoer (miljoe, sti, noekkel) for en NY id, en LEVENDE duplikat nektes fortsatt, og den avviklede id-en forblir opptatt", async () => {
    const ref = { vault_path: "/retireidx", vault_key: "F_RETIRE_IDX" };
    const duplicate = /platform_secret_registry_vault_ref_uq|duplicate key/;
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-retire-idx-a", ...ref }));
    await expect(insertRow(platformPool, row({ platform_secret_id: "prod.f-retire-idx-b", ...ref }))).rejects.toThrow(duplicate);
    await updateRow(platformPool, "prod.f-retire-idx-a", "status = 'retired', retired_at = now()", 2, true, "retired");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-retire-idx-b", ...ref }));
    await expect(insertRow(platformPool, row({ platform_secret_id: "prod.f-retire-idx-c", ...ref }))).rejects.toThrow(duplicate);
    await expect(insertRow(platformPool, row({ platform_secret_id: "prod.f-retire-idx-a", vault_path: "/retireidx2", vault_key: "F_RETIRE_IDX2" }))).rejects.toThrow(/platform_secret_registry_pkey|duplicate key/);
  });

  it("vault-referanser: ingen ../, ingen dobbel skraastrek, kun STORE_SNAKE-noekler; legacy_ref er et navn, ikke en verdi", async () => {
    for (const [i, path] of ["/a/../b", "//a", "/a//b", "a/b", "/a/", "/.hidden", "/with space", "/dns?x=1"].entries()) await rejects({ vault_path: path, vault_key: `F_PATH_${i}` }, /platform_secret_registry_vault_path_ck/, `path-${i}`);
    for (const [i, key] of ["lower_case", "A", "WITH SPACE", "A=B", "TOKEN-", "1TOKEN"].entries()) await rejects({ vault_key: key, vault_path: `/k${i}` }, /platform_secret_registry_vault_key_ck/, `key-${i}`);
    // Noeklene er NAVN: 17 eller flere A-Z0-9 paa rad ligner en verdi (grensen er 16 tillatt / 17 avvist); understrek bryter raden.
    for (const [i, key] of ["ABCDEFGHIJKLMNOPQ", "X_ABCDEFGHIJKLMNOPQRSTUVWXYZ", `K${"9".repeat(40)}`].entries()) await rejects({ vault_key: key, vault_path: `/long${i}` }, /platform_secret_registry_vault_key_ck/, `key-long-${i}`);
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-key-16", vault_key: "ABCDEFGHIJKLMNOP", vault_path: "/key16" }));
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-key-seg", vault_key: "ABCDEFGHIJKLMNOP_QRSTUVWXYZ", vault_path: "/keyseg" }));
    for (const [i, ref] of ["lower", "NAME=VALUE", "A B", "x".repeat(10)].entries()) await rejects({ legacy_ref: ref, vault_key: `F_LEGACY_${i}` }, /platform_secret_registry_legacy_ref_ck/, `legacy-${i}`);
  });

  it("allowed_services er et LUKKET vokabular (A-F2): ikke tom, ingen NULL, maks 6, alle tolv tenant-runtime-navn og ethvert ukjent navn (ogsaa en hex-40, et 41-tegns navn og en ||-injeksjon) avvises; alle seks vokabular-navn er lov", async () => {
    await rejects({ allowed_services: [] }, /platform_secret_registry_services_ck/, "svc-empty");
    const hostile = [["platform-plane", "api"], ["xx|api"], ["API"], ["a b"], ["a,b"], ["-x"], ["svc-hemmelig"], ["a".repeat(40)], ["x".repeat(41)], ["abcdef0123456789abcdef0123456789abcdef01"], ["platform-plane", "svc-extra"]];
    for (const [i, svc] of [...TENANT_RUNTIME_SERVICES.map((s) => [s]), ...hostile].entries()) {
      await rejects({ allowed_services: svc, vault_key: `F_SVC_${i}` }, /platform_secret_registry_services_ck/, `svc-${i}`);
    }
    await rejects({ allowed_services: ["platform-plane", null as unknown as string] }, /platform_secret_registry_services_ck/, "svc-null");
    await rejects({ allowed_services: Array.from({ length: 7 }, () => "migrate") }, /platform_secret_registry_services_ck/, "svc-seven");
    await rejects({ allowed_services: Array.from({ length: 13 }, (_, i) => `svc-${i}`) }, /platform_secret_registry_services_ck/, "svc-many");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-svc-ok", vault_key: "F_SVC_OK", allowed_services: ["platform-plane", "migrate", "deploy-pipeline"] }));
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-svc-all", vault_key: "F_SVC_ALL", allowed_services: [...PLATFORM_SERVICES] }));
  });

  it("last_used_by_service er ogsaa det lukkede vokabularet (siste bruker er alltid en tillatt tjeneste)", async () => {
    for (const [i, svc] of ["api", "svc-hemmelig", "x".repeat(41), "PLATFORM-PLANE"].entries()) {
      await rejects({ last_used_at: new Date(), last_used_by_service: svc, vault_key: `F_LUB_${i}` }, /platform_secret_registry_last_used_by_ck/, `lub-${i}`);
    }
    for (const [i, svc] of PLATFORM_SERVICES.entries()) {
      await insertRow(platformPool, row({ platform_secret_id: `prod.f-lub-ok-${i}`, vault_key: `F_LUB_OK_${i}`, vault_path: `/lub${i}`, last_used_at: new Date(), last_used_by_service: svc }));
    }
  });

  it("run-tak (A-F2): ingen identifikator kan baere en sammenhengende rad paa 25+ tegn (vault_path, created_by/updated_by); 24 er lov; en UUID med bindestreker er lov", async () => {
    for (const [i, path] of [`/${"a".repeat(25)}`, `/dns/${"B9".repeat(13)}`, `/${"a".repeat(24)}/${"0123456789".repeat(3)}`].entries()) {
      await rejects({ vault_path: path, vault_key: `F_RUN_P${i}` }, /platform_secret_registry_vault_path_ck/, `run-path-${i}`);
    }
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-run-24", vault_key: "F_RUN_24", vault_path: `/${"a".repeat(24)}` }));
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-run-hyph", vault_key: "F_RUN_HYPH", vault_path: `/${"a-".repeat(30)}z` }));
    await rejects({ created_by: `person:${"a".repeat(25)}`, vault_key: "F_RUN_CB" }, /platform_secret_registry_created_by_ck/, "run-created-by");
    await rejects({ updated_by: `person:${"7".repeat(32)}`, vault_key: "F_RUN_UB" }, /platform_secret_registry_updated_by_ck/, "run-updated-by");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-run-uuid", vault_key: "F_RUN_UUID", vault_path: "/uuid", created_by: "person:123e4567-e89b-12d3-a456-426614174000", updated_by: "person:123e4567-e89b-12d3-a456-426614174000" }));
  });

  it("DB-takene som mutanter overlevde (A-L6): vault_path segment 64 og total 200, navn maks 64, purpose-ordtak, legacy_ref-rad, override-tak per klasse, siste-bruk-par", async () => {
    // segment paa 65 tegn med korte rader (bindestrek): segmenttaket 64 slaar inn (radtaket alene ville ikke gjort det)
    await rejects({ vault_path: `/${"a-".repeat(32)}b`, vault_key: "F_CAP_SEG" }, /platform_secret_registry_vault_path_ck/, "cap-seg");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-seg-ok", vault_key: "F_CAP_SEG_OK", vault_path: `/${"a-".repeat(31)}ab` }));
    // totallengde: 4 segmenter paa 50 + skraastreker = 203 > 200
    await rejects({ vault_path: `/${"a-".repeat(25)}/${"b-".repeat(25)}/${"c-".repeat(25)}/${"d-".repeat(25)}`, vault_key: "F_CAP_TOT" }, /platform_secret_registry_vault_path_ck/, "cap-total");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-tot-ok", vault_key: "F_CAP_TOT_OK", vault_path: `/${"a-".repeat(24)}a/${"b-".repeat(24)}b/${"c-".repeat(24)}c/d` }));
    // navn: maks 64 tegn totalt (3-segmenter paa 16) - 65 avvises
    const segs = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i).repeat(16)).join("_");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-key-ok", vault_key: segs(4).slice(0, 64).replace(/_$/, "X"), vault_path: "/capkey" }));
    await rejects({ vault_key: `${segs(4)}_E`, vault_path: "/capkey2" }, /platform_secret_registry_vault_key_ck/, "cap-key-over");
    await rejects({ legacy_ref: `A${"B".repeat(16)}_X`, vault_key: "F_CAP_LEG" }, /platform_secret_registry_legacy_ref_ck/, "cap-legacy-run");
    await rejects({ legacy_ref: segs(4) + "_E", vault_key: "F_CAP_LEG2" }, /platform_secret_registry_legacy_ref_ck/, "cap-legacy-65");
    await rejects({ purpose: `Beskrivelse ${"x".repeat(25)} slutt`, vault_key: "F_CAP_PURP" }, /platform_secret_registry_purpose_ck/, "cap-purpose-word");
    for (const [i, [cls, over]] of ([["A", 366], ["B", 181], ["C", 91], ["D", 31]] as const).entries()) {
      await rejects({ risk_class: cls, max_age_days_override: over, vault_key: `F_CAP_OV${i}` }, /platform_secret_registry_override_ck/, `cap-override-${cls.toLowerCase()}`);
    }
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-ov-c", vault_key: "F_CAP_OV_C", vault_path: "/capov", risk_class: "C", max_age_days_override: 90 }));
    await rejects({ last_used_at: new Date(), last_used_by_service: null, vault_key: "F_CAP_LU1" }, /platform_secret_registry_last_used_pair_ck/, "cap-pair-1");
    await rejects({ last_used_at: null, last_used_by_service: "migrate", vault_key: "F_CAP_LU2" }, /platform_secret_registry_last_used_pair_ck/, "cap-pair-2");
  });

  it("lengdegrensene for de frie etikettene er NOYAKTIG 80 (display_name) og 160 (purpose) tegn; korte ord (ingen ordtak-treff) slik at det er lengden som avgjoer", async () => {
    // "ab ab ab ...": korte ord, starter og slutter med en bokstav, NOYAKTIG n tegn.
    const words = (n: number): string => "ab ".repeat(Math.ceil(n / 3)).slice(0, n).replace(/ $/, "b");
    expect(words(80)).toHaveLength(80);
    expect(words(160)).toHaveLength(160);
    await rejects({ display_name: words(81), vault_key: "F_CAP_NAME81" }, /platform_secret_registry_display_name_ck/, "cap-name-81");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-name-80", vault_key: "F_CAP_NAME_80", vault_path: "/capname80", display_name: words(80) }));
    await rejects({ purpose: words(161), vault_key: "F_CAP_PURP161" }, /platform_secret_registry_purpose_ck/, "cap-purp-161");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-purp-160", vault_key: "F_CAP_PURP_160", vault_path: "/cappurp160", purpose: words(160) }));
  });

  it("etiketter og aktoer: verdi-lignende innhold avvises av monsteret (=, :, @, URL, lange ord) og aktoer maa vaere kind:id", async () => {
    for (const [i, label] of ["token=abc", "pw: hunter", "a@b.c", "https://x/y", "line\nbreak", "<b>x</b>", " leading", "trailing ", "x".repeat(81)].entries()) {
      await rejects({ display_name: label, vault_key: `F_NAME_${i}` }, /platform_secret_registry_display_name_ck/, `name-${i}`);
    }
    for (const [i, label] of ["key=value", "se: dokument", "a@b.c", "x".repeat(161)].entries()) await rejects({ purpose: label, vault_key: `F_PURP_${i}` }, /platform_secret_registry_purpose_ck/, `purpose-${i}`);
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-nordic-ok", vault_key: "F_NORDIC_OK", display_name: "Sikkerhetskopi nokkel", purpose: "Brukes av vedlikeholdsjobb (kvartalsvis)" }));
    await rejects({ created_by: "owner" }, /platform_secret_registry_created_by_ck/, "actor-1");
    await rejects({ updated_by: "person:" }, /platform_secret_registry_updated_by_ck/, "actor-2");
    await rejects({ last_used_by_service: "API" }, /platform_secret_registry_last_used_by_ck/, "last-used-by");
  });

  it("run-tak i DB (A-F2): audit-kolonnene (actor_id, source, service, task_id, session_id, reason_code), policy.updated_by og display_name-ordtaket avviser 25+ sammenhengende tegn; 24 og en UUID med bindestreker er lov", async () => {
    // Hver sondering kjoerer i en transaksjon som ALLTID rulles tilbake (en godtatt rad etterlater ingenting i den append-only revisjonen).
    const probe = async (sql: string, params: unknown[]): Promise<void> => {
      const client = await platformPool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sql, params);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    };
    const insertAudit = (over: Record<string, unknown>): Promise<void> => {
      const v: Record<string, unknown> = { event_type: "rotation_policy_changed", actor_kind: "system", actor_id: "test", source: "test", ...over };
      const keys = Object.keys(v);
      return probe(`INSERT INTO platform_secret_audit (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => v[k]));
    };
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const columns: Array<[string, RegExp]> = [
      ["actor_id", /platform_secret_audit_actor_id_ck/], ["source", /platform_secret_audit_source_ck/], ["service", /platform_secret_audit_service_ck/], ["task_id", /platform_secret_audit_task_id_ck/],
      ["session_id", /platform_secret_audit_session_id_ck/], ["reason_code", /platform_secret_audit_reason_code_ck/]
    ];
    for (const [column, constraint] of columns) {
      await expect(insertAudit({ [column]: "a".repeat(25) }), `${column}: 25`).rejects.toThrow(constraint);
      await expect(insertAudit({ [column]: "k".repeat(40) }), `${column}: 40`).rejects.toThrow(constraint);
      await expect(insertAudit({ [column]: "a".repeat(24) }), `${column}: 24`).resolves.toBeUndefined();
    }
    await expect(insertAudit({ actor_id: uuid })).resolves.toBeUndefined();
    await expect(insertAudit({ task_id: `seed:${uuid}`, session_id: uuid })).resolves.toBeUndefined();
    // Policyens updated_by (kolonne-UPDATE) har samme tak; en UUID og en kort id er lov. max_age_days er uendret, saa ingen policy-revisjon kreves.
    const setBy = (value: string): Promise<void> => probe("UPDATE platform_rotation_policy SET updated_by = $1 WHERE risk_class = 'A'", [value]);
    await expect(setBy(`person:${"a".repeat(25)}`)).rejects.toThrow(/platform_rotation_policy_updated_by_ck/);
    await expect(setBy(`person:${"7".repeat(40)}`)).rejects.toThrow(/platform_rotation_policy_updated_by_ck/);
    await expect(setBy(`person:${"a".repeat(24)}`)).resolves.toBeUndefined();
    await expect(setBy(`person:${uuid}`)).resolves.toBeUndefined();
    // display_name: ordtaket (24 tegn per ord) gjelder ogsaa her, ikke bare for purpose.
    await rejects({ display_name: `Key ${"x".repeat(25)} end`, vault_key: "F_CAP_NAMEW" }, /platform_secret_registry_display_name_ck/, "cap-name-word");
    await insertRow(platformPool, row({ platform_secret_id: "prod.f-cap-name-ok", vault_key: "F_CAP_NAME_OK", vault_path: "/capname", display_name: `Key ${"x".repeat(24)} end` }));
  });

  it("revisjon: lukket vokabular for hendelse/status/aarsak/felt, aktoer-kind, og FK mot registeret", async () => {
    const ins = (over: Record<string, unknown>) => {
      const v = { event_type: "registered", platform_secret_id: "prod.d-token", actor_kind: "system", actor_id: "test", source: "test", ...over };
      const keys = Object.keys(v);
      return platformPool.query(`INSERT INTO platform_secret_audit (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => v[k as keyof typeof v]));
    };
    await expect(ins({ event_type: "deleted" })).rejects.toThrow(/platform_secret_audit_event_type_ck/);
    await expect(ins({ actor_kind: "robot" })).rejects.toThrow(/platform_secret_audit_actor_kind_ck/);
    await expect(ins({ from_status: "gone" })).rejects.toThrow(/platform_secret_audit_from_status_ck/);
    await expect(ins({ reason_code: "Free text reason" })).rejects.toThrow(/platform_secret_audit_reason_code_ck/);
    await expect(ins({ changed_fields: ["display_name", "secret_value"] })).rejects.toThrow(/platform_secret_audit_changed_fields_ck/);
    await expect(ins({ actor_id: "a b" })).rejects.toThrow(/platform_secret_audit_actor_id_ck/);
    await expect(ins({ source: "Free Text" })).rejects.toThrow(/platform_secret_audit_source_ck/);
    await expect(ins({ platform_secret_id: "prod.does-not-exist" })).rejects.toThrow(/foreign key/);
    await expect(ins({ changed_fields: ["display_name", "purpose"], task_id: "task-1", session_id: "session-1", reason_code: "manual" })).resolves.toBeDefined();
  });
});

describe("G: revisjon er paakrevd ved konstruksjon (utsatt constraint-trigger, 173)", () => {
  it("INSERT uten revisjonsrad committer ikke (ogsaa ikke for en administrator)", async () => {
    await expect(insertRow(platformPool, row({ platform_secret_id: "prod.g-unaudited", vault_key: "G_UNAUDITED" }), false)).rejects.toThrow(/platform_secret_registry_unaudited/);
    await expect(insertRow(admin, row({ platform_secret_id: "prod.g-unaudited-admin", vault_key: "G_UNAUDITED_ADMIN" }), false)).rejects.toThrow(/platform_secret_registry_unaudited/);
    const gone = await admin.query("SELECT 1 FROM platform_secret_registry WHERE platform_secret_id IN ('prod.g-unaudited', 'prod.g-unaudited-admin')");
    expect(gone.rowCount).toBe(0);
  });

  it("revisjon for FEIL versjon (eller annen oppfoering) holder ikke: raden committer ikke", async () => {
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      const v = row({ platform_secret_id: "prod.g-wrong-version", vault_key: "G_WRONG_VERSION" });
      const keys = Object.keys(v);
      await client.query(`INSERT INTO platform_secret_registry (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => v[k]));
      await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('registered', 'prod.d-token', 1, 'system', 'test', 'test')");
      await expect(client.query("COMMIT")).rejects.toThrow(/platform_secret_registry_unaudited/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("UPDATE uten ny revisjonsrad, uten versjonsoekning eller med hopp i versjonen committer ikke; med riktig versjon + revisjon gaar det", async () => {
    await expect(updateRow(platformPool, "prod.d-token", "purpose = 'Uten revisjon'", 3, false)).rejects.toThrow(/platform_secret_registry_unaudited/);
    await expect(updateRow(platformPool, "prod.d-token", "purpose = 'Hopper over versjon'", 5)).rejects.toThrow(/versjonen maa oeke med 1/);
    await expect(updateRow(platformPool, "prod.d-token", "purpose = 'Samme versjon'", 2)).rejects.toThrow(/versjonen maa oeke med 1/);
    await updateRow(platformPool, "prod.d-token", "purpose = 'Med revisjon'", 3);
    const r = await admin.query("SELECT purpose, version FROM platform_secret_registry WHERE platform_secret_id = 'prod.d-token'");
    expect(r.rows[0]).toEqual({ purpose: "Med revisjon", version: 3 });
  });

  it("flere endringer av samme rad i en transaksjon trenger en revisjonsrad per versjon", async () => {
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE platform_secret_registry SET purpose = 'En', updated_by = 'system:test', version = 4, updated_at = now() WHERE platform_secret_id = 'prod.d-token'");
      await client.query("UPDATE platform_secret_registry SET purpose = 'To', updated_by = 'system:test', version = 5, updated_at = now() WHERE platform_secret_id = 'prod.d-token'");
      await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('updated', 'prod.d-token', 5, 'system', 'test', 'test')");
      await expect(client.query("COMMIT")).rejects.toThrow(/platform_secret_registry_unaudited/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});

describe("G2: revisjonskravet kan ikke omgaas (A-F1) og er transaksjons- og typebundet (A-L3)", () => {
  /** Setter inn en gyldig registerrad og returnerer klienten midt i en transaksjon (uten revisjon). */
  async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T | undefined> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      return await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }
  const insertSql = (v: Record<string, unknown>): [string, unknown[]] => {
    const keys = Object.keys(v);
    return [`INSERT INTO public.platform_secret_registry (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => v[k])];
  };

  it("temp-tabell-skygging: en TEMP-tabell med samme navn og en falsk rad lurer IKKE kontrollen (INSERT og UPDATE; kald og varm plan; eksplisitt search_path = pg_temp, public)", async () => {
    for (const variant of ["cold", "warm", "explicit_search_path"] as const) {
      const id = `prod.g2-shadow-${variant.replace(/_/g, "-")}`;
      const key = `G2_SHADOW_${variant.toUpperCase()}`;
      // INSERT
      await inTx(platformPool, async (c) => {
        if (variant === "explicit_search_path") await c.query("SET LOCAL search_path = pg_temp, public");
        await c.query("CREATE TEMP TABLE platform_secret_audit (platform_secret_id text, registry_version int, event_type text)");
        await c.query("INSERT INTO pg_temp.platform_secret_audit VALUES ($1, 1, 'registered')", [id]);
        const [sql, params] = insertSql(row({ platform_secret_id: id, vault_key: key }));
        await c.query(sql, params);
        await expect(c.query("COMMIT"), `INSERT ${variant}`).rejects.toThrow(/platform_secret_registry_unaudited/);
      });
      expect((await admin.query("SELECT 1 FROM public.platform_secret_registry WHERE platform_secret_id = $1", [id])).rowCount, `ingen rad ${variant}`).toBe(0);
    }
    // UPDATE av en ekte, revidert rad
    await insertRow(platformPool, row({ platform_secret_id: "prod.g2-shadow-upd", vault_key: "G2_SHADOW_UPD" }));
    await inTx(platformPool, async (c) => {
      await c.query("CREATE TEMP TABLE platform_secret_audit (platform_secret_id text, registry_version int, event_type text)");
      await c.query("INSERT INTO pg_temp.platform_secret_audit VALUES ('prod.g2-shadow-upd', 2, 'updated')");
      await c.query("UPDATE public.platform_secret_registry SET purpose = 'Skygge', updated_by = 'system:test', version = 2, updated_at = now() WHERE platform_secret_id = 'prod.g2-shadow-upd'");
      await expect(c.query("COMMIT")).rejects.toThrow(/platform_secret_registry_unaudited/);
    });
    const real = await admin.query("SELECT version, purpose FROM public.platform_secret_registry WHERE platform_secret_id = 'prod.g2-shadow-upd'");
    expect(real.rows).toEqual([{ version: 1, purpose: "Syntetisk testoppforing" }]);
    // en TEMP-tabell for POLICY-kontrollen omgaas heller ikke
    await inTx(platformPool, async (c) => {
      await c.query("CREATE TEMP TABLE platform_secret_audit (event_type text, reason_code text)");
      await c.query("INSERT INTO pg_temp.platform_secret_audit VALUES ('rotation_policy_changed', 'class_a')");
      await c.query("UPDATE public.platform_rotation_policy SET max_age_days = 200, updated_by = 'system:test' WHERE risk_class = 'A'");
      await expect(c.query("COMMIT")).rejects.toThrow(/platform_rotation_policy_unaudited/);
    });
    expect((await admin.query("SELECT max_age_days FROM public.platform_rotation_policy WHERE risk_class = 'A'")).rows).toEqual([{ max_age_days: 365 }]);
  });

  it("funksjonene har fast search_path med pg_temp sist og leser revisjonstabellen kvalifisert (katalogkontroll)", async () => {
    const r = await admin.query(
      `SELECT p.proname, p.proconfig, p.prosrc FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('platform_secret_registry_require_audit', 'platform_rotation_policy_require_audit') ORDER BY 1`
    );
    expect(r.rows).toHaveLength(2);
    for (const f of r.rows as Array<{ proname: string; proconfig: string[] | null; prosrc: string }>) {
      expect(f.proconfig, f.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      expect(f.prosrc, f.proname).toContain("public.platform_secret_audit");
      expect(f.prosrc.replace(/public\.platform_secret_audit/g, ""), `${f.proname}: ingen ukvalifisert tabellreferanse`).not.toMatch(/\bplatform_secret_audit\b/);
    }
  });

  it("revisjonsraden maa vaere satt inn i SAMME transaksjon: en forhaandsinnsatt rad for en fremtidig versjon (tidligere, committet transaksjon) gir ikke en revisjonsfri endring", async () => {
    await insertRow(platformPool, row({ platform_secret_id: "prod.g2-future", vault_key: "G2_FUTURE" }));
    await platformPool.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('updated', 'prod.g2-future', 2, 'system', 'test', 'test')");
    await expect(updateRow(platformPool, "prod.g2-future", "purpose = 'Uten egen revisjon'", 2, false)).rejects.toThrow(/platform_secret_registry_unaudited/);
    // med en revisjonsrad i samme transaksjon gaar det (to rader for versjon 2 er lov)
    await updateRow(platformPool, "prod.g2-future", "purpose = 'Med egen revisjon'", 2);
    expect((await admin.query("SELECT version FROM platform_secret_registry WHERE platform_secret_id = 'prod.g2-future'")).rows).toEqual([{ version: 2 }]);
  });

  it("revisjonsraden maa ha en PASSENDE hendelsestype: registered for INSERT; for UPDATE aldri registered/use_denied/rotation_event_noted/rotation_policy_changed", async () => {
    await expect(insertRow(platformPool, row({ platform_secret_id: "prod.g2-type-ins", vault_key: "G2_TYPE_INS" }), false)).rejects.toThrow(/platform_secret_registry_unaudited/);
    const withEvent = async (event: string, id: string, version: number): Promise<void> => {
      const client = await platformPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE platform_secret_registry SET purpose = $3, updated_by = 'system:test', version = $2, updated_at = now() WHERE platform_secret_id = $1", [id, version, `Hendelse ${event}`.replace(/_/g, " ")]);
        await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ($1, $2, $3, 'system', 'test', 'test')", [event, id, version]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    };
    await insertRow(platformPool, row({ platform_secret_id: "prod.g2-type-upd", vault_key: "G2_TYPE_UPD" }));
    for (const bad of ["registered", "use_denied", "rotation_event_noted", "rotation_policy_changed"]) {
      await expect(withEvent(bad, "prod.g2-type-upd", 2), bad).rejects.toThrow(/platform_secret_registry_unaudited/);
    }
    // `updated` er lov for en status-uendret endring; de andre endrende hendelsestypene er bundet til sin overgang (A-N5) og avvises for en ventende rad uten statusendring; matrisen i G3 tester HVER lovlige overgang.
    await withEvent("updated", "prod.g2-type-upd", 2);
    for (const [i, bound] of ["rotation_required", "rotated", "migrated", "legacy_removed", "retired", "used"].entries()) {
      await expect(withEvent(bound, "prod.g2-type-upd", 3 + i), bound).rejects.toThrow(/platform_secret_registry_unaudited/);
    }
    // INSERT med en annen hendelsestype enn registered
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      const [sql, params] = insertSql(row({ platform_secret_id: "prod.g2-type-ins2", vault_key: "G2_TYPE_INS2" }));
      await client.query(sql, params);
      await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('updated', 'prod.g2-type-ins2', 1, 'system', 'test', 'test')");
      await expect(client.query("COMMIT")).rejects.toThrow(/platform_secret_registry_unaudited/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("DOKUMENTERT begrensning: en revisjonsrad satt inn bak et SAVEPOINT har en annen xid og avvises (tjenestelaget bruker aldri SAVEPOINT)", async () => {
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      const [sql, params] = insertSql(row({ platform_secret_id: "prod.g2-savepoint", vault_key: "G2_SAVEPOINT" }));
      await client.query(sql, params);
      await client.query("SAVEPOINT s1");
      await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('registered', 'prod.g2-savepoint', 1, 'system', 'test', 'test')");
      await client.query("RELEASE SAVEPOINT s1");
      await expect(client.query("COMMIT")).rejects.toThrow(/platform_secret_registry_unaudited/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("policy: endring krever en rotation_policy_changed-rad for RIKTIG klasse i samme transaksjon; uendret verdi krever ingen; en tidligere committet rad hjelper ikke", async () => {
    await expect(updatePolicy(platformPool, "B", 120, false)).rejects.toThrow(/platform_rotation_policy_unaudited/);
    // revisjon for en annen klasse holder ikke
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE platform_rotation_policy SET max_age_days = 120, updated_by = 'system:test' WHERE risk_class = 'B'");
      await client.query("INSERT INTO platform_secret_audit (event_type, reason_code, changed_fields, actor_kind, actor_id, source) VALUES ('rotation_policy_changed', 'class_c', ARRAY['max_age_days'], 'system', 'test', 'test')");
      await expect(client.query("COMMIT")).rejects.toThrow(/platform_rotation_policy_unaudited/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    // en forhaandsinnsatt (tidligere committet) rad for klassen gjenbrukes ikke
    await platformPool.query("INSERT INTO platform_secret_audit (event_type, reason_code, changed_fields, actor_kind, actor_id, source) VALUES ('rotation_policy_changed', 'class_d', ARRAY['max_age_days'], 'system', 'test', 'test')");
    await expect(updatePolicy(platformPool, "D", 20, false)).rejects.toThrow(/platform_rotation_policy_unaudited/);
    await updatePolicy(platformPool, "D", 20);
    await updatePolicy(platformPool, "D", 30);
    // uendret verdi: ingen revisjon kreves (WHEN-betingelsen)
    await platformPool.query("UPDATE platform_rotation_policy SET max_age_days = max_age_days, updated_by = 'system:test' WHERE risk_class = 'C'");
    expect((await admin.query("SELECT risk_class, max_age_days FROM platform_rotation_policy ORDER BY 1")).rows).toEqual([
      { risk_class: "A", max_age_days: 365 }, { risk_class: "B", max_age_days: 180 }, { risk_class: "C", max_age_days: 90 }, { risk_class: "D", max_age_days: 30 }
    ]);
  });
});

describe("G3: hendelsestypen er BUNDET TIL statusovergangen (A-N5) og policy-triggeren er typebundet (M14)", () => {
  const STATUSES = ["not_migrated", "active", "rotation_due", "retired"] as const;
  const EVENTS = ["updated", "rotation_required", "rotated", "migrated", "legacy_removed", "retired", "used"] as const;
  /** Matrisen skrevet UAVHENGIG av SQL-en: (fra, til) -> hendelsestyper som dekker overgangen. Alt annet (inkludert ALT fra retired) skal avvises. */
  const ALLOWED: Array<[string, string, readonly string[]]> = [
    ["not_migrated", "not_migrated", ["updated"]], ["not_migrated", "active", ["migrated"]], ["not_migrated", "retired", ["retired"]],
    ["active", "active", ["updated", "used", "legacy_removed", "rotated"]], ["active", "rotation_due", ["rotation_required"]], ["active", "retired", ["retired"]],
    ["rotation_due", "rotation_due", ["updated", "used", "legacy_removed", "rotation_required"]], ["rotation_due", "active", ["rotated"]], ["rotation_due", "retired", ["retired"]]
  ];
  const ID: Record<string, string> = { not_migrated: "prod.g3-nm", active: "prod.g3-ac", rotation_due: "prod.g3-rd", retired: "prod.g3-rt" };
  const VALUES: Record<string, string> = {
    not_migrated: "status = 'not_migrated', rotation_due_reason = NULL, retired_at = NULL",
    active: "status = 'active', rotation_due_reason = NULL, retired_at = NULL, last_rotated_at = coalesce(last_rotated_at, now())",
    rotation_due: "status = 'rotation_due', rotation_due_reason = 'max_age', retired_at = NULL",
    retired: "status = 'retired', rotation_due_reason = NULL, retired_at = now()"
  };

  /** Proever en overgang i en transaksjon som ALLTID rulles tilbake; SET CONSTRAINTS ALL IMMEDIATE fyrer den utsatte revisjonstriggeren naa (ingenting committes, saa matrisen er ikke-destruktiv). */
  const attempt = async (from: string, to: string, event: string): Promise<"accepted" | "rejected"> => {
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`UPDATE platform_secret_registry SET ${VALUES[to]}, updated_by = 'system:test', version = version + 1, updated_at = now() WHERE platform_secret_id = $1`, [ID[from]]);
      const version = (await client.query("SELECT version FROM platform_secret_registry WHERE platform_secret_id = $1", [ID[from]])).rows[0].version as number;
      await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ($1, $2, $3, 'system', 'test', 'test')", [event, ID[from], version]);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      return "accepted";
    } catch (err) {
      if (/platform_secret_registry_unaudited/.test((err as Error).message)) return "rejected";
      throw err;
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  };

  it("matrisen: HVER (fra-status, til-status, hendelsestype) er enten dekket eller avvist; en avviklet rad kan ikke endres av noen hendelsestype (heller ikke tilbake til levende)", async () => {
    await insertRow(platformPool, row({ platform_secret_id: ID["not_migrated"], vault_key: "G3_NM", status: "not_migrated" }));
    await insertRow(platformPool, row({ platform_secret_id: ID["active"], vault_key: "G3_AC", status: "active", last_rotated_at: new Date("2026-11-30T00:00:00Z") }));
    await insertRow(platformPool, row({ platform_secret_id: ID["rotation_due"], vault_key: "G3_RD", status: "rotation_due", rotation_due_reason: "max_age" }));
    await insertRow(platformPool, row({ platform_secret_id: ID["retired"], vault_key: "G3_RT", status: "retired", retired_at: new Date("2026-11-30T00:00:00Z") }));
    const seen: string[] = [];
    let accepted = 0;
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        const allowed = ALLOWED.find(([f, t]) => f === from && t === to)?.[2] ?? [];
        for (const event of EVENTS) {
          const expected = allowed.includes(event) ? "accepted" : "rejected";
          const got = await attempt(from, to, event);
          if (got !== expected) seen.push(`${from}>${to} ${event}: forventet ${expected}, fikk ${got}`);
          if (got === "accepted") accepted += 1;
        }
      }
    }
    expect(seen).toEqual([]);
    // 112 kombinasjoner, noeyaktig de listede er lovlige (en tom matrise eller en alt-tillatt trigger gir et annet tall)
    expect(accepted).toBe(ALLOWED.reduce((sum, [, , events]) => sum + events.length, 0));
    expect(accepted).toBe(15);
  }, 120_000);

  it("A-N5: den KONKRETE svakheten: en `used`-rad dekker ikke en avvikling, en `updated`-rad ikke en statusendring, og en `rotated`-rad ikke en migrering", async () => {
    expect(await attempt("active", "retired", "used")).toBe("rejected");
    expect(await attempt("active", "retired", "updated")).toBe("rejected");
    expect(await attempt("not_migrated", "active", "rotated")).toBe("rejected");
    expect(await attempt("active", "retired", "retired")).toBe("accepted");
  });

  it("M14: policy-triggeren er TYPEBUNDET: riktig klassekode i en rad av FEIL hendelsestype holder ikke", async () => {
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE platform_rotation_policy SET max_age_days = 100, updated_by = 'system:test' WHERE risk_class = 'B'");
      await client.query("INSERT INTO platform_secret_audit (event_type, reason_code, changed_fields, actor_kind, actor_id, source) VALUES ('use_denied', 'class_b', ARRAY['max_age_days'], 'system', 'test', 'test')");
      await expect(client.query("COMMIT")).rejects.toThrow(/platform_rotation_policy_unaudited/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    expect((await admin.query("SELECT max_age_days FROM platform_rotation_policy WHERE risk_class = 'B'")).rows).toEqual([{ max_age_days: 180 }]);
  });
});

describe("H: isolasjonen gjenhevdes mot drift FOER migrasjonen (A-L4, A-L5)", () => {
  it("default privileges til jarvis_app/jarvis_definer/PUBLIC gir ingen tilgang til de tre tabellene, og en eksisterende LOGIN-/BYPASSRLS-gruppe jarvis_platform blir en ren gruppe-rolle", async () => {
    await (leasedPg as { createDatabase(name: string): Promise<void> }).createDatabase("jarvis_prep");
    const prep = connectAs("postgres", "pw", "jarvis_prep");
    try {
      // roller er klyngeglobale (de finnes allerede fra den foerste databasen): driften simuleres ved aa endre dem, og default privileges er per database
      await prep.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO jarvis_app, jarvis_definer, PUBLIC");
      await prep.query("ALTER ROLE jarvis_platform LOGIN BYPASSRLS CREATEDB CREATEROLE PASSWORD 'prep-pw-123456789'");
      expect((await prep.query("SELECT rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = 'jarvis_platform'")).rows[0]).toEqual({ rolcanlogin: true, rolbypassrls: true });
      await runMigrations(prep);
      for (const table of TABLES) {
        for (const grantee of ["jarvis_app", "jarvis_definer"]) {
          const r = await prep.query("SELECT has_table_privilege($1, $2::regclass, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS t, has_any_column_privilege($1, $2::regclass, 'SELECT,INSERT,UPDATE,REFERENCES') AS c", [grantee, `public.${table}`]);
          expect(r.rows[0], `${grantee} paa ${table}`).toEqual({ t: false, c: false });
        }
        const pub = await prep.query("SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = $1::regclass AND a.grantee = 0", [`public.${table}`]);
        expect((pub.rows[0] as { n: number }).n, `PUBLIC paa ${table}`).toBe(0);
      }
      const role = await prep.query("SELECT rolcanlogin, rolbypassrls, rolcreatedb, rolcreaterole, rolsuper, rolreplication FROM pg_roles WHERE rolname = 'jarvis_platform'");
      expect(role.rows[0]).toEqual({ rolcanlogin: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolsuper: false, rolreplication: false });
    } finally {
      await prep.end();
    }
  }, 240_000);
});
