import { z } from "zod";
import type { MemorySpace } from "./identity.ts";

/**
 * WP-MC10 (HF3 MC-10, D-497) del a: ORG-BUNDET FINANSBUDSJETT - kontrakter og REN logikk (ingen I/O, ingen leverandør, ingen SDK, aldri LLM).
 * D-64: budsjett, finanspolicy og håndheving er `JARVIS_CANONICAL` (Jarvis eier policy, tilstand og håndheving). Alt er DORMANT bak flagget `JARVIS_MC_FINANCE_ORG`
 * (`off` = main; `observe` beregner og reviderer uten atferdsendring; `enforce` håndhever). L1: dette er IKKE en ny pengeport - budsjettet håndheves inne i den eksisterende finanskjeden.
 * L2: et budsjett er VALGFRITT (ingen rad = ingen grense). L9: ingen valutaomregning. Se docs/runbooks/WPMC10_FINANCE_ORG.md. Unntak fra L2: utbetalingsgrensen (`payout_cap`, WP-SECFIX28 nedenfor) er PÅKREVD for utgående betalinger.
 */

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg og konfigurasjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Miljøvariabelen for budsjettet (del a) og finanspolicyen (del c). Leses ÉN gang per prosess (`apps/api/src/finance-org-wiring.ts`; api og worker). */
export const MC_FINANCE_ORG_ENV = "JARVIS_MC_FINANCE_ORG";

export const FINANCE_ORG_MODES = ["off", "observe", "enforce"] as const;
export type FinanceOrgMode = (typeof FINANCE_ORG_MODES)[number];

/**
 * Modusen fra miljøet. EKSAKT streng (ingen trim, ingen store/små bokstaver): `observe` og `enforce` slår på; usatt og tom streng (compose sender tom streng for en usatt variabel) er `off`.
 * En ukjent verdi gir også `off` HER, men er en OPPSTARTSFEIL: kalleren MÅ først sjekke `financeOrgConfigProblems` (api og worker nekter å starte; kun koden i meldingen, aldri verdien).
 */
export function financeOrgMode(env: Env = process.env): FinanceOrgMode {
  const raw = env[MC_FINANCE_ORG_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type FinanceOrgConfigProblem = "finance_org_mode_invalid";

/** Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). Meldingene bærer aldri verdien. */
export function financeOrgConfigProblems(env: Env = process.env): readonly FinanceOrgConfigProblem[] {
  const raw: unknown = env[MC_FINANCE_ORG_ENV];
  if (raw === undefined || raw === "" || raw === "off" || raw === "observe" || raw === "enforce") return [];
  return ["finance_org_mode_invalid"];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Klassifisering av pengehandlingene (L4)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `spend` telles mot budsjettet og kan nektes; `refund_bounded` er allerede begrenset av det opprinnelige beløpet (et budsjett stanser aldri en refusjon); `inflow` telles aldri.
 * Den LUKKEDE listen dekker NØYAKTIG `spend`-bindingene i `APPROVAL_BINDING_RULES` (vakt: `packages/contracts/test/wpmc10-finance-org.test.ts`): en ny pengehandling uten klassifisering feller testen.
 */
export const FINANCE_ORG_ACTION_CLASSES = ["spend", "refund_bounded", "inflow"] as const;
export type FinanceOrgActionClass = (typeof FINANCE_ORG_ACTION_CLASSES)[number];

export const FINANCE_ORG_ACTION_CLASS: Readonly<Record<string, FinanceOrgActionClass>> = Object.freeze({
  "finance.submit_payment_intent": "spend",
  "finance_stripe.submit_refund": "refund_bounded",
  "finance_vipps.submit_refund": "refund_bounded",
  "finance_vipps.submit_capture": "inflow"
});

/**
 * Leverandørene der `finance.submit_payment_intent` er INNKREVING fra en kunde: pengene går INN til org-en (Stripe PaymentIntent uten mottakerkonto; Vipps ePayment, der kunden bekrefter). Innkreving er ikke forbruk og telles aldri
 * mot, og nektes aldri av, et budsjett (presiserer L4). LUKKET liste: en ny leverandør regnes som utgående (`spend`) til den står her.
 */
export const FINANCE_ORG_COLLECTION_PROVIDERS = ["stripe", "vipps"] as const;

/**
 * Klassen for en handling, eller `null` når handlingen ikke er en pengehandling. Slår kun opp EGNE nøkler. `provider` avgjør retningen for intensjonsinnsendingen (se `FINANCE_ORG_COLLECTION_PROVIDERS`);
 * uten leverandør gjelder den strenge klassen (`spend`).
 */
export function financeOrgActionClass(toolId: string, action: string, provider?: string): FinanceOrgActionClass | null {
  const key = `${toolId}.${action}`;
  if (!Object.hasOwn(FINANCE_ORG_ACTION_CLASS, key)) return null;
  if (key === "finance.submit_payment_intent" && (FINANCE_ORG_COLLECTION_PROVIDERS as readonly string[]).includes(provider ?? "")) return "inflow";
  return FINANCE_ORG_ACTION_CLASS[key] as FinanceOrgActionClass;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Budsjettformen (migrasjon 178)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const FINANCE_BUDGET_PERIODS = ["month", "quarter", "year"] as const;
export type FinanceBudgetPeriod = (typeof FINANCE_BUDGET_PERIODS)[number];

/**
 * WP-SECFIX28 (D-534 b, JARVIS-141): SAMLET UTBETALINGSGRENSE. Samme tabell og eier-CLI som org-budsjettet, skilt ut med `kind`. En grense (`payout_cap`) gjelder hele org-en i ÉN valuta, teller alle utgående betalinger (ikke innkreving),
 * håndheves uavhengig av `JARVIS_MC_FINANCE_ORG`, og uten en aktiv DAGSGRENSE i valutaen nektes hver utgående betaling (fail closed). Migrasjon 302. Se docs/runbooks/WPSECFIX28_PAYOUT_CAP.md.
 */
export const FINANCE_BUDGET_KINDS = ["budget", "payout_cap"] as const;
export type FinanceBudgetKind = (typeof FINANCE_BUDGET_KINDS)[number];
/** Periodene en utbetalingsgrense kan ha (UTC-døgn og -kalendermåned). `day` er påkrevd; `month` er valgfri i tillegg. */
export const PAYOUT_CAP_PERIODS = ["day", "month"] as const;
export type PayoutCapPeriod = (typeof PAYOUT_CAP_PERIODS)[number];
/** `payout_cap_limit_required`/`payout_cap_limit_removal` (WP-SECFIX34): et kort uten dag-, uke- eller månedsgrense har ingen ramme å veie, og en slik grense kan ikke fjernes. */
export const PAYOUT_CAP_DENY_CODES = ["payout_cap_missing", "payout_cap_exceeded", "payout_cap_unreadable", "payout_cap_limit_required", "payout_cap_limit_removal"] as const;
export type PayoutCapDenyCode = (typeof PAYOUT_CAP_DENY_CODES)[number];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// WP-SECFIX34 (D-497): samme grense teller ØKT EKSPONERING fra forbruksgrenser (kortgrenser, annonsebudsjetter). Se docs/runbooks/WPSECFIX34_SPEND_CAPS.md.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Et grensesett i øre (1/100 av valutaen). Udefinert eller `null` = ikke satt. */
export interface SpendLimitSet {
  readonly dayOre?: bigint | null;
  readonly weekOre?: bigint | null;
  readonly monthOre?: bigint | null;
  readonly totalOre?: bigint | null;
}

/** Et annonsebudsjett slik det settes: det leverandøren har nå (lest ferskt) og det som blir. `before: null` = det gamle kan ikke leses (hele det nye teller). */
export interface AdSpendCapRequest {
  readonly tenantId: string;
  readonly memorySpaceId: MemorySpace;
  readonly toolId: string;
  readonly action: string;
  /** Stabil målstreng (kun id-er), f.eks. `googleads:<kunde>:campaign:<id>:budget`. */
  readonly subjectId: string;
  /** ISO 4217 slik leverandøren oppgir den; `null` = kan ikke leses (en økning nektes). */
  readonly currency: string | null;
  readonly before: SpendLimitSet | null;
  readonly after: SpendLimitSet;
  readonly actorPersonId?: string;
  readonly sessionId?: string;
  readonly deviceId?: string;
}

/** Reservasjonen for ett leverandørkall: `confirm` etter verifisert utførelse, `release` ved sikkert avslag, ellers `unknown` (reservasjonen beholdes). */
export interface SpendCapHold {
  confirm(): Promise<void>;
  release(): Promise<void>;
  unknown(): Promise<void>;
}

/** Porten annonseskriverne får injisert (finansmodulen implementerer den). `null` = ingen økning, ingenting å holde. Kaster et Jarvis-avslag når grensen ikke tillater økningen. */
export interface AdSpendCapPort {
  reserve(request: AdSpendCapRequest): Promise<SpendCapHold | null>;
}

export const FINANCE_BUDGET_STATUSES = ["active", "retired"] as const;
export type FinanceBudgetStatus = (typeof FINANCE_BUDGET_STATUSES)[number];

/** SAMME lukkede sett som `payment_intents_provider_check` (en test låser likheten). */
export const FINANCE_BUDGET_PROVIDERS = ["fiken", "stripe", "vipps", "neonomics"] as const;
export type FinanceBudgetProvider = (typeof FINANCE_BUDGET_PROVIDERS)[number];

/** Øvre grense for en budsjettgrense i minste enhet (10^15, godt innenfor `bigint` og sikre tall). */
export const FINANCE_BUDGET_MAX_LIMIT_MINOR = 1_000_000_000_000_000n;
export const FINANCE_BUDGET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const FINANCE_BUDGET_CATEGORY_RE = /^[0-9]{4}$/;
export const FINANCE_BUDGET_CURRENCY_RE = /^[A-Z]{3}$/;

/** Kontokode -> firesifret hovedkonto (`6000` eller `6000:10001`), ellers `null` (ukjent kategori). Databasespørringen speiler SAMME mønster (paritetstest). */
export const FINANCE_BUDGET_ACCOUNT_PATTERN = "^([0-9]{4})(?::[0-9]{1,10})?$";
const ACCOUNT_RE = new RegExp(FINANCE_BUDGET_ACCOUNT_PATTERN);

export function financeBudgetCategoryOf(accountCode: string): string | null {
  return ACCOUNT_RE.exec(accountCode)?.[1] ?? null;
}

const LimitSchema = z.bigint().gte(0n).lte(FINANCE_BUDGET_MAX_LIMIT_MINOR);

/** Én budsjettversjon slik den leses (bigint-kolonner gjort om til `bigint`, aldri til tall). */
export const FinanceBudgetSchema = z.object({
  tenant_id: z.string().min(1),
  budget_id: z.string().regex(FINANCE_BUDGET_ID_RE),
  version: z.number().int().positive(),
  business_unit_id: z.string().min(1).nullable(),
  provider: z.enum(FINANCE_BUDGET_PROVIDERS).nullable(),
  category: z.string().regex(FINANCE_BUDGET_CATEGORY_RE).nullable(),
  period: z.enum(FINANCE_BUDGET_PERIODS),
  currency: z.string().regex(FINANCE_BUDGET_CURRENCY_RE),
  hard_limit_minor: LimitSchema,
  soft_limit_minor: LimitSchema.nullable(),
  status: z.enum(FINANCE_BUDGET_STATUSES)
}).strict().refine((b) => b.soft_limit_minor === null || b.soft_limit_minor <= b.hard_limit_minor, { message: "soft_limit_above_hard_limit" });

export type FinanceBudget = z.infer<typeof FinanceBudgetSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Nektkoder, preflight-blokk, revisjon og signaler
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Interne nektkoder (revisjon og signaler). Klienten ser ALDRI disse, kun `clientSafeFinanceOrgReason`. */
export const FINANCE_ORG_DENY_CODES = [
  "budget_exceeded",
  "budget_currency_mismatch",
  "budget_scope_unsupported",
  "budget_category_unreadable",
  "budget_unreadable"
] as const;
export type FinanceOrgDenyCode = (typeof FINANCE_ORG_DENY_CODES)[number];

/** De to klientkodene: ingen beløp, grenser eller org-detaljer. */
export const FINANCE_ORG_CLIENT_CODES = ["finance_budget_exceeded", "finance_org_unavailable"] as const;
export type FinanceOrgClientCode = (typeof FINANCE_ORG_CLIENT_CODES)[number];

export function clientSafeFinanceOrgReason(code: FinanceOrgDenyCode): FinanceOrgClientCode {
  return code === "budget_exceeded" ? "finance_budget_exceeded" : "finance_org_unavailable";
}

/** Den tidlige, IKKE-autoritative kopien i `finance.check_submit_payment_intent` (`checks.org_finance`): kun klientkode, aldri interne koder, beløp eller grenser. */
export const FinanceOrgCheckBlockSchema = z.object({
  v: z.literal(1),
  mode: z.enum(["observe", "enforce"]),
  verdict: z.enum(["allow", "deny", "would_deny"]),
  code: z.enum(FINANCE_ORG_CLIENT_CODES).nullable()
}).strict();
export type FinanceOrgCheckBlock = z.infer<typeof FinanceOrgCheckBlockSchema>;

export const FINANCE_ORG_AUDIT_TYPES = ["finance_org.denied", "finance_org.would_deny", "finance_org.budget_published", "finance_org.budget_retired"] as const;
export type FinanceOrgAuditType = (typeof FINANCE_ORG_AUDIT_TYPES)[number];

export const FINANCE_ORG_SIGNAL_TYPES = ["budget_denied", "budget_soft_limit"] as const;
export type FinanceOrgSignalType = (typeof FINANCE_ORG_SIGNAL_TYPES)[number];

/** Signal (del c gjør dem om til hendelser i MC13a): faste felt og koder, ALDRI beløp, mottaker eller leverandørreferanse. */
export interface FinanceOrgSignal {
  readonly type: FinanceOrgSignalType;
  /** `preflight` = den tidlige kopien; `reservation` = den autoritative sjekken i reservasjonstransaksjonen. */
  readonly stage: "preflight" | "reservation";
  readonly mode: "observe" | "enforce";
  readonly tenant_id: string;
  readonly payment_intent_id: string;
  readonly code: FinanceOrgDenyCode | null;
  readonly budget_id?: string;
  readonly at_ms: number;
}

export interface FinanceOrgSignalSink {
  emit(signal: FinanceOrgSignal): void;
}
