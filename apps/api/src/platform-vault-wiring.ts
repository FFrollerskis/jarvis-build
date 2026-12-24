// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  PLATFORM_ENV_KEYS, PLATFORM_GROUP_ROLE, PLATFORM_TABLES, assertGuardSwitches, ensurePlatformRole, guardSwitchState, platformDbConfigFromEnv, type GuardSwitchSpec
} from "@jarvis/core";

/**
 * WP-MC5a (K6/K8, D-MC-33, HF3 §0.1/§6.1): ÉN fil for koblingen av plattformens hemmelighetsregister til de LANGLEVENDE prosessene (api, worker) og til `migrate`. Bryteren er `JARVIS_PLATFORM_VAULT`; KUN den eksakte
 * verdien `on` slår noe på. Usatt, tom og `off` er AV, og AV betyr: INGEN oppstartsvakt, INGEN pool, INGEN lesing av plattformnøkler, INGEN logglinje, INGEN nye oppstartskrav -
 * atferden er identisk med før pakken (differensialtest). ALT annet (`ON`, `true`, en skrivefeil) stopper oppstarten (WP-SECFIX8).
 *
 * Filen importerer KUN `@jarvis/core` (ingen leverandør, ingen tool-gateway): migrate og de to runtime-prosessene får ingen ny avhengighet. Selve plattform-CLI-en bor i `platform-secrets-runtime.ts`.
 *   1. `guardTenantRuntimeFromPlatform` - kalles av api OG worker rett etter `assertRuntimeRoleSafe`. BEVISER (fail closed) at tenant-runtime (a) ingen plattformnøkler har i miljøet, (b) ikke kan nå plattformtabellene
 *      (ingen tabell- eller kolonneprivilegier) og (c) ikke er medlem av `jarvis_platform`. Den OPPRETTER ingen plattform-pool og leser aldri en plattformverdi: runtime får aldri en vei til plattformen (HF3 §0.1).
 *   2. `bootstrapPlatformRole` - kalles av `migrate` (admin-engangsjobben): oppretter/oppdaterer plattformens LOGIN-rolle fra `JARVIS_PLATFORM_DB_*` (aldri passordet i logg).
 */
export type EnvLike = Record<string, string | undefined>;

/** Den ENESTE lesingen av bryteren i apps/api/src (vakttest): kun eksakt `on` slår på, `off`/tom/usatt er AV, alt annet er ugyldig. */
export const PLATFORM_VAULT_SWITCH: GuardSwitchSpec = Object.freeze({ name: "JARVIS_PLATFORM_VAULT", on: Object.freeze(["on"]), off: Object.freeze(["off"]), fallback: "off" as const });

export function platformVaultEnabled(env: EnvLike = process.env): boolean {
  return guardSwitchState(env, PLATFORM_VAULT_SWITCH) === "on";
}

/** Brudd på isolasjonen: en fast kode + kun NAVN (miljønøkler, tabeller, privilegier) - aldri en verdi. */
export class PlatformIsolationError extends Error {
  constructor(readonly code: string, readonly names: readonly string[]) {
    super(`platform_isolation_violation:${code}${names.length > 0 ? `:${names.join(",")}` : ""}`);
    this.name = "PlatformIsolationError";
  }
}

/** Plattformnøklene som er SATT (ikke-tomme) i miljøet - kun navn. */
export function platformEnvPresent(env: EnvLike): string[] {
  return PLATFORM_ENV_KEYS.filter((name) => (env[name] ?? "").trim() !== "");
}

export interface TenantIsolationReport {
  enabled: true;
  tables_checked: number;
}

const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;

/**
 * Selve beviset (kjøres kun med bryteren PÅ). Rekkefølge: miljø FØRST (ingen databasekall hvis en plattformnøkkel står i miljøet), så katalogspørringer som den tilkoblingen api/worker faktisk bruker.
 * `has_table_privilege`/`has_any_column_privilege` regner med arv og PUBLIC, så en tilgang via gruppemedlemskap eller et uforvarende `GRANT ... TO PUBLIC` fanges også.
 */
export async function assertTenantRuntimeIsolatedFromPlatform(pool: Pick<pg.Pool, "query">, env: EnvLike = process.env): Promise<TenantIsolationReport> {
  const present = platformEnvPresent(env);
  if (present.length > 0) throw new PlatformIsolationError("env_present", present);
  const tables = await pool.query(
    `SELECT n.name AS table_name, c.oid IS NOT NULL AS present,
            COALESCE((SELECT string_agg(p, ',' ORDER BY p) FROM unnest($2::text[]) AS p WHERE c.oid IS NOT NULL AND has_table_privilege(current_user, c.oid, p)), '') AS table_privileges,
            COALESCE(c.oid IS NOT NULL AND has_any_column_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'), false) AS column_privileges
       FROM unnest($1::text[]) AS n(name)
       LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || n.name)
      ORDER BY n.name`,
    [[...PLATFORM_TABLES], [...TABLE_PRIVILEGES]]
  );
  const rows = tables.rows as Array<{ table_name: string; present: boolean; table_privileges: string; column_privileges: boolean }>;
  const missing = rows.filter((r) => !r.present).map((r) => r.table_name);
  // Kan ikke bevise isolasjon mot tabeller som ikke finnes (migrasjon 172/173 er ikke anvendt): fail closed.
  if (missing.length > 0 || rows.length !== PLATFORM_TABLES.length) throw new PlatformIsolationError("schema_missing", missing);
  const reachable = rows.flatMap((r) => [
    ...(r.table_privileges === "" ? [] : r.table_privileges.split(",").map((p) => `${r.table_name}:${p}`)),
    ...(r.column_privileges && r.table_privileges === "" ? [`${r.table_name}:COLUMN`] : [])
  ]);
  if (reachable.length > 0) throw new PlatformIsolationError("tables_reachable_from_runtime", reachable);
  // MEMBER (ikke USAGE): et NOINHERIT-medlem arver ingen privilegier, men kan likevel `SET ROLE jarvis_platform` - medlemskap alene er nok til å nekte oppstart.
  const member = await pool.query(`SELECT pg_has_role(current_user, $1::name, 'MEMBER') AS member WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1::name)`, [PLATFORM_GROUP_ROLE]);
  if ((member.rows[0] as { member?: boolean } | undefined)?.member === true) throw new PlatformIsolationError("runtime_role_is_platform_member", [PLATFORM_GROUP_ROLE]);
  return { enabled: true, tables_checked: rows.length };
}

/** Inngangen api OG worker kaller. AV = returnerer `null` umiddelbart uten å røre pool eller miljø (utover bryteren). */
export async function guardTenantRuntimeFromPlatform(pool: Pick<pg.Pool, "query">, env: EnvLike = process.env): Promise<TenantIsolationReport | null> {
  assertGuardSwitches(env, [PLATFORM_VAULT_SWITCH]);
  if (!platformVaultEnabled(env)) return null;
  return assertTenantRuntimeIsolatedFromPlatform(pool, env);
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ migrate

/**
 * `migrate`: oppretter plattformens LOGIN-rolle (medlem av `jarvis_platform`) fra `JARVIS_PLATFORM_DB_USER/PASSWORD`. AV = `null` (ingenting skjer, ingenting leses). PÅ med ugyldig konfig = en logglinje med FASTE KODER
 * (aldri verdier) og migreringen fortsetter (api/worker avhenger ikke av plattformrollen; CLI-en feiler lukket senere). Returnerer logglinjen som skal skrives, aldri passordet.
 */
export async function bootstrapPlatformRole(adminPool: pg.Pool, env: EnvLike = process.env): Promise<Record<string, unknown> | null> {
  assertGuardSwitches(env, [PLATFORM_VAULT_SWITCH]);
  if (!platformVaultEnabled(env)) return null;
  const config = platformDbConfigFromEnv(env);
  if (!config.ok) return { msg: "platform_role_bootstrap_skipped", problems: config.problems, hint: "Sett JARVIS_PLATFORM_DB_USER/JARVIS_PLATFORM_DB_PASSWORD (se .env.example) eller slå av JARVIS_PLATFORM_VAULT." };
  try {
    const adminUser = (env["JARVIS_DB_ADMIN_USER"] ?? "").trim();
    const runtimeUser = (env["JARVIS_DB_USER"] ?? "").trim();
    const result = await ensurePlatformRole(adminPool, {
      // `platformDbConfigFromEnv` har allerede avvist tomt brukernavn/passord; `?? ""` er kun for typen (en tom verdi ville uansett feilet lukket i `ensurePlatformRole`).
      user: config.config.user ?? "", password: config.config.password ?? "",
      ...(runtimeUser !== "" ? { runtimeUser } : {}),
      ...(adminUser !== "" ? { adminUser } : {}),
      ...((env["JARVIS_DB_PASSWORD"] ?? "") !== "" ? { runtimePassword: env["JARVIS_DB_PASSWORD"] as string } : {}),
      ...((env["JARVIS_DB_ADMIN_PASSWORD"] ?? "") !== "" ? { adminPassword: env["JARVIS_DB_ADMIN_PASSWORD"] as string } : {})
    });
    return { msg: "platform_role_ensured", role: result.role, created: result.created, revoked_memberships: result.revoked };
  } catch (err) {
    // `ensurePlatformRole` kaster kun faste koder (ingen pg-detail, ingen passord); likevel kuttes meldingen til første kolon-/blank-segment for sikkerhets skyld.
    return { msg: "platform_role_bootstrap_failed", code: String((err as Error).message).split(/[:\s]/)[0] };
  }
}
