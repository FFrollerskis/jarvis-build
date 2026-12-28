import type pg from "pg";

/**
 * Operatør-/testopprydding av pengeradene til en test-tenant (host-akseptanseskriptene rydder opp sine egne `*-live-<runId>`-tenants som admin-rolle).
 *
 * Migrasjon 101 (review M-F3) avviser sletting av en pengerad som har eller har hatt kontakt med leverandøren, utenom i en erasure-transaksjon. Opprydding av en
 * test-tenant ER en bevisst fjerning av slike rader, så den kjøres i en transaksjon med SAMME transaksjonslokale GUC som `ErasureService` setter
 * (`jarvis.erasure_in_progress`) - eksplisitt og synlig i skriptet, aldri en generell omgåelse (GUC-en forsvinner ved COMMIT/ROLLBACK og gjelder kun disse DELETE-ene).
 */
export type MoneyTable = "payment_intents" | "stripe_refunds" | "vipps_captures" | "vipps_refunds";

/**
 * WP-SECFIX28: en testtenant i host-skriptene trenger en utbetalingsgrense for å nå leverandørfakene/-sandkassen (uten den nektes hver utbetaling). Romslig dagsgrense i hver valuta, kun for den ene test-tenanten.
 */
export async function seedPayoutCap(adminPool: pg.Pool, tenantId: string, currencies: readonly string[] = ["NOK"]): Promise<void> {
  for (const currency of currencies) {
    await adminPool.query(
      `INSERT INTO finance_budgets (tenant_id, budget_id, version, kind, period, currency, hard_limit_minor, status, created_by)
       VALUES ($1, $2, 1, 'payout_cap', 'day', $3, 100000000, 'active', 'system:host_acceptance')`,
      [tenantId, `utbetaling-day-${currency.toLowerCase()}`, currency]
    );
  }
}

/**
 * Budsjettradene er uforanderlige (append-only-trigger), så opprydding av en test-tenant slår av triggerne KUN i denne ene transaksjonen (`session_replication_role = replica`, krever superbruker) - en deliberat
 * administratorhandling på skriptets egen test-tenant, på linje med erasure-GUC-en under. Uten budsjettrader gjøres ingenting.
 */
export async function deletePayoutCaps(adminPool: pg.Pool, tenantId: string): Promise<void> {
  const client = await adminPool.connect();
  try {
    const { rows } = await client.query("SELECT 1 FROM finance_budgets WHERE tenant_id = $1 LIMIT 1", [tenantId]);
    if (rows.length === 0) return;
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("DELETE FROM finance_budgets WHERE tenant_id = $1", [tenantId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteMoneyRows(adminPool: pg.Pool, table: MoneyTable, tenantId: string): Promise<void> {
  const client = await adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
    await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
