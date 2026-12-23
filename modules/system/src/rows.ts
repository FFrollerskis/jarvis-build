import { existsSync, readFileSync } from "node:fs";
import type pg from "pg";
import type { SystemDb } from "./system-db.ts";

export type Row = Record<string, unknown>;

const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

/** Kolonnen en tabell leses i rekkefølge etter (innsettingsrekkefølge); ukjente tabeller leses uten rekkefølge. */
const ORDER_COLUMN: Readonly<Record<string, string>> = { audit_events: "audit_id", cost_events: "cost_id", messages: "created_at" };

export interface IsolationReport {
  /** Tabeller med `tenant_id`-kolonne og RLS PÅ som ble kontrollert som runtime-rollen. */
  readonly checked: readonly string[];
  /** Kontrollerte tabeller der minst én av tenantene har rader (admin-visning): bevis for at kontrollen ikke er tom. */
  readonly populated: readonly string[];
  /**
   * Kontrollerte tabeller der HVER tenant ser minst én egen rad som runtime-rollen og ingen fremmede (og tabellen har ingen brudd): isolasjonen er da bevist
   * i begge retninger med ekte data på alle sider. Kun disse tabellene er bevist; en flyt som påstår å isolere en tabell må skrive rader for alle tenantene i den.
   */
  readonly proven: readonly string[];
  /**
   * Kontrollerte tabeller som IKKE er bevist: tom for minst én tenant, rader runtime-rollen ikke ser (f.eks. en RESTRICTIVE minnerom-policy), færre enn to
   * tenanter, eller et brudd. Kontrollen er blind der. `proven` og `blind` er disjunkte og gir til sammen `checked`.
   */
  readonly blind: readonly string[];
  /** Brudd: «<tabell>: sett som <tenant> kom rader fra <annen tenant>». Tom liste = isolasjonen holder. */
  readonly violations: readonly string[];
  /** Tabeller med `tenant_id` men uten RLS (dokumenterte globale tabeller): ikke vurdert her. */
  readonly withoutRls: readonly string[];
  /** RLS-tabeller runtime-rollen ikke har lesetilgang til (kan ikke lekke): ikke vurdert her. */
  readonly noAccess: readonly string[];
}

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
    const order = ORDER_COLUMN[table];
    if (order !== undefined) sql += ` ORDER BY ${order}`;
    const res = await this.#db.adminPool.query(sql, params);
    return res.rows as Row[];
  }

  messages(tenantId: string): Promise<Row[]> {
    return this.of("messages", tenantId);
  }

  /**
   * Tenant-probe (A ser aldri B): for HVER tabell med `tenant_id` og RLS PÅ leses alle rader som runtime-rollen (NOSUPERUSER, NOBYPASSRLS) med RLS-konteksten satt til
   * hver av tenantene; en rad fra en annen tenant er et brudd. Admin-tellingen viser hvilke tabeller som faktisk har data, så en tom kontroll ikke ser grønn ut.
   */
  async isolationReport(tenantIds: readonly string[]): Promise<IsolationReport> {
    const tables = await this.#db.adminPool.query(
      `SELECT c.relname AS table_name, c.relrowsecurity AS rls
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN information_schema.columns col ON col.table_schema = n.nspname AND col.table_name = c.relname AND col.column_name = 'tenant_id'
        WHERE n.nspname = 'public' AND c.relkind = 'r'
        ORDER BY c.relname`
    );
    const checked: string[] = [];
    const populated: string[] = [];
    const proven: string[] = [];
    const blind: string[] = [];
    const violations: string[] = [];
    const withoutRls: string[] = [];
    const noAccess: string[] = [];
    for (const row of tables.rows as Array<{ table_name: string; rls: boolean }>) {
      if (!row.rls) {
        withoutRls.push(row.table_name);
        continue;
      }
      const count = await this.#db.adminPool.query(`SELECT count(*)::int AS n FROM ${row.table_name} WHERE tenant_id = ANY($1)`, [tenantIds]);
      let tableChecked = true;
      let everyTenantSeesOwn = tenantIds.length >= 2;
      let tableViolations = 0;
      for (const tenantId of tenantIds) {
        let visible: Row[];
        try {
          visible = await this.visibleTo(tenantId, row.table_name);
        } catch (error) {
          // Runtime-rollen har ingen lesetilgang til tabellen (kun skrive-/tjenestetabeller): ingenting å lese, ingenting å lekke.
          if ((error as { code?: string }).code === "42501") {
            tableChecked = false;
            break;
          }
          throw error;
        }
        const foreign = visible.filter((r) => r["tenant_id"] !== null && r["tenant_id"] !== tenantId);
        if (foreign.length > 0) {
          tableViolations += 1;
          violations.push(`${row.table_name}: sett som ${tenantId} kom ${foreign.length} rader fra ${[...new Set(foreign.map((r) => String(r["tenant_id"])))].join(",")}`);
        }
        if (!visible.some((r) => r["tenant_id"] === tenantId)) everyTenantSeesOwn = false;
      }
      if (!tableChecked) {
        noAccess.push(row.table_name);
        continue;
      }
      checked.push(row.table_name);
      if ((count.rows[0] as { n: number }).n > 0) populated.push(row.table_name);
      if (everyTenantSeesOwn && tableViolations === 0) proven.push(row.table_name);
      else blind.push(row.table_name);
    }
    return { checked, populated, proven, blind, violations, withoutRls, noAccess };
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

  /**
   * `owner_control_state`: den varige tilstanden api og worker deler (kill switch, infra-modus, frosne connectorer, tilbakekalte credentials). Ingen tenant og ingen RLS, så
   * admin-visning. En rad betyr AKTIV; ingen rad betyr inaktiv. `kind` avgrenser til én slags (`kill_switch`, ...).
   */
  async controlState(kind?: string): Promise<Row[]> {
    if (kind !== undefined) this.#assertTable(kind);
    const res = await this.#db.adminPool.query(
      `SELECT control_kind, control_target, reason, actor_person_id, changed_at::text AS changed_at FROM owner_control_state ${kind === undefined ? "" : "WHERE control_kind = $1"} ORDER BY control_kind, control_target`,
      kind === undefined ? [] : [kind]
    );
    return res.rows as Row[];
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
