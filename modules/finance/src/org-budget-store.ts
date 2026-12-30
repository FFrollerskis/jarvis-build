import type pg from "pg";
import {
  FINANCE_BUDGET_ACCOUNT_PATTERN, FINANCE_ORG_COLLECTION_PROVIDERS, FinanceBudgetSchema, MemorySpaceSchema, financeBudgetCategoryOf,
  type FinanceBudget, type FinanceBudgetPeriod, type PayoutCapDenyCode, type PayoutCapPeriod
} from "@jarvis/contracts";
import { judgePayoutCaps, judgeSpend, selectBudgets, type BudgetCandidate, type BudgetJudgement, type BudgetSpend } from "./org-budget.ts";
import { PROVIDER_TERMINAL_NO_MONEY_STATUSES } from "./state-machine.ts";

/**
 * WP-MC10 del a: LESINGEN til org-budsjettet (ren beslutning i `org-budget.ts`). Alt leses pr avgjørelse, INGEN prosess-lokal cache (en foreldet rad ville vært en åpen feil for penger). Kalleren eier transaksjonen; `jarvis.tenant_id` er satt.
 *
 * FORBRUKET (det Jarvis selv har forpliktet seg til): `submitted`, `provider_acknowledged`, `settled` pluss utfall som KAN ha gått gjennom (et ubekreftet utkast, en feilet intensjon leverandøren siden har meldt vellykket, og en avbrutt intensjon
 * med ukjent utfall, motstridende leverandørmelding eller referanse hos leverandøren uten sluttstatus der). Periodetidspunktet er det FØRSTE innsendingsforsøket (`first_submit_attempt_at`, ikke leasen `submitted_at`; ellers sendt, oppgjort, avbrutt
 * eller feilet-tidspunktet); en rad uten noe av dem telles i INNEVÆRENDE periode. En intensjon som alt har et slikt tidspunkt veies mot DEN perioden. UTC-kalender, databasens klokke. Beløp er `bigint` hele veien. Innkreving fra kunde
 * (`FINANCE_ORG_COLLECTION_PROVIDERS`), refusjoner og innbetalinger/captures telles aldri. Eksterne kostposter (`finance_spend_records`) er IKKE med (DEFERRED).
 */

/** Rommene leses i to deler: helse blandes aldri med andre rom i én spørring. Uten begge ville en betaling i et annet rom vært usynlig for taket. */
const SPACE_PARTITIONS: readonly string[] = [MemorySpaceSchema.options.filter((space) => space !== "health").join(","), "health"];

const PERIOD_STEPS: Readonly<Record<FinanceBudgetPeriod, string>> = { month: "1 month", quarter: "3 months", year: "1 year" };

/** GJELDENDE budsjetter: høyeste versjon pr budsjett, kun `active`. Kaster ved en rad kontrakten ikke forstår (aldri hoppet over). Utbetalingsgrensene (`payout_cap`) har egen lesing (`readPayoutCaps`) og er aldri org-budsjetter. */
export async function readCurrentBudgets(client: pg.PoolClient, tenantId: string): Promise<FinanceBudget[]> {
  const { rows } = await client.query(
    `SELECT tenant_id, budget_id, version, business_unit_id, provider, category, period, currency, hard_limit_minor, soft_limit_minor, status
       FROM (SELECT DISTINCT ON (budget_id) tenant_id, budget_id, version, business_unit_id, provider, category, period, currency,
                    hard_limit_minor::text AS hard_limit_minor, soft_limit_minor::text AS soft_limit_minor, status, kind
               FROM finance_budgets WHERE tenant_id = $1 ORDER BY budget_id, version DESC) latest
      WHERE kind <> 'payout_cap' ORDER BY budget_id`,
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

/** Periodenøkkelen: når pengene ble forpliktet (første forsøk først). Brukes BÅDE for radene som telles og for intensjonen som veies, så de aldri havner i ulik periode. */
const periodKeyOf = (alias: string): string => ["first_submit_attempt_at", "submitted_at", "settled_at", "cancelled_at", "failed_at"].map((c) => `${alias}.${c}`).join(", ");

/**
 * En betalingsintensjon som er forpliktet: sendt/bekreftet/oppgjort, eller et utfall som KAN ha gått gjennom. ÉN definisjon, delt av org-budsjettet og utbetalingsgrensen. `terminal` = parameteren med leverandørstatusene som
 * betyr at ingen penger ble flyttet.
 */
const committedIntent = (a: string, terminal: string): string => `(${a}.state IN ('submitted', 'provider_acknowledged', 'settled')
             OR (${a}.state = 'draft' AND (${a}.first_submit_attempt_at IS NOT NULL OR ${a}.anomaly_flags ? 'SUBMIT_OUTCOME_UNKNOWN'))
             OR (${a}.state = 'cancelled' AND (${a}.anomaly_flags ?| ARRAY['SUBMIT_OUTCOME_UNKNOWN', 'WEBHOOK_STATE_CONFLICT']
                                            OR (${a}.provider_ref IS NOT NULL AND NOT (COALESCE(${a}.provider_status, '') = ANY(${terminal}::text[])))))
             OR (${a}.state = 'failed' AND ${a}.anomaly_flags ? 'WEBHOOK_STATE_CONFLICT'))`;

/** Det samme for refusjoner (Stripe/Vipps): ingen lokal avbrytelse og ingen `provider_status`, så en avbrutt refusjon uten ukjent utfall har ikke flyttet penger. */
const committedRefund = (a: string): string => `(${a}.state IN ('submitted', 'provider_acknowledged', 'settled')
             OR (${a}.state = 'draft' AND (${a}.first_submit_attempt_at IS NOT NULL OR ${a}.anomaly_flags ? 'SUBMIT_OUTCOME_UNKNOWN'))
             OR (${a}.state = 'cancelled' AND ${a}.anomaly_flags ?| ARRAY['SUBMIT_OUTCOME_UNKNOWN', 'WEBHOOK_STATE_CONFLICT'])
             OR (${a}.state = 'failed' AND ${a}.anomaly_flags ? 'WEBHOOK_STATE_CONFLICT'))`;

/** Leser en sum over ALLE rom: settet leses, byttes og settes tilbake i samme transaksjon. Helse blandes aldri med andre rom i én spørring. */
async function overAllSpaces(client: pg.PoolClient, read: () => Promise<void>): Promise<void> {
  const setSpaces = (value: string): Promise<unknown> => client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [value]);
  const before = (await client.query("SELECT current_setting('jarvis.memory_spaces', true) AS spaces")).rows[0] as { spaces: string | null };
  for (const partition of SPACE_PARTITIONS) {
    await setSpaces(partition);
    await read();
  }
  await setSpaces(before.spaces ?? "");
}

async function spentUnder(client: pg.PoolClient, tenantId: string, budget: FinanceBudget, excludeIntentId: string, judgedKey: string | null): Promise<bigint> {
  const { rows } = await client.query(
    `SELECT COALESCE(sum(p.amount_ore), 0)::text AS spent
       FROM payment_intents p
      WHERE p.tenant_id = $1 AND p.payment_intent_id <> $2 AND p.currency = $3
        AND NOT (p.provider = ANY($9::text[]))
        AND ($4::text IS NULL OR p.provider = $4::text)
        AND ($5::text IS NULL OR substring(p.account_code from $6::text) = $5::text)
        AND ${committedIntent("p", "$10")}
        AND COALESCE(${periodKeyOf("p")}, now()) >= (date_trunc($7::text, COALESCE($11::timestamptz, now()) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
        AND COALESCE(${periodKeyOf("p")}, now()) < ((date_trunc($7::text, COALESCE($11::timestamptz, now()) AT TIME ZONE 'UTC') + $8::interval) AT TIME ZONE 'UTC')`,
    [tenantId, excludeIntentId, budget.currency, budget.provider, budget.category, FINANCE_BUDGET_ACCOUNT_PATTERN, budget.period, PERIOD_STEPS[budget.period],
      FINANCE_ORG_COLLECTION_PROVIDERS, PROVIDER_TERMINAL_NO_MONEY_STATUSES, judgedKey]
  );
  return BigInt((rows[0] as { spent: string }).spent);
}

/** Summen pr budsjett over ALLE rom (ved feil ruller savepointet romsettet tilbake). */
export async function readSpends(client: pg.PoolClient, tenantId: string, budgets: readonly FinanceBudget[], excludeIntentId: string, judgedKey: string | null = null): Promise<BudgetSpend[]> {
  if (budgets.length === 0) return [];
  const totals = budgets.map(() => 0n);
  await overAllSpaces(client, async () => {
    for (const [index, budget] of budgets.entries()) totals[index] = (totals[index] as bigint) + await spentUnder(client, tenantId, budget, excludeIntentId, judgedKey);
  });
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
    // En intensjon med et tidligere forsøk veies mot DEN perioden (samme nøkkel som summen), ellers mot inneværende. Leses i intensjonens eget rom, før rommene byttes i `readSpends`.
    const key = (await client.query(`SELECT COALESCE(${periodKeyOf("p")})::text AS key FROM payment_intents p WHERE p.tenant_id = $1 AND p.payment_intent_id = $2`, [tenantId, intent.payment_intent_id])).rows[0] as { key: string | null } | undefined;
    const judged: BudgetJudgement = selection.refusal !== null
      ? { kind: "deny", refusal: selection.refusal }
      : judgeSpend(await readSpends(client, tenantId, selection.matching, intent.payment_intent_id, key?.key ?? null), candidate.amountMinor);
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

// --- WP-SECFIX28 (D-534 b): samlet utbetalingsgrense ----------------------------------------------------------------------------------------------------------------------------------------------------------

/** Utbetalingen som veies: en betalingsintensjon (utgående leverandør), en refusjon, eller økt eksponering fra en forbruksgrense (`reservation`, WP-SECFIX34). */
export interface PayoutCandidate {
  readonly kind: "payment_intent" | "stripe_refund" | "vipps_refund" | "reservation";
  readonly id: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  /** WP-SECFIX34: beløpet i månedsvinduet når det er et annet enn i døgnet. */
  readonly monthAmountMinor?: bigint;
  /** Reservasjonsrader som gjenbrukes (et nytt forsøk på samme endring) og derfor ikke telles to ganger. */
  readonly excludeReservationIds?: readonly string[];
}

export interface PayoutCapRow {
  readonly period: PayoutCapPeriod;
  readonly limitMinor: bigint;
}

const PAYOUT_STEPS: Readonly<Record<PayoutCapPeriod, string>> = { day: "1 day", month: "1 month" };

/**
 * Når en utbetaling teller: det SENESTE forsøket, ellers oppgjort/avbrutt/feilet, ellers nå. `last_submit_attempt_at` overlever et ukjent utfall (som nuller `submitted_at`). Strengere enn org-budsjettet med vilje: en rad som sendes på
 * nytt etter døgnskiftet teller i dagen den sendes, også når svaret uteblir igjen.
 */
const payoutKeyOf = (a: string): string => `COALESCE(GREATEST(${a}.first_submit_attempt_at, ${a}.submitted_at, ${a}.last_submit_attempt_at), ${a}.settled_at, ${a}.cancelled_at, ${a}.failed_at, now())`;
/** Innenfor inneværende UTC-døgn/-måned (`$4` = `day`|`month`, `$5` = steget), etter transaksjonens klokke - samme klokke som reservasjonen skriver. */
const inPayoutWindow = (a: string): string => `${payoutKeyOf(a)} >= (date_trunc($4::text, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
        AND ${payoutKeyOf(a)} < ((date_trunc($4::text, now() AT TIME ZONE 'UTC') + $5::interval) AT TIME ZONE 'UTC')`;

/** GJELDENDE utbetalingsgrenser for valutaen: siste versjon pr budsjett-id, kun `active`. */
export async function readPayoutCaps(client: pg.PoolClient, tenantId: string, currency: string): Promise<PayoutCapRow[]> {
  const { rows } = await client.query(
    `SELECT period, hard_limit_minor
       FROM (SELECT DISTINCT ON (budget_id) budget_id, kind, period, currency, hard_limit_minor::text AS hard_limit_minor, status
               FROM finance_budgets WHERE tenant_id = $1 ORDER BY budget_id, version DESC) latest
      WHERE kind = 'payout_cap' AND status = 'active' AND currency = $2 ORDER BY budget_id`,
    [tenantId, currency]
  );
  return (rows as Array<{ period: PayoutCapPeriod; hard_limit_minor: string }>).map((row) => ({ period: row.period, limitMinor: BigInt(row.hard_limit_minor) }));
}

/**
 * Alt som er forpliktet i vinduet: utgående betalinger (innkreving teller ikke) pluss Stripe- og Vipps-refusjoner og reservert eksponering fra kortgrenser og annonsebudsjetter (WP-SECFIX34; kun `released` teller ikke),
 * uten kandidaten selv. En reservasjon teller døgnbeløpet i døgnvinduet og månedsbeløpet i månedsvinduet, etter reservasjonstidspunktet.
 */
export async function spentForPayoutCap(client: pg.PoolClient, tenantId: string, candidate: PayoutCandidate, period: PayoutCapPeriod): Promise<bigint> {
  const exclude = (kind: PayoutCandidate["kind"]): string => (candidate.kind === kind ? candidate.id : "");
  let total = 0n;
  await overAllSpaces(client, async () => {
    const { rows } = await client.query(
      `SELECT COALESCE(sum(amount_ore), 0)::text AS spent
         FROM (SELECT p.amount_ore FROM payment_intents p
                WHERE p.tenant_id = $1 AND p.currency = $2 AND p.payment_intent_id <> $3 AND NOT (p.provider = ANY($6::text[]))
                  AND ${committedIntent("p", "$7")} AND ${inPayoutWindow("p")}
               UNION ALL
               SELECT s.amount_ore FROM stripe_refunds s
                WHERE s.tenant_id = $1 AND s.currency = $2 AND s.refund_id <> $8 AND ${committedRefund("s")} AND ${inPayoutWindow("s")}
               UNION ALL
               SELECT v.amount_ore FROM vipps_refunds v
                WHERE v.tenant_id = $1 AND v.currency = $2 AND v.refund_id <> $9 AND ${committedRefund("v")} AND ${inPayoutWindow("v")}
               UNION ALL
               SELECT CASE WHEN $4::text = 'day' THEN r.day_minor ELSE r.month_minor END AS amount_ore FROM finance_payout_cap_reservations r
                WHERE r.tenant_id = $1 AND r.currency = $2 AND r.state <> 'released' AND NOT (r.reservation_id = ANY($10::text[]))
                  AND r.reserved_at >= (date_trunc($4::text, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                  AND r.reserved_at < ((date_trunc($4::text, now() AT TIME ZONE 'UTC') + $5::interval) AT TIME ZONE 'UTC')) payouts`,
      [tenantId, candidate.currency, exclude("payment_intent"), period, PAYOUT_STEPS[period], FINANCE_ORG_COLLECTION_PROVIDERS, PROVIDER_TERMINAL_NO_MONEY_STATUSES,
        exclude("stripe_refund"), exclude("vipps_refund"), candidate.excludeReservationIds ?? []]
    );
    total += BigInt((rows[0] as { spent: string }).spent);
  });
  return total;
}

/**
 * Vurderer én utbetaling mot grensene. `null` = lov, ellers en lukket kode. En grense eller en sum som ikke kan leses gir avslag (`payout_cap_unreadable`): det finnes ingen `observe`-modus for denne. Ingen skriving.
 */
export async function judgePayoutCap(client: pg.PoolClient, tenantId: string, candidate: PayoutCandidate): Promise<PayoutCapDenyCode | null> {
  try {
    // Låsen serialiserer bare under READ COMMITTED: ellers leses summen fra et øyeblikksbilde tatt FØR låsen, og to samtidige kunne begge slippe gjennom.
    const level = ((await client.query("SELECT current_setting('transaction_isolation') AS level")).rows[0] as { level: string }).level;
    if (level !== "read committed") {
      console.error(JSON.stringify({ msg: "finance_payout_cap_isolation", level }));
      return "payout_cap_unreadable";
    }
    const caps = await readPayoutCaps(client, tenantId, candidate.currency);
    const spent = new Map<PayoutCapPeriod, bigint>();
    if (caps.some((cap) => cap.period === "day")) {
      for (const cap of caps) {
        if (!spent.has(cap.period)) spent.set(cap.period, await spentForPayoutCap(client, tenantId, candidate, cap.period));
      }
    }
    return judgePayoutCaps(caps.map((cap) => ({ ...cap, spentMinor: spent.get(cap.period) ?? 0n })), candidate.amountMinor, candidate.monthAmountMinor);
  } catch (err) {
    console.error(JSON.stringify({ msg: "finance_payout_cap_unreadable", sqlstate: pgCode(err) }));
    return "payout_cap_unreadable";
  }
}

/** Serialiserer alle utbetalings-reservasjoner for EN tenant og valuta (holdes til commit). Alltid den SISTE låsen i reservasjonstransaksjonen: radlås, duplikatlås, org-budsjettlås, så denne (ingen vranglås). */
export async function lockPayoutCap(client: pg.PoolClient, tenantId: string, currency: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array('finance-payout-cap'::text, $1::text, $2::text)::text, 0))", [tenantId, currency]);
}
