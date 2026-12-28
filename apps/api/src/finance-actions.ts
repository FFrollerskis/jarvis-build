// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { findCardCharacterProblem } from "@jarvis/core";
import {
  isSupportedPaymentCurrency,
  isUnconfirmedOutcomeReason,
  parseSubmitChildCheck,
  parseSubmitIntentCheck,
  summarizeSubmitChild,
  summarizeSubmitPaymentIntent,
  validateSubmitPaymentIntent,
  validateSubmitStripeRefund,
  validateSubmitVippsCapture,
  validateSubmitVippsRefund,
  type ToolGateway
} from "@jarvis/tool-gateway";

/**
 * WP-F1 (D-462, Q-47 a): EIERENS VEI TIL PENGEHANDLINGENE. De fire handlingene (`finance.submit_payment_intent`, `finance_stripe.submit_refund`,
 * `finance_vipps.submit_capture`/`submit_refund`) står på INGEN modellflate og kan ikke utføres av modellen. Eieren når dem slik:
 *   1. `POST /finance/actions` `preview`: fersk, redigert tilstandslesing + målvalidering - «kan dette sendes nå, og hvorfor ikke?» (ingen mutasjon).
 *   2. `POST /finance/actions` `request`: samme validering; er den OK opprettes en BUNDET, engangs, utløpende bekreftelse (`ConfirmationStore.requestPending`) for
 *      NØYAKTIG dette kallet. Ingenting utføres.
 *   3. `POST /confirmations` `decide approve`: eieren godkjenner med en enhetssignert økt (step-up) - først da kjører det lagrede kallet gjennom ToolGateway
 *      (klasse D-pipelinen: ny fersk lesing + validering, reservasjon, leverandørkall med Idempotency-Key, readback, varsel) med bekreftelses-id som idempotensnøkkel.
 * Step-up kreves i alle tre trinn (preview/request/approve) OG håndheves på nytt av ToolGateway selv (`ToolDefinition.step_up_required`).
 * Bekreftelsen er i tillegg BUNDET til beløp, valuta og mottaker-digest slik eieren så dem (`expected_*`, utledet fra den ferske tilstandslesingen - aldri fra klienten), og pengekolonnene
 * er uforanderlige på databasenivå (migrasjon 101): en intensjon kan ikke endres mellom forespørsel og godkjenning, og hvis den likevel var endret avvises utførelsen før noe sendes.
 * Denne filen er bevisst ren logikk uten I/O utover gateway-lesingen - ruten i `server.ts` eier HTTP, grant og step-up.
 */

export interface FinanceMoneyActionSpec {
  readonly tool_id: string;
  readonly action: string;
  /** Navnet på id-parameteren handlingen retter seg mot (aldri en fri nøkkel fra klienten). */
  readonly idParam: "payment_intent_id" | "refund_id" | "capture_id";
  /** Den ferske, read-only tilstandslesingen (klasse A) som både forhåndsvisning og klasse D-preflight bygger på. */
  readonly checkAction: string;
  readonly validate: (data: JsonValue, parameters: Record<string, JsonValue>) => string | null;
  readonly summarize: (data: JsonValue | null) => string | null;
  /** Kun intensjoner kan ha en mulig duplikat som eieren kvitterer for. */
  readonly acceptsDuplicateAck: boolean;
}

export const FINANCE_MONEY_ACTIONS: ReadonlyArray<FinanceMoneyActionSpec> = [
  { tool_id: "finance", action: "submit_payment_intent", idParam: "payment_intent_id", checkAction: "check_submit_payment_intent", validate: validateSubmitPaymentIntent, summarize: (state) => summarizeSubmitPaymentIntent(state, { includeMaskedReference: true }), acceptsDuplicateAck: true },
  { tool_id: "finance_stripe", action: "submit_refund", idParam: "refund_id", checkAction: "check_submit_refund", validate: validateSubmitStripeRefund, summarize: summarizeSubmitChild, acceptsDuplicateAck: false },
  { tool_id: "finance_vipps", action: "submit_capture", idParam: "capture_id", checkAction: "check_submit_capture", validate: validateSubmitVippsCapture, summarize: summarizeSubmitChild, acceptsDuplicateAck: false },
  { tool_id: "finance_vipps", action: "submit_refund", idParam: "refund_id", checkAction: "check_submit_refund", validate: validateSubmitVippsRefund, summarize: summarizeSubmitChild, acceptsDuplicateAck: false }
];

/** Handlingene ruten `POST /finance/actions` tilbyr - hardkodet, aldri «alt finance.* tilbyr». `reconciliation_status` er en ren lesing av avstemmingsrapporten. */
export const FINANCE_ACTION_ROUTE_ACTIONS = ["preview", "request", "reconciliation_status"] as const;
export type FinanceActionRouteAction = (typeof FINANCE_ACTION_ROUTE_ACTIONS)[number];
/** WP-WIRE-FIN: finnes KUN når `JARVIS_FINANCE_OWNER_PAYMENTS=on` med kanalbinding (ellers `action_not_allowed`, som en ukjent action). Krever i tillegg kanalen `web`. */
export const FINANCE_CREATE_ROUTE_ACTION = "create_payment_intent";
export const FINANCE_OWNER_PAYMENTS_ENV = "JARVIS_FINANCE_OWNER_PAYMENTS";

/** Flagget er KUN eksakt `on` (etter trim). `env` MÅ være den portstyrte kopien fra `applyStepUpBindingGate`: uten kanalbinding er flagget fjernet derfra. */
export function financeOwnerPaymentsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[FINANCE_OWNER_PAYMENTS_ENV]?.trim() === "on";
}

export function financeMoneyActionSpec(tool: string): FinanceMoneyActionSpec | undefined {
  return FINANCE_MONEY_ACTIONS.find((s) => `${s.tool_id}.${s.action}` === tool);
}

export function isFinanceMoneyAction(tool_id: string, action: string): boolean {
  return FINANCE_MONEY_ACTIONS.some((s) => s.tool_id === tool_id && s.action === action);
}

/** Id-er i denne modulen er `fin-pi-<uuid>`/`fin-rf-<uuid>`/`fin-vc-<uuid>`/`fin-vr-<uuid>` - tillat et trygt tegnsett og en fornuftig lengde, aldri fri tekst. */
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export interface ParsedFinanceActionRequest {
  readonly spec: FinanceMoneyActionSpec;
  readonly targetId: string;
  readonly confirmPossibleDuplicateOf: string[];
}

/** Streng validering av `parameters` i forespørselen: nøyaktig `tool`, riktig id-parameter og (for intensjoner) valgfri duplikat-kvittering. Alt annet avvises. */
export function parseFinanceActionRequest(parameters: Record<string, unknown>): { ok: true; request: ParsedFinanceActionRequest } | { ok: false; reason: string } {
  const tool = parameters["tool"];
  if (typeof tool !== "string") return { ok: false, reason: "tool_required" };
  const spec = financeMoneyActionSpec(tool);
  if (!spec) return { ok: false, reason: "tool_not_allowed" };
  const allowed = new Set<string>(["tool", spec.idParam, ...(spec.acceptsDuplicateAck ? ["confirm_possible_duplicate_of"] : [])]);
  for (const key of Object.keys(parameters)) if (!allowed.has(key)) return { ok: false, reason: `unknown_parameter:${key.slice(0, 40).replace(/[^A-Za-z0-9_.:-]/g, "_")}` };
  const target = parameters[spec.idParam];
  if (typeof target !== "string" || !TARGET_ID.test(target)) return { ok: false, reason: `${spec.idParam}_invalid` };
  const ack = parameters["confirm_possible_duplicate_of"];
  let confirm: string[] = [];
  if (ack !== undefined) {
    if (!Array.isArray(ack) || ack.length > 10 || !ack.every((x) => typeof x === "string" && TARGET_ID.test(x))) return { ok: false, reason: "confirm_possible_duplicate_of_invalid" };
    confirm = [...new Set(ack as string[])];
  }
  return { ok: true, request: { spec, targetId: target, confirmPossibleDuplicateOf: confirm } };
}

/**
 * WP-F1 (D-462): eierens BUNDNE forventning - beløp, valuta og mottaker-digest slik de står i den ferske tilstandslesingen eieren ser i forhåndsvisningen. Den følger med i den
 * bundne bekreftelsen (inngår i kall-fingeravtrykket), og klasse D-pipelinen sammenligner den med en NY tilstandslesing ved utførelsen (`boundExpectationReason`): endres beløp eller
 * mottaker mellom forespørsel og godkjenning, avvises utførelsen FØR noe reserveres eller sendes. Klienten kan aldri oppgi disse selv (ruten avviser `expected_*` som ukjent parameter).
 */
export interface BoundExpectation {
  readonly expected_amount_ore: number;
  readonly expected_currency: string;
  readonly expected_recipient: string;
}

/** `null` når tilstanden ikke bærer beløp/valuta/mottaker-digest - da kan ingen bekreftelse opprettes (fail-closed). */
export function boundExpectationFromState(spec: Pick<FinanceMoneyActionSpec, "idParam">, state: JsonValue): BoundExpectation | null {
  if (spec.idParam === "payment_intent_id") {
    const check = parseSubmitIntentCheck(state);
    const pi = check?.payment_intent;
    if (!pi || !pi.recipient_digest) return null;
    return { expected_amount_ore: pi.amount_ore, expected_currency: pi.currency, expected_recipient: pi.recipient_digest };
  }
  const check = parseSubmitChildCheck(state);
  if (!check || !check.parent || !check.parent.recipient_digest) return null;
  return { expected_amount_ore: check.child.amount_ore, expected_currency: check.child.currency, expected_recipient: check.parent.recipient_digest };
}

/** Parametrene til selve pengehandlingen - `tenant_id` kommer ALLTID fra den autentiserte identiteten, aldri fra klienten. */
export function moneyActionParameters(
  identity: Pick<IdentityContext, "tenant_id">, request: ParsedFinanceActionRequest, binding?: BoundExpectation | null
): Record<string, JsonValue> {
  return {
    tenant_id: identity.tenant_id,
    [request.spec.idParam]: request.targetId,
    ...(request.confirmPossibleDuplicateOf.length > 0 ? { confirm_possible_duplicate_of: request.confirmPossibleDuplicateOf } : {}),
    ...(binding ? { expected_amount_ore: binding.expected_amount_ore, expected_currency: binding.expected_currency, expected_recipient: binding.expected_recipient } : {})
  };
}

export type FinanceActionPreview =
  | { ok: true; state: JsonValue; reason: string | null; summary: string | null; binding: BoundExpectation | null }
  | { ok: false; kind: "not_found" | "read_failed"; reason: string };

/**
 * Fersk tilstandslesing + målvalidering for en pengehandling, kjørt gjennom SAMME ToolGateway som all annen utførelse (policy, audit). Ren lesing (klasse A).
 * `reason === null` betyr at handlingen kan sendes nå; ellers er det den samme årsakskoden klasse D-pipelinen ville avvist med (`preflight_invalid:<reason>`).
 */
export async function previewFinanceAction(
  gateway: Pick<ToolGateway, "execute">, identity: IdentityContext, request: ParsedFinanceActionRequest
): Promise<FinanceActionPreview> {
  const read = await gateway.execute({
    identity, tool_id: request.spec.tool_id, action: request.spec.checkAction,
    parameters: { tenant_id: identity.tenant_id, [request.spec.idParam]: request.targetId }
  });
  if (!read.ok) return { ok: false, kind: "read_failed", reason: read.reason };
  if (read.data === undefined || read.data === null) return { ok: false, kind: "not_found", reason: "target_not_found" };
  // Forhåndsvisningen validerer med SAMME bundne forventning som bekreftelsen vil bære (utledet fra tilstanden selv) - så vi viser nøyaktig det pipelinen vil avgjøre ved utførelsen.
  const binding = boundExpectationFromState(request.spec, read.data);
  const parameters = moneyActionParameters(identity, request, binding);
  let reason: string | null;
  try {
    reason = request.spec.validate(read.data, parameters);
  } catch {
    reason = "validator_error";
  }
  return { ok: true, state: read.data, reason: reason === null ? null : reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 80), summary: request.spec.summarize(read.data), binding };
}

/**
 * WP-F1 (UA-6): avstemmingsrapporten til eieren - `finance.get_reconciliation_status` (klasse A, ren lesing) gjennom SAMME ToolGateway. `tenant_id` kommer fra den autentiserte
 * identiteten. Holdt her (ikke inline i ruten) slik at ruten aldri selv kaller `gateway.execute` (kildevakten i `wpf1-finance-actions-route.test.ts`).
 */
export async function readReconciliationStatus(
  gateway: Pick<ToolGateway, "execute">, identity: IdentityContext
): Promise<{ ok: true; data: JsonValue } | { ok: false; reason: string }> {
  const read = await gateway.execute({ identity, tool_id: "finance", action: "get_reconciliation_status", parameters: { tenant_id: identity.tenant_id } });
  return read.ok ? { ok: true, data: read.data ?? null } : { ok: false, reason: read.reason };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// WP-WIRE-FIN (hull 1): eierens OPPRETTELSE av en betalingsintensjon (utkast). Den utfører ingenting: innsending er fortsatt klasse D med bundet bekreftelse (over).
// Ingen ny domenevei: `finance.create_payment_intent` i ToolGateway (policy, nødbrems, frys, revisjon) -> FinanceService.createPaymentIntent (idempotent på (tenant, nøkkel)).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** 10 millioner NOK: vern mot tastefeil (øre/kroner forvekslet). Øvre grense for EIERENS opprettelse, ikke for domenet. */
export const MAX_OWNER_PAYMENT_AMOUNT_ORE = 1_000_000_000;
/** `fiken` er utelatt (`DEFERRED`): Fiken-legitimasjonen er ikke bundet til en tenant, så eierens bilag kan ikke avstemmes adskilt fra bedriftens. */
const CREATE_PROVIDERS = ["stripe", "vipps", "neonomics"] as const;
const CREATE_IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,99}$/;
const CREATE_CODE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,39}$/;
const CREATE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const CREATE_KEYS = new Set(["idempotency_key", "purpose", "amount_ore", "currency", "vendor_name", "provider", "account_code", "counter_account_code", "vendor_provider_ref", "vendor_id"]);

export interface OwnerPaymentCreateInput {
  readonly idempotency_key: string;
  readonly purpose: string;
  readonly amount_ore: number;
  readonly currency: string;
  readonly vendor_name: string;
  readonly provider: (typeof CREATE_PROVIDERS)[number];
  readonly account_code: string;
  readonly counter_account_code?: string;
  readonly vendor_provider_ref?: string;
  readonly vendor_id?: string;
}

/**
 * Fri tekst som eieren senere skal SE på et godkjenningskort: ikke tom, ikke for lang, ingen usynlige/styrende tegn og ingen linjeskift. Mottakeren (`recipient`) har den strengeste regelen
 * (aldri ZWJ), som på kortet.
 */
function visibleText(value: unknown, max: number, recipient = false): string | null {
  if (typeof value !== "string" || value.length > max || value.trim() === "" || /[\r\n\t\u2028\u2029]/.test(value)) return null;
  return findCardCharacterProblem(recipient ? { recipient: value } : value) === null ? value : null;
}

/**
 * Streng validering av `parameters`: kun de kjente feltene (aldri `tenant_id`/`memory_space`/`owner_person_id`/`actor_person_id` fra klienten), og beløp, valuta, mottaker, leverandør og idempotensnøkkel er PÅKREVD -
 * ingen standardverdier som eieren ikke har sett.
 */
export function parseOwnerPaymentCreate(parameters: Record<string, unknown>): { ok: true; input: OwnerPaymentCreateInput } | { ok: false; reason: string } {
  for (const key of Object.keys(parameters)) if (!CREATE_KEYS.has(key)) return { ok: false, reason: `unknown_parameter:${key.slice(0, 40).replace(/[^A-Za-z0-9_.:-]/g, "_")}` };
  const key = parameters["idempotency_key"];
  if (typeof key !== "string" || !CREATE_IDEMPOTENCY_KEY.test(key)) return { ok: false, reason: "idempotency_key_invalid" };
  const amount = parameters["amount_ore"];
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_OWNER_PAYMENT_AMOUNT_ORE) return { ok: false, reason: "amount_ore_invalid" };
  const currency = parameters["currency"];
  if (!isSupportedPaymentCurrency(currency)) return { ok: false, reason: "currency_invalid" };
  const purpose = visibleText(parameters["purpose"], 200);
  if (purpose === null) return { ok: false, reason: "purpose_invalid" };
  const vendorName = visibleText(parameters["vendor_name"], 120, true);
  if (vendorName === null) return { ok: false, reason: "vendor_name_invalid" };
  const provider = parameters["provider"];
  if (provider === "fiken") return { ok: false, reason: "provider_fiken_not_available" };
  if (typeof provider !== "string" || !(CREATE_PROVIDERS as readonly string[]).includes(provider)) return { ok: false, reason: "provider_invalid" };
  const accountCode = parameters["account_code"];
  if (typeof accountCode !== "string" || !CREATE_CODE.test(accountCode)) return { ok: false, reason: "account_code_invalid" };
  const optional: Partial<Record<"counter_account_code" | "vendor_provider_ref" | "vendor_id", string>> = {};
  for (const [name, pattern] of [["counter_account_code", CREATE_CODE], ["vendor_provider_ref", CREATE_REF], ["vendor_id", CREATE_REF]] as const) {
    const value = parameters[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || !pattern.test(value)) return { ok: false, reason: `${name}_invalid` };
    optional[name] = value;
  }
  return { ok: true, input: { idempotency_key: key, purpose, amount_ore: amount, currency, vendor_name: vendorName, provider: provider as OwnerPaymentCreateInput["provider"], account_code: accountCode, ...optional } };
}

export type OwnerPaymentCreateResult =
  | { ok: true; view: Record<string, JsonValue> }
  | { ok: false; status: number; error: string; reason: string };

/** Domenefeil fra gatewayen (`tool_failed:<melding>`) oversettes til et ærlig HTTP-svar; alt annet (nødbrems, frys, policy, takt) er et avslag. */
function createFailure(reason: string): OwnerPaymentCreateResult {
  // WP-SECFIX25/32: utkastet kan være opprettet selv om utfallet ikke er bekreftet (tidsavbrudd, brudd etter sending, sporet ikke ferdigstilt): ubekreftet, aldri «nektet». Gatewayen sperrer ikke et gjentak (domenenøkkelen ligger i parametrene):
  // det går til domenet, som gir høyst ett utkast per nøkkel.
  if (isUnconfirmedOutcomeReason(reason)) return { ok: false, status: 409, error: "outcome_unconfirmed", reason };
  const message = reason.startsWith("tool_failed:") ? reason.slice("tool_failed:".length) : undefined;
  if (message?.startsWith("idempotency_key_conflict")) return { ok: false, status: 409, error: "idempotency_conflict", reason: "idempotency_key_already_used_for_another_payment" };
  if (message?.startsWith("vendor_not_found")) return { ok: false, status: 404, error: "vendor_not_found", reason: "vendor_not_found" };
  if (message?.startsWith("provider_tenant_mismatch")) return { ok: false, status: 409, error: "provider_unavailable", reason: "provider_not_bound_to_tenant" };
  const invalid = /^(invalid_[a-z_]{1,40})/.exec(message ?? "")?.[1];
  if (invalid !== undefined) return { ok: false, status: 400, error: "invalid_input", reason: invalid };
  return { ok: false, status: 403, error: "tool_denied", reason };
}

/**
 * Oppretter utkastet gjennom SAMME ToolGateway som all annen utførelse. `tenant_id`/eier/aktør kommer ALLTID fra den autentiserte identiteten; rommet er `business` (finansens rom).
 * Uten gateway-idempotensnøkkel med hensikt: gatewayens dedup svarer «ok» uten å sammenligne parametre. Domenets (tenant, nøkkel) sammenligner beløp/valuta/formål/mottaker/konto/
 * leverandør; `vendor_id` sammenlignes her, slik at samme nøkkel aldri stille returnerer en annen betaling.
 */
export async function createOwnerPaymentIntent(
  gateway: Pick<ToolGateway, "execute">, identity: IdentityContext, input: OwnerPaymentCreateInput
): Promise<OwnerPaymentCreateResult> {
  const result = await gateway.execute({
    identity, tool_id: "finance", action: "create_payment_intent",
    parameters: {
      tenant_id: identity.tenant_id, memory_space: "business", owner_person_id: identity.person_id, actor_person_id: identity.person_id,
      idempotency_key: input.idempotency_key, purpose: input.purpose, amount_ore: input.amount_ore, currency: input.currency,
      vendor_name: input.vendor_name, provider: input.provider, account_code: input.account_code,
      ...(input.counter_account_code !== undefined ? { counter_account_code: input.counter_account_code } : {}),
      ...(input.vendor_provider_ref !== undefined ? { vendor_provider_ref: input.vendor_provider_ref } : {}),
      ...(input.vendor_id !== undefined ? { vendor_id: input.vendor_id } : {})
    }
  });
  if (!result.ok) return createFailure(result.reason);
  const row = result.data as Record<string, JsonValue> | undefined;
  if (!row || typeof row["payment_intent_id"] !== "string") return { ok: false, status: 409, error: "create_unverified", reason: "created_row_missing" };
  if ((row["vendor_id"] ?? null) !== (input.vendor_id ?? null)) return { ok: false, status: 409, error: "idempotency_conflict", reason: "idempotency_key_already_used_for_another_payment" };
  return {
    ok: true,
    view: {
      tool: "finance.create_payment_intent", payment_intent_id: row["payment_intent_id"] as string, state: row["state"] ?? null, provider: row["provider"] ?? null,
      amount_ore: Number(row["amount_ore"]), currency: row["currency"] ?? null, vendor_name: row["vendor_name"] ?? null, purpose: row["purpose"] ?? null,
      next: "preview_and_request_submit_via_finance_actions"
    }
  };
}
