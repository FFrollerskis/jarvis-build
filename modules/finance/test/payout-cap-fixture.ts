import type pg from "pg";

/**
 * WP-SECFIX28 (D-534 b): testfixtur for den samlede utbetalingsgrensen. Uten en aktiv DAGSGRENSE i valutaen nektes hver utgående betaling, så tester som sender penger ut publiserer en romslig grense for tenanten
 * (samme tabell og samme rad som eierens CLI skriver; skrives med admin-poolen fordi runtime kun har SELECT). Beløp er syntetiske og i minste enhet.
 */
export const GENEROUS_CAP_MINOR = 1_000_000_000_000;

export interface PayoutCapFixture {
  readonly hard: number | bigint;
  readonly period?: "day" | "month";
  readonly currency?: string;
  readonly status?: "active" | "retired";
  readonly budget_id?: string;
}

export async function putPayoutCap(admin: pg.Pool, tenantId: string, cap: PayoutCapFixture): Promise<void> {
  const currency = cap.currency ?? "NOK";
  const period = cap.period ?? "day";
  const budgetId = cap.budget_id ?? `utbetaling-${period}-${currency.toLowerCase()}`;
  const next = (await admin.query("SELECT COALESCE(max(version), 0) + 1 AS v FROM finance_budgets WHERE tenant_id = $1 AND budget_id = $2", [tenantId, budgetId])).rows[0].v as number;
  await admin.query(
    `INSERT INTO finance_budgets (tenant_id, budget_id, version, kind, period, currency, hard_limit_minor, status, created_by)
     VALUES ($1, $2, $3, 'payout_cap', $4, $5, $6, $7, 'system:test')`,
    [tenantId, budgetId, next, period, currency, String(cap.hard), cap.status ?? "active"]
  );
}

/** Romslig dagsgrense i hver av valutaene (standard NOK) for hver tenant. */
export async function seedPayoutCaps(admin: pg.Pool, tenantIds: readonly string[], currencies: readonly string[] = ["NOK"]): Promise<void> {
  for (const tenantId of tenantIds) {
    for (const currency of currencies) await putPayoutCap(admin, tenantId, { hard: GENEROUS_CAP_MINOR, currency });
  }
}
