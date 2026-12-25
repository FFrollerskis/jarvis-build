import type pg from "pg";
import type { FinanceBudgetPeriod, FinanceBudgetProvider, FinanceBudgetStatus } from "@jarvis/contracts";
import { withTenantTransaction, writeAudit } from "@jarvis/core";

/**
 * WP-MC10 del a: ADMIN-operasjonene på org-budsjettene (eierens CLI i `migrate`-tjenesten, og oppstartsprobe). Runtime-rollen har KUN SELECT på `finance_budgets` (migrasjon 178): publisering krever en ADMIN-pool og skjer ALDRI fra runtime, modell
 * eller verktøy. Hver skriving er en ny, uforanderlig versjon og har en revisjonsrad i SAMME transaksjon.
 */
export interface FinanceBudgetRecord {
  readonly budget_id: string;
  readonly version: number;
  readonly business_unit_id: string | null;
  readonly provider: string | null;
  readonly category: string | null;
  readonly period: FinanceBudgetPeriod;
  readonly currency: string;
  readonly hard_limit_minor: bigint;
  readonly soft_limit_minor: bigint | null;
  readonly status: FinanceBudgetStatus;
  readonly created_by: string;
  readonly created_at: Date;
}

const toRecord = (row: Record<string, unknown>): FinanceBudgetRecord => ({
  ...(row as unknown as FinanceBudgetRecord),
  hard_limit_minor: BigInt(row["hard_limit_minor"] as string),
  soft_limit_minor: row["soft_limit_minor"] === null ? null : BigInt(row["soft_limit_minor"] as string)
});

/** Feiler når migrasjon 178 mangler eller leserettigheten er borte (oppstartsprobe: ingen rader leses). */
export async function probeFinanceBudgetSchema(pool: pg.Pool): Promise<void> {
  await pool.query("SELECT tenant_id, budget_id, version, hard_limit_minor FROM finance_budgets LIMIT 0");
}

export async function financeBudgetTenantExists(pool: pg.Pool, tenantId: string): Promise<boolean> {
  return (await pool.query("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantId])).rowCount !== 0;
}

/** Siste versjon av HVERT budsjett (også pensjonerte), sortert på budsjett. */
export async function listFinanceBudgets(pool: pg.Pool, tenantId: string): Promise<FinanceBudgetRecord[]> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const { rows } = await client.query(
      `SELECT DISTINCT ON (budget_id) budget_id, version, business_unit_id, provider, category, period, currency,
              hard_limit_minor::text AS hard_limit_minor, soft_limit_minor::text AS soft_limit_minor, status, created_by, created_at
         FROM finance_budgets WHERE tenant_id = $1 ORDER BY budget_id, version DESC`,
      [tenantId]
    );
    return (rows as Array<Record<string, unknown>>).map(toRecord);
  });
}

export interface PublishFinanceBudgetInput {
  readonly tenant_id: string;
  readonly budget_id: string;
  readonly provider: FinanceBudgetProvider | null;
  readonly category: string | null;
  readonly period: FinanceBudgetPeriod;
  readonly currency: string;
  readonly hard_limit_minor: bigint;
  readonly soft_limit_minor: bigint | null;
  readonly status: FinanceBudgetStatus;
  readonly actor_person_id: string;
}

export type PublishFinanceBudgetOutcome = { readonly ok: true; readonly version: number } | { readonly ok: false; readonly code: "version_conflict" };

/** Neste versjon (forrige + 1). Databasen kontrollerer rekkefølgen på nytt: en samtidig publisering gir `version_conflict`, aldri et hull eller en overskriving. */
export async function publishFinanceBudgetVersion(pool: pg.Pool, input: PublishFinanceBudgetInput): Promise<PublishFinanceBudgetOutcome> {
  try {
    return await withTenantTransaction(pool, input.tenant_id, async (client) => {
      const latest = await client.query("SELECT COALESCE(max(version), 0) AS v FROM finance_budgets WHERE tenant_id = $1 AND budget_id = $2", [input.tenant_id, input.budget_id]);
      const version = (latest.rows[0] as { v: number }).v + 1;
      await client.query(
        `INSERT INTO finance_budgets (tenant_id, budget_id, version, provider, category, period, currency, hard_limit_minor, soft_limit_minor, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          input.tenant_id, input.budget_id, version, input.provider, input.category, input.period, input.currency, String(input.hard_limit_minor),
          input.soft_limit_minor === null ? null : String(input.soft_limit_minor), input.status, `person:${input.actor_person_id}`
        ]
      );
      const type = input.status === "retired" ? "finance_org.budget_retired" : "finance_org.budget_published";
      await writeAudit(client, { tenant_id: input.tenant_id, person_id: input.actor_person_id }, {
        type, tool_id: "finance", action: input.status === "retired" ? "retire_budget" : "publish_budget",
        payload: { budget_id: input.budget_id, version, period: input.period, currency: input.currency, provider: input.provider, category: input.category, status: input.status }
      });
      return { ok: true as const, version };
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "23505" || (code === "23514" && String((err as Error).message).startsWith("finance_budget_version_not_next"))) return { ok: false, code: "version_conflict" };
    throw err;
  }
}
