import type pg from "pg";
import type { DbConfig } from "../db/pool.ts";
import { scramSha256Verifier } from "./runtime-role.ts";

/**
 * WP-MC5a (HF3 MC-5 del a, D-MC-33, K2): den EGNE DB-rollen for plattformen (Platform Plane), adskilt fra tenant-runtime.
 *
 * Rolle-modellen (samme moenster som `jarvis_app`/`jarvis_runtime`, Q-21):
 *   - `jarvis_platform` er en NOLOGIN gruppe-rolle opprettet av migrasjon 172 og eier ALLE rettighetene (kun plattformtabellene: register, revisjon, rotasjonspolicy; ingenting i tenant-skjemaet).
 *   - `ensurePlatformRole` lager (eller oppdaterer) et LOGIN-MEDLEM med EGET navn og EGET passord (aldri `jarvis_runtime`/admin, aldri samme passord). Kjoeres kun av `migrate`-tjenesten (admin-tilkobling)
 *     og KUN naar flagget `JARVIS_PLATFORM_VAULT` er paa: api/worker faar aldri brukernavnet eller passordet (se `infra/local/service-env.mjs`, NEVER_IN_RUNTIME).
 *   - Rollen er aldri medlem av `jarvis_app` eller `jarvis_definer`, og ingen av dem er medlem av den: en blast radius som er enten plattform ELLER tenant, aldri begge.
 * Passordet havner aldri i klartekst i DDL (SCRAM-SHA-256-verifier, som `ensureRuntimeRole`) og aldri i en feilmelding.
 */

export const PLATFORM_GROUP_ROLE = "jarvis_platform";

/** Navn en plattform-LOGIN-rolle aldri kan ha (eksisterende roller i klyngen/prosjektet). Runtime-/admin-brukeren sjekkes i tillegg mot det som faktisk er konfigurert. */
export const PLATFORM_DB_RESERVED_USERS: readonly string[] = ["jarvis_app", "jarvis_platform", "jarvis_definer", "jarvis_runtime", "postgres", "infisical_app", "langfuse_app", "public"];

const PLATFORM_USER = /^[a-z][a-z0-9_]{2,62}$/;
/** Samme gulv som `bootstrap-databases.sql` setter for hjelpedatabasenes roller (24 tegn). */
export const PLATFORM_DB_MIN_PASSWORD_LENGTH = 24;
const PRINTABLE_ASCII = /^[ -~]+$/;

export interface PlatformRoleConfig {
  user: string;
  password: string;
  /** Runtime-brukeren (`JARVIS_DB_USER`): plattformrollen MAA vaere en annen. */
  runtimeUser?: string;
  /** Admin-brukeren (`JARVIS_DB_ADMIN_USER`, standard `postgres`). */
  adminUser?: string;
  /** Runtime-/admin-passordene: plattformpassordet maa vaere et annet (separate hemmeligheter). Kun sammenlignet, aldri lagret eller vist. */
  runtimePassword?: string;
  adminPassword?: string;
}

export interface PlatformRoleResult {
  role: string;
  created: boolean;
  /** Ekstra medlemskap (alt utenom `jarvis_platform`, f.eks. `pg_read_all_data`) som ble FJERNET fra en eksisterende PLATTFORMrolle (fiks-runde 1, A-L1: plattformrollen har kun gruppe-rollens rettigheter). `jarvis_platform:admin_option` betyr at en ADMIN OPTION paa gruppe-rollen ble fjernet (fiks-runde 2, A-N4). */
  revoked: string[];
}

function quoteIdent(value: string): string {
  // Allerede validert mot PLATFORM_USER; dette er forsvar i dybden mot en fremtidig endring av monsteret.
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error("platform_role_user_invalid");
  return `"${value}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Validerer ALT foer noe sendes til databasen. Feilkodene er faste ord: aldri passordet, aldri en verdi fra miljoeet. */
export function validatePlatformRoleConfig(config: PlatformRoleConfig): void {
  const user = (config.user ?? "").trim();
  if (user === "") throw new Error("platform_role_user_required");
  if (user !== config.user || !PLATFORM_USER.test(user) || user.startsWith("pg_")) throw new Error("platform_role_user_invalid");
  if (PLATFORM_DB_RESERVED_USERS.includes(user)) throw new Error("platform_role_user_reserved");
  if (config.runtimeUser !== undefined && config.runtimeUser.trim() === user) throw new Error("platform_role_user_equals_runtime_user");
  if (config.adminUser !== undefined && config.adminUser.trim() === user) throw new Error("platform_role_user_equals_admin_user");
  const password = config.password ?? "";
  if (password.trim() === "") throw new Error("platform_role_password_required");
  if (password.length < PLATFORM_DB_MIN_PASSWORD_LENGTH) throw new Error(`platform_role_password_too_short:min_${PLATFORM_DB_MIN_PASSWORD_LENGTH}`);
  // Kun skrivbar ASCII: da er SCRAM-verifieren ALLTID veien (aldri en klartekst-literal som fallback, slik `ensureRuntimeRole` har for ikke-ASCII).
  if (!PRINTABLE_ASCII.test(password)) throw new Error("platform_role_password_invalid");
  if ((config.runtimePassword !== undefined && config.runtimePassword === password) || (config.adminPassword !== undefined && config.adminPassword === password)) {
    throw new Error("platform_role_password_reused");
  }
}

/**
 * Idempotent bootstrap KUN kjoerbart via en admin-tilkobling. Krever at gruppe-rollen `jarvis_platform` finnes (migrasjon 172; ellers feiler den lukket og INGENTING opprettes).
 * Trygt aa kjoere om igjen for en rolle som ALLEREDE er en plattformrolle: oppdaterer passord/attributter og fjerner ekstra medlemskap. En eksisterende rolle som IKKE er medlem av `jarvis_platform` (f.eks. runtime-
 * rollen eller en superuser), eller som er medlem av `jarvis_app`/`jarvis_definer`, NEKTES (fiks-runde 1, A-L2): bootstrapen skal aldri kapre eller degradere en annen rolle. Skriver ALDRI passordet til logg/utskrift.
 * Fiks-runde 2: ALT (rolle-DDL, GRANT, fjerning av ADMIN OPTION og ekstra medlemskap) er EN transaksjon (A-N3), og en ADMIN OPTION paa `jarvis_platform` fjernes per grantor (A-N4).
 */
export async function ensurePlatformRole(adminPool: pg.Pool, config: PlatformRoleConfig): Promise<PlatformRoleResult> {
  validatePlatformRoleConfig(config);
  const group = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [PLATFORM_GROUP_ROLE]);
  if (group.rowCount === 0) throw new Error("platform_group_role_missing: kjoer migrasjon 172 (jarvis_platform finnes ikke)");

  const ident = quoteIdent(config.user);
  const literal = quoteLiteral(scramSha256Verifier(config.password));
  // ALT under er EN transaksjon (fiks-runde 2, A-N3): CREATE/ALTER ROLE, GRANT og REVOKE rulles tilbake samlet ved en feil. Foer kunne en feil mellom CREATE ROLE og GRANT etterlate en LOGIN-rolle uten
  // medlemskap, som neste kjoering nekter for alltid (`platform_role_user_exists_not_platform`). Rolle-DDL er transaksjonell i Postgres. Samtidige kjoeringer serialiseres ikke: den andre feiler lukket paa CREATE ROLE.
  const client = await adminPool.connect();
  let rollbackFailed = false;
  try {
    await client.query("BEGIN");
    const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [config.user]);
    const created = exists.rowCount === 0;
    if (!created) {
      // Medlemskapsgrafen i katalogen (direkte og arvet), IKKE pg_has_role: den gir true for en superuser uansett, og en plattformrolle som har drevet til superuser skal fortsatt kunne repareres av ALTER ROLE under.
      const facts = await client.query(
        `WITH RECURSIVE g(roleid) AS (
           SELECT m.roleid FROM pg_auth_members m JOIN pg_roles mm ON mm.oid = m.member WHERE mm.rolname = $1
           UNION SELECT a.roleid FROM pg_auth_members a JOIN g ON a.member = g.roleid)
         SELECT coalesce(bool_or(r.rolname = 'jarvis_platform'), false) AS platform, coalesce(bool_or(r.rolname = 'jarvis_app'), false) AS app, coalesce(bool_or(r.rolname = 'jarvis_definer'), false) AS definer
           FROM g JOIN pg_roles r ON r.oid = g.roleid`, [config.user]
      );
      const f = facts.rows[0] as { platform: boolean; app: boolean; definer: boolean };
      if (f.app || f.definer) throw new Error("platform_role_user_in_app_role");
      if (!f.platform) throw new Error("platform_role_user_exists_not_platform");
    }
    if (created) {
      await client.query(`CREATE ROLE ${ident} LOGIN PASSWORD ${literal} NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
    } else {
      await client.query(`ALTER ROLE ${ident} WITH LOGIN PASSWORD ${literal} NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
    }
    // Idempotent: GRANT av en rolle til en rolle som allerede har den er en no-op.
    await client.query(`GRANT ${PLATFORM_GROUP_ROLE} TO ${ident}`);

    // ADMIN OPTION paa gruppe-rollen (A-N4) lar plattformrollen gi `jarvis_platform` videre til hvem som helst: fjernes, per grantor (en vanlig REVOKE fjerner kun det standard-grantoren ga). CASCADE tar med
    // medlemskap plattformrollen selv rakk aa gi videre med den. Katalognavn, siteres.
    const admins = await client.query(
      `SELECT g.rolname AS grantor FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member JOIN pg_roles g ON g.oid = m.grantor
        WHERE mm.rolname = $1 AND r.rolname = $2 AND m.admin_option ORDER BY g.rolname`,
      [config.user, PLATFORM_GROUP_ROLE]
    );
    const revoked: string[] = [];
    for (const row of admins.rows as Array<{ grantor: string }>) {
      await client.query(`REVOKE ADMIN OPTION FOR ${PLATFORM_GROUP_ROLE} FROM ${ident} GRANTED BY "${row.grantor.replace(/"/g, '""')}" CASCADE`);
      if (!revoked.includes(`${PLATFORM_GROUP_ROLE}:admin_option`)) revoked.push(`${PLATFORM_GROUP_ROLE}:admin_option`);
    }

    // Ekstra medlemskap (pg_read_all_data, pg_write_all_data, ... ) hoerer ikke hjemme paa plattformrollen: fjernes (A-L1). Navnet kommer fra katalogen og siteres.
    const stray = await client.query(
      `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member
        WHERE mm.rolname = $1 AND r.rolname <> $2 ORDER BY r.rolname`,
      [config.user, PLATFORM_GROUP_ROLE]
    );
    for (const row of stray.rows as Array<{ rolname: string }>) {
      await client.query(`REVOKE "${row.rolname.replace(/"/g, '""')}" FROM ${ident}`);
      revoked.push(row.rolname);
    }
    await client.query("COMMIT");
    return { role: config.user, created, revoked };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Forbindelsen er tapt: den kastes (release(true)) i stedet for aa gjenbrukes midt i en ukjent transaksjon; den opprinnelige feilen er den som teller.
      rollbackFailed = true;
    }
    throw err;
  } finally {
    client.release(rollbackFailed ? true : undefined);
  }
}

export interface PlatformRoleStatus {
  role: string;
  superuser: boolean;
  bypassrls: boolean;
  canLogin: boolean;
  createdb: boolean;
  createrole: boolean;
  replication: boolean;
  isPlatformMember: boolean;
  isAppMember: boolean;
  isDefinerMember: boolean;
  /** Rollen har ADMIN OPTION paa `jarvis_platform` (direkte): den kan da gi gruppe-rollen videre (A-N4). `ensurePlatformRole` fjerner den. */
  adminOption: boolean;
  /** ALLE andre effektive medlemskap enn `jarvis_platform`, `jarvis_app` og `jarvis_definer` (A-L1: f.eks. `pg_read_all_data`, `pg_write_all_data`, en tenant-rolle via arv). Katalognavn, aldri verdier. */
  extraRoles: string[];
}

/** Ren lesing - hva er DENNE tilkoblingens rolle? Endrer aldri noe. */
export async function checkPlatformRoleStatus(pool: pg.Pool): Promise<PlatformRoleStatus> {
  const { rows } = await pool.query(
    `SELECT r.rolname AS role, r.rolsuper, r.rolbypassrls, r.rolcanlogin, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
            pg_has_role(current_user, 'jarvis_platform', 'MEMBER') AS is_platform_member,
            pg_has_role(current_user, 'jarvis_app', 'MEMBER') AS is_app_member,
            pg_has_role(current_user, 'jarvis_definer', 'MEMBER') AS is_definer_member,
            EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid AND g.rolname = 'jarvis_platform' AND m.admin_option) AS admin_option
       FROM pg_roles r WHERE r.rolname = current_user`
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new Error("platform_role_status_unavailable");
  const extra = await pool.query(
    `SELECT r.rolname FROM pg_roles r WHERE r.rolname NOT IN ('jarvis_platform', 'jarvis_app', 'jarvis_definer') AND r.rolname <> current_user AND pg_has_role(current_user, r.oid, 'MEMBER') ORDER BY r.rolname`
  );
  return {
    extraRoles: (extra.rows as Array<{ rolname: string }>).map((r) => r.rolname),
    role: String(row["role"]),
    superuser: row["rolsuper"] === true,
    bypassrls: row["rolbypassrls"] === true,
    canLogin: row["rolcanlogin"] === true,
    createdb: row["rolcreatedb"] === true,
    createrole: row["rolcreaterole"] === true,
    replication: row["rolreplication"] === true,
    isPlatformMember: row["is_platform_member"] === true,
    isAppMember: row["is_app_member"] === true,
    isDefinerMember: row["is_definer_member"] === true,
    adminOption: row["admin_option"] === true
  };
}

/**
 * Fail-closed vakt for en plattformprosess (CLI/fremtidig Platform Plane): kaster hvis DENNE tilkoblingens rolle er superuser/BYPASSRLS/CREATEDB/CREATEROLE/REPLICATION, ikke kan logge inn,
 * IKKE er medlem av `jarvis_platform`, eller ogsaa er medlem av `jarvis_app`/`jarvis_definer` eller ET HVILKET SOM HELST annet effektivt medlemskap (A-L1: `pg_read_all_data` ville gitt tilgang til tenant-skjemaet;
 * en tenant-runtime kan aldri kjoere som plattform, og plattform aldri som tenant), eller har ADMIN OPTION paa `jarvis_platform` (A-N4: kunne gitt gruppe-rollen videre).
 */
export async function assertPlatformRoleSafe(pool: pg.Pool): Promise<PlatformRoleStatus> {
  const status = await checkPlatformRoleStatus(pool);
  const reasons: string[] = [];
  if (status.superuser) reasons.push("superuser");
  if (status.bypassrls) reasons.push("bypassrls");
  if (status.createdb) reasons.push("createdb");
  if (status.createrole) reasons.push("createrole");
  if (status.replication) reasons.push("replication");
  if (!status.canLogin) reasons.push("cannot_login");
  if (!status.isPlatformMember) reasons.push("not_platform_member");
  if (status.isAppMember) reasons.push("app_member");
  if (status.isDefinerMember) reasons.push("definer_member");
  if (status.adminOption) reasons.push("group_admin_option");
  // Katalognavn (ikke verdier); et uvanlig navn vises som `other` slik at meldingen holder seg til ett token per aarsak.
  if (status.extraRoles.length > 0) reasons.push(`extra_membership:${status.extraRoles.map((r) => (/^[a-z0-9_]{1,63}$/.test(r) ? r : "other")).join("|")}`);
  if (reasons.length > 0) {
    throw new Error(
      `platform_db_role_unsafe:${status.role} (${reasons.join(",")}) - JARVIS_PLATFORM_DB_USER maa vaere en NOSUPERUSER NOBYPASSRLS-rolle som er medlem av ${PLATFORM_GROUP_ROLE} og IKKE av jarvis_app/jarvis_definer (WP-MC5a, docs/runbooks/WPMC5A_PLATFORM_SECRETS.md)`
    );
  }
  return status;
}

export type PlatformDbConfigResult = { ok: true; config: DbConfig } | { ok: false; problems: string[] };

/**
 * Plattformens EGEN tilkoblingskonfig fra miljoeet (`JARVIS_PLATFORM_DB_USER`/`JARVIS_PLATFORM_DB_PASSWORD`; vert/port/database deles med resten av stacken). Aldri en stille fallback til runtime- eller
 * admin-tilkoblingen: mangler/ugyldig gir en liste FASTE KODER (`<NAVN>:<aarsak>`), aldri en verdi. Brukes av migrate-bootstrapen og plattform-CLI-en - IKKE av api/worker (de faar aldri nokkelene).
 */
export function platformDbConfigFromEnv(env: Record<string, string | undefined> = process.env): PlatformDbConfigResult {
  const problems: string[] = [];
  const user = env["JARVIS_PLATFORM_DB_USER"]?.trim() ?? "";
  const password = env["JARVIS_PLATFORM_DB_PASSWORD"] ?? "";
  const runtimeUser = env["JARVIS_DB_USER"]?.trim() ?? "";
  const adminUser = env["JARVIS_DB_ADMIN_USER"]?.trim() || "postgres";
  if (user === "") {
    problems.push("JARVIS_PLATFORM_DB_USER:missing");
  } else {
    if (runtimeUser !== "" && user === runtimeUser) problems.push("JARVIS_PLATFORM_DB_USER:equals_runtime_user");
    if (user === adminUser) problems.push("JARVIS_PLATFORM_DB_USER:equals_admin_user");
    if (PLATFORM_DB_RESERVED_USERS.includes(user)) problems.push("JARVIS_PLATFORM_DB_USER:reserved");
    else if (!PLATFORM_USER.test(user) || user.startsWith("pg_")) problems.push("JARVIS_PLATFORM_DB_USER:invalid");
  }
  if (password.trim() === "") {
    problems.push("JARVIS_PLATFORM_DB_PASSWORD:missing");
  } else {
    if (password.length < PLATFORM_DB_MIN_PASSWORD_LENGTH) problems.push("JARVIS_PLATFORM_DB_PASSWORD:too_short");
    const runtimePassword = env["JARVIS_DB_PASSWORD"] ?? "";
    const adminPassword = env["JARVIS_DB_ADMIN_PASSWORD"] ?? "";
    if ((runtimePassword !== "" && password === runtimePassword) || (adminPassword !== "" && password === adminPassword)) problems.push("JARVIS_PLATFORM_DB_PASSWORD:reused");
  }
  const port = Number(env["JARVIS_DB_PORT"] ?? 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("JARVIS_DB_PORT:invalid");
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: { host: env["JARVIS_DB_HOST"] ?? "127.0.0.1", port, database: env["JARVIS_DB_NAME"] ?? "jarvis", user, password }
  };
}
