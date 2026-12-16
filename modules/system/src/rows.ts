import { existsSync, readFileSync } from "node:fs";
import type pg from "pg";
import type { SystemDb } from "./system-db.ts";

export type Row = Record<string, unknown>;

const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

/** Les-hjelpere mot databasen. Admin ser alt (flyten velger tenant); `visibleTo` leser som runtime-rollen under RLS for én tenant. */
export class Rows {
  readonly #db: SystemDb;

  constructor(db: SystemDb) {
    this.#db = db;
  }

  /** Alle rader for tenant i en tabell med `tenant_id`-kolonne (admin-visning, nyeste sist). */
  async of(table: string, tenantId: string, where: { column: string; value: unknown } | undefined = undefined): Promise<Row[]> {
    this.#assertTable(table);
    const params: unknown[] = [tenantId];
    let sql = `SELECT * FROM ${table} WHERE tenant_id = $1`;
    if (where !== undefined) {
      this.#assertTable(where.column);
      params.push(where.value);
      sql += ` AND ${where.column} = $2`;
    }
    const res = await this.#db.adminPool.query(sql, params);
    return res.rows as Row[];
  }

  audit(tenantId: string, where?: { column: string; value: unknown }): Promise<Row[]> {
    return this.of("audit_events", tenantId, where);
  }

  cost(tenantId: string): Promise<Row[]> {
    return this.of("cost_events", tenantId);
  }

  policyDecisions(tenantId: string): Promise<Row[]> {
    return this.of("policy_decisions", tenantId);
  }

  /** Rader runtime-rollen faktisk ser i `table` når RLS-konteksten er `tenantId` (tenant-probe: andre tenanters rader skal være usynlige). */
  async visibleTo(tenantId: string, table: string): Promise<Row[]> {
    this.#assertTable(table);
    return this.#db.asTenant(tenantId, async (client: pg.PoolClient) => (await client.query(`SELECT * FROM ${table}`)).rows as Row[]);
  }

  async count(table: string, tenantId: string): Promise<number> {
    this.#assertTable(table);
    const res = await this.#db.adminPool.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    return (res.rows[0] as { n: number }).n;
  }

  #assertTable(name: string): void {
    if (!TABLE.test(name)) throw new Error(`rows_bad_identifier:${name}`);
  }
}

/** Sporfilen (`JARVIS_TRACE_FILE`, JSONL): én post per linje; ødelagte linjer hoppes over. */
export function readTrace(file: string): Row[] {
  if (!existsSync(file)) return [];
  const records: Row[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      records.push(JSON.parse(line) as Row);
    } catch {
      // delvis skrevet siste linje
    }
  }
  return records;
}
