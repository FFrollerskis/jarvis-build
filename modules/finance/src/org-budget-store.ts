import type pg from "pg";
import {
  FINANCE_BUDGET_ACCOUNT_PATTERN, FinanceBudgetSchema, MemorySpaceSchema, financeBudgetCategoryOf,
  type FinanceBudget, type FinanceBudgetPeriod
} from "@jarvis/contracts";
import { judgeSpend, selectBudgets, type BudgetCandidate, type BudgetJudgement, type BudgetSpend } from "./org-budget.ts";

/**
 * WP-MC10 del a: LESINGEN til org-budsjettet (ren beslutning i `org-budget.ts`). Alt leses pr avgjørelse, INGEN prosess-lokal cache (en foreldet rad ville vært en åpen feil for penger). Kalleren eier transaksjonen; `jarvis.tenant_id` er satt.
 *
 * FORBRUKET (det Jarvis selv har forpliktet seg til): `submitted`, `provider_acknowledged`, `settled` pluss utfall som KAN ha gått gjennom (et ubekreftet utkast, en avbrutt intensjon med ukjent utfall, en feilet intensjon leverandøren siden har
 * meldt vellykket). Periodetidspunktet er det FØRSTE innsendingsforsøket (`first_submit_attempt_at`, ikke leasen `submitted_at`); en forpliktet rad uten tidsstempel telles i INNEVÆRENDE periode. UTC-kalender, databasens klokke. Beløp er
 * `bigint` hele veien. Refusjoner trekkes ikke fra, og innbetalinger/captures telles aldri. Eksterne kostposter (`finance_spend_records`) er IKKE med (DEFERRED).
 */

/** Rommene leses i to deler: helse blandes aldri med andre rom i én spørring. Uten begge ville en betaling i et annet rom vært usynlig for taket. */
const SPACE_PARTITIONS: readonly string[] = [MemorySpaceSchema.options.filter((space) => space !== "health").join(","), "health"];

const PERIOD_STEPS: Readonly<Record<FinanceBudgetPeriod, string>> = { month: "1 month", quarter: "3 months", year: "1 year" };

/** GJELDENDE budsjetter: høyeste versjon pr budsjett, kun `active`. Kaster ved en rad kontrakten ikke forstår (aldri hoppet over). */
export async function readCurrentBudgets(client: pg.PoolClient, tenantId: string): Promise<FinanceBudget[]> {
  const { rows } = await client.query(
    `SELECT DISTINCT ON (budget_id) tenant_id, budget_id, version, business_unit_id, provider, category, period, currency,
            hard_limit_minor::text AS hard_limit_minor, soft_limit_minor::text AS soft_limit_minor, status
       FROM finance_budgets WHERE tenant_id = $1 ORDER BY budget_id, version DESC`,
    [tenantId]
  );
  return (rows as Array<Record<string, unknown>>)
    .filter((row) => row["status"] !== "retired")
    .map((row) => FinanceBudgetSchema.parse({
      ...row,
      hard_limit_minor: BigInt(row["hard_limit_minor"] as string),
      soft_limit_minor: row["soft_limit_minor"] === null ? null : BigInt(row["soft_limit_minor"] as string)
    }));
}

async function spentUnder(client: pg.PoolClient, tenantId: string, budget: FinanceBudget, excludeIntentId: string): Promise<bigint> {
  const { rows } = await client.query(
    `SELECT COALESCE(sum(p.amount_ore), 0)::text AS spent
       FROM payment_intents p
      WHERE p.tenant_id = $1 AND p.payment_intent_id <> $2 AND p.currency = $3
        AND ($4::text IS NULL OR p.provider = $4::text)
        AND ($5::text IS NULL OR substring(p.account_code from $6::text) = $5::text)
        AND (p.state IN ('submitted', 'provider_acknowledged', 'settled')
             OR (p.state = 'draft' AND (p.first_submit_attempt_at IS NOT NULL OR p.anomaly_flags ? 'SUBMIT_OUTCOME_UNKNOWN'))
             OR (p.state = 'cancelled' AND p.anomaly_flags ? 'SUBMIT_OUTCOME_UNKNOWN')
             OR (p.state = 'failed' AND p.anomaly_flags ? 'WEBHOOK_STATE_CONFLICT'))
        AND (COALESCE(p.first_submit_attempt_at, p.cancelled_at, p.failed_at) IS NULL
             OR (COALESCE(p.first_submit_attempt_at, p.cancelled_at, p.failed_at) >= (date_trunc($7::text, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                 AND COALESCE(p.first_submit_attempt_at, p.cancelled_at, p.failed_at) < ((date_trunc($7::text, now() AT TIME ZONE 'UTC') + $8::interval) AT TIME ZONE 'UTC')))`,
    [tenantId, excludeIntentId, budget.currency, budget.provider, budget.category, FINANCE_BUDGET_ACCOUNT_PATTERN, budget.period, PERIOD_STEPS[budget.period]]
  );
  return BigInt((rows[0] as { spent: string }).spent);
}

/** Summen pr budsjett over ALLE rom. Settet leses, byttes og settes tilbake i samme transaksjon (ved feil ruller savepointet det tilbake). */
export async function readSpends(client: pg.PoolClient, tenantId: string, budgets: readonly FinanceBudget[], excludeIntentId: string): Promise<BudgetSpend[]> {
  if (budgets.length === 0) return [];
  const setSpaces = (value: string): Promise<unknown> => client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [value]);
  const before = (await client.query("SELECT current_setting('jarvis.memory_spaces', true) AS spaces")).rows[0] as { spaces: string | null };
  const totals = budgets.map(() => 0n);
  for (const partition of SPACE_PARTITIONS) {
    await setSpaces(partition);
    for (const [index, budget] of budgets.entries()) totals[index] = (totals[index] as bigint) + await spentUnder(client, tenantId, budget, excludeIntentId);
  }
  await setSpaces(before.spaces ?? "");
  return budgets.map((budget, index) => ({ budget, spentMinor: totals[index] as bigint }));
}

/** Betalingsintensjonens felt som veies (rå databasetyper). */
export interface BudgetIntent {
  readonly payment_intent_id: string;
  readonly provider: string;
  readonly amount_ore: number | string;
  readonly currency: string;
  readonly account_code: string;
}

const pgCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "none";
};

/**
 * Vurderer én intensjon mot org-ens gjeldende budsjetter. Lesingen ligger i et SAVEPOINT: en ulesbar rad eller spørring gir avslag (`budget_unreadable`) i stedet for å forgifte transaksjonen (så `observe` aldri endrer utfallet).
 * Ingen skriving. Logger kun en lukket kode og SQLSTATE, aldri feilteksten.
 */
export async function judgeOrgBudget(client: pg.PoolClient, tenantId: string, intent: BudgetIntent): Promise<BudgetJudgement> {
  await client.query("SAVEPOINT org_budget");
  try {
    const budgets = await readCurrentBudgets(client, tenantId);
    const candidate: BudgetCandidate = {
      amountMinor: BigInt(String(intent.amount_ore)), currency: intent.currency, provider: intent.provider, category: financeBudgetCategoryOf(intent.account_code)
    };
    const selection = selectBudgets(budgets, candidate);
    const judged: BudgetJudgement = selection.refusal !== null
      ? { kind: "deny", refusal: selection.refusal }
      : judgeSpend(await readSpends(client, tenantId, selection.matching, intent.payment_intent_id), candidate.amountMinor);
    await client.query("RELEASE SAVEPOINT org_budget");
    return judged;
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT org_budget");
    await client.query("RELEASE SAVEPOINT org_budget");
    console.error(JSON.stringify({ msg: "finance_org_budget_unreadable", sqlstate: pgCode(err) }));
    return { kind: "deny", refusal: { code: "budget_unreadable" } };
  }
}

/** Serialiserer alle budsjett-vurderte reservasjoner for EN tenant (holdes til commit). Rekkefølgen er fast: intensjonens radlås, så duplikatlåsen, så denne (aldri omvendt: ingen vranglås). */
export async function lockOrgBudget(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array('finance-budget'::text, $1::text)::text, 0))", [tenantId]);
}
