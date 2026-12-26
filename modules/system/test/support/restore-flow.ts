import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { REPO_ROOT, buildServiceEnv, type Row, type System } from "../../src/index.ts";

/**
 * Sikkerhetskopi og gjenoppretting av harnessens database for flytene (ME-05): ekte `pg_dump`/`pg_restore` (samme mekanisme som den planlagte NAS-kopien; verten må ha `postgresql-client` med hovedversjon
 * minst lik serverens) og den ekte eier-CLI-en for gjenanvendelse av slettinger, startet som egen prosess med samme preload og env-regler som de andre inngangene. Lesingene her går som superbruker, så RLS skjuler ingenting.
 */

const run = promisify(execFile);
const DATABASE_NAME = /^[a-z][a-z0-9_]{0,40}$/;
const REAPPLY_CLI = join(REPO_ROOT, "modules", "watchdog", "scripts", "reapply-erasures.ts");
let cliRuns = 0;

function connection(system: System, database: string): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: ["-h", system.db.host, "-p", String(system.db.port), "-U", system.db.adminUser, "-d", database],
    env: { ...process.env, PGPASSWORD: system.db.adminPassword }
  };
}

/** En full kopi av databasen slik den er nå. Returnerer stien (under harnessens tmp-mappe). */
export async function backupDatabase(system: System, name: string): Promise<string> {
  const file = join(system.tmp, `${name}.dump`);
  const source = connection(system, system.db.database);
  await run("pg_dump", [...source.args, "-Fc", "-f", file], { env: source.env });
  return file;
}

/** Laster en kopi inn i en ny database på samme server. */
export async function restoreDatabase(system: System, file: string, database: string): Promise<void> {
  if (!DATABASE_NAME.test(database)) throw new Error(`ugyldig_databasenavn:${database}`);
  await system.db.adminPool.query(`CREATE DATABASE ${database}`);
  const target = connection(system, database);
  await run("pg_restore", [...target.args, "--exit-on-error", file], { env: target.env });
}

export async function queryDatabase(system: System, database: string, sql: string, values: readonly unknown[] = []): Promise<Row[]> {
  const client = new pg.Client({ host: system.db.host, port: system.db.port, user: system.db.adminUser, password: system.db.adminPassword, database });
  await client.connect();
  try {
    return (await client.query(sql, [...values])).rows as Row[];
  } finally {
    await client.end();
  }
}

/** Tabellene i `public` der minst én rad bærer en av tekstene i en hvilken som helst kolonne. */
export async function tablesContaining(system: System, database: string, markers: readonly string[]): Promise<string[]> {
  const tables = await queryDatabase(system, database, "SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')");
  const patterns = markers.map((marker) => `%${marker}%`);
  const hits: string[] = [];
  for (const table of tables) {
    const name = String(table["name"]);
    const found = await queryDatabase(system, database, `SELECT 1 FROM "${name}" AS r WHERE to_jsonb(r)::text ILIKE ANY($1::text[]) LIMIT 1`, [patterns]);
    if (found.length > 0) hits.push(name);
  }
  return hits.sort();
}

/** Den ekte `migrate`-inngangen (`apps/api/src/migrate-main.ts`) mot `database`, med tjenestens env. Feiler ikke flyten: `code` er avslutningskoden. */
export async function migrateDatabase(system: System, database: string): Promise<{ name: string; code: number | null; output: string }> {
  cliRuns += 1;
  const name = `migrate-restored-${cliRuns}`;
  const cwd = join(system.tmp, `cwd-${name}`);
  await mkdir(cwd, { recursive: true });
  const owner = system.db.owner;
  const env = buildServiceEnv({
    service: "migrate",
    profile: system.profile,
    infra: { ...system.db.infraEnv(), JARVIS_DB_NAME: database },
    serviceEnv: {
      JARVIS_DB_ADMIN_USER: system.db.adminUser, JARVIS_DB_ADMIN_PASSWORD: system.db.adminPassword, ...system.db.runtimeServiceEnv(),
      JARVIS_TENANT_ID: owner.tenantId, JARVIS_OWNER_PERSON_ID: owner.personId, JARVIS_OWNER_NAME: owner.name
    }
  });
  const proc = system.procs.create({ name, service: "migrate", entry: "migrate-main.ts", args: [], env, cwd });
  await proc.start();
  try {
    const exit = await proc.waitForExit(120_000);
    return { name, code: exit.code, output: proc.output() };
  } finally {
    await proc.stop();
  }
}

/** `modules/watchdog/scripts/reapply-erasures.ts` mot `database`, med den samme admin-env-en `migrate`-tjenesten har. `code` er avslutningskoden; `output` alt prosessen skrev. */
export async function reapplyErasuresCli(system: System, database: string, args: readonly string[]): Promise<{ name: string; code: number | null; output: string }> {
  cliRuns += 1;
  const name = `reapply-erasures-${cliRuns}`;
  const cwd = join(system.tmp, `cwd-${name}`);
  await mkdir(cwd, { recursive: true });
  const env = buildServiceEnv({
    service: "migrate",
    profile: system.profile,
    infra: { ...system.db.infraEnv(), JARVIS_DB_NAME: database },
    serviceEnv: { JARVIS_DB_ADMIN_USER: system.db.adminUser, JARVIS_DB_ADMIN_PASSWORD: system.db.adminPassword }
  });
  const proc = system.procs.create({ name, service: "migrate", entry: "reapply-erasures.ts", entryPath: REAPPLY_CLI, args, env, cwd });
  await proc.start();
  try {
    const exit = await proc.waitForExit(120_000);
    return { name, code: exit.code, output: proc.output() };
  } finally {
    await proc.stop();
  }
}
