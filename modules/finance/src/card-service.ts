import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withMemoryTransaction } from "@jarvis/memory";
import type { MemorySpace } from "@jarvis/contracts";
import { WallesterApiError, WallesterTransport, type WallesterGateway, type WallesterCardLimitsApplied, type WallesterCardLimitsInput, type WallesterAccountBalance, type WallesterBusinessJwtSigner, type WallesterLimitsEcho } from "./wallester-transport.ts";
import { FinancePayoutCapError, auditingPayoutCap, type PayoutCapSubject } from "./org-budget-gate.ts";
import { exposureFrames, exposureIncrease, minFrames, type ExposureFrames, type ExposureIncrease } from "./org-budget.ts";
import { readFrameHistory, reserveExposure, settleReservation, type Reservation, type ReservationOutcome, type ReservationSubject } from "./spend-cap.ts";
import { parseWallesterEventEnvelope, verifyWallesterWebhookBasicAuth, WallesterEventEnvelopeError, type WallesterEventEnvelope } from "./wallester-webhook.ts";
import { wallesterAmountUnit, wallesterWriteRefusal, type WallesterAmountUnit, type WallesterAmountUnitDenyCode } from "./wallester-amount.ts";
import { knownPolicy, lowestSent, mergedPolicy, planPush, removesHeldLimit, requestedChannels, requestedLimits, requestedWrites, sentFromLimits, sentPolicy, storedSent, type Channels, type Limits, type PushPlan, type RequestedWrites, type SentPolicy } from "./card-policy.ts";
import { financeBackoff } from "./http.ts";
import {
  CardInvalidStateError,
  CardNotFoundError,
  CardNotSubmittedError,
  CardPolicyPushInFlightError,
  WallesterAmountUnitError,
  WallesterCredentialsUnavailableError,
  WallesterTenantNotConfiguredError,
  isValidCardTransition,
  mapWallesterCardState,
  type CardAuthorization,
  type CardSpendPolicy,
  type CardState,
  type CardTransaction,
  type CardType,
  type ProviderCard
} from "./card-types.ts";
import { CommitmentNotFoundError } from "./spend-types.ts";
import { AmbiguousProviderResponseError, FinanceKillSwitchActiveError, InvalidWebhookSignatureError, ProviderOutcomeUnknownError, SubmitInFlightError } from "./types.ts";
import { SUBMIT_INFLIGHT_LEASE_MS, classifyProviderFailure, type ProviderFailureClass } from "./submit-guard.ts";
import { malformedWebhookKey, rejectionCode } from "./webhook-guard.ts";

import { assertOrgDirectWrite, clipRedacted, redactForLog } from "@jarvis/core";
/**
 * UA-6 Slice 6 (D-112): kanonisk programmerbar kort-domenetjeneste
 * (Wallester-adapteret). Egen klasse ved siden av FinanceService/
 * SpendService/BankingService - SAMME oppdelingspresedens som Slice 2/5:
 * kortdomenet er et eget deldomene med egen livssyklus, IKKE nok en
 * betalingsleverandør-gren i payment_intents (kort er TREKK-basert spend
 * hos brukersteder, ikke Jarvis-initierte push-betalinger).
 *
 * Nødbryter-semantikk (byggeordrens §11): `finance_kill_switch` (038,
 * UENDRET) blokkerer de AKTIVE spend-muliggjørende handlingene -
 * provider-innsending av nytt kort, avfrysing og grense-ØKNINGER - men
 * ALDRI passiv transaksjons-ingestion/avstemming/avviksdeteksjon/
 * tilstandssynk/audit. Frys/lukking (spend-REDUSERENDE) er alltid tillatt.
 *
 * Sanntidsautorisasjon (§10): `UNVERIFIED_PRODUCT_ENTITLEMENT` for det
 * valgte Wallester-programmet (korrigert D-113 - IKKE `NOT_APPLICABLE`).
 * Wallester-webhooks OBSERVERT som varsler om beslutninger WALLESTER
 * allerede har fattet mot provider-anvendte grenser/kontroller - men
 * INGEN tilgjengelig kilde (primær eller sekundær) bekreftet ELLER
 * avkreftet en synkron decision-request-kapabilitet for dette programmet.
 * Ikke implementert mot en gjettet kontrakt for en direkte finansiell
 * autorisasjonsbeslutning (D-41 anti-gjetting). Jarvis uttrykker policy
 * GJENNOM de provider-anvendte grensene + frys inntil videre - se D-113.
 */

/** Deterministiske konstanter - dokumentert, aldri skjult-tilfeldige. */
export const CARD_UNMATCHED_FLAG_AGE_DAYS = 3;

/**
 * Owner-provided primary-source-audit (PR #62, runde 4): Wallester Business
 * sin autentiseringskontrakt bruker api_key/ts JWT-claims signert med RS256
 * - IKKE issuer/audience/sub/exp/rbh (D-113-modellen gjaldt Wallester Card
 * API, en ANNEN produkt-grense - se wallester-transport.ts filhode).
 * Signeringsmekanismen (`sign`) er injiserbar med hensikt: selve
 * nøkkelanskaffelsen (BUSINESS_AUTH_SIGNING_MATERIAL) er
 * PRIMARY_SOURCE_PUBLIC_DOC_GAP - ALDRI gjettet her.
 */
export interface WallesterCredentials {
  baseUrl: string;
  apiKey: string;
  sign: WallesterBusinessJwtSigner;
  accountId: string;
  environment: "sandbox" | "production";
}

export interface WallesterCredentialsProvider {
  getCredentials(tenantId: string): Promise<WallesterCredentials | null>;
}

export type WallesterGatewayFactory = (credentials: WallesterCredentials, amountUnit: WallesterAmountUnit) => WallesterGateway;

export const defaultWallesterGatewayFactory: WallesterGatewayFactory = (c, amountUnit) =>
  new WallesterTransport(c.baseUrl, c.apiKey, c.sign, c.accountId, amountUnit);

/** Webhook-Basic-credential (kunde-konfigurert hos Wallester) - `null` = webhook ikke konfigurert (fail-closed). */
export type WallesterWebhookBasicAuthProvider = () => { username: string; password: string } | null;
/** Enkelt-global-konto-mønsteret (SAMME som Stripe/Vipps/Neonomics): hvilken tenant provider-kontoen tilhører. */
export type WallesterTenantResolver = () => string | null;

export interface CreateCardInput {
  idempotency_key: string;
  name: string;
  purpose: string;
  card_type: CardType;
  currency?: string;
  cardholder_person_id?: string;
  commitment_id?: string;
  campaign_id?: string;
  vendor_name?: string;
  requested_transaction_limit_ore?: number;
  requested_daily_limit_ore?: number;
  requested_weekly_limit_ore?: number;
  requested_monthly_limit_ore?: number;
  requested_atm_enabled?: boolean;
  requested_online_enabled?: boolean;
  requested_contactless_enabled?: boolean;
}

export interface UpdateSpendPolicyInput {
  requested_transaction_limit_ore?: number | null;
  requested_daily_limit_ore?: number | null;
  requested_weekly_limit_ore?: number | null;
  requested_monthly_limit_ore?: number | null;
  requested_atm_enabled?: boolean;
  requested_online_enabled?: boolean;
  requested_contactless_enabled?: boolean;
}

function rowToCard(row: Record<string, unknown>): ProviderCard {
  return { ...(row as unknown as ProviderCard), anomaly_flags: (row["anomaly_flags"] as string[] | null) ?? [] };
}

/** Kolonnene som styrer endringen i luften; de hører ikke til policyen kalleren får se. */
const INTERNAL_POLICY_COLUMNS = ["inflight_marker", "inflight_expires_at", "inflight_busy", "submitted_policy"] as const;

function rowToPolicy(row: Record<string, unknown>): CardSpendPolicy {
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  const visible: Record<string, unknown> = { ...row };
  for (const column of INTERNAL_POLICY_COLUMNS) delete visible[column];
  return {
    ...(visible as unknown as CardSpendPolicy),
    requested_transaction_limit_ore: num(row["requested_transaction_limit_ore"]),
    requested_daily_limit_ore: num(row["requested_daily_limit_ore"]),
    requested_weekly_limit_ore: num(row["requested_weekly_limit_ore"]),
    requested_monthly_limit_ore: num(row["requested_monthly_limit_ore"]),
    applied_transaction_limit_ore: num(row["applied_transaction_limit_ore"]),
    applied_daily_limit_ore: num(row["applied_daily_limit_ore"]),
    applied_weekly_limit_ore: num(row["applied_weekly_limit_ore"]),
    applied_monthly_limit_ore: num(row["applied_monthly_limit_ore"])
  };
}

/** WP-SECFIX34: kortets periodegrenser som rammer i grensenes enhet (per kjøp teller ikke: rammene begrenser). */
const periodFrames = (day: number | null | undefined, week: number | null | undefined, month: number | null | undefined): ExposureFrames => {
  const big = (value: number | null | undefined): bigint | null => (value === null || value === undefined ? null : BigInt(value));
  return exposureFrames({ dayOre: big(day), weekOre: big(week), monthOre: big(month) });
};

/** Bekrefter ekkoet hver grense som ble sendt? En utelatt grense kreves ikke. */
const echoesLimits = (sent: WallesterCardLimitsInput, got: WallesterLimitsEcho): boolean =>
  (["transactionLimitOre", "dailyLimitOre", "weeklyLimitOre", "monthlyLimitOre"] as const).every((key) => sent[key] === null || got[key] === sent[key]);

const NO_INCREASE: ExposureIncrease = { dayMinor: 0n, monthMinor: 0n };
/** Merket på `limits_requested` fra denne pakken: raden deretter bærer bare bekreftede eller strengere verdier. */
const POLICY_RULES = "sf34";

/** Rekkefølgen kolonnene skrives i: per kjøp, dag, uke, måned og minibank, nett, kontaktløst. */
const limitParams = (limits: Limits): Array<number | null> => [limits.transaction, limits.daily, limits.weekly, limits.monthly];
const channelParams = (channels: Channels): boolean[] => [channels.atm, channels.online, channels.contactless];
type PolicyValues = { readonly limits: Limits; readonly channels: Channels };

/** En push som er forberedt (committet) og ikke avgjort. */
interface PendingPush {
  readonly current: CardSpendPolicy;
  readonly plan: PushPlan;
  readonly writes: RequestedWrites;
  readonly desired: PolicyValues;
  readonly reservation: Reservation | null;
  /** Markøren i raden: høyst én push i luften pr kort. Har en nyere push tatt den over, skriver denne ikke policyen. */
  readonly marker: string;
}

/** Hvor lenge i-lufta-markøren holder: over den lengste pushen (to PATCH med tre forsøk à 20 s og ventetid), så en død prosess aldri låser kortet. */
export const CARD_INFLIGHT_LEASE_MS = 180_000;
/** Hvor lenge en ny endring venter på den forrige før den avslås. */
export const CARD_INFLIGHT_WAIT_MS = 15_000;
const CARD_INFLIGHT_POLL_MS = 200;

/** WP-FIN2 (K8): avviksflagget som markerer en kortinnsending med ukjent utfall (se `CardAnomalyType`). */
const CARD_SUBMIT_UNKNOWN_FLAG = "CARD_SUBMIT_OUTCOME_UNKNOWN";

export interface CardServiceOptions {
  /** Overstyrer hvor lenge en kortreservasjon regnes som pågående (kun tester/drift-tuning) - standard `SUBMIT_INFLIGHT_LEASE_MS`. */
  submitLeaseMs?: number;
  /** WP-SECFIX34 (D-497): eierens `JARVIS_WALLESTER_AMOUNT_UNIT`, lest ved hvert oppslag (`wallester-amount.ts`). */
  amountUnit?: () => string | undefined;
  /** WP-SECFIX34: i-lufta-markørens varighet og ventetiden på forrige push (kun tester/drift-tuning) - standard `CARD_INFLIGHT_LEASE_MS`/`CARD_INFLIGHT_WAIT_MS`. */
  inflightLeaseMs?: number;
  inflightWaitMs?: number;
}

/** Leverandøroppslaget gjort i forkant: `refusal` != null = ingen grense skrives; `open` gir transporten eller kaster oppslagsfeilen ved selve leverandørsteget. */
interface PreparedGateway {
  readonly refusal: WallesterAmountUnitDenyCode | null;
  open(): WallesterGateway;
}

/**
 * WP-FIN2 (K8): feilklassifisering for `createCard`. Wallester-transporten kaster `wallester_physical_card_delivery_fields_unavailable` (HTTP-status 0) FØR noe sendes for fysiske kort -
 * entydig «ikke utført». Alt annet følger den delte finansregelen (`classifyProviderFailure`): 4xx unntatt 408/409 og 429 = ikke utført; tidsavbrudd/avbrudd/5xx/408/409/uklassifisert = UKJENT.
 */
function classifyCardSubmitFailure(err: unknown): ProviderFailureClass {
  if (err instanceof WallesterApiError && err.message === "wallester_physical_card_delivery_fields_unavailable") return "not_executed";
  return classifyProviderFailure(err);
}

export class CardService {
  private readonly submitLeaseMs: number;
  private readonly amountUnit: () => string | undefined;
  private readonly inflightLeaseMs: number;
  private readonly inflightWaitMs: number;

  constructor(
    private readonly pool: pg.Pool,
    private readonly credentialsProvider: WallesterCredentialsProvider = { getCredentials: async () => null },
    private readonly gatewayFactory: WallesterGatewayFactory = defaultWallesterGatewayFactory,
    private readonly webhookAuthProvider: WallesterWebhookBasicAuthProvider = () => null,
    private readonly tenantResolver: WallesterTenantResolver = () => null,
    options: CardServiceOptions = {}
  ) {
    this.submitLeaseMs = options.submitLeaseMs ?? SUBMIT_INFLIGHT_LEASE_MS;
    this.amountUnit = options.amountUnit ?? (() => undefined);
    this.inflightLeaseMs = options.inflightLeaseMs ?? CARD_INFLIGHT_LEASE_MS;
    this.inflightWaitMs = options.inflightWaitMs ?? CARD_INFLIGHT_WAIT_MS;
  }

  /** Legitimasjonen (miljøet avgjør om grensene kan skrives) hentes utenfor transaksjon. Uten den skrives ingenting uansett: leverandørsteget kaster som før. */
  private async prepareGateway(tenantId: string): Promise<PreparedGateway> {
    const configured = this.amountUnit();
    try {
      const credentials = await this.credentialsProvider.getCredentials(tenantId);
      if (!credentials) throw new WallesterCredentialsUnavailableError(tenantId);
      return {
        refusal: wallesterWriteRefusal(configured, credentials.environment),
        open: () => this.gatewayFactory(credentials, wallesterAmountUnit(configured))
      };
    } catch (err) {
      return { refusal: null, open: () => { throw err; } };
    }
  }

  private async gateway(tenantId: string): Promise<WallesterGateway> {
    return (await this.prepareGateway(tenantId)).open();
  }

  /** WP-SECFIX34 (D-497): ingen grense skrives hos Wallester uten en kjent beløpsenhet; kalles før noe lagres eller reserveres. En endring uten beløp (kanaler på et kort uten grenser) går. */
  private assertAmountsWritable(refusal: WallesterAmountUnitDenyCode | null, limits: WallesterCardLimitsInput): void {
    if (refusal === null) return;
    const amounts = [limits.transactionLimitOre, limits.dailyLimitOre, limits.weeklyLimitOre, limits.monthlyLimitOre];
    if (amounts.some((amount) => amount !== null)) throw new WallesterAmountUnitError(refusal);
  }

  /** Håndhevet i DETERMINISTISK kode i samme transaksjon som handlingen (CLAUDE.md regel 2) - aldri kun promptregler. */
  private async assertKillSwitchInactive(client: pg.PoolClient, tenantId: string): Promise<void> {
    const { rows } = await client.query(`SELECT enabled FROM finance_kill_switch WHERE tenant_id = $1`, [tenantId]);
    if ((rows[0] as { enabled: boolean } | undefined)?.enabled) throw new FinanceKillSwitchActiveError(tenantId);
  }

  private async logCardEvent(
    client: pg.PoolClient,
    tenantId: string,
    memorySpace: MemorySpace,
    cardId: string,
    eventType: string,
    detail: Record<string, unknown> = {},
    actorPersonId?: string
  ): Promise<void> {
    await client.query(
      `INSERT INTO card_events (card_event_id, tenant_id, memory_space_id, card_id, event_type, actor_person_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [`cev-${randomUUID()}`, tenantId, memorySpace, cardId, eventType, actorPersonId ?? null, JSON.stringify(detail)]
    );
  }

  private async requireCard(client: pg.PoolClient, tenantId: string, cardId: string, forUpdate = false): Promise<ProviderCard> {
    const { rows } = await client.query(`SELECT * FROM provider_cards WHERE tenant_id = $1 AND card_id = $2${forUpdate ? " FOR UPDATE" : ""}`, [tenantId, cardId]);
    if (rows.length === 0) throw new CardNotFoundError(cardId);
    return rowToCard(rows[0] as Record<string, unknown>);
  }

  // === Kortopprettelse (byggeordrens §5) ==================================

  /**
   * Lokal kanonisk opprettelse (draft) + policy-rad - deterministisk
   * idempotent på (tenant, idempotency_key): retry returnerer SAMME
   * kanoniske kort, aldri et duplikat. INGEN provider-kall her -
   * `submitCard()` er den spend-muliggjørende (kill-switch-gatede)
   * provider-innsendingen.
   */
  async createCard(tenantId: string, memorySpace: MemorySpace, input: CreateCardInput, actorPersonId?: string): Promise<ProviderCard> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const existing = await client.query(`SELECT * FROM provider_cards WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, input.idempotency_key]);
      if (existing.rows.length > 0) return rowToCard(existing.rows[0] as Record<string, unknown>);
      // Koblinger må ligge i kortets eget område: fremmednøkkelen har ingen rom-kolonne, så en kobling til et annet område ville blitt godtatt av databasen og stå i veien for slettingen av det området.
      if (input.commitment_id) {
        const commitment = await client.query(`SELECT 1 FROM finance_recurring_commitments WHERE tenant_id = $1 AND commitment_id = $2 AND memory_space_id = $3`, [tenantId, input.commitment_id, memorySpace]);
        if (commitment.rows.length === 0) throw new CommitmentNotFoundError(input.commitment_id);
      }
      if (input.campaign_id) {
        const campaign = await client.query(`SELECT 1 FROM marketing_campaigns WHERE tenant_id = $1 AND campaign_id = $2 AND memory_space_id = $3`, [tenantId, input.campaign_id, memorySpace]);
        if (campaign.rows.length === 0) throw new Error("campaign_not_found");
      }
      const cardId = `card-${randomUUID()}`;
      const { rows } = await client.query(
        `INSERT INTO provider_cards (card_id, tenant_id, memory_space_id, idempotency_key, name, purpose, card_type, currency, cardholder_person_id, commitment_id, campaign_id, vendor_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING *`,
        [
          cardId, tenantId, memorySpace, input.idempotency_key, input.name, input.purpose, input.card_type,
          (input.currency ?? "EUR").toUpperCase(), input.cardholder_person_id ?? null,
          input.commitment_id ?? null, input.campaign_id ?? null, input.vendor_name ?? null
        ]
      );
      if (rows.length === 0) {
        const raced = await client.query(`SELECT * FROM provider_cards WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, input.idempotency_key]);
        return rowToCard(raced.rows[0] as Record<string, unknown>);
      }
      await client.query(
        `INSERT INTO card_spend_policies (policy_id, tenant_id, memory_space_id, card_id,
           requested_transaction_limit_ore, requested_daily_limit_ore, requested_weekly_limit_ore, requested_monthly_limit_ore,
           requested_atm_enabled, requested_online_enabled, requested_contactless_enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          `cpol-${randomUUID()}`, tenantId, memorySpace, cardId,
          input.requested_transaction_limit_ore ?? null, input.requested_daily_limit_ore ?? null,
          input.requested_weekly_limit_ore ?? null, input.requested_monthly_limit_ore ?? null,
          input.requested_atm_enabled ?? false, input.requested_online_enabled ?? true, input.requested_contactless_enabled ?? true
        ]
      );
      await this.logCardEvent(client, tenantId, memorySpace, cardId, "requested", { card_type: input.card_type, purpose: input.purpose }, actorPersonId);
      return rowToCard(rows[0] as Record<string, unknown>);
    });
  }

  /**
   * Provider-innsending (spend-muliggjørende -> kill-switch-gated, §11). Idempotent: allerede innsendt kort (provider_card_id satt) returneres uendret UTEN nytt provider-kall;
   * kanonisk card_id sendes som ekstern referanse slik at et usikkert utfall kan gjenfinnes hos provider.
   *
   * WP-FIN2 (D-486, K8) - RESERVE-THEN-EXECUTE (som refusjoner/captures): fase 1 (kort transaksjon, kortraden låst) validerer og RESERVERER (`submitted_at` på kortet, tilstand `draft`,
   * ingen `provider_card_id` = «innsending pågår/ukjent») og committer FØR leverandørkallet; fase 2 kaller Wallester UTEN åpen DB-transaksjon; fase 3 lagrer svaret. Tidligere ble raden kun låst
   * og committet FØR kallet uten markør, så to samtidige kall (eller en retry etter tidsavbrudd) kunne opprette to kort. Wallesters egen deduplisering på `external_reference` er `unverified`,
   * så sikringen er Jarvis' egen reservasjon - ingen oppslag mot leverandøren:
   *   - et parallelt kall ser reservasjonen: yngre enn leasen = `submit_in_flight`; eldre (prosessen døde) eller flagget = `submit_outcome_unknown_reconcile_required` (aldri en automatisk ny innsending),
   *   - UKJENT utfall (tidsavbrudd/avbrudd/5xx/408/409/uklassifisert, eller kortet ble opprettet men lagringen feilet) = flagget `CARD_SUBMIT_OUTCOME_UNKNOWN` + `ProviderOutcomeUnknownError`
   *     (`outcome_unknown:` -> ledger `unverified`); flagget fjernes kun når en senere innsending faktisk får Wallesters svar (eieren har da avklart saken hos Wallester),
   *   - entydig avvisning (4xx unntatt 408/409, 429, feil før sending) rydder markøren: kortet er et rent `draft` og en korrigert retry er trygg.
   * Manuell disposisjon av et flagget kort er IKKE et verktøy (K10, krever step-up = WP-S1): eieren avklarer hos Wallester og retter raden som admin (`FINANCE_D_CHAIN.md` §11).
   */
  async submitCard(tenantId: string, memorySpace: MemorySpace, cardId: string, actorPersonId?: string): Promise<ProviderCard> {
    const provider = await this.prepareGateway(tenantId);
    const prepared = await auditingPayoutCap(this.pool, this.capSubject(tenantId, "submit_card", cardId, actorPersonId), () =>
      withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const card = await this.requireCard(client, tenantId, cardId, true);
        if (card.provider_card_id !== null) return { card, reservation: null };
        if (card.state !== "draft") throw new CardInvalidStateError(cardId, card.state, "pending_provider");
        await this.assertSubmitNotReserved(client, tenantId, card);
        await this.assertKillSwitchInactive(client, tenantId);
        const { rows } = await client.query(`SELECT * FROM card_spend_policies WHERE tenant_id = $1 AND card_id = $2`, [tenantId, cardId]);
        const policy = rows.length > 0 ? rowToPolicy(rows[0] as Record<string, unknown>) : null;
        const sent = this.policyToLimits(policy);
        this.assertAmountsWritable(provider.refusal, sent);
        // RESERVER: committes av `withMemoryTransaction` FØR leverandørkallet. Raden er låst, så en samtidig innsending ser markøren først når denne transaksjonen er ferdig.
        await client.query(
          `UPDATE provider_cards SET submitted_at = now(), updated_at = now() WHERE tenant_id = $1 AND card_id = $2 AND state = 'draft' AND provider_card_id IS NULL`,
          [tenantId, cardId]
        );
        // WP-SECFIX34 (D-497): det som sendes lagres FØR kallet, så et uavklart utfall ikke etterlater kortet uten grunnlag. Har et tidligere forsøk uavklart utfall, gjelder det laveste av de to.
        const earlier: unknown = (rows[0] as Record<string, unknown> | undefined)?.["submitted_policy"] ?? null;
        const basis = lowestSent(sentPolicy(earlier), sentFromLimits(sent));
        await client.query(`UPDATE card_spend_policies SET submitted_policy = $3::jsonb, updated_at = now() WHERE tenant_id = $1 AND card_id = $2`, [tenantId, cardId, storedSent(basis)]);
        // Kortets periodegrenser er NY eksponering mot den samlede utbetalingsgrensen. Reservert SIST (grensens lås er alltid den siste), så den holdes før leverandørkallet.
        const frames = periodFrames(sent.dailyLimitOre, sent.weeklyLimitOre, sent.monthlyLimitOre);
        if (frames.dayMinor === null || frames.monthMinor === null) throw new FinancePayoutCapError("payout_cap_limit_required", card.currency, "card");
        const lowest = periodFrames(basis.limits.daily, basis.limits.weekly, basis.limits.monthly);
        const reservation = await reserveExposure(client, this.capReservation(tenantId, memorySpace, card, "submit_card", actorPersonId), lowest, { dayMinor: frames.dayMinor, monthMinor: frames.monthMinor });
        return { card, sent, earlier, reservation };
      }, { isolation: "read committed" })
    );
    if (prepared.reservation === null) return prepared.card;
    const { reservation, sent, earlier } = prepared;

    // Credential-oppslaget (gjort i forkant, UTENFOR transaksjon) feiler her, FØR noe sendes: reservasjonen frigis og feilen kastes som før.
    let gw: WallesterGateway;
    try {
      gw = provider.open();
    } catch (err) {
      await this.settleFailedSubmit(tenantId, memorySpace, cardId, "not_executed", "call", reservation, earlier).catch(() => undefined);
      throw err;
    }

    let providerCard: Awaited<ReturnType<WallesterGateway["createCard"]>>;
    try {
      providerCard = await gw.createCard({
        externalReference: cardId,
        name: prepared.card.name,
        type: prepared.card.card_type,
        currency: prepared.card.currency,
        cardholderName: null,
        limits: sent
      });
    } catch (err) {
      const failureClass = classifyCardSubmitFailure(err);
      await this.settleFailedSubmit(tenantId, memorySpace, cardId, failureClass, "call", reservation, earlier).catch((cleanupErr) => {
        console.error(JSON.stringify({ msg: "card_submit_cleanup_failed", card_id: cardId, error: redactForLog((cleanupErr as Error).message, 120) }));
      });
      if (failureClass === "unknown") throw new ProviderOutcomeUnknownError(cardId, clipRedacted((err instanceof Error ? err.message : String(err)).replace(/^outcome_unknown:/, ""), 110), err);
      throw err;
    }

    try {
      return await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        const mapped = mapWallesterCardState(providerCard.status);
        const nextState: CardState = mapped === "active" ? "active" : "pending_provider";
        const { rows } = await client.query(
          `UPDATE provider_cards SET provider_card_id = $3, provider_account_id = $4, provider_state = $5, masked_card_number = $6,
             wallet_tokenization_status = $7, state = $8, submitted_at = now(), activated_at = CASE WHEN $8 = 'active' THEN now() ELSE activated_at END,
             anomaly_flags = anomaly_flags - '${CARD_SUBMIT_UNKNOWN_FLAG}', last_synced_at = now(), updated_at = now()
           WHERE tenant_id = $1 AND card_id = $2 RETURNING *`,
          [tenantId, cardId, providerCard.id, providerCard.accountId, providerCard.status, providerCard.maskedCardNumber, providerCard.tokenizationStatus, nextState]
        );
        await this.logCardEvent(client, tenantId, memorySpace, cardId, "submitted", { provider_card_id: providerCard.id, provider_state: providerCard.status }, actorPersonId);
        await settleReservation(client, tenantId, reservation, "confirmed");
        return rowToCard(rows[0] as Record<string, unknown>);
      });
    } catch (applyErr) {
      // Leverandøren HAR opprettet kortet (vi har svaret), men lagringen feilet: UKJENT utfall lokalt, aldri en vanlig feil som kan prøves på nytt (ville opprettet et ANDRE kort).
      await this.settleFailedSubmit(tenantId, memorySpace, cardId, "unknown", "local_write", reservation, earlier).catch((cleanupErr) => {
        console.error(JSON.stringify({ msg: "card_submit_cleanup_failed", card_id: cardId, phase: "after_provider_call", error: redactForLog((cleanupErr as Error).message, 120) }));
      });
      throw new ProviderOutcomeUnknownError(cardId, clipRedacted(`provider_call_completed_local_write_failed:${applyErr instanceof Error ? applyErr.message : String(applyErr)}`, 110), applyErr);
    }
  }

  /** WP-FIN2 (K8): en reservert eller flagget kortinnsending skal aldri kalle Wallester på nytt. Kalles med kortraden låst. */
  private async assertSubmitNotReserved(client: pg.PoolClient, tenantId: string, card: ProviderCard): Promise<void> {
    if (card.anomaly_flags.includes(CARD_SUBMIT_UNKNOWN_FLAG)) throw new AmbiguousProviderResponseError(card.card_id, "submit_outcome_unknown_reconcile_required");
    if (card.submitted_at === null) return;
    // Tid måles av databasen (`clock_timestamp()`), aldri av applikasjonsklokken, slik at flere prosesser er enige (samme prinsipp som `readSubmitAges`).
    const { rows } = await client.query(
      `SELECT (EXTRACT(EPOCH FROM (clock_timestamp() - submitted_at)) * 1000)::bigint AS age_ms FROM provider_cards WHERE tenant_id = $1 AND card_id = $2`,
      [tenantId, card.card_id]
    );
    const ageMs = (rows[0] as { age_ms: string | null } | undefined)?.age_ms;
    if (ageMs !== null && ageMs !== undefined && Number(ageMs) < this.submitLeaseMs) throw new SubmitInFlightError(card.card_id);
    // Reservert, men uten svar etter at leasen er utløpt: prosessen døde eller svaret uteble - utfallet er ukjent og Wallester har ingen verifisert Idempotency-Key.
    throw new AmbiguousProviderResponseError(card.card_id, "submit_outcome_unknown_reconcile_required");
  }

  /**
   * WP-FIN2 (K8): rydder etter en innsending som ikke ga et kort. `not_executed` = leverandøren har entydig ikke opprettet noe: markøren fjernes og kortet er et rent draft (ingen flagg), og
   * `submitted_policy` settes tilbake til `earlier` (et tidligere uavklart forsøk gjelder fortsatt, ellers ingenting).
   * `unknown` = utfallet er uavklart: markøren BEHOLDES, flagget `CARD_SUBMIT_OUTCOME_UNKNOWN` settes og en `provider_error`-hendelse skrives (kun fase/utfall - aldri leverandørtekst).
   * Egen transaksjon på egen tilkobling; kalleren svelger og logger en sekundærfeil (den opprinnelige feilen skjules aldri).
   */
  private async settleFailedSubmit(
    tenantId: string, memorySpace: MemorySpace, cardId: string, failureClass: ProviderFailureClass, cause: "call" | "local_write", reservation: Reservation, earlier: unknown
  ): Promise<void> {
    await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      // WP-SECFIX34: sikkert ikke utført frigir reservasjonen i utbetalingsgrensen; ukjent utfall beholder den (som for utbetalinger).
      await settleReservation(client, tenantId, reservation, failureClass === "not_executed" ? "released" : "unknown");
      if (failureClass === "not_executed") {
        const cleared = await client.query(
          `UPDATE provider_cards SET submitted_at = NULL, updated_at = now() WHERE tenant_id = $1 AND card_id = $2 AND state = 'draft' AND provider_card_id IS NULL`,
          [tenantId, cardId]
        );
        if (cleared.rowCount === 1) {
          await client.query(`UPDATE card_spend_policies SET submitted_policy = $3::jsonb WHERE tenant_id = $1 AND card_id = $2`, [tenantId, cardId, earlier === null ? null : JSON.stringify(earlier)]);
        }
        return;
      }
      const flagged = await client.query(
        `UPDATE provider_cards SET anomaly_flags = (SELECT jsonb_agg(DISTINCT v) FROM jsonb_array_elements_text(anomaly_flags || '["${CARD_SUBMIT_UNKNOWN_FLAG}"]'::jsonb) AS v), updated_at = now()
         WHERE tenant_id = $1 AND card_id = $2 AND provider_card_id IS NULL`,
        [tenantId, cardId]
      );
      // Flagges kun når kortet FAKTISK er uten leverandørsvar: er svaret allerede lagret (samtidig avklaring) finnes det intet ukjent utfall å varsle om.
      if ((flagged.rowCount ?? 0) === 1) await this.logCardEvent(client, tenantId, memorySpace, cardId, "provider_error", { phase: "submit", outcome: "unknown", cause });
    });
  }

  private policyToLimits(policy: CardSpendPolicy | null): WallesterCardLimitsInput {
    return {
      transactionLimitOre: policy?.requested_transaction_limit_ore ?? null,
      dailyLimitOre: policy?.requested_daily_limit_ore ?? null,
      weeklyLimitOre: policy?.requested_weekly_limit_ore ?? null,
      monthlyLimitOre: policy?.requested_monthly_limit_ore ?? null,
      atmEnabled: policy?.requested_atm_enabled ?? false,
      onlineEnabled: policy?.requested_online_enabled ?? true,
      contactlessEnabled: policy?.requested_contactless_enabled ?? true
    };
  }

  // === Kortlivssyklus (byggeordrens §6) ===================================

  private async lifecycleAction(
    tenantId: string,
    memorySpace: MemorySpace,
    cardId: string,
    target: CardState,
    eventType: "activated" | "frozen" | "unfrozen" | "closed",
    providerCall: (gw: WallesterGateway, providerCardId: string) => Promise<{ status: string }>,
    opts: { killSwitchGated?: boolean } = {},
    actorPersonId?: string
  ): Promise<ProviderCard> {
    const prepared = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const card = await this.requireCard(client, tenantId, cardId, true);
      if (card.state === target) return { card, act: false };
      if (card.provider_card_id === null) throw new CardNotSubmittedError(cardId);
      if (!isValidCardTransition(card.state, target)) throw new CardInvalidStateError(cardId, card.state, target);
      if (opts.killSwitchGated) await this.assertKillSwitchInactive(client, tenantId);
      return { card, act: true };
    });
    if (!prepared.act) return prepared.card;

    const gw = await this.gateway(tenantId);
    // Provider-kallet skjer FØR kanonisk overgang - en provider-feil
    // propagerer og etterlater kanonisk tilstand URØRT (§6).
    const providerResult = await providerCall(gw, prepared.card.provider_card_id!);

    // Fiks-runde 1 (FIX-1): en 2xx fra Wallester betyr at verbet ER utført, også når svaret ikke bærer en status (PATCH-svar kan være tomme; transporten gir da `unknown`). Måltilstanden anvendes
    // alltid lokalt (nødbremsen `freeze_card` skal aldri la kortet stå `active` mens Wallester har blokkert det), men `provider_state` settes til `unconfirmed` i stedet for en oppdiktet leverandørstatus,
    // og hendelsen merkes `confirmed: false`. Ingen flagg: en tom bekreftelse er en mulig, forventet svarform (`unverified`).
    // Fiks-runde 2 (FIX-C): bekreftelsen etterpå er IKKE lik for alle verb.
    //  - activate/block/unblock: kortet er ikke `closed`, så nattsveipet (`wallester-sweep.ts`) kjører `syncCardState` og leverandørens faktiske status vinner (en gyldig overgang snur tilstanden stille, uten flagg).
    //  - close: kortet er nå `closed` (terminal), og nattsveipet HOPPER OVER lukkede kort (`listCards(..., includeClosed = false)`). En `close` med tom 2xx som Wallester ikke utførte blir derfor stående
    //    `closed` + `unconfirmed` UTEN flagg til noen kjører `sync_card_state` manuelt (som flagger avviket `CARD_PROVIDER_STATE_CONFLICT`, aldri en stille gjenoppliving). Samme som `main`.
    //    Å la sveipet hente `closed` + `unconfirmed` er DEFERRED: det forutsetter at Wallester serverer lukkede kort og at `Closing` (mellomtilstand, avbildes til `frozen`) ikke er en falsk konflikt for et
    //    lokalt lukket kort - begge `unverified` (D-41). Se FINANCE_D_CHAIN §11.7.
    const confirmed = providerResult.status !== "unknown";
    const providerState = confirmed ? providerResult.status : "unconfirmed";
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const timestampColumn = target === "active" ? "activated_at" : target === "frozen" ? "frozen_at" : "closed_at";
      const { rows } = await client.query(
        `UPDATE provider_cards SET state = $3, provider_state = $4, ${timestampColumn} = now(), last_synced_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND card_id = $2 RETURNING *`,
        [tenantId, cardId, target, providerState]
      );
      await this.logCardEvent(client, tenantId, memorySpace, cardId, eventType, { provider_state: providerState, ...(confirmed ? {} : { confirmed: false }) }, actorPersonId);
      return rowToCard(rows[0] as Record<string, unknown>);
    });
  }

  /** Aktivering RE-muliggjør spend -> kill-switch-gated (§11, D-174 rettet - se D-174). */
  async activateCard(tenantId: string, memorySpace: MemorySpace, cardId: string, actorPersonId?: string): Promise<ProviderCard> {
    return this.lifecycleAction(
      tenantId,
      memorySpace,
      cardId,
      "active",
      "activated",
      (gw, id) => gw.activateCard(id),
      { killSwitchGated: true },
      actorPersonId
    );
  }

  /** Frys er spend-REDUSERENDE - alltid tillatt, også under nødbryter (§11). */
  async freezeCard(tenantId: string, memorySpace: MemorySpace, cardId: string, actorPersonId?: string): Promise<ProviderCard> {
    return this.lifecycleAction(tenantId, memorySpace, cardId, "frozen", "frozen", (gw, id) => gw.blockCard(id), {}, actorPersonId);
  }

  /** Avfrysing RE-muliggjør spend -> kill-switch-gated (§11). */
  async unfreezeCard(tenantId: string, memorySpace: MemorySpace, cardId: string, actorPersonId?: string): Promise<ProviderCard> {
    return this.lifecycleAction(tenantId, memorySpace, cardId, "active", "unfrozen", (gw, id) => gw.unblockCard(id), { killSwitchGated: true }, actorPersonId);
  }

  /** Lukking er irreversibel (klasse C) - historiske transaksjoner/hendelser BEVARES (§6). */
  async closeCard(tenantId: string, memorySpace: MemorySpace, cardId: string, actorPersonId?: string): Promise<ProviderCard> {
    return this.lifecycleAction(tenantId, memorySpace, cardId, "closed", "closed", (gw, id) => gw.closeCard(id), {}, actorPersonId);
  }

  async getCard(tenantId: string, memorySpace: MemorySpace, cardId: string): Promise<ProviderCard | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT * FROM provider_cards WHERE tenant_id = $1 AND card_id = $2`, [tenantId, cardId]);
      return rows.length > 0 ? rowToCard(rows[0] as Record<string, unknown>) : null;
    });
  }

  async listCards(tenantId: string, memorySpace: MemorySpace, includeClosed = false, limit = 100): Promise<ProviderCard[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM provider_cards WHERE tenant_id = $1 AND memory_space_id = $2 ${includeClosed ? "" : "AND state != 'closed'"} ORDER BY created_at DESC LIMIT $3`,
        [tenantId, memorySpace, limit]
      );
      return rows.map((r) => rowToCard(r as Record<string, unknown>));
    });
  }

  // === Programmerbare spend-kontroller (byggeordrens §7) ==================

  async getSpendPolicy(tenantId: string, memorySpace: MemorySpace, cardId: string): Promise<CardSpendPolicy | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(`SELECT * FROM card_spend_policies WHERE tenant_id = $1 AND card_id = $2`, [tenantId, cardId]);
      return rows.length > 0 ? rowToPolicy(rows[0] as Record<string, unknown>) : null;
    });
  }

  /**
   * Oppdaterer ØNSKET policy og PUSHER den til provider. ANVENDT policy
   * settes KUN fra provider-ekkoet - en grenseendring antas ALDRI
   * vellykket før provider bekrefter (§7). Nødbryteren blokkerer
   * grense-ØKNINGER og kanal-REAKTIVERING (spend-muliggjørende);
   * reduksjoner/deaktiveringer er alltid tillatt (§11). En ikke-retrybar
   * provider-avvisning markerer policyen 'rejected' - anvendte verdier røres
   * ikke. Ønsket policy får et løft først når leverandøren har bekreftet det,
   * og pushen sender bare det eieren endrer pluss det leverandøren kjennes å
   * ha (`card-policy.ts`), så et avslått eller uavklart løft aldri sendes på
   * nytt og en ren innstramming aldri kan nektes av tak eller nødbryter.
   * Høyst én push i luften pr kort (markør i raden, ingen DB-tilkobling over
   * kallet): neste endring venter og leser så fersk tilstand. En push setter
   * 'pending' før kallet, og 'applied' krever at leverandøren har bekreftet.
   */
  async updateSpendPolicy(tenantId: string, memorySpace: MemorySpace, cardId: string, input: UpdateSpendPolicyInput, actorPersonId?: string): Promise<CardSpendPolicy> {
    const provider = await this.prepareGateway(tenantId);
    const deadline = Date.now() + this.inflightWaitMs;
    let prepared = await this.preparePush(tenantId, memorySpace, cardId, input, provider, actorPersonId);
    while (prepared === null) {
      if (Date.now() >= deadline) throw new CardPolicyPushInFlightError();
      await financeBackoff(CARD_INFLIGHT_POLL_MS);
      prepared = await this.preparePush(tenantId, memorySpace, cardId, input, provider, actorPersonId);
    }

    // Kort som ennå ikke finnes hos provider: ønsket policy sendes med
    // selve kortopprettelsen (submitCard) - forblir 'pending' her.
    const providerCardId = prepared.card.provider_card_id;
    const push = prepared.push;
    if (providerCardId === null || push === null) {
      return (await this.getSpendPolicy(tenantId, memorySpace, cardId))!;
    }

    let gw: WallesterGateway;
    try {
      gw = provider.open();
    } catch (err) {
      await this.settleFailedPush(tenantId, memorySpace, cardId, push, err, actorPersonId, "not_executed"); // ingenting er sendt
      throw err;
    }

    let applied: WallesterCardLimitsApplied;
    try {
      applied = await gw.updateCardLimits(providerCardId, push.plan.payload, prepared.card.currency, push.plan.scope);
    } catch (err) {
      await this.settleFailedPush(tenantId, memorySpace, cardId, push, err, actorPersonId);
      throw err;
    }

    try {
      return await withMemoryTransaction(this.pool, tenantId, [memorySpace], (client) => this.applyPush(client, tenantId, memorySpace, cardId, push, applied, actorPersonId));
    } catch (err) {
      // Leverandøren HAR svart, men lagringen feilet: aldri frigitt.
      if (push.reservation !== null) await this.settleCardReservation(tenantId, memorySpace, cardId, push.reservation, "unknown");
      await this.releaseInflight(tenantId, memorySpace, cardId, push);
      throw err;
    }
  }

  /**
   * Forbereder endringen i en kort transaksjon (kort- og policyraden låst): nødbryter, enhet, fjerning og utbetalingsgrense avgjøres, ønsket policy og i-lufta-markøren skrives. `null` = en annen push er i luften.
   * Ingenting er sendt når den returnerer eller kaster.
   */
  private preparePush(
    tenantId: string, memorySpace: MemorySpace, cardId: string, input: UpdateSpendPolicyInput, provider: PreparedGateway, actorPersonId?: string
  ): Promise<{ card: ProviderCard; push: PendingPush | null } | null> {
    return auditingPayoutCap(this.pool, this.capSubject(tenantId, "update_spend_policy", cardId, actorPersonId), () => withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const card = await this.requireCard(client, tenantId, cardId, true);
      const { rows } = await client.query(
        `SELECT *, (inflight_marker IS NOT NULL AND inflight_expires_at > clock_timestamp()) AS inflight_busy FROM card_spend_policies WHERE tenant_id = $1 AND card_id = $2 FOR UPDATE`,
        [tenantId, cardId]
      );
      if (rows.length === 0) throw new CardNotFoundError(cardId);
      const row = rows[0] as Record<string, unknown>;
      const atProvider = card.provider_card_id !== null;
      if (atProvider && row["inflight_busy"] === true) return null;
      const current = rowToPolicy(row);
      // Lagres før leverandørkallet, så et utkast med uavklart innsending har den også: der brukes den ikke (ingenting finnes hos leverandøren før kortet er knyttet).
      const sent = atProvider ? sentPolicy(row["submitted_policy"]) : null;
      // Kort uten lagret sendt policy (fra før kolonnen): den forsiktige regelen om hva raden kan bære.
      const trusted = !atProvider || (sent === null && (await this.requestedIsTrusted(client, tenantId, card)));
      // En fjernet grense utelates i PATCH og blir stående hos leverandøren: avslås uttrykkelig (før nødbryteren, så svaret sier hva som er galt).
      if (atProvider && removesHeldLimit(input, current, sent)) throw new FinancePayoutCapError("payout_cap_limit_removal", card.currency, "card");
      const plan = planPush(input, knownPolicy(current, trusted, sent));
      // Alt som kan løsne noe hos leverandøren stoppes av nødbryteren; en ren innstramming går alltid.
      if (plan.loosening.size > 0) await this.assertKillSwitchInactive(client, tenantId);
      // Et utkast sendes ikke, og en ren kanal-endring bærer ingen beløp.
      const sendsAmounts = atProvider && plan.scope !== "security";
      if (sendsAmounts) this.assertAmountsWritable(provider.refusal, plan.payload);
      // WP-SECFIX34 (D-497): hva pushen øker, avgjort FØR raden endres.
      const exposure = sendsAmounts ? await this.planExposure(client, tenantId, card, current, input, plan, trusted, sent) : null;

      const desired = mergedPolicy(input, current);
      const writes = atProvider ? requestedWrites(input, current, plan.loosening) : null;
      const written = writes?.before ?? desired;
      const marker = atProvider ? `inflight-${randomUUID()}` : null;
      const sendsSecurity = atProvider && plan.scope !== "limits";
      // En push setter 'pending' før kallet; en ren kanal-push rydder aldri 'rejected'. En kanal som sendes PÅ har ikke lenger noe «av»-ekko.
      await client.query(
        `UPDATE card_spend_policies SET
           requested_transaction_limit_ore = $3, requested_daily_limit_ore = $4, requested_weekly_limit_ore = $5, requested_monthly_limit_ore = $6,
           requested_atm_enabled = $7, requested_online_enabled = $8, requested_contactless_enabled = $9,
           sync_state = CASE WHEN $10 AND sync_state = 'rejected' THEN sync_state ELSE 'pending' END,
           inflight_marker = $11::text, inflight_expires_at = CASE WHEN $11::text IS NULL THEN NULL ELSE clock_timestamp() + make_interval(secs => $12) END,
           applied_atm_enabled = CASE WHEN $13 AND applied_atm_enabled IS FALSE THEN NULL ELSE applied_atm_enabled END,
           applied_online_enabled = CASE WHEN $14 AND applied_online_enabled IS FALSE THEN NULL ELSE applied_online_enabled END,
           applied_contactless_enabled = CASE WHEN $15 AND applied_contactless_enabled IS FALSE THEN NULL ELSE applied_contactless_enabled END,
           requested_at = clock_timestamp(), updated_at = now()
         WHERE tenant_id = $1 AND card_id = $2`,
        [
          tenantId, cardId, ...limitParams(written.limits), ...channelParams(written.channels), atProvider && plan.scope === "security", marker, this.inflightLeaseMs / 1000,
          sendsSecurity && plan.payload.atmEnabled, sendsSecurity && plan.payload.onlineEnabled, sendsSecurity && plan.payload.contactlessEnabled
        ]
      );
      await this.logCardEvent(client, tenantId, memorySpace, cardId, "limits_requested", { requested: { ...desired.limits, ...desired.channels }, rules: POLICY_RULES }, actorPersonId);
      // Reservert SIST (grensens lås er alltid den siste), så økningen holdes før leverandørkallet.
      const reservation = exposure === null ? null : await reserveExposure(client, this.capReservation(tenantId, memorySpace, card, "update_spend_policy", actorPersonId), exposure.after, exposure.increase);
      const push: PendingPush | null = writes === null || marker === null ? null : { current, plan, writes, desired, reservation, marker };
      return { card, push };
    }, { isolation: "read committed" }));
  }

  /** Slipper markøren hvis den fortsatt er vår; `false` = den løp ut og en nyere push har overtatt den. */
  private async takeInflightMarker(client: pg.PoolClient, tenantId: string, cardId: string, push: PendingPush): Promise<boolean> {
    const { rowCount } = await client.query(
      `UPDATE card_spend_policies SET inflight_marker = NULL, inflight_expires_at = NULL, updated_at = now() WHERE tenant_id = $1 AND card_id = $2 AND inflight_marker = $3`,
      [tenantId, cardId, push.marker]
    );
    return rowCount === 1;
  }

  /** Frigjør markøren når utfallet ikke lot seg skrive (raden står da 'pending' fra før kallet). En sekundærfeil logges; markøren utløper uansett. */
  private async releaseInflight(tenantId: string, memorySpace: MemorySpace, cardId: string, push: PendingPush): Promise<void> {
    await withMemoryTransaction(this.pool, tenantId, [memorySpace], (client) => this.takeInflightMarker(client, tenantId, cardId, push)).catch((err) => {
      console.error(JSON.stringify({ msg: "card_spend_policy_inflight_release_failed", card_id: cardId, error: redactForLog((err as Error).message, 120) }));
    });
  }

  /** Leverandøren har svart: ekkoet blir anvendt policy, og et bekreftet løft blir ønsket. */
  private async applyPush(
    client: pg.PoolClient, tenantId: string, memorySpace: MemorySpace, cardId: string, push: PendingPush, applied: WallesterCardLimitsApplied, actorPersonId?: string
  ): Promise<CardSpendPolicy> {
    const { plan, current, reservation } = push;
    const sendsLimits = plan.scope !== "security";
    const sendsSecurity = plan.scope !== "limits";
    await this.requireCard(client, tenantId, cardId, true); // samme låserekkefølge som forberedelsen: kort, så policy
    const owner = await this.takeInflightMarker(client, tenantId, cardId, push);
    const limitsEchoed = applied.confirmed || (sendsLimits && echoesLimits(plan.payload, applied));
    // Reservasjonen gjelder grensene: uten ekko på dem er utfallet uavklart og den teller videre. Manglende kanal-ekko gjør ikke grensene uavklarte.
    if (reservation !== null) await settleReservation(client, tenantId, reservation, owner && limitsEchoed ? "confirmed" : "unknown");
    if (!owner) {
      // Markøren løp ut og en nyere push har overtatt: dette kallet kan ha nådd leverandøren etter den nyere, så policyen skrives ikke - den er bare uavklart.
      const stale = await client.query(
        `UPDATE card_spend_policies SET sync_state = CASE WHEN sync_state = 'rejected' THEN sync_state ELSE 'pending' END, updated_at = now() WHERE tenant_id = $1 AND card_id = $2 RETURNING *`,
        [tenantId, cardId]
      );
      await this.logCardEvent(client, tenantId, memorySpace, cardId, "limits_applied", { applied, stale: true }, actorPersonId);
      return rowToPolicy(stale.rows[0] as Record<string, unknown>);
    }
    const channelsEchoed = applied.confirmed || (sendsSecurity && applied.atmEnabled === plan.payload.atmEnabled && applied.onlineEnabled === plan.payload.onlineEnabled
      && applied.contactlessEnabled === plan.payload.contactlessEnabled);
    await this.writeLoosened(client, tenantId, cardId, push, limitsEchoed, channelsEchoed);
    // Uten ekko (null) beholdes forrige verdi: verken en grense eller en kanal diktes opp.
    const channelEcho = (value: boolean | null): boolean | null => (sendsSecurity ? value : null);
    await client.query(
      `UPDATE card_spend_policies SET
         applied_transaction_limit_ore = COALESCE($3::bigint, applied_transaction_limit_ore), applied_daily_limit_ore = COALESCE($4::bigint, applied_daily_limit_ore),
         applied_weekly_limit_ore = COALESCE($5::bigint, applied_weekly_limit_ore), applied_monthly_limit_ore = COALESCE($6::bigint, applied_monthly_limit_ore),
         applied_atm_enabled = COALESCE($7::boolean, applied_atm_enabled), applied_online_enabled = COALESCE($8::boolean, applied_online_enabled),
         applied_contactless_enabled = COALESCE($9::boolean, applied_contactless_enabled), applied_at = now(), updated_at = now()
       WHERE tenant_id = $1 AND card_id = $2`,
      [
        tenantId, cardId, applied.transactionLimitOre, applied.dailyLimitOre, applied.weeklyLimitOre, applied.monthlyLimitOre,
        channelEcho(applied.atmEnabled), channelEcho(applied.onlineEnabled), channelEcho(applied.contactlessEnabled)
      ]
    );
    // 'applied' bare når leverandøren har bekreftet og raden viser det ønskede; en ren kanal-push gjenoppretter bare 'applied' den selv satte til 'pending'.
    const { rows } = await client.query(
      `UPDATE card_spend_policies SET sync_state = CASE
           WHEN sync_state = 'rejected' THEN sync_state
           WHEN $3 AND requested_transaction_limit_ore IS NOT DISTINCT FROM applied_transaction_limit_ore AND requested_daily_limit_ore IS NOT DISTINCT FROM applied_daily_limit_ore
             AND requested_weekly_limit_ore IS NOT DISTINCT FROM applied_weekly_limit_ore AND requested_monthly_limit_ore IS NOT DISTINCT FROM applied_monthly_limit_ore
             AND requested_atm_enabled IS NOT DISTINCT FROM applied_atm_enabled AND requested_online_enabled IS NOT DISTINCT FROM applied_online_enabled
             AND requested_contactless_enabled IS NOT DISTINCT FROM applied_contactless_enabled THEN 'applied'
           ELSE 'pending' END
       WHERE tenant_id = $1 AND card_id = $2 RETURNING *`,
      [tenantId, cardId, applied.confirmed && (sendsLimits || current.sync_state === "applied")]
    );
    await this.logCardEvent(client, tenantId, memorySpace, cardId, "limits_applied", { applied }, actorPersonId);
    // UA-6 closeout (D-115): en vellykket anvendelse superseder en TIDLIGERE avvisning - selv-korrigerende, samme prinsipp som resten av avviksdeteksjonen.
    // En ren kanal-endring retter verken en avvist grenseendring eller et grenseutfall som fortsatt er uavklart (siste ikke-frigitte reservasjon er ikke bekreftet).
    if (applied.confirmed && (sendsLimits || current.sync_state !== "rejected")) {
      await client.query(
        `UPDATE provider_cards SET anomaly_flags = anomaly_flags - 'CARD_SPEND_POLICY_REJECTED', updated_at = now()
         WHERE tenant_id = $1 AND card_id = $2 AND anomaly_flags @> '["CARD_SPEND_POLICY_REJECTED"]'::jsonb
           AND ($3 OR COALESCE((SELECT r.state FROM finance_payout_cap_reservations r WHERE r.tenant_id = $1 AND r.subject_kind = 'card' AND r.subject_id = $2 AND r.state <> 'released'
                                ORDER BY r.seq DESC LIMIT 1), 'confirmed') = 'confirmed')`,
        [tenantId, cardId, sendsLimits]
      );
    }
    return rowToPolicy(rows[0] as Record<string, unknown>);
  }

  /** Skriver løsningene leverandøren har bekreftet (grensene og/eller kanalene) i ønsket policy. Kalles bare mens markøren er vår, så ingen nyere endring kan stå imellom. */
  private async writeLoosened(client: pg.PoolClient, tenantId: string, cardId: string, push: PendingPush, withLimits: boolean, withChannels: boolean): Promise<void> {
    const { writes, desired } = push;
    const on = (key: keyof Limits): boolean => withLimits && writes.loosened.has(key);
    const channel = (key: keyof Channels): boolean => withChannels && writes.loosened.has(key);
    if (writes.loosened.size === 0) return;
    await client.query(
      `UPDATE card_spend_policies SET
         requested_transaction_limit_ore = CASE WHEN $3 THEN $4::bigint ELSE requested_transaction_limit_ore END,
         requested_daily_limit_ore = CASE WHEN $5 THEN $6::bigint ELSE requested_daily_limit_ore END,
         requested_weekly_limit_ore = CASE WHEN $7 THEN $8::bigint ELSE requested_weekly_limit_ore END,
         requested_monthly_limit_ore = CASE WHEN $9 THEN $10::bigint ELSE requested_monthly_limit_ore END,
         requested_atm_enabled = requested_atm_enabled OR $11, requested_online_enabled = requested_online_enabled OR $12,
         requested_contactless_enabled = requested_contactless_enabled OR $13, updated_at = now()
       WHERE tenant_id = $1 AND card_id = $2`,
      [
        tenantId, cardId, on("transaction"), desired.limits.transaction, on("daily"), desired.limits.daily, on("weekly"), desired.limits.weekly, on("monthly"), desired.limits.monthly,
        channel("atm"), channel("online"), channel("contactless")
      ]
    );
  }

  /** Setter det som ble skrevet før kallet tilbake til det som sto, felt for felt, så lenge ingen har endret feltet siden. */
  private async restoreRequested(client: pg.PoolClient, tenantId: string, cardId: string, written: PolicyValues, previous: PolicyValues, syncState: string | null): Promise<void> {
    await client.query(
      `UPDATE card_spend_policies SET
         requested_transaction_limit_ore = CASE WHEN requested_transaction_limit_ore IS NOT DISTINCT FROM $3::bigint THEN $10::bigint ELSE requested_transaction_limit_ore END,
         requested_daily_limit_ore = CASE WHEN requested_daily_limit_ore IS NOT DISTINCT FROM $4::bigint THEN $11::bigint ELSE requested_daily_limit_ore END,
         requested_weekly_limit_ore = CASE WHEN requested_weekly_limit_ore IS NOT DISTINCT FROM $5::bigint THEN $12::bigint ELSE requested_weekly_limit_ore END,
         requested_monthly_limit_ore = CASE WHEN requested_monthly_limit_ore IS NOT DISTINCT FROM $6::bigint THEN $13::bigint ELSE requested_monthly_limit_ore END,
         requested_atm_enabled = CASE WHEN requested_atm_enabled = $7 THEN $14 ELSE requested_atm_enabled END,
         requested_online_enabled = CASE WHEN requested_online_enabled = $8 THEN $15 ELSE requested_online_enabled END,
         requested_contactless_enabled = CASE WHEN requested_contactless_enabled = $9 THEN $16 ELSE requested_contactless_enabled END,
         sync_state = CASE WHEN sync_state = 'pending' THEN COALESCE($17, sync_state) ELSE sync_state END, updated_at = now()
       WHERE tenant_id = $1 AND card_id = $2`,
      [tenantId, cardId, ...limitParams(written.limits), ...channelParams(written.channels), ...limitParams(previous.limits), ...channelParams(previous.channels), syncState]
    );
  }

  /** Ukjent utfall: ønsket holder den strengeste av det som står og det som ble skrevet før kallet, og raden er uavklart. */
  private async keepStrictest(client: pg.PoolClient, tenantId: string, cardId: string, push: PendingPush): Promise<void> {
    const { limits, channels } = push.writes.tightened;
    await client.query(
      `UPDATE card_spend_policies SET
         requested_transaction_limit_ore = LEAST(requested_transaction_limit_ore, $3::bigint), requested_daily_limit_ore = LEAST(requested_daily_limit_ore, $4::bigint),
         requested_weekly_limit_ore = LEAST(requested_weekly_limit_ore, $5::bigint), requested_monthly_limit_ore = LEAST(requested_monthly_limit_ore, $6::bigint),
         requested_atm_enabled = requested_atm_enabled AND $7, requested_online_enabled = requested_online_enabled AND $8,
         requested_contactless_enabled = requested_contactless_enabled AND $9, sync_state = CASE WHEN sync_state = 'rejected' THEN sync_state ELSE 'pending' END, updated_at = now()
       WHERE tenant_id = $1 AND card_id = $2`,
      [tenantId, cardId, ...limitParams(limits), ...channelParams(channels)]
    );
  }

  /** Grense-ekkoet fra en delvis utført push; et manglende felt beholder forrige verdi. */
  private async writeLimitsEcho(client: pg.PoolClient, tenantId: string, cardId: string, echo: WallesterLimitsEcho): Promise<void> {
    await client.query(
      `UPDATE card_spend_policies SET
         applied_transaction_limit_ore = COALESCE($3::bigint, applied_transaction_limit_ore), applied_daily_limit_ore = COALESCE($4::bigint, applied_daily_limit_ore),
         applied_weekly_limit_ore = COALESCE($5::bigint, applied_weekly_limit_ore), applied_monthly_limit_ore = COALESCE($6::bigint, applied_monthly_limit_ore),
         applied_at = now(), updated_at = now()
       WHERE tenant_id = $1 AND card_id = $2`,
      [tenantId, cardId, echo.transactionLimitOre, echo.dailyLimitOre, echo.weeklyLimitOre, echo.monthlyLimitOre]
    );
  }

  /** Sikkerhetsdelen ble ikke utført: det «av»-ekkoet som ble fjernet før kallet, gjelder fortsatt. */
  private async restoreChannelEcho(client: pg.PoolClient, tenantId: string, cardId: string, previous: CardSpendPolicy): Promise<void> {
    await client.query(
      `UPDATE card_spend_policies SET applied_atm_enabled = COALESCE(applied_atm_enabled, $3::boolean), applied_online_enabled = COALESCE(applied_online_enabled, $4::boolean),
         applied_contactless_enabled = COALESCE(applied_contactless_enabled, $5::boolean), updated_at = now()
       WHERE tenant_id = $1 AND card_id = $2`,
      [tenantId, cardId, previous.applied_atm_enabled, previous.applied_online_enabled, previous.applied_contactless_enabled]
    );
  }

  /**
   * Pushen feilet. Reservasjonen frigis bare ved et sikkert avslag der INGENTING ble utført. Delvis utført (grensene satt, kanalene feilet): grense-ekkoet lagres som anvendt, bekrefter det alle sendte grenser er
   * reservasjonen bekreftet, og raden står ventende (aldri «rejected»). Ønsket policy: et sikkert avslag setter den og statusen tilbake, et ukjent utfall beholder den strengeste verdien, og bare grenser leverandøren
   * har satt blir stående som løftet. «rejected» kun ved sikkert avslag av grensene. En sekundærfeil logges og skjuler aldri den opprinnelige.
   */
  private async settleFailedPush(
    tenantId: string, memorySpace: MemorySpace, cardId: string, push: PendingPush, err: unknown, actorPersonId?: string, outcome: ProviderFailureClass = classifyProviderFailure(err)
  ): Promise<void> {
    const notExecuted = outcome === "not_executed";
    const limitsApplied = (err as { limitsApplied?: unknown }).limitsApplied === true;
    const echo = limitsApplied ? ((err as { limitsEcho?: WallesterLimitsEcho }).limitsEcho ?? null) : null;
    const { scope } = push.plan;
    const sendsLimits = scope !== "security";
    // Kan sikkerhetsdelen ha blitt utført? Ved «alle» kommer den etter grensene.
    const securityMayHaveRun = scope !== "limits" && !notExecuted && (scope === "security" || limitsApplied);
    if (push.reservation !== null) await this.settleCardReservation(tenantId, memorySpace, cardId, push.reservation, notExecuted && !limitsApplied ? "released" : "unknown");
    const previous: PolicyValues = { limits: requestedLimits(push.current), channels: requestedChannels(push.current) };
    await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      await this.requireCard(client, tenantId, cardId, true);
      if (!(await this.takeInflightMarker(client, tenantId, cardId, push))) {
        // En nyere push har overtatt: bare usikkerheten føres (det strengeste, uavklart).
        if (!notExecuted || limitsApplied) await this.keepStrictest(client, tenantId, cardId, push);
        return;
      }
      if (limitsApplied) {
        await this.writeLoosened(client, tenantId, cardId, push, true, false);
        if (notExecuted) await this.restoreRequested(client, tenantId, cardId, { limits: previous.limits, channels: push.writes.before.channels }, previous, null);
        if (echo !== null) await this.writeLimitsEcho(client, tenantId, cardId, echo);
        if (push.reservation !== null && echo !== null && echoesLimits(push.plan.payload, echo)) await settleReservation(client, tenantId, push.reservation, "confirmed");
        await this.logCardEvent(client, tenantId, memorySpace, cardId, "limits_applied", { applied: echo, partial: true }, actorPersonId);
      } else if (notExecuted) {
        await this.restoreRequested(client, tenantId, cardId, push.writes.before, previous, push.current.sync_state);
      } else {
        await this.keepStrictest(client, tenantId, cardId, push);
      }
      if (!securityMayHaveRun) await this.restoreChannelEcho(client, tenantId, cardId, push.current);
      if (err instanceof WallesterApiError && !err.retryable && notExecuted) {
        if (sendsLimits && !limitsApplied) await client.query(`UPDATE card_spend_policies SET sync_state = 'rejected', updated_at = now() WHERE tenant_id = $1 AND card_id = $2`, [tenantId, cardId]);
        await this.logCardEvent(client, tenantId, memorySpace, cardId, "limits_rejected", { error: clipRedacted(err.message, 200) }, actorPersonId);
        // UA-6 closeout (D-115): en avvist grenseendring ble tidligere
        // KUN logget til card_events - card_anomaly_attention-open-loop-
        // regelen leser `provider_cards.anomaly_flags` (ren SQL, ALDRI
        // AI-inferert - Q-26-grensen), IKKE card_events, så avvisningen
        // var usynlig for den automatiserte daglige sveipen. SAMME jsonb-
        // append-mønster som CARD_PROVIDER_OBJECT_TENANT_CONFLICT over -
        // guard mot duplikat-append ved gjentatt avvisning.
        await client.query(
          `UPDATE provider_cards SET anomaly_flags = anomaly_flags || '["CARD_SPEND_POLICY_REJECTED"]'::jsonb, updated_at = now()
           WHERE tenant_id = $1 AND card_id = $2 AND NOT (anomaly_flags @> '["CARD_SPEND_POLICY_REJECTED"]'::jsonb)`,
          [tenantId, cardId]
        );
      }
    }).catch(async (secondary) => {
      console.error(JSON.stringify({ msg: "card_spend_policy_settle_failed", card_id: cardId, error: redactForLog((secondary as Error).message, 120) }));
      await this.releaseInflight(tenantId, memorySpace, cardId, push);
    });
  }

  // === WP-SECFIX34: kortgrensenes del av den samlede utbetalingsgrensen ===================

  private capSubject(tenantId: string, action: string, cardId: string, actorPersonId?: string): PayoutCapSubject {
    return { tenantId, toolId: "finance_wallester", action, subjectKind: "card", subjectId: cardId, ...(actorPersonId !== undefined ? { actorPersonId } : {}) };
  }

  private capReservation(tenantId: string, memorySpaceId: MemorySpace, card: ProviderCard, action: string, actorPersonId?: string): ReservationSubject {
    return {
      tenantId, memorySpaceId, subjectKind: "card", subjectId: card.card_id, toolId: "finance_wallester", action, currency: card.currency,
      ...(actorPersonId !== undefined ? { actorPersonId } : {})
    };
  }

  /** Skriver utfallet i egen transaksjon. En sekundærfeil logges og skjuler aldri den opprinnelige (reservasjonen blir da stående og teller). */
  private async settleCardReservation(tenantId: string, memorySpace: MemorySpace, cardId: string, reservation: Reservation, outcome: ReservationOutcome): Promise<void> {
    await withMemoryTransaction(this.pool, tenantId, [memorySpace], (client) => settleReservation(client, tenantId, reservation, outcome)).catch((err) => {
      console.error(JSON.stringify({ msg: "card_spend_reservation_settle_failed", card_id: cardId, outcome, error: redactForLog((err as Error).message, 120) }));
    });
  }

  /**
   * Hva en push med grenser øker (ny ramme minus det kortet kan ha nå), og avslag der det ikke finnes noe å veie: et kort uten dag-, uke- eller månedsgrense kan ikke få løsere grenser (å fjerne en grense er
   * avslått før dette, `removesHeldLimit`). En ren innstramming øker ingenting og avslås aldri. Et utelatt felt står urørt hos leverandøren, så bare en endret periodegrense kan øke rammene.
   */
  private async planExposure(
    client: pg.PoolClient, tenantId: string, card: ProviderCard, current: CardSpendPolicy, input: UpdateSpendPolicyInput, plan: PushPlan, trusted: boolean, submitted: SentPolicy | null
  ): Promise<{ after: ExposureFrames; increase: ExposureIncrease } | null> {
    const sent = periodFrames(plan.payload.dailyLimitOre, plan.payload.weeklyLimitOre, plan.payload.monthlyLimitOre);
    // En periodegrense settes uten at Jarvis vet hva leverandøren har: hele den nye rammen teller.
    const baseline = plan.setsUnknownPeriod ? null : await this.cardBaseline(client, tenantId, card, current, trusted, submitted);
    // Rammene raden sier at kortet har: det som sendes når en periodegrense sendes, ellers det kortet alt har. Ukjent: ingen rad (en «ubegrenset» rad ville senket senere tellinger).
    const after = plan.touchesPeriod && sent.dayMinor !== null ? sent : baseline;
    const held = (increase: ExposureIncrease): { after: ExposureFrames; increase: ExposureIncrease } | null => (after === null ? null : { after, increase });
    if (plan.loosening.size === 0) return held(NO_INCREASE);
    const desired = mergedPolicy(input, current).limits;
    if (periodFrames(desired.daily, desired.weekly, desired.monthly).dayMinor === null) {
      const wasUnlimited = baseline !== null && baseline.dayMinor === null && baseline.monthMinor === null;
      const oldPerTransaction = current.applied_transaction_limit_ore ?? current.requested_transaction_limit_ore;
      const loosens = oldPerTransaction !== null && (desired.transaction === null || desired.transaction > oldPerTransaction);
      if (!wasUnlimited || loosens) throw new FinancePayoutCapError("payout_cap_limit_required", card.currency, "card");
    }
    const increase = plan.touchesPeriod ? exposureIncrease(baseline, sent) : NO_INCREASE;
    if (increase === null) throw new FinancePayoutCapError("payout_cap_limit_required", card.currency, "card");
    return held(increase);
  }

  /**
   * Det LAVESTE kortet kan ha hos leverandøren, så langt Jarvis vet (`null` = ukjent: hele den nye grensen teller). Bekreftede reservasjonsrader sier hva Jarvis har satt, leverandør-ekkoet (`applied_*`) hva
   * den har bekreftet. Uten bekreftet rad (et manuelt tilknyttet kort etter en uavklart innsending): ekkoet, ellers det innsendingen sendte (`submitted`). Et kort fra før reservasjonene fantes: ekkoet, ellers
   * ønsket policy når raden bare kan bære bekreftede verdier. Uavklarte reservasjoner kan bare senke grunnlaget, aldri lage det. En grense Jarvis aldri har satt er «ikke satt» (ubegrenset), ikke null kroner.
   * Endringer gjort utenfor Jarvis er usynlige.
   */
  private async cardBaseline(client: pg.PoolClient, tenantId: string, card: ProviderCard, current: CardSpendPolicy, trusted: boolean, submitted: SentPolicy | null): Promise<ExposureFrames | null> {
    const history = await readFrameHistory(client, tenantId, "card", card.card_id);
    const echoed = periodFrames(current.applied_daily_limit_ore, current.applied_weekly_limit_ore, current.applied_monthly_limit_ore);
    if (history.hasConfirmed && history.frames !== null) return minFrames(history.frames, echoed);

    const requested = periodFrames(current.requested_daily_limit_ore, current.requested_weekly_limit_ore, current.requested_monthly_limit_ore);
    const fromSubmit = submitted === null ? null : periodFrames(submitted.limits.daily, submitted.limits.weekly, submitted.limits.monthly);
    const legacy = echoed.dayMinor !== null ? minFrames(echoed, requested) : (fromSubmit ?? (trusted ? requested : null));
    if (history.frames === null) return legacy;
    return legacy === null ? null : minFrames(legacy, history.frames);
  }

  /**
   * For kort UTEN lagret sendt policy (fra før pakken): `requested_*` bærer bare bekreftede eller strengere verdier når Jarvis selv fikk leverandørens svar på innsendingen (hendelsen `submitted`; et manuelt
   * tilknyttet kort har ingen) og ingen endring fra før pakken ligger etter. `submitted_at` overskrives når leverandøren svarer, så en endring fra før pakken regnes også når den ligger inntil én
   * innsendings-lease FØR det tidspunktet (den kan være gjort under innsendingen og aldri sendt).
   */
  private async requestedIsTrusted(client: pg.PoolClient, tenantId: string, card: ProviderCard): Promise<boolean> {
    if (card.submitted_at === null) return false;
    const { rows } = await client.query(
      `SELECT 1 FROM provider_cards c
        WHERE c.tenant_id = $1 AND c.card_id = $2
          AND EXISTS (SELECT 1 FROM card_events s WHERE s.tenant_id = c.tenant_id AND s.card_id = c.card_id AND s.event_type = 'submitted')
          AND NOT EXISTS (SELECT 1 FROM card_events e WHERE e.tenant_id = c.tenant_id AND e.card_id = c.card_id AND e.event_type = 'limits_requested'
                            AND e.detail->>'rules' IS NULL AND e.created_at >= c.submitted_at - make_interval(secs => $3))`,
      [tenantId, card.card_id, SUBMIT_INFLIGHT_LEASE_MS / 1000]
    );
    return rows.length === 1;
  }

  // === Passiv tilstandssynk (byggeordrens §6/§19) =========================

  /** Passiv reparasjon av stale kanonisk tilstand fra provider-sannheten. Resurrekterer ALDRI et kanonisk lukket kort - konflikt flagges CARD_PROVIDER_STATE_CONFLICT i stedet. */
  async syncCardState(tenantId: string, memorySpace: MemorySpace, cardId: string): Promise<ProviderCard> {
    const card = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => this.requireCard(client, tenantId, cardId));
    if (card.provider_card_id === null) throw new CardNotSubmittedError(cardId);
    const gw = await this.gateway(tenantId);
    const providerCard = await gw.getCard(card.provider_card_id);
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const fresh = await this.requireCard(client, tenantId, cardId, true);
      const mapped = mapWallesterCardState(providerCard.status);
      let nextState = fresh.state;
      let conflict = false;
      if (mapped !== null && mapped !== fresh.state) {
        if (fresh.state === "closed") {
          conflict = true; // Kanonisk lukket er terminalt - provider-drift flagges, aldri stille gjenopplivet.
        } else if (isValidCardTransition(fresh.state, mapped) || mapped === "pending_provider") {
          nextState = mapped;
        } else {
          conflict = true;
        }
      }
      const flags = new Set(fresh.anomaly_flags);
      if (conflict) flags.add("CARD_PROVIDER_STATE_CONFLICT");
      const { rows } = await client.query(
        `UPDATE provider_cards SET state = $3, provider_state = $4, masked_card_number = COALESCE($5, masked_card_number),
           wallet_tokenization_status = COALESCE($6, wallet_tokenization_status), anomaly_flags = $7::jsonb,
           activated_at = CASE WHEN $3 = 'active' AND activated_at IS NULL THEN now() ELSE activated_at END,
           frozen_at = CASE WHEN $3 = 'frozen' AND $3 != $8 THEN now() ELSE frozen_at END,
           last_synced_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND card_id = $2 RETURNING *`,
        [tenantId, cardId, nextState, providerCard.status, providerCard.maskedCardNumber, providerCard.tokenizationStatus, JSON.stringify([...flags]), fresh.state]
      );
      if (conflict) {
        await this.logCardEvent(client, tenantId, memorySpace, cardId, "provider_state_conflict", { canonical_state: fresh.state, provider_state: providerCard.status });
      }
      return rowToCard(rows[0] as Record<string, unknown>);
    });
  }

  // === Autorisasjons-/transaksjonssynk (byggeordrens §9/§12) ==============

  async syncAuthorizations(tenantId: string, memorySpace: MemorySpace, cardId: string, opts: { maxPages?: number } = {}): Promise<{ inserted: number; updated: number; pages: number }> {
    const card = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => this.requireCard(client, tenantId, cardId));
    if (card.provider_card_id === null) throw new CardNotSubmittedError(cardId);
    const gw = await this.gateway(tenantId);
    const maxPages = opts.maxPages ?? 10;
    let inserted = 0;
    let updated = 0;
    let pages = 0;
    let pageToken: string | null = null;
    do {
      const page = await gw.listAuthorizations(card.provider_card_id, pageToken);
      pages++;
      await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        for (const auth of page.items) {
          const result = await client.query(
            `INSERT INTO card_authorizations (authorization_id, tenant_id, memory_space_id, card_id, provider_authorization_id, status, amount_ore, currency, merchant_name, merchant_category_code, channel, decline_reason, authorized_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (tenant_id, provider, provider_authorization_id) DO NOTHING RETURNING authorization_id`,
            [`cauth-${randomUUID()}`, tenantId, memorySpace, cardId, auth.id, auth.status, auth.amountOre, auth.currency, auth.merchantName, auth.merchantCategoryCode, auth.channel, auth.declineReason, auth.authorizedAt]
          );
          if (result.rows.length > 0) {
            inserted++;
          } else {
            // Statusprogresjon på SAMME rad (approved -> settled/reversed/
            // expired) - terminalt 'declined' bevares.
            const changed = await client.query(
              `UPDATE card_authorizations SET status = $4, updated_at = now()
               WHERE tenant_id = $1 AND provider_authorization_id = $2 AND status = 'approved' AND $4 != status AND card_id = $3 RETURNING authorization_id`,
              [tenantId, auth.id, cardId, auth.status]
            );
            if (changed.rows.length > 0) updated++;
          }
        }
      });
      pageToken = page.nextPageToken;
    } while (pageToken !== null && pages < maxPages);
    return { inserted, updated, pages };
  }

  async syncTransactions(tenantId: string, memorySpace: MemorySpace, cardId: string, opts: { maxPages?: number } = {}): Promise<{ inserted: number; corrections_flagged: number; pages: number }> {
    const card = await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => this.requireCard(client, tenantId, cardId));
    if (card.provider_card_id === null) throw new CardNotSubmittedError(cardId);
    const gw = await this.gateway(tenantId);
    const maxPages = opts.maxPages ?? 10;
    let inserted = 0;
    let correctionsFlagged = 0;
    let pages = 0;
    let pageToken: string | null = null;
    do {
      const page = await gw.listTransactions(card.provider_card_id, pageToken);
      pages++;
      await withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
        for (const tx of page.items) {
          await this.ingestTransaction(client, tenantId, memorySpace, cardId, tx, (n) => {
            inserted += n.inserted;
            correctionsFlagged += n.corrections;
          });
        }
      });
      pageToken = page.nextPageToken;
    } while (pageToken !== null && pages < maxPages);
    return { inserted, corrections_flagged: correctionsFlagged, pages };
  }

  /** Delt idempotent ingest for polling OG webhook (duplikat webhook+polling-observasjon er uskadelig - §12). */
  private async ingestTransaction(
    client: pg.PoolClient,
    tenantId: string,
    memorySpace: MemorySpace,
    cardId: string,
    tx: { id: string; authorizationId: string | null; type: "purchase" | "refund" | "reversal" | "fee" | "unknown"; amountOre: number; currency: string; merchantName: string | null; merchantCategoryCode: string | null; channel: string; transactionAt: string | null; settledAt: string | null },
    count: (n: { inserted: number; corrections: number }) => void
  ): Promise<void> {
    // Deterministisk autorisasjon<->oppgjør-lenking (§9). WP-FIN2 (D-486, K9a): kun mot autorisasjoner på SAMME kort - et oppgjør som peker på et annet korts autorisasjon lenkes ikke (tidligere ingen `card_id`-predikat).
    let authorizationRowId: string | null = null;
    if (tx.authorizationId) {
      const auth = await client.query(`SELECT authorization_id, status, amount_ore FROM card_authorizations WHERE tenant_id = $1 AND provider_authorization_id = $2 AND card_id = $3`, [tenantId, tx.authorizationId, cardId]);
      if (auth.rows.length > 0) authorizationRowId = (auth.rows[0] as { authorization_id: string }).authorization_id;
    }
    const flags: string[] = [];
    if (authorizationRowId) {
      const existingSettlements = await client.query(
        `SELECT count(*)::int AS n FROM card_transactions WHERE tenant_id = $1 AND authorization_id = $2 AND transaction_type = 'purchase'`,
        [tenantId, authorizationRowId]
      );
      // ETT økonomisk beløp per autorisasjon - et ANDRE oppgjør mot samme
      // autorisasjon er DUPLICATE_ECONOMIC_EFFECT (§9/§14).
      if ((existingSettlements.rows[0] as { n: number }).n > 0 && tx.type === "purchase") flags.push("DUPLICATE_ECONOMIC_EFFECT");
      const auth = await client.query(`SELECT amount_ore FROM card_authorizations WHERE tenant_id = $1 AND authorization_id = $2`, [tenantId, authorizationRowId]);
      const authAmount = Number((auth.rows[0] as { amount_ore: string }).amount_ore);
      if (tx.type === "purchase" && tx.amountOre > authAmount) flags.push("CARD_AUTH_SETTLEMENT_CONFLICT");
    }

    const result = await client.query(
      `INSERT INTO card_transactions (card_transaction_id, tenant_id, memory_space_id, card_id, provider_transaction_id, authorization_id, transaction_type, amount_ore, currency, merchant_name, merchant_category_code, channel, transaction_at, settled_at, anomaly_flags)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
       ON CONFLICT (tenant_id, provider, provider_transaction_id) DO NOTHING RETURNING card_transaction_id`,
      [
        `ctx-${randomUUID()}`, tenantId, memorySpace, cardId, tx.id, authorizationRowId, tx.type, tx.amountOre, tx.currency,
        tx.merchantName, tx.merchantCategoryCode, tx.channel, tx.transactionAt, tx.settledAt, JSON.stringify(flags)
      ]
    );
    if (result.rows.length > 0) {
      count({ inserted: 1, corrections: 0 });
      if (authorizationRowId && tx.type === "purchase") {
        await client.query(`UPDATE card_authorizations SET status = 'settled', updated_at = now() WHERE tenant_id = $1 AND authorization_id = $2 AND status = 'approved'`, [tenantId, authorizationRowId]);
      }
      return;
    }
    // Provider-KORREKSJON av etablert beløp/valuta: flagg, originalen
    // bevares - aldri stille overskrevet (§12).
    const existing = await client.query(
      `SELECT card_transaction_id, amount_ore, currency, anomaly_flags FROM card_transactions WHERE tenant_id = $1 AND provider_transaction_id = $2`,
      [tenantId, tx.id]
    );
    const row = existing.rows[0] as { card_transaction_id: string; amount_ore: string; currency: string; anomaly_flags: string[] } | undefined;
    if (row && (Number(row.amount_ore) !== tx.amountOre || row.currency !== tx.currency)) {
      const merged = new Set([...(row.anomaly_flags ?? []), "CARD_TRANSACTION_CORRECTION_CONFLICT"]);
      if (merged.size !== new Set(row.anomaly_flags ?? []).size) {
        await client.query(`UPDATE card_transactions SET anomaly_flags = $3::jsonb, updated_at = now() WHERE tenant_id = $1 AND card_transaction_id = $2`, [
          tenantId, row.card_transaction_id, JSON.stringify([...merged])
        ]);
        count({ inserted: 0, corrections: 1 });
      }
    }
  }

  async listAuthorizations(tenantId: string, memorySpace: MemorySpace, filter: { card_id?: string; limit?: number } = {}): Promise<CardAuthorization[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM card_authorizations WHERE tenant_id = $1 AND memory_space_id = $2 ${filter.card_id ? "AND card_id = $4" : ""} ORDER BY created_at DESC LIMIT $3`,
        filter.card_id ? [tenantId, memorySpace, filter.limit ?? 100, filter.card_id] : [tenantId, memorySpace, filter.limit ?? 100]
      );
      return rows.map((r) => ({ ...(r as unknown as CardAuthorization), amount_ore: Number((r as Record<string, unknown>)["amount_ore"]), anomaly_flags: ((r as Record<string, unknown>)["anomaly_flags"] as string[] | null) ?? [] }));
    });
  }

  async listCardTransactions(tenantId: string, memorySpace: MemorySpace, filter: { card_id?: string; reconciliation_state?: string; limit?: number } = {}): Promise<CardTransaction[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const conditions: string[] = ["tenant_id = $1", "memory_space_id = $2"];
      const params: unknown[] = [tenantId, memorySpace, filter.limit ?? 200];
      if (filter.card_id) {
        params.push(filter.card_id);
        conditions.push(`card_id = $${params.length}`);
      }
      if (filter.reconciliation_state) {
        params.push(filter.reconciliation_state);
        conditions.push(`reconciliation_state = $${params.length}`);
      }
      const { rows } = await client.query(`SELECT * FROM card_transactions WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT $3`, params);
      return rows.map((r) => ({
        ...(r as unknown as CardTransaction),
        amount_ore: Number((r as Record<string, unknown>)["amount_ore"]),
        anomaly_flags: ((r as Record<string, unknown>)["anomaly_flags"] as string[] | null) ?? []
      }));
    });
  }

  // === Finance-avstemming (byggeordrens §13) ==============================

  /**
   * Deterministisk kortspend-avstemming mot forventet spend
   * (`finance_recurring_commitments`) - Q-26: ALDRI AI-inferert, tvetydige
   * kandidater forblir uløste. REGEL 1 `card_purpose_commitment`
   * (sterkest bevis): kortet er FORMÅLSBUNDET til en forpliktelse
   * (eier-satt peker) og beløp+valuta ligger innenfor forpliktelsens
   * deterministiske toleranse. Avvik utenfor toleransen flagges
   * CARD_PURPOSE_MISMATCH - aldri en stille match. REGEL 2
   * `commitment_amount`: ubundet kort - NØYAKTIG ÉN aktiv forpliktelse
   * matcher beløp+valuta innenfor toleranse; flere -> 'ambiguous'.
   * KUN 'purchase'-transaksjoner avstemmes (refusjon/reversering/gebyr er
   * ikke forventet-spend-bevis).
   */
  async reconcileCardTransactions(tenantId: string, memorySpace: MemorySpace): Promise<{ matched_by_purpose: number; matched_by_amount: number; mismatch_flagged: number; ambiguous: number }> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      let matchedByPurpose = 0;
      let matchedByAmount = 0;
      let mismatchFlagged = 0;
      let ambiguous = 0;
      const { rows: txRows } = await client.query(
        `SELECT ct.card_transaction_id, ct.card_id, ct.amount_ore, ct.currency, ct.anomaly_flags, pc.commitment_id AS card_commitment_id
         FROM card_transactions ct JOIN provider_cards pc ON pc.card_id = ct.card_id AND pc.tenant_id = ct.tenant_id
         WHERE ct.tenant_id = $1 AND ct.memory_space_id = $2 AND ct.transaction_type = 'purchase' AND ct.reconciliation_state = 'unmatched'
         ORDER BY ct.created_at ASC`,
        [tenantId, memorySpace]
      );
      for (const raw of txRows as Array<{ card_transaction_id: string; card_id: string; amount_ore: string; currency: string; anomaly_flags: string[]; card_commitment_id: string | null }>) {
        const amount = Number(raw.amount_ore);
        if (raw.card_commitment_id) {
          const { rows } = await client.query(
            `SELECT commitment_id, expected_amount_ore, amount_tolerance_ore, currency FROM finance_recurring_commitments
             WHERE tenant_id = $1 AND commitment_id = $2 AND state = 'active'`,
            [tenantId, raw.card_commitment_id]
          );
          const commitment = rows[0] as { commitment_id: string; expected_amount_ore: string; amount_tolerance_ore: string; currency: string } | undefined;
          if (commitment && commitment.currency === raw.currency && Math.abs(amount - Number(commitment.expected_amount_ore)) <= Number(commitment.amount_tolerance_ore)) {
            await this.linkCardMatch(client, tenantId, raw.card_transaction_id, commitment.commitment_id, "card_purpose_commitment", { amount_ore: amount, expected_amount_ore: Number(commitment.expected_amount_ore) });
            matchedByPurpose++;
          } else {
            const flags = new Set([...(raw.anomaly_flags ?? []), "CARD_PURPOSE_MISMATCH"]);
            await client.query(`UPDATE card_transactions SET anomaly_flags = $3::jsonb, updated_at = now() WHERE tenant_id = $1 AND card_transaction_id = $2`, [
              tenantId, raw.card_transaction_id, JSON.stringify([...flags])
            ]);
            mismatchFlagged++;
          }
          continue;
        }
        const { rows: candidates } = await client.query(
          `SELECT commitment_id FROM finance_recurring_commitments
           WHERE tenant_id = $1 AND memory_space_id = $2 AND state = 'active' AND currency = $3
             AND abs(expected_amount_ore - $4) <= amount_tolerance_ore`,
          [tenantId, memorySpace, raw.currency, amount]
        );
        if (candidates.length === 1) {
          await this.linkCardMatch(client, tenantId, raw.card_transaction_id, (candidates[0] as { commitment_id: string }).commitment_id, "commitment_amount", { amount_ore: amount });
          matchedByAmount++;
        } else if (candidates.length > 1) {
          await client.query(
            `UPDATE card_transactions SET reconciliation_state = 'ambiguous', match_evidence = $3::jsonb, updated_at = now() WHERE tenant_id = $1 AND card_transaction_id = $2`,
            [tenantId, raw.card_transaction_id, JSON.stringify({ candidate_count: candidates.length, rule: "commitment_amount" })]
          );
          ambiguous++;
        }
      }
      return { matched_by_purpose: matchedByPurpose, matched_by_amount: matchedByAmount, mismatch_flagged: mismatchFlagged, ambiguous };
    });
  }

  private async linkCardMatch(client: pg.PoolClient, tenantId: string, cardTransactionId: string, commitmentId: string, rule: string, evidence: Record<string, unknown>): Promise<void> {
    await client.query(
      `UPDATE card_transactions SET reconciliation_state = 'matched', matched_commitment_id = $3, match_rule = $4, match_evidence = $5::jsonb, updated_at = now()
       WHERE tenant_id = $1 AND card_transaction_id = $2`,
      [tenantId, cardTransactionId, commitmentId, rule, JSON.stringify(evidence)]
    );
  }

  // === Kortavviksdeteksjon (byggeordrens §14) =============================

  /**
   * Deterministisk, selv-korrigerende sveip. Sveipen EIER de rene
   * beregningstypene og full-gjenberegner dem; kilde-satte flagg
   * (CARD_TRANSACTION_CORRECTION_CONFLICT / DUPLICATE_ECONOMIC_EFFECT /
   * CARD_AUTH_SETTLEMENT_CONFLICT / CARD_PURPOSE_MISMATCH satt ved synk/
   * avstemming, CARD_PROVIDER_STATE_CONFLICT på kortet satt ved
   * tilstandssynk) BEVARES.
   */
  async runCardAnomalyDetection(tenantId: string, memorySpace: MemorySpace): Promise<{ transaction_flags_added: number; flags_cleared: number; card_flags_added: number }> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const sweepOwned = new Set([
        "UNEXPECTED_CARD_SPEND", "CARD_CURRENCY_MISMATCH", "CARD_AMOUNT_LIMIT_BREACH", "CARD_DUPLICATE_TRANSACTION",
        "CARD_SPEND_AFTER_FREEZE", "CARD_SPEND_AFTER_CLOSE", "UNEXPECTED_CASH_WITHDRAWAL", "UNEXPECTED_ONLINE_PURCHASE"
      ]);
      const { rows } = await client.query(
        `SELECT ct.card_transaction_id, ct.card_id, ct.transaction_type, ct.amount_ore, ct.currency, ct.channel, ct.merchant_name,
                ct.transaction_at, ct.reconciliation_state, ct.anomaly_flags, ct.created_at,
                pc.currency AS card_currency, pc.state AS card_state, pc.frozen_at, pc.closed_at, pc.commitment_id AS card_commitment_id,
                pol.applied_transaction_limit_ore, pol.applied_atm_enabled, pol.applied_online_enabled, pol.requested_atm_enabled, pol.requested_online_enabled
         FROM card_transactions ct
         JOIN provider_cards pc ON pc.card_id = ct.card_id AND pc.tenant_id = ct.tenant_id
         LEFT JOIN card_spend_policies pol ON pol.card_id = ct.card_id AND pol.tenant_id = ct.tenant_id
         WHERE ct.tenant_id = $1 AND ct.memory_space_id = $2`,
        [tenantId, memorySpace]
      );
      type TxRow = {
        card_transaction_id: string; card_id: string; transaction_type: string; amount_ore: string; currency: string;
        channel: string; merchant_name: string | null; transaction_at: string | null; reconciliation_state: string;
        anomaly_flags: string[]; created_at: string; card_currency: string; card_state: string; frozen_at: string | null;
        closed_at: string | null; card_commitment_id: string | null; applied_transaction_limit_ore: string | null;
        applied_atm_enabled: boolean | null; applied_online_enabled: boolean | null; requested_atm_enabled: boolean | null; requested_online_enabled: boolean | null;
      };
      const txRows = rows as TxRow[];

      // CARD_DUPLICATE_TRANSACTION: samme kort+beløp+brukersted+tidspunkt
      // med FLERE distinkte provider-transaksjons-ID-er.
      const dupKeys = new Map<string, number>();
      for (const tx of txRows) {
        const key = `${tx.card_id}:${tx.amount_ore}:${tx.merchant_name ?? ""}:${tx.transaction_at ?? ""}`;
        dupKeys.set(key, (dupKeys.get(key) ?? 0) + 1);
      }

      const ageThresholdMs = CARD_UNMATCHED_FLAG_AGE_DAYS * 24 * 60 * 60 * 1000;
      const now = Date.now();
      let flagsAdded = 0;
      let flagsCleared = 0;
      for (const tx of txRows) {
        const computed = new Set<string>();
        const amount = Number(tx.amount_ore);
        if (tx.currency !== tx.card_currency) computed.add("CARD_CURRENCY_MISMATCH");
        if (tx.applied_transaction_limit_ore !== null && amount > Number(tx.applied_transaction_limit_ore)) computed.add("CARD_AMOUNT_LIMIT_BREACH");
        if ((dupKeys.get(`${tx.card_id}:${tx.amount_ore}:${tx.merchant_name ?? ""}:${tx.transaction_at ?? ""}`) ?? 0) > 1) computed.add("CARD_DUPLICATE_TRANSACTION");
        // En sperring som er ønsket men ikke bekreftet (tomt eller manglende ekko) skal fortsatt flagges.
        if (tx.channel === "atm" && (tx.applied_atm_enabled === false || tx.requested_atm_enabled === false)) computed.add("UNEXPECTED_CASH_WITHDRAWAL");
        if (tx.channel === "online" && (tx.applied_online_enabled === false || tx.requested_online_enabled === false)) computed.add("UNEXPECTED_ONLINE_PURCHASE");
        const txAt = tx.transaction_at ? Date.parse(tx.transaction_at) : null;
        if (txAt !== null && tx.card_state === "frozen" && tx.frozen_at && txAt > Date.parse(tx.frozen_at)) computed.add("CARD_SPEND_AFTER_FREEZE");
        if (txAt !== null && tx.closed_at && txAt > Date.parse(tx.closed_at)) computed.add("CARD_SPEND_AFTER_CLOSE");
        if (
          tx.transaction_type === "purchase" && tx.reconciliation_state !== "matched" && tx.card_commitment_id === null &&
          now - Date.parse(tx.created_at) > ageThresholdMs
        ) {
          computed.add("UNEXPECTED_CARD_SPEND");
        }
        const before = new Set(tx.anomaly_flags ?? []);
        const preserved = [...before].filter((f) => !sweepOwned.has(f));
        const next = new Set([...preserved, ...computed]);
        if (next.size === before.size && [...next].every((f) => before.has(f))) continue;
        if ([...before].some((f) => sweepOwned.has(f) && !next.has(f))) flagsCleared++;
        if ([...next].some((f) => !before.has(f))) flagsAdded++;
        await client.query(`UPDATE card_transactions SET anomaly_flags = $3::jsonb, updated_at = now() WHERE tenant_id = $1 AND card_transaction_id = $2`, [
          tenantId, tx.card_transaction_id, JSON.stringify([...next])
        ]);
      }

      // Kort-nivå: CARD_PROVIDER_OBJECT_TENANT_CONFLICT (defensiv - RLS er
      // primærvokteren): kort i en annen tenant enn den konfigurerte
      // provider-konto-tenanten (enkelt-global-konto-mønsteret).
      let cardFlagsAdded = 0;
      const configuredTenant = this.tenantResolver();
      if (configuredTenant && configuredTenant !== tenantId) {
        const { rows: cardRows } = await client.query(`SELECT card_id, anomaly_flags FROM provider_cards WHERE tenant_id = $1 AND memory_space_id = $2 AND provider_card_id IS NOT NULL`, [tenantId, memorySpace]);
        for (const card of cardRows as Array<{ card_id: string; anomaly_flags: string[] }>) {
          const flags = new Set(card.anomaly_flags ?? []);
          if (!flags.has("CARD_PROVIDER_OBJECT_TENANT_CONFLICT")) {
            flags.add("CARD_PROVIDER_OBJECT_TENANT_CONFLICT");
            await client.query(`UPDATE provider_cards SET anomaly_flags = $3::jsonb, updated_at = now() WHERE tenant_id = $1 AND card_id = $2`, [tenantId, card.card_id, JSON.stringify([...flags])]);
            cardFlagsAdded++;
          }
        }
      }
      return { transaction_flags_added: flagsAdded, flags_cleared: flagsCleared, card_flags_added: cardFlagsAdded };
    });
  }

  // === Webhook-ingestion (byggeordrens §15) ===============================

  /**
   * Autentiserer (HTTP Basic, konstant-tid), deduper, ruter via KJENT
   * provider-kort-mapping (ALDRI payload-tenant-metadata som autoritet)
   * og anvender hendelsen idempotent. RLS er primærvokteren for
   * tenant-isolasjon (ingestionen kjører i den KONFIGURERTE tenantens
   * kontekst - et kort utenfor den er usynlig -> 'unsupported').
   */
  async ingestWallesterWebhookEvent(rawBody: Buffer, authorizationHeader: string | undefined): Promise<{ status: "processed" | "duplicate" | "unsupported" | "failed_retryable" | "rejected"; eventId: string }> {
    const basicAuth = this.webhookAuthProvider();
    if (!basicAuth) throw new InvalidWebhookSignatureError("wallester_webhook_auth_unconfigured");
    const verdict = verifyWallesterWebhookBasicAuth(authorizationHeader, basicAuth.username, basicAuth.password);
    if (!verdict.valid) throw new InvalidWebhookSignatureError(`wallester_webhook_${verdict.reason ?? "invalid"}`);

    const tenantId = this.tenantResolver();
    if (!tenantId) throw new WallesterTenantNotConfiguredError();
    await assertOrgDirectWrite(tenantId, "wallester_webhook"); // WP-MC9 del d: org uten skrivetilgang behandles ikke (kaster; ruten svarer 503 så leverandøren prøver igjen).
    const memorySpace: MemorySpace = "business";

    const amountUnit = wallesterAmountUnit(this.amountUnit());
    let envelope: WallesterEventEnvelope;
    try {
      envelope = parseWallesterEventEnvelope(rawBody, amountUnit);
    } catch (err) {
      // WP-F1 (JARVIS-070): autentisert, men ikke identifiserbar nyttelast -> dødbrev under en hash-nøkkel + 2xx, aldri en evig 5xx-retry.
      const detail = err instanceof WallesterEventEnvelopeError ? err.message.replace(/^wallester_event_envelope_malformed:/, "") : "unparseable";
      return this.recordRejectedWebhook(tenantId, malformedWebhookKey(rawBody), "malformed", "malformed", rejectionCode("envelope_malformed", detail));
    }
    // WP-SECFIX34: en ugyldig beløpsenhet tolker ingen beløp. Hendelser med beløp lagres ikke (leverandøren leverer på nytt til eieren har rettet verdien), og dødbrev-behandles aldri på den grunnen.
    if (amountUnit === "invalid" && (envelope.kind === "authorization" || envelope.kind === "authorization_release" || envelope.kind === "transaction")) {
      console.error(JSON.stringify({ msg: "wallester_webhook_amount_unit_invalid" }));
      return { status: "failed_retryable", eventId: envelope.dedupeKey };
    }
    if (envelope.rejection !== null) {
      // WP-F1 (JARVIS-020/070): identifiserbar hendelse med permanent ugyldig innhold (manglende/ugyldig beløp eller valuta, ugyldig id) -> dødbrev med årsak + 2xx.
      return this.recordRejectedWebhook(tenantId, envelope.dedupeKey, envelope.eventType, envelope.providerObjectId, envelope.rejection);
    }

    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const inserted = await client.query(
        `INSERT INTO wallester_webhook_events (dedupe_key, tenant_id, memory_space_id, event_type, provider_object_id, status)
         VALUES ($1, $2, $3, $4, $5, 'verified') ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key`,
        [envelope.dedupeKey, tenantId, memorySpace, envelope.eventType, envelope.providerObjectId]
      );
      if (inserted.rows.length === 0) {
        // D-392 (JARVIS-070), nå også for Wallester: en `failed_retryable`-hendelse er IKKE «ferdig» - leverandørens retry skal behandle den på nytt (tidligere svarte
        // retry `duplicate` og hendelsen ble liggende for alltid i dødbrevkøen uten noen reprosessor).
        const prior = await client.query(`SELECT status FROM wallester_webhook_events WHERE dedupe_key = $1 FOR UPDATE`, [envelope.dedupeKey]);
        if ((prior.rows[0] as { status: string } | undefined)?.status !== "failed_retryable") return { status: "duplicate" as const, eventId: envelope.dedupeKey };
        await client.query(`UPDATE wallester_webhook_events SET status = 'verified', error_message = NULL WHERE dedupe_key = $1`, [envelope.dedupeKey]);
      }

      // En ukjent hendelsesklasse anvendes aldri (og er ikke «processed»): fail-safe, aldri gjettet til en kjent klasse.
      if (envelope.kind === "unknown") {
        await client.query(`UPDATE wallester_webhook_events SET status = 'unsupported', processed_at = now() WHERE dedupe_key = $1`, [envelope.dedupeKey]);
        return { status: "unsupported" as const, eventId: envelope.dedupeKey };
      }

      const providerCardId = envelope.providerCardId ?? (envelope.kind === "card" ? envelope.providerObjectId : null);
      const cardRow = providerCardId
        ? await client.query(`SELECT card_id FROM provider_cards WHERE tenant_id = $1 AND provider_card_id = $2 FOR UPDATE`, [tenantId, providerCardId])
        : { rows: [] as Array<{ card_id: string }> };
      if (cardRow.rows.length === 0) {
        await client.query(`UPDATE wallester_webhook_events SET status = 'unsupported', processed_at = now() WHERE dedupe_key = $1`, [envelope.dedupeKey]);
        return { status: "unsupported" as const, eventId: envelope.dedupeKey };
      }
      const cardId = (cardRow.rows[0] as { card_id: string }).card_id;

      // D-392 (JARVIS-070): SAVEPOINT - en SQL-feil under anvendelsen avbryter ellers hele transaksjonen («current transaction is aborted»), slik at selve dødbrev-skrivingen
      // under feilet, svaret ble 502 og hendelsen forsvant sporløst. Nå rulles kun anvendelsen tilbake (hendelsesraden over består).
      await client.query("SAVEPOINT webhook_apply");
      try {
        // "authorization_release" (owner-provided primary-source-audit, PR #62
        // runde 4) rapporterer et senere utfall for en EKSISTERENDE
        // autorisasjon (f.eks. reversert/utløpt uten oppgjør) - samme
        // status-lagrings-/korrigeringssti som "authorization".
        if (envelope.kind === "authorization" || envelope.kind === "authorization_release") {
          const p = envelope.payload;
          const status = String(p["status"] ?? "unknown").toLowerCase();
          // Fail-safe (owner-provided primary-source-audit, PR #62 runde 4): en
          // ubekreftet providerstatus mappes ALDRI stille til "approved".
          const mapped = status === "approved" || status === "declined" || status === "reversed" || status === "settled" || status === "expired" ? status : "unknown";
          const insertedAuth = await client.query(
            `INSERT INTO card_authorizations (authorization_id, tenant_id, memory_space_id, card_id, provider_authorization_id, status, amount_ore, currency, merchant_name, merchant_category_code, channel, decline_reason, authorized_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (tenant_id, provider, provider_authorization_id) DO NOTHING RETURNING authorization_id`,
            [
              `cauth-${randomUUID()}`, tenantId, memorySpace, cardId, envelope.providerObjectId, mapped,
              // WP-F1: strengt validert av parseren (påkrevd heltall i minste enhet og valuta) - aldri `Number(x ?? 0)` / «EUR»-standard.
              envelope.amountOre, envelope.currency,
              typeof p["merchant_name"] === "string" ? p["merchant_name"] : null,
              typeof p["merchant_category_code"] === "string" ? p["merchant_category_code"] : null,
              ["pos", "online", "atm", "contactless"].includes(String(p["channel"])) ? String(p["channel"]) : "unknown",
              typeof p["decline_reason"] === "string" ? p["decline_reason"] : null,
              typeof p["authorized_at"] === "string" ? p["authorized_at"] : null
            ]
          );
          if (insertedAuth.rows.length === 0) {
            // Kun ikke-terminale plassholdertilstander ('approved' fra
            // optimistisk polling, 'unknown' fra en tidligere uidentifisert
            // status) korrigeres ved en senere, mer presis hendelse.
            await client.query(
              `UPDATE card_authorizations SET status = $3, updated_at = now() WHERE tenant_id = $1 AND provider_authorization_id = $2 AND status IN ('approved', 'unknown') AND $3 != status`,
              [tenantId, envelope.providerObjectId, mapped]
            );
          }
        } else if (envelope.kind === "transaction") {
          const p = envelope.payload;
          const type = String(p["transaction_type"] ?? p["type"] ?? "unknown").toLowerCase();
          // Fail-safe (owner-provided primary-source-audit, PR #62 runde 4): en
          // ubekreftet transaksjonstype mappes ALDRI stille til "purchase".
          await this.ingestTransaction(client, tenantId, memorySpace, cardId, {
            id: envelope.providerObjectId,
            authorizationId: typeof p["authorization_id"] === "string" ? (p["authorization_id"] as string) : null,
            type: type === "purchase" || type === "refund" || type === "reversal" || type === "fee" ? (type as "purchase" | "refund" | "reversal" | "fee") : "unknown",
            amountOre: envelope.amountOre as number,
            currency: envelope.currency as string,
            merchantName: typeof p["merchant_name"] === "string" ? (p["merchant_name"] as string) : null,
            merchantCategoryCode: typeof p["merchant_category_code"] === "string" ? (p["merchant_category_code"] as string) : null,
            channel: ["pos", "online", "atm", "contactless"].includes(String(p["channel"])) ? String(p["channel"]) : "unknown",
            transactionAt: typeof p["transaction_at"] === "string" ? (p["transaction_at"] as string) : null,
            settledAt: typeof p["settled_at"] === "string" ? (p["settled_at"] as string) : null
          }, () => undefined);
        } else if (envelope.kind === "card") {
          // Provider-korttilstand oppdateres OBSERVASJONELT; kanonisk
          // reparasjon (aldri closed-resurreksjon) følger syncCardState-
          // reglene ved neste sveip - webhooken alene endrer ikke
          // kanonisk terminaltilstand.
          await client.query(`UPDATE provider_cards SET provider_state = $3, last_synced_at = now(), updated_at = now() WHERE tenant_id = $1 AND card_id = $2`, [
            tenantId, cardId, envelope.status
          ]);
        }
        await client.query(`UPDATE wallester_webhook_events SET status = 'processed', card_id = $2, processed_at = now() WHERE dedupe_key = $1`, [envelope.dedupeKey, cardId]);
        return { status: "processed" as const, eventId: envelope.dedupeKey };
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT webhook_apply");
        await client.query(`UPDATE wallester_webhook_events SET status = 'failed_retryable', error_message = $2, processed_at = now() WHERE dedupe_key = $1`, [
          envelope.dedupeKey, clipRedacted((err as Error).message, 500)
        ]);
        return { status: "failed_retryable" as const, eventId: envelope.dedupeKey };
      }
    });
  }

  /**
   * WP-F1 (D-462, JARVIS-020/070): lagrer en AUTENTISERT Wallester-hendelse med permanent ugyldig innhold som dødbrev (`status = 'rejected'`, kort årsakskode - aldri selve
   * innholdet) og returnerer `rejected` (ruten svarer 2xx: ingen evig retry). Samme nøkkel igjen = `duplicate`. Kortstatus/-transaksjoner hentes uansett inn av den
   * planlagte kortsveipen, og avstemmingen (`reconcileFinance`) flagger avviste hendelser.
   */
  private async recordRejectedWebhook(
    tenantId: string, key: string, eventType: string, objectId: string, reason: string
  ): Promise<{ status: "rejected" | "duplicate"; eventId: string }> {
    return withMemoryTransaction(this.pool, tenantId, ["business"], async (client) => {
      const inserted = await client.query(
        `INSERT INTO wallester_webhook_events (dedupe_key, tenant_id, memory_space_id, event_type, provider_object_id, status, error_message, processed_at)
         VALUES ($1, $2, 'business', $3, $4, 'rejected', $5, now()) ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key`,
        [key, tenantId, eventType.slice(0, 120), objectId.slice(0, 255), rejectionCode(reason)]
      );
      return { status: inserted.rows.length === 1 ? ("rejected" as const) : ("duplicate" as const), eventId: key };
    });
  }

  // === Provider-saldo (byggeordrens §17) ==================================

  /** Read-only provider-kontosaldo (Wallester-spesifikk finansiell tilstand - dupliserer ALDRI Neonomics-bankautoriteten). */
  async getProviderBalance(tenantId: string): Promise<WallesterAccountBalance> {
    const gw = await this.gateway(tenantId);
    return gw.getAccountBalance();
  }
}
