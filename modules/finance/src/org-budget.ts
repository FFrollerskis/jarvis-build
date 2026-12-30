import type { FinanceBudget, FinanceOrgActionClass, FinanceOrgDenyCode, PayoutCapDenyCode, PayoutCapPeriod, SpendLimitSet } from "@jarvis/contracts";

/**
 * WP-MC10 del a: REN vurdering av org-budsjettet (ingen I/O, ingen klokke, ingen tilstand, aldri LLM). Lesingen (forbruk, gjeldende budsjetter) står i `org-budget-store.ts`.
 * L9: ingen valutaomregning. L5: et aktivt BU-budsjett kan ikke håndheves (ingen BU-attributt på betalingsintensjonene) og NEKTER heller enn å bli stående uhåndhevet.
 */

/** Den ferske betalingsintensjonen slik den skal veies mot budsjettene. `category` = firesifret hovedkonto, eller `null` når `account_code` ikke kan leses som en konto. */
export interface BudgetCandidate {
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly provider: string;
  readonly category: string | null;
}

/** Hvorfor det ikke kan gis lov. `budgetId`/`version` peker på raden som utløste avslaget (kun til revisjon og signal, aldri til klient). */
export interface BudgetRefusal {
  readonly code: FinanceOrgDenyCode;
  readonly budgetId?: string;
  readonly version?: number;
}

export interface BudgetRef {
  readonly budgetId: string;
  readonly version: number;
}

export interface BudgetSelection {
  /** Budsjettene som gjelder kandidaten (leverandør og kategori treffer), sortert på budget_id. Tom = ingen grense (L2). */
  readonly matching: readonly FinanceBudget[];
  readonly refusal: BudgetRefusal | null;
}

export interface BudgetSpend {
  readonly budget: FinanceBudget;
  /** Summen av øvrige forpliktede intensjoner i budsjettets periode og omfang (aldri kandidaten selv). */
  readonly spentMinor: bigint;
}

export type BudgetJudgement =
  | { readonly kind: "allow"; readonly softCrossed: readonly BudgetRef[] }
  | { readonly kind: "deny"; readonly refusal: BudgetRefusal };

const ref = (budget: FinanceBudget): BudgetRef => ({ budgetId: budget.budget_id, version: budget.version });
const refused = (code: FinanceOrgDenyCode, budget: FinanceBudget): BudgetSelection => ({ matching: [], refusal: { code, ...ref(budget) } });

/**
 * Hvilke budsjetter gjelder kandidaten, og kan de i det hele tatt vurderes? `current` er GJELDENDE budsjetter (høyeste versjon pr budget_id, kun `active`). Rekkefølgen er fast:
 * (1) enhver aktiv BU-rad; (2) en kategori-grense hos riktig leverandør når kontoen ikke kan leses; (3) et treffende budsjett i en annen valuta.
 */
export function selectBudgets(current: readonly FinanceBudget[], candidate: BudgetCandidate): BudgetSelection {
  const sorted = [...current].sort((a, b) => (a.budget_id < b.budget_id ? -1 : a.budget_id > b.budget_id ? 1 : 0));
  const unit = sorted.find((budget) => budget.business_unit_id !== null);
  if (unit !== undefined) return refused("budget_scope_unsupported", unit);
  const forProvider = sorted.filter((budget) => budget.provider === null || budget.provider === candidate.provider);
  if (candidate.category === null) {
    const unreadable = forProvider.find((budget) => budget.category !== null);
    if (unreadable !== undefined) return refused("budget_category_unreadable", unreadable);
  }
  const matching = forProvider.filter((budget) => budget.category === null || budget.category === candidate.category);
  const foreign = matching.find((budget) => budget.currency !== candidate.currency);
  if (foreign !== undefined) return refused("budget_currency_mismatch", foreign);
  return { matching, refusal: null };
}

/** WP-SECFIX28: én utbetalingsgrense med det som alt er forpliktet i grensens vindu (uten kandidaten selv). */
export interface PayoutCapSpend {
  readonly period: PayoutCapPeriod;
  readonly limitMinor: bigint;
  readonly spentMinor: bigint;
}

/**
 * WP-SECFIX28 (D-534 b): REN avgjørelse for den samlede utbetalingsgrensen. Uten en DAGSGRENSE nektes alt (fail closed); med flere grenser må ALLE holde; lik grense er lov, ett øre over nektes. `null` = lov.
 * WP-SECFIX34: forbruksgrenser har to tall (økning i døgnet og i måneden); utbetalinger har ett (utelatt månedstall). Et vindu uten økning nektes aldri.
 */
export function judgePayoutCaps(caps: readonly PayoutCapSpend[], dayMinor: bigint, monthMinor: bigint = dayMinor): PayoutCapDenyCode | null {
  if (!caps.some((cap) => cap.period === "day")) return "payout_cap_missing";
  return caps.some((cap) => {
    const added = cap.period === "day" ? dayMinor : monthMinor;
    return added > 0n && cap.spentMinor + added > cap.limitMinor;
  }) ? "payout_cap_exceeded" : null;
}

// --- WP-SECFIX34 (D-497): eksponering fra forbruksgrenser (kortgrenser, annonsebudsjetter) --------------------------------------------------------------------------------------------------------------------

/** Rammen et grensesett gir i døgnvinduet og månedsvinduet (øre). `null` = ingen periodegrense (ubegrenset). */
export interface ExposureFrames {
  readonly dayMinor: bigint | null;
  readonly monthMinor: bigint | null;
}

export interface ExposureIncrease {
  readonly dayMinor: bigint;
  readonly monthMinor: bigint;
}

const smallest = (values: ReadonlyArray<bigint | null | undefined>): bigint | null =>
  values.reduce<bigint | null>((low, value) => (value === null || value === undefined ? low : low === null || value < low ? value : low), null);
const times = (value: bigint | null | undefined, factor: bigint): bigint | null => (value === null || value === undefined ? null : value * factor);

/**
 * Dagramme = minste definerte av {dag, uke, måned, total}; månedsramme = minste av {måned, uke×6, dag×31, total} (en måned dekker høyst seks kalenderuker og 31 døgn). Uten noen av dem: ubegrenset. Per-kjøp-grensen teller ikke.
 */
export function exposureFrames(limits: SpendLimitSet): ExposureFrames {
  return {
    dayMinor: smallest([limits.dayOre, limits.weekOre, limits.monthOre, limits.totalOre]),
    monthMinor: smallest([limits.monthOre, times(limits.weekOre, 6n), times(limits.dayOre, 31n), limits.totalOre])
  };
}

/** Laveste av to rammer pr vindu (`null` = ubegrenset og taper alltid). */
export function minFrames(a: ExposureFrames, b: ExposureFrames): ExposureFrames {
  return { dayMinor: smallest([a.dayMinor, b.dayMinor]), monthMinor: smallest([a.monthMinor, b.monthMinor]) };
}

/**
 * Økt eksponering pr vindu: max(0, ny - gammel). `before = null` = gammel grense er ukjent (hele den nye teller); ubegrenset gammel = 0 (en ny grense er en innstramming). En ubegrenset NY ramme over en begrenset
 * eller ukjent har ingen størrelse: `null` (kalleren må nekte).
 */
export function exposureIncrease(before: ExposureFrames | null, after: ExposureFrames): ExposureIncrease | null {
  const part = (old: bigint | null | undefined, next: bigint | null): bigint | null => {
    if (next === null) return old === null ? 0n : null;
    if (old === null) return 0n;
    if (old === undefined) return next;
    return next > old ? next - old : 0n;
  };
  const day = part(before === null ? undefined : before.dayMinor, after.dayMinor);
  const month = part(before === null ? undefined : before.monthMinor, after.monthMinor);
  return day === null || month === null ? null : { dayMinor: day, monthMinor: month };
}

/**
 * Teller pengehandlingen mot utbetalingsgrensen? Kun `inflow` (innkreving og capture) holdes utenfor. Refusjoner er utbetalinger og teller. En ukjent handling (`null`) teller (fail closed).
 */
export function isPayoutClass(actionClass: FinanceOrgActionClass | null): boolean {
  return actionClass !== "inflow";
}

/** ALLE treffende budsjetter må holde. Lik grense er lov; over hardt tak nektes. Over mykt tak er et signal, aldri et avslag. */
export function judgeSpend(spends: readonly BudgetSpend[], amountMinor: bigint): BudgetJudgement {
  const softCrossed: BudgetRef[] = [];
  for (const { budget, spentMinor } of spends) {
    const total = spentMinor + amountMinor;
    if (total > budget.hard_limit_minor) return { kind: "deny", refusal: { code: "budget_exceeded", ...ref(budget) } };
    if (budget.soft_limit_minor !== null && total > budget.soft_limit_minor) softCrossed.push(ref(budget));
  }
  return { kind: "allow", softCrossed };
}
