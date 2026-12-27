import type pg from "pg";

/**
 * Databasen registrerer hvilken klynge (systemidentifikator) og database (oid) den er (migrasjon 317). En gjenoppretting fra en databasedump til en NY base eller klynge gir en annen identitet enn den registrerte: da stopper
 * `migrate` (og dermed api og worker, som venter på den) til slettingene er gjenanvendt med `reapply-erasures`, som registrerer basen i samme transaksjon.
 *
 * Grensen (docs/DATA_ERASURE.md §8): en gjenoppretting OVER samme database (samme oid), en fysisk kopi av datamappen og en dump tatt før migrasjon 317 gir ingen annen identitet og oppdages ikke.
 */
export interface DatabaseIdentity {
  system_identifier: string;
  database_oid: string;
}

export type DatabaseRegistrationState = "registered" | "newly_registered" | "not_applicable";

/** `migrate` møtte en base som ikke er den som sist ble registrert. Meldingen er en fast kode. */
export class DatabaseNotRegisteredError extends Error {
  constructor() {
    super("restored_database_not_registered");
    this.name = "DatabaseNotRegisteredError";
  }
}

export async function currentDatabaseIdentity(client: pg.Pool | pg.PoolClient): Promise<DatabaseIdentity> {
  const result = await client.query<DatabaseIdentity>(
    "SELECT c.system_identifier::text AS system_identifier, (SELECT d.oid::bigint::text FROM pg_database d WHERE d.datname = current_database()) AS database_oid FROM pg_control_system() c"
  );
  return result.rows[0]!;
}

export async function hasRegistrationTable(client: pg.Pool | pg.PoolClient): Promise<boolean> {
  return (await client.query<{ present: boolean }>("SELECT to_regclass('public.database_registration') IS NOT NULL AS present")).rows[0]!.present;
}

/** En uregistrert base registreres, en registrert base som er den samme godtas, ellers kastes `DatabaseNotRegisteredError`. Uten tabellen (skjema fra før 317) sjekkes ingenting. */
export async function requireRegisteredDatabase(client: pg.Pool | pg.PoolClient): Promise<DatabaseRegistrationState> {
  if (!(await hasRegistrationTable(client))) return "not_applicable";
  const now = await currentDatabaseIdentity(client);
  const inserted = await client.query(
    "INSERT INTO database_registration (system_identifier, database_oid) VALUES ($1, $2::bigint) ON CONFLICT (singleton) DO NOTHING",
    [now.system_identifier, now.database_oid]
  );
  if ((inserted.rowCount ?? 0) > 0) return "newly_registered";
  const stored = await client.query<DatabaseIdentity>("SELECT system_identifier, database_oid::text AS database_oid FROM database_registration WHERE singleton");
  const row = stored.rows[0];
  if (row === undefined || row.system_identifier !== now.system_identifier || row.database_oid !== now.database_oid) throw new DatabaseNotRegisteredError();
  return "registered";
}

/** Registrerer basen slik den er NÅ (etter at slettingene er gjenanvendt). */
export async function registerDatabase(client: pg.Pool | pg.PoolClient): Promise<void> {
  const now = await currentDatabaseIdentity(client);
  await client.query(
    `INSERT INTO database_registration (system_identifier, database_oid) VALUES ($1, $2::bigint)
     ON CONFLICT (singleton) DO UPDATE SET system_identifier = EXCLUDED.system_identifier, database_oid = EXCLUDED.database_oid, registered_at = now()`,
    [now.system_identifier, now.database_oid]
  );
}
