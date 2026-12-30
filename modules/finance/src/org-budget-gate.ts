import type pg from "pg";
import {
  clientSafeFinanceOrgReason,
  type FinanceOrgCheckBlock, type FinanceOrgDenyCode, type FinanceOrgSignal, type FinanceOrgSignalSink, type PayoutCapDenyCode
} from "@jarvis/contracts";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { PolicyDeniedError } from "@jarvis/tool-gateway";
import { WallesterAmountUnitError } from "./card-types.ts";
import type { BudgetJudgement } from "./org-budget.ts";
import { judgeOrgBudget, judgePayoutCap, lockOrgBudget, lockPayoutCap, type BudgetIntent, type PayoutCandidate } from "./org-budget-store.ts";

/**
 * WP-MC10 del a: PORTEN mellom finanstjenesten og org-budsjettet. Uten porten (flagget `JARVIS_MC_FINANCE_ORG` AV) skjer INGEN spørring, blokk, lås, revisjon eller signal. Dette er ikke en ny pengeport (L1): den sitter inne i den
 * eksisterende reservasjonstransaksjonen i `FinanceService.submitPaymentIntent`, etter nødbryteren og de andre vaktene, og kan bare skjerpe. `observe` vurderer og reviderer, men endrer aldri utfallet.
 * WP-SECFIX28: utbetalingsgrensen (`assertPayoutCap`) er IKKE bak flagget og gjelder alltid.
 */

/** Revisjonsraden for et avslag (eller et `observe`-avslag): faste felt og koder, ALDRI beløp, grense, mottaker eller leverandørreferanse. */
export interface FinanceOrgAuditRecord {
  readonly type: "finance_org.denied" | "finance_org.would_deny";
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id?: string;
  readonly device_id?: string;
  readonly payment_intent_id: string;
  readonly code: FinanceOrgDenyCode;
  readonly budget_id?: string;
  readonly version?: number;
}

export interface FinanceOrgAuditSink {
  record(record: FinanceOrgAuditRecord): Promise<void>;
}

/** Egen transaksjon UTENFOR reservasjonen: raden overlever at reservasjonen rulles tilbake eller nektes. */
export class PgFinanceOrgAuditSink implements FinanceOrgAuditSink {
  constructor(private readonly pool: pg.Pool) {}

  async record(record: FinanceOrgAuditRecord): Promise<void> {
    await withTenantTransaction(this.pool, record.tenant_id, (client) =>
      writeAudit(client, {
        tenant_id: record.tenant_id, person_id: record.person_id,
        ...(record.session_id !== undefined ? { session_id: record.session_id } : {}),
        ...(record.device_id !== undefined ? { device_id: record.device_id } : {})
      }, {
        type: record.type, decision: record.type === "finance_org.denied" ? "deny" : "would_deny", reason: record.code,
        tool_id: "finance", action: "submit_payment_intent", capability_class: "D",
        payload: {
          code: record.code, payment_intent_id: record.payment_intent_id,
          ...(record.budget_id !== undefined ? { budget_id: record.budget_id } : {}),
          ...(record.version !== undefined ? { version: record.version } : {})
        }
      })
    );
  }
}

export interface FinanceOrgPort {
  readonly mode: "observe" | "enforce";
  readonly audit: FinanceOrgAuditSink;
  readonly signals: FinanceOrgSignalSink;
}

/** Jarvis' eget avslag (ikke en leverandørfeil: connector-helsen røres ikke). Meldingen er KUN klientkoden; den interne koden er i `denyCode`. */
export class FinanceOrgBudgetDeniedError extends PolicyDeniedError {
  constructor(readonly denyCode: FinanceOrgDenyCode) {
    super(clientSafeFinanceOrgReason(denyCode));
    this.name = "FinanceOrgBudgetDeniedError";
  }
}

/** Hva et avslag gjelder, for teksten: en utbetaling, et kort eller et annonsebudsjett. */
export type PayoutCapWording = "payout" | "card" | "ad_budget";

/** Meldingene holdes under gatewayens 80 tegn (`tool_failed:` klipper der). Valutaen er trygg å vise; beløp og grense vises aldri. */
function payoutCapText(code: PayoutCapDenyCode, currency: string, wording: PayoutCapWording): string {
  const payout = wording === "payout";
  switch (code) {
    case "payout_cap_missing":
      return `payout_cap_missing: ingen dagsgrense for ${currency} - ${payout ? "utbetalingen er" : "endringen er"} ikke sendt`;
    case "payout_cap_exceeded":
      return `payout_cap_exceeded: utbetalingsgrensen for ${currency} er nådd - ${payout ? "" : "endringen "}ikke sendt`;
    case "payout_cap_unreadable":
      return "payout_cap_unreadable: utbetalingsgrensen kan ikke leses - ikke sendt";
    case "payout_cap_limit_required":
      return wording === "ad_budget" ? "payout_cap_limit_required: budsjettet har ingen ramme - ikke sendt" : "payout_cap_limit_required: sett en dag-, uke- eller månedsgrense på kortet";
    case "payout_cap_limit_removal":
      return "payout_cap_limit_removal: grensen kan ikke fjernes - sett et høyere tall";
  }
}

/** WP-SECFIX28: Jarvis' eget avslag av en utbetaling eller økt ramme (ikke en leverandørfeil: connector-helsen røres ikke). Kastes INNE i reservasjonstransaksjonen, før noe leverandørkall. */
export class FinancePayoutCapError extends PolicyDeniedError {
  constructor(readonly denyCode: PayoutCapDenyCode, readonly currency: string, wording: PayoutCapWording = "payout") {
    super(payoutCapText(denyCode, currency.slice(0, 3), wording));
    this.name = "FinancePayoutCapError";
  }
}

/** Hva et avslag fra utbetalingsgrensen gjaldt (kun pekere, aldri beløp, grense, mottaker eller leverandørreferanse). */
export interface PayoutCapSubject {
  readonly tenantId: string;
  readonly toolId: string;
  readonly action: string;
  readonly subjectKind: "payment_intent" | "stripe_refund" | "vipps_refund" | "card" | "ad_budget";
  readonly subjectId: string;
  readonly actorPersonId?: string;
  readonly sessionId?: string;
  readonly deviceId?: string;
}

/** WP-SYSFIX1: aktør og sporing til et refusjonsavslag (samme regel som `orgBudgetSubject`: den betrodde identiteten når den finnes). */
export function payoutCapSubject(
  base: Pick<PayoutCapSubject, "tenantId" | "toolId" | "action" | "subjectKind" | "subjectId">,
  actorPersonId: string | undefined,
  correlation: { personId?: string; sessionId?: string; deviceId?: string } | undefined
): PayoutCapSubject {
  const actor = correlation?.personId ?? actorPersonId;
  return {
    ...base,
    ...(actor !== undefined ? { actorPersonId: actor } : {}),
    ...(correlation?.sessionId !== undefined ? { sessionId: correlation.sessionId } : {}),
    ...(correlation?.deviceId !== undefined ? { deviceId: correlation.deviceId } : {})
  };
}

/**
 * Kjører reservasjonen og reviderer et avslag fra utbetalingsgrensen (`finance.payout_cap_denied`) eller fra den ukjente beløpsenheten hos kortleverandøren (`finance.card_limit_unit_denied`, WP-SECFIX34)
 * ETTER at transaksjonen er rullet tilbake, i en egen transaksjon (raden overlever). En feil i revisjonsskriveren endrer aldri avgjørelsen.
 */
export async function auditingPayoutCap<T>(pool: pg.Pool, subject: PayoutCapSubject, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof FinancePayoutCapError || err instanceof WallesterAmountUnitError) {
      const capped = err instanceof FinancePayoutCapError;
      try {
        await withTenantTransaction(pool, subject.tenantId, (client) =>
          writeAudit(client, {
            tenant_id: subject.tenantId, person_id: subject.actorPersonId ?? "system",
            ...(subject.sessionId !== undefined ? { session_id: subject.sessionId } : {}),
            ...(subject.deviceId !== undefined ? { device_id: subject.deviceId } : {})
          }, {
            type: capped ? "finance.payout_cap_denied" : "finance.card_limit_unit_denied", decision: "deny", reason: err.denyCode, tool_id: subject.toolId, action: subject.action, capability_class: "D",
            payload: { code: err.denyCode, ...(err instanceof FinancePayoutCapError ? { currency: err.currency } : {}), subject_kind: subject.subjectKind, subject_id: subject.subjectId }
          })
        );
      } catch {
        console.error(JSON.stringify({ msg: "finance_payout_cap_audit_write_failed" }));
      }
    }
    throw err;
  }
}

/**
 * WP-SECFIX28 (D-534 b): den samlede utbetalingsgrensen, AUTORITATIVT i reservasjonstransaksjonen rett før reservasjonen. Låsen holdes til commit, så to samtidige utbetalinger aldri begge slipper gjennom samme rest.
 * Kaster ved avslag (transaksjonen rulles tilbake: ingenting reserveres og ingen leverandør kalles). Ingen flagg og ingen `observe`: gjelder alle utgående betalinger.
 */
export async function assertPayoutCap(client: pg.PoolClient, tenantId: string, candidate: PayoutCandidate): Promise<void> {
  await lockPayoutCap(client, tenantId, candidate.currency);
  const code = await judgePayoutCap(client, tenantId, candidate);
  if (code !== null) throw new FinancePayoutCapError(code, candidate.currency);
}

/** Hvem og hva avgjørelsen gjelder (kun pekere). */
export interface OrgBudgetSubject {
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly actorPersonId?: string;
  readonly sessionId?: string;
  readonly deviceId?: string;
}

/** Aktøren er den betrodde identiteten når den finnes, ellers `actorPersonId` (som gatewayen uansett krever lik identiteten). */
export function orgBudgetSubject(
  tenantId: string, paymentIntentId: string, actorPersonId: string | undefined, correlation: { personId?: string; sessionId?: string; deviceId?: string } | undefined
): OrgBudgetSubject {
  const actor = correlation?.personId ?? actorPersonId;
  return {
    tenantId, paymentIntentId,
    ...(actor !== undefined ? { actorPersonId: actor } : {}),
    ...(correlation?.sessionId !== undefined ? { sessionId: correlation.sessionId } : {}),
    ...(correlation?.deviceId !== undefined ? { deviceId: correlation.deviceId } : {})
  };
}

/** Et signal som ikke kan sendes endrer aldri avgjørelsen. */
function emit(org: FinanceOrgPort, signal: FinanceOrgSignal): void {
  try {
    org.signals.emit(signal);
  } catch {
    console.error(JSON.stringify({ msg: "finance_org_signal_failed", type: signal.type }));
  }
}

/** AUTORITATIV vurdering i reservasjonstransaksjonen: tenantlåsen FØR lesingen, så to samtidige innsendinger aldri begge slipper gjennom samme rest. */
export async function reserveAgainstOrgBudget(client: pg.PoolClient, tenantId: string, intent: BudgetIntent): Promise<BudgetJudgement> {
  await lockOrgBudget(client, tenantId);
  return judgeOrgBudget(client, tenantId, intent);
}

/** IKKE-autoritativ kopi til forhåndsvisningen (`checks.org_finance`): ingen lås, ingen revisjon, kun klientkode. */
export async function preflightOrgBudget(client: pg.PoolClient, org: FinanceOrgPort, tenantId: string, intent: BudgetIntent): Promise<FinanceOrgCheckBlock> {
  const judged = await judgeOrgBudget(client, tenantId, intent);
  if (judged.kind === "allow") return { v: 1, mode: org.mode, verdict: "allow", code: null };
  const { code, budgetId } = judged.refusal;
  emit(org, {
    type: "budget_denied", stage: "preflight", mode: org.mode, tenant_id: tenantId, payment_intent_id: intent.payment_intent_id, code,
    ...(budgetId !== undefined ? { budget_id: budgetId } : {}), at_ms: Date.now()
  });
  return { v: 1, mode: org.mode, verdict: org.mode === "enforce" ? "deny" : "would_deny", code: clientSafeFinanceOrgReason(code) };
}

/**
 * Kjører reservasjonstransaksjonen og rapporterer budsjettvurderingen ETTER at den er commitet eller rullet tilbake (aldri en ekstra tilkobling mens reservasjonen holder radlåsen). Uten port er dette kun `run()`.
 */
export async function reportingOrgBudget<T>(org: FinanceOrgPort | undefined, judgements: readonly BudgetJudgement[], subject: OrgBudgetSubject, run: () => Promise<T>): Promise<T> {
  let committed = false;
  try {
    const result = await run();
    committed = true;
    return result;
  } finally {
    const [judged] = judgements;
    if (org !== undefined && judged !== undefined) await reportOrgBudget(org, judged, subject, committed);
  }
}

/**
 * Etter transaksjonen: avslag (og `observe`-avslag) revideres og signaliseres; kryssede myke tak signaliseres KUN når reservasjonen ble committet. En feil i revisjonsskriveren endrer aldri avgjørelsen (den logges som en kode).
 */
async function reportOrgBudget(org: FinanceOrgPort, judged: BudgetJudgement, subject: OrgBudgetSubject, committed: boolean): Promise<void> {
  const base = { stage: "reservation" as const, mode: org.mode, tenant_id: subject.tenantId, payment_intent_id: subject.paymentIntentId };
  if (judged.kind === "allow") {
    if (!committed) return;
    for (const soft of judged.softCrossed) emit(org, { ...base, type: "budget_soft_limit", code: null, budget_id: soft.budgetId, at_ms: Date.now() });
    return;
  }
  const { code, budgetId, version } = judged.refusal;
  emit(org, { ...base, type: "budget_denied", code, ...(budgetId !== undefined ? { budget_id: budgetId } : {}), at_ms: Date.now() });
  try {
    await org.audit.record({
      type: org.mode === "enforce" ? "finance_org.denied" : "finance_org.would_deny",
      tenant_id: subject.tenantId, person_id: subject.actorPersonId ?? "system",
      ...(subject.sessionId !== undefined ? { session_id: subject.sessionId } : {}),
      ...(subject.deviceId !== undefined ? { device_id: subject.deviceId } : {}),
      payment_intent_id: subject.paymentIntentId, code,
      ...(budgetId !== undefined ? { budget_id: budgetId } : {}),
      ...(version !== undefined ? { version } : {})
    });
  } catch {
    console.error(JSON.stringify({ msg: "finance_org_audit_write_failed" }));
  }
}
