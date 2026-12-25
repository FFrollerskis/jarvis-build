import type pg from "pg";
import { financeOrgConfigProblems, financeOrgMode, type FinanceOrgMode, type FinanceOrgSignal, type FinanceOrgSignalSink } from "@jarvis/contracts";
import { PgFinanceOrgAuditSink, probeFinanceBudgetSchema, type FinanceServiceOptions } from "@jarvis/finance";

/**
 * WP-MC10 (HF3 MC-10, D-497) del a: oppstarten av org-budsjettet i api- OG worker-prosessen, KUN med `JARVIS_MC_FINANCE_ORG=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per prosess, her (og i den rene kontrollen under).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, `serviceOptions` er tomt (spres inn i `new FinanceService(..)` uten effekt), så prosessen er identisk med main: ingen ny spørring, blokk, lås, revisjon eller signal.
 * UKJENT verdi (en skrivefeil, `Enforce`, `true`): api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien.
 * PÅ: sjekker at migrasjon 178 er kjørt (ellers stopper oppstarten) og gir `FinanceService` porten (modus, revisjonsmottaker og signalmottaker). Signalmottakeren er en strukturert loggline med faste felt (kun id-er og koder; aldri beløp,
 * mottaker eller referanse); ingen avhengighet til MC-13a (en senere produsent kan koble samme port til Security Event Plane).
 */
export interface FinanceOrgRuntime {
  readonly mode: FinanceOrgMode;
  readonly enabled: boolean;
  /** Spres inn som 15. argument til `new FinanceService(..)`: `{}` med flagget AV. */
  readonly serviceOptions: FinanceServiceOptions;
}

export const FINANCE_ORG_OFF: FinanceOrgRuntime = Object.freeze({ mode: "off", enabled: false, serviceOptions: Object.freeze({}) });

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class FinanceOrgConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`finance_org_config_invalid: ${problems.join(",")}`);
    this.name = "FinanceOrgConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_FINANCE_ORG må være off, observe eller enforce (docs/runbooks/WPMC10_FINANCE_ORG.md)";

/** Kun en lukket kode i loggen (aldri feiltekst, som kan bære database- eller radverdier): SQLSTATE når databasen gav en, ellers `unexpected_error`. */
const closedCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unexpected_error";
};

/** Ren kontroll av miljøet (ingen database): kaster `FinanceOrgConfigError` ved en ukjent verdi. AV og tom kaster aldri. */
export function assertFinanceOrgConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = financeOrgConfigProblems(env);
  if (problems.length > 0) throw new FinanceOrgConfigError(problems);
}

/** Signalmottakeren i produksjon: én strukturert loggline per signal, kun faste felt (lukket liste; ukjente felt følger aldri med). */
export class LoggingFinanceOrgSignalSink implements FinanceOrgSignalSink {
  constructor(private readonly log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))) {}

  emit(signal: FinanceOrgSignal): void {
    this.log({
      msg: "mc_finance_org_signal", type: signal.type, stage: signal.stage, mode: signal.mode, tenant_id: signal.tenant_id, payment_intent_id: signal.payment_intent_id, code: signal.code, at_ms: signal.at_ms,
      ...(signal.budget_id !== undefined ? { budget_id: signal.budget_id } : {})
    });
  }
}

export interface FinanceOrgStartupArgs {
  pool: pg.Pool;
  env?: Readonly<Record<string, string | undefined>>;
  role?: "api" | "worker";
  log?: (line: Record<string, unknown>) => void;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`financeOrgOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startFinanceOrg(args: FinanceOrgStartupArgs): Promise<FinanceOrgRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertFinanceOrgConfig(env);
  const mode = financeOrgMode(env);
  if (mode === "off") return FINANCE_ORG_OFF;
  // Migrasjon 178: tabellen finnes og er lesbar? En feil her (42P01/42501) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await probeFinanceBudgetSchema(args.pool);
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  log({ msg: "mc_finance_org_enabled", mode, role: args.role ?? "api" });
  return { mode, enabled: true, serviceOptions: { orgFinance: { mode, audit: new PgFinanceOrgAuditSink(args.pool), signals: new LoggingFinanceOrgSignalSink(log) } } };
}

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function financeOrgOrExit(pool: pg.Pool, env: Readonly<Record<string, string | undefined>> = process.env, role: "api" | "worker" = "api"): Promise<FinanceOrgRuntime> {
  try {
    return await startFinanceOrg({ pool, env, role });
  } catch (err) {
    if (err instanceof FinanceOrgConfigError) {
      console.error(JSON.stringify({ msg: "mc_finance_org_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      console.error(JSON.stringify({ msg: "mc_finance_org_startup_failed_refusing_to_start", code: closedCode(err), hint: "er migrasjon 178 kjørt? (docs/runbooks/WPMC10_FINANCE_ORG.md)" }));
    }
    process.exit(1);
  }
}
