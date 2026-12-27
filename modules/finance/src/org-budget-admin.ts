import type pg from "pg";
import type { FinanceBudgetKind, FinanceBudgetPeriod, FinanceBudgetProvider, FinanceBudgetStatus, PayoutCapPeriod } from "@jarvis/contracts";
import { withTenantTransaction, writeAudit } from "@jarvis/core";

/**
 * WP-MC10 del a: ADMIN-operasjonene på org-budsjettene (eierens CLI i `migrate`-tjenesten, og oppstartsprobe). Runtime-rollen har KUN SELECT på `finance_budgets` (migrasjon 178): publisering krever en ADMIN-pool og skjer ALDRI fra runtime, modell
 * eller verktøy. Hver skriving er en ny, uforanderlig versjon og har en revisjonsrad i SAMME transaksjon. WP-SECFIX28: utbetalingsgrensen (`kind = payout_cap`, migrasjon 302) skrives samme vei.
 */
export interface FinanceBudgetRecord {
  readonly budget_id: string;
  readonly version: number;
  readonly kind: FinanceBudgetKind;
  readonly business_unit_id: string | null;
  readonly provider: string | null;
  readonly category: string | null;
  readonly period: FinanceBudgetPeriod | PayoutCapPeriod;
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
      `SELECT DISTINCT ON (budget_id) budget_id, version, kind, business_unit_id, provider, category, period, currency,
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
  /** Standard `budget`. Et budsjett-id beholder ALLTID sin type (`kind_conflict`): ellers kunne en senere publisering stille fjerne en utbetalingsgrense. */
  readonly kind?: FinanceBudgetKind;
  readonly provider: FinanceBudgetProvider | null;
  readonly category: string | null;
  readonly period: FinanceBudgetPeriod | PayoutCapPeriod;
  readonly currency: string;
  readonly hard_limit_minor: bigint;
  readonly soft_limit_minor: bigint | null;
  readonly status: FinanceBudgetStatus;
  readonly actor_person_id: string;
}

export type PublishFinanceBudgetOutcome = { readonly ok: true; readonly version: number } | { readonly ok: false; readonly code: "version_conflict" | "kind_conflict" };

/** Neste versjon (forrige + 1). Databasen kontrollerer rekkefølgen på nytt: en samtidig publisering gir `version_conflict`, aldri et hull eller en overskriving. */
export async function publishFinanceBudgetVersion(pool: pg.Pool, input: PublishFinanceBudgetInput): Promise<PublishFinanceBudgetOutcome> {
  const kind: FinanceBudgetKind = input.kind ?? "budget";
  try {
    return await withTenantTransaction(pool, input.tenant_id, async (client) => {
      const latest = await client.query("SELECT version, kind FROM finance_budgets WHERE tenant_id = $1 AND budget_id = $2 ORDER BY version DESC LIMIT 1", [input.tenant_id, input.budget_id]);
      const previous = latest.rows[0] as { version: number; kind: string } | undefined;
      if (previous !== undefined && previous.kind !== kind) return { ok: false as const, code: "kind_conflict" as const };
      const version = (previous?.version ?? 0) + 1;
      await client.query(
        `INSERT INTO finance_budgets (tenant_id, budget_id, version, kind, provider, category, period, currency, hard_limit_minor, soft_limit_minor, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          input.tenant_id, input.budget_id, version, kind, input.provider, input.category, input.period, input.currency, String(input.hard_limit_minor),
          input.soft_limit_minor === null ? null : String(input.soft_limit_minor), input.status, `person:${input.actor_person_id}`
        ]
      );
      const type = input.status === "retired" ? "finance_org.budget_retired" : "finance_org.budget_published";
      await writeAudit(client, { tenant_id: input.tenant_id, person_id: input.actor_person_id }, {
        type, tool_id: "finance", action: input.status === "retired" ? "retire_budget" : "publish_budget",
        payload: { budget_id: input.budget_id, version, kind, period: input.period, currency: input.currency, provider: input.provider, category: input.category, status: input.status }
      });
      return { ok: true as const, version };
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "23505" || (code === "23514" && String((err as Error).message).startsWith("finance_budget_version_not_next"))) return { ok: false, code: "version_conflict" };
    throw err;
  }
}
