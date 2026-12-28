// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  FINANCE_BUDGET_CATEGORY_RE, FINANCE_BUDGET_CURRENCY_RE, FINANCE_BUDGET_ID_RE, FINANCE_BUDGET_MAX_LIMIT_MINOR, FINANCE_BUDGET_PERIODS, FINANCE_BUDGET_PROVIDERS, FINANCE_ORG_COLLECTION_PROVIDERS, MC_FINANCE_ORG_ENV,
  PAYOUT_CAP_PERIODS, type FinanceBudgetKind, type FinanceBudgetPeriod, type FinanceBudgetProvider, type PayoutCapPeriod
} from "@jarvis/contracts";
import {
  financeBudgetTenantExists, listFinanceBudgets, publishFinanceBudgetVersion, type FinanceBudgetRecord, type PublishFinanceBudgetInput
} from "@jarvis/finance";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC10 (HF3 MC-10, D-497) del a: EIER-CLI for org-budsjetter på NAS, skilt fra prosess-inngangen (`finance-budget-main.ts`) slik at den kan testes uten å starte en prosess. Samme autoritet som `authority-policy`/`org-admin` (D-131): en
 * EKSPLISITT eier-handling på eierens egen maskin med ADMIN-databasetilgang. Runtime-rollen har kun SELECT på `finance_budgets`: budsjett skrives ALDRI av runtime, modell eller verktøy (ingen rute, intet verktøy).
 *
 * Kommandoer (første argument):
 *   show     --tenant <id>                                                                              les: siste versjon av hvert budsjett (skriver aldri)
 *   publish  --tenant <id> --budget <id> --period month|quarter|year --currency <ABC> --hard <minste enhet> [--soft <n>] [--provider p] [--category <4 sifre>] [--confirm <tenant_id>]
 *   publish  --tenant <id> --budget <id> --kind payout-cap --period day|month --currency <ABC> --hard <minste enhet> [--confirm <tenant_id>]   samlet utbetalingsgrense (WP-SECFIX28)
 *   retire   --tenant <id> --budget <id> [--confirm <tenant_id>]                                        ny versjon med status `retired` (ingen grense lenger fra budsjettet)
 *
 * Utbetalingsgrensen håndheves ALLTID, uavhengig av `JARVIS_MC_FINANCE_ORG`, og uten en aktiv dagsgrense i valutaen nektes hver utgående betaling. Den er org-bred: `--provider`, `--category` og `--soft` avvises.
 * Skrivende kommandoer er en DRY-RUN uten `--confirm`, og `--confirm` må være NØYAKTIG tenant-id-en. Ukjente flagg og duplikater avvises; hvert argument er ÉN streng. `--business-unit` avvises (L5: betalingsintensjonene har intet BU-attributt).
 * Modusen (`JARVIS_MC_FINANCE_ORG`) settes kun i api og worker, aldri i `migrate`-tjenesten der CLI-en kjører: den sier ærlig at modusen er ukjent her. Alt som skrives går gjennom `terminalSafe`.
 */
export interface FinanceBudgetIo {
  out(line: string): void;
  err(line: string): void;
}

export interface FinanceBudgetContext {
  /** Den konfigurerte eieren (aktøren i revisjon og `created_by`). */
  owner: { owner_person_id: string };
  /** ADMIN-pool (KUN admin kan skrive et budsjett: runtime-rollen har ikke INSERT). */
  pool: pg.Pool;
  io: FinanceBudgetIo;
}

export class FinanceBudgetUsageError extends Error {}

interface Spec {
  flags: readonly string[];
  required: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  show: { flags: ["tenant"], required: ["tenant"] },
  publish: { flags: ["tenant", "budget", "kind", "period", "currency", "hard", "soft", "provider", "category", "confirm"], required: ["tenant", "budget", "period", "currency", "hard"] },
  retire: { flags: ["tenant", "budget", "confirm"], required: ["tenant", "budget"] }
};

/** Utbetalingsleverandørene et budsjett faktisk kan gjelde: innkreving fra kunde telles og nektes aldri, så et slikt budsjett ville stått stille. */
const SPEND_PROVIDERS: readonly string[] = FINANCE_BUDGET_PROVIDERS.filter((p) => !(FINANCE_ORG_COLLECTION_PROVIDERS as readonly string[]).includes(p));
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,15})$/;
const BUSINESS_UNIT_REFUSAL = "--business-unit støttes ikke: betalingsintensjonene har intet BU-attributt, så et BU-budsjett kan ikke håndheves (WP-MC10 L5, DEFERRED). Uten et BU-attributt ville grensen stått stille uhåndhevet.";

export interface FinanceBudgetArgs {
  command: string;
  flags: Record<string, string>;
}

export function parseFinanceBudgetArgs(argv: readonly string[]): FinanceBudgetArgs {
  const [command, ...rest] = argv;
  const commands = Object.keys(SPECS).join(", ");
  if (command === undefined) throw new FinanceBudgetUsageError(`kommando mangler (${commands})`);
  const spec = Object.hasOwn(SPECS, command) ? SPECS[command] : undefined;
  if (spec === undefined) throw new FinanceBudgetUsageError(`ukjent kommando «${command.slice(0, 40)}» (${commands})`);
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new FinanceBudgetUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (key === "business-unit") throw new FinanceBudgetUsageError(BUSINESS_UNIT_REFUSAL);
    if (!spec.flags.includes(key)) throw new FinanceBudgetUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${spec.flags.map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new FinanceBudgetUsageError(`--${key} mangler verdi`);
    if (Object.hasOwn(flags, key)) throw new FinanceBudgetUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new FinanceBudgetUsageError(`--${key} er påkrevd for ${command}`);
  }
  validateValues(flags);
  return { command, flags };
}

/** `--kind`-verdiene (kun på kommandolinjen har grensen bindestrek). */
const KIND_FLAGS: Readonly<Record<string, FinanceBudgetKind>> = { budget: "budget", "payout-cap": "payout_cap" };

function validateValues(flags: Record<string, string>): void {
  const bad = (text: string): never => { throw new FinanceBudgetUsageError(text); };
  if (flags["tenant"] !== undefined && !ID_PATTERN.test(flags["tenant"])) bad("--tenant må være a-z, 0-9, bindestrek og understrek (2-64 tegn)");
  if (flags["budget"] !== undefined && !FINANCE_BUDGET_ID_RE.test(flags["budget"])) bad("--budget må være a-z, 0-9, bindestrek og understrek (1-64 tegn)");
  if (flags["kind"] !== undefined && !Object.hasOwn(KIND_FLAGS, flags["kind"])) bad(`--kind må være ${Object.keys(KIND_FLAGS).join(" eller ")}`);
  const cap = flags["kind"] !== undefined && KIND_FLAGS[flags["kind"]] === "payout_cap";
  const periods: readonly string[] = cap ? PAYOUT_CAP_PERIODS : FINANCE_BUDGET_PERIODS;
  if (flags["period"] !== undefined && !periods.includes(flags["period"])) bad(`--period må være ${periods.join(", ")}${cap ? "" : " (day gjelder kun --kind payout-cap)"}`);
  if (cap) {
    for (const key of ["provider", "category", "soft"]) if (flags[key] !== undefined) bad(`--${key} støttes ikke for en utbetalingsgrense (den gjelder hele org-en og har intet mykt tak)`);
  }
  if (flags["currency"] !== undefined && !FINANCE_BUDGET_CURRENCY_RE.test(flags["currency"])) bad("--currency må være tre store bokstaver (f.eks. NOK)");
  const provider = flags["provider"];
  if (provider !== undefined && (FINANCE_ORG_COLLECTION_PROVIDERS as readonly string[]).includes(provider)) bad(`--provider ${provider} er innkreving fra kunde (penger inn) og telles aldri mot et forbruksbudsjett; gyldige: ${SPEND_PROVIDERS.join(", ")}`);
  if (provider !== undefined && !SPEND_PROVIDERS.includes(provider)) bad(`--provider må være ${SPEND_PROVIDERS.join(", ")}`);
  if (flags["category"] !== undefined && !FINANCE_BUDGET_CATEGORY_RE.test(flags["category"])) bad("--category må være en firesifret hovedkonto");
  for (const key of ["hard", "soft"]) {
    const value = flags[key];
    if (value === undefined) continue;
    if (!AMOUNT_PATTERN.test(value) || BigInt(value) > FINANCE_BUDGET_MAX_LIMIT_MINOR) bad(`--${key} må være et helt tall i minste enhet (0 til ${FINANCE_BUDGET_MAX_LIMIT_MINOR})`);
  }
  if (flags["hard"] !== undefined && flags["soft"] !== undefined && BigInt(flags["soft"]) > BigInt(flags["hard"])) bad("--soft kan ikke være større enn --hard");
}

const MODE_NOTE = `MERK: ${MC_FINANCE_ORG_ENV} settes kun i api og worker, ikke i denne tjenesten (migrate): modusen er ukjent her. Budsjettet håndheves kun når api/worker kjører med enforce (observe reviderer, uten å endre noe; uten flagget har det ingen virkning). Se docs/runbooks/WPMC10_FINANCE_ORG.md.`;
const CAP_NOTE = "MERK: utbetalingsgrensen håndheves ALLTID av api/worker fra neste utbetaling (uavhengig av JARVIS_MC_FINANCE_ORG). Den gjelder pr UTC-døgn/-måned og teller utgående betalinger og refusjoner (aldri innkreving). Se docs/runbooks/WPSECFIX28_PAYOUT_CAP.md.";
const USAGE = `bruk: finance-budget-main.ts <${Object.keys(SPECS).join("|")}> --tenant <id> ... (dry-run uten --confirm; se docs/runbooks/WPMC10_FINANCE_ORG.md og WPSECFIX28_PAYOUT_CAP.md)`;

/** Én linje pr budsjett (minste enhet; ingen mottaker eller leverandørreferanse finnes i et budsjett). */
export function describeBudget(budget: FinanceBudgetRecord): string {
  const cap = budget.kind === "payout_cap" ? " UTBETALINGSGRENSE" : "";
  return `${budget.budget_id} v${budget.version} [${budget.status === "active" ? "aktiv" : "pensjonert"}]${cap} periode=${budget.period} valuta=${budget.currency} hardt=${budget.hard_limit_minor} mykt=${budget.soft_limit_minor ?? "-"} leverandør=${budget.provider ?? "alle"} kategori=${budget.category ?? "alle"}${budget.business_unit_id === null ? "" : " BU-scopet (NEKTER i enforce)"} av ${budget.created_by} ${budget.created_at.toISOString()}`;
}

const activeCaps = (current: readonly FinanceBudgetRecord[]): FinanceBudgetRecord[] => current.filter((b) => b.kind === "payout_cap" && b.status === "active");

/** Ren informasjon, aldri en blokkering: hva endringen gjør med utbetalingene i valutaen (siste gjenværende dagsgrense = alt nektes). */
export function payoutCapWarnings(next: Pick<PublishFinanceBudgetInput, "budget_id" | "period" | "currency" | "hard_limit_minor" | "status">, current: readonly FinanceBudgetRecord[]): string[] {
  const warnings: string[] = [];
  const others = activeCaps(current).filter((b) => b.budget_id !== next.budget_id && b.currency === next.currency);
  const otherDay = others.some((b) => b.period === "day");
  if (next.status === "active") {
    if (next.hard_limit_minor === 0n) warnings.push(`ADVARSEL: hardt tak 0 stopper ALLE utbetalinger i ${next.currency}.`);
    if (next.period !== "day" && !otherDay) warnings.push(`ADVARSEL: uten en dagsgrense (--period day) nektes alle utbetalinger i ${next.currency} uansett.`);
    if (others.some((b) => b.period === next.period)) warnings.push("MERK: flere aktive grenser for samme periode og valuta: den strengeste gjelder.");
    // Samme budsjett-id med ny valuta: den gamle valutaens dagsgrense forsvinner.
    const replaced = activeCaps(current).find((b) => b.budget_id === next.budget_id && b.period === "day" && b.currency !== next.currency);
    if (replaced !== undefined && !activeCaps(current).some((b) => b.budget_id !== next.budget_id && b.period === "day" && b.currency === replaced.currency)) {
      warnings.push(`ADVARSEL: ${next.budget_id} var eneste dagsgrense i ${replaced.currency}; etter endringen nektes ALLE utbetalinger i ${replaced.currency}.`);
    }
  } else if (next.period === "day" && !otherDay) {
    warnings.push(`ADVARSEL: uten dagsgrense nektes ALLE utbetalinger i ${next.currency}.`);
  }
  return warnings;
}

const overlaps = (a: { provider: string | null; category: string | null }, b: { provider: string | null; category: string | null }): boolean =>
  (a.provider === null || b.provider === null || a.provider === b.provider) && (a.category === null || b.category === null || a.category === b.category);

/** Ren informasjon, aldri en blokkering: hva publiseringen kommer til å gjøre med betalinger. */
export function budgetWarnings(next: Pick<PublishFinanceBudgetInput, "budget_id" | "provider" | "category" | "currency" | "hard_limit_minor">, current: readonly FinanceBudgetRecord[]): string[] {
  const warnings: string[] = [];
  for (const other of current) {
    if (other.kind === "payout_cap" || other.budget_id === next.budget_id || other.status !== "active" || other.currency === next.currency || !overlaps(other, next)) continue;
    warnings.push(`ADVARSEL: budsjettet ${other.budget_id} har valutaen ${other.currency} og overlapper omfanget: i enforce nektes ALLE betalinger i det felles omfanget, uansett valuta (ingen omregning).`);
  }
  if (next.hard_limit_minor === 0n) warnings.push("ADVARSEL: hardt tak 0 stopper ALLE betalinger i omfanget.");
  if (next.provider === null) {
    warnings.push(`MERK: uten --provider telles alle utbetalingsleverandører (${SPEND_PROVIDERS.join(", ")}), så en bankbetaling OG bokføringen av samme utgift kan telles to ganger. Vurder ett budsjett pr leverandør. Innkreving (${FINANCE_ORG_COLLECTION_PROVIDERS.join(", ")}) telles aldri.`);
  }
  if (next.category !== null && next.provider !== "fiken") {
    warnings.push("MERK: en kategori-grense krever en konto på formen 6000 eller 6000:10001. Betalinger med en annen kategorikode (tillatt hos andre enn Fiken) nektes i enforce (budget_category_unreadable).");
  }
  return warnings;
}

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runFinanceBudgetCli(argv: readonly string[], rawCtx: FinanceBudgetContext): Promise<number> {
  const ctx: FinanceBudgetContext = { ...rawCtx, io: { out: (line) => rawCtx.io.out(terminalSafe(line)), err: (line) => rawCtx.io.err(terminalSafe(line)) } };
  const { io, pool } = ctx;
  let args: FinanceBudgetArgs;
  try {
    args = parseFinanceBudgetArgs(argv);
  } catch (err) {
    if (!(err instanceof FinanceBudgetUsageError)) throw err;
    io.err(err.message);
    io.err(USAGE);
    return 2;
  }
  const tenant = args.flags["tenant"] as string;
  const confirm = args.flags["confirm"];
  if (confirm !== undefined && confirm !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant})`);
    return 2;
  }
  if (!(await financeBudgetTenantExists(pool, tenant))) {
    io.err(`${tenant} finnes ikke`);
    return 3;
  }
  const current = await listFinanceBudgets(pool, tenant);
  if (args.command === "show") return show(ctx, tenant, current);

  const budgetId = args.flags["budget"] as string;
  const latest = current.find((budget) => budget.budget_id === budgetId);
  let next: PublishFinanceBudgetInput;
  if (args.command === "retire") {
    if (latest === undefined) {
      io.err(`${tenant} har ikke budsjettet ${budgetId}`);
      return 3;
    }
    if (latest.status === "retired") {
      io.err(`${budgetId} er allerede pensjonert (versjon ${latest.version})`);
      return 3;
    }
    next = {
      tenant_id: tenant, budget_id: budgetId, kind: latest.kind, provider: latest.provider as FinanceBudgetProvider | null, category: latest.category, period: latest.period, currency: latest.currency,
      hard_limit_minor: latest.hard_limit_minor, soft_limit_minor: latest.soft_limit_minor, status: "retired", actor_person_id: ctx.owner.owner_person_id
    };
  } else {
    const soft = args.flags["soft"];
    const kind: FinanceBudgetKind = KIND_FLAGS[args.flags["kind"] ?? "budget"] as FinanceBudgetKind;
    if (latest !== undefined && latest.kind !== kind) {
      io.err(`${budgetId} er av en annen type (${latest.kind === "payout_cap" ? "payout-cap" : "budget"}); et budsjett-id bytter aldri type - bruk en annen --budget`);
      return 3;
    }
    next = {
      tenant_id: tenant, budget_id: budgetId, kind, provider: (args.flags["provider"] as FinanceBudgetProvider | undefined) ?? null, category: args.flags["category"] ?? null,
      period: args.flags["period"] as FinanceBudgetPeriod | PayoutCapPeriod, currency: args.flags["currency"] as string, hard_limit_minor: BigInt(args.flags["hard"] as string),
      soft_limit_minor: soft === undefined ? null : BigInt(soft), status: "active", actor_person_id: ctx.owner.owner_person_id
    };
  }
  const cap = next.kind === "payout_cap";
  const version = (latest?.version ?? 0) + 1;
  io.out("");
  io.out(`${args.command === "retire" ? "Pensjonering" : "Publisering"} for ${tenant}: ${cap ? "utbetalingsgrense" : "budsjett"} ${budgetId}, versjon ${version} (minste enhet)`);
  io.out(`    periode=${next.period} valuta=${next.currency} hardt=${next.hard_limit_minor} mykt=${next.soft_limit_minor ?? "-"} leverandør=${next.provider ?? "alle"} kategori=${next.category ?? "alle"} status=${next.status}`);
  if (latest !== undefined) io.out(`  forrige: ${describeBudget(latest)}`);
  if (cap) for (const warning of payoutCapWarnings(next, current)) io.out(`  ${warning}`);
  else if (next.status === "active") for (const warning of budgetWarnings(next, current)) io.out(`  ${warning}`);
  io.out(`  ${cap ? CAP_NOTE : MODE_NOTE}`);
  if (confirm === undefined) {
    io.out(`  DRY-RUN: ingenting er skrevet. Kjør igjen med --confirm ${tenant} for å utføre.`);
    io.out("");
    return 0;
  }
  const outcome = await publishFinanceBudgetVersion(pool, next);
  if (!outcome.ok) {
    io.err(`avvist: ${outcome.code} (${outcome.code === "kind_conflict" ? "budsjett-id-en har en annen type" : "en samtidig publisering vant; kjør show og prøv igjen"})`);
    return 3;
  }
  io.out(`  Utført: versjon ${outcome.version}. Revisjon: ${next.status === "retired" ? "finance_org.budget_retired" : "finance_org.budget_published"}.`);
  io.out("");
  return 0;
}

function show(ctx: FinanceBudgetContext, tenant: string, current: readonly FinanceBudgetRecord[]): number {
  const { io } = ctx;
  io.out("");
  io.out(`Org-budsjetter og utbetalingsgrenser for ${tenant} (beløp i minste enhet):`);
  if (current.length === 0) io.out("  ingen budsjett (og ingen utbetalingsgrense).");
  for (const budget of current) io.out(`  ${describeBudget(budget)}`);
  const withDay = new Set(activeCaps(current).filter((b) => b.period === "day").map((b) => b.currency));
  if (withDay.size === 0) io.out("  MERK: ingen aktiv dagsgrense (--kind payout-cap --period day): utgående betalinger nektes (fail closed).");
  else {
    // WP-SYSFIX1: pr valuta. En valuta med noen annen grense (måned, pensjonert dagsgrense, vanlig budsjett) men uten aktiv dagsgrense får ellers ingen beskjed om at betalingene i den nektes.
    const configured = new Set(current.filter((b) => b.status === "active" || b.kind === "payout_cap").map((b) => b.currency));
    for (const currency of [...configured].filter((c) => !withDay.has(c)).sort()) {
      io.out(`  MERK: ingen aktiv dagsgrense i ${currency} (--kind payout-cap --period day): utgående betalinger i ${currency} nektes (fail closed).`);
    }
  }
  io.out(`  ${MODE_NOTE}`);
  io.out("");
  return 0;
}
