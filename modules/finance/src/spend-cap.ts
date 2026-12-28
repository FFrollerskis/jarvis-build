import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { AdSpendCapPort, AdSpendCapRequest, MemorySpace, SpendCapHold, SpendLimitSet } from "@jarvis/contracts";
import { withMemoryTransaction } from "@jarvis/memory";
import { FinancePayoutCapError, auditingPayoutCap, type PayoutCapSubject } from "./org-budget-gate.ts";
import { judgePayoutCap, lockPayoutCap } from "./org-budget-store.ts";
import { exposureFrames, exposureIncrease, minFrames, type ExposureFrames, type ExposureIncrease } from "./org-budget.ts";

/**
 * WP-SECFIX34 (D-497): ØKT EKSPONERING fra forbruksgrenser (kortgrenser og annonsebudsjetter) holdes av den SAMME samlede utbetalingsgrensen som utbetalinger (SECFIX28): samme tak, samme lås, samme avslag, samme
 * revisjon og samme behandling av ukjent utfall. Reservasjonen skrives i samme transaksjon som vurderingen og committes FØR leverandørkallet:
 *  - `reserved` pågår (teller) - `confirmed` utført (teller) - `unknown` utfallet er uavklart (teller) - `released` sikkert ikke utført (teller ikke).
 * En reservasjon uten utfall etter `RESERVATION_STALE_MS` regnes som ukjent (prosessen døde). Et nytt forsøk på samme endring gjenbruker raden (teller ikke to ganger) så lenge ingenting er bekreftet etterpå.
 * Radene skrives også når økningen er 0: de sier hvilken ramme Jarvis sist satte, så neste endring veies mot den.
 */
export const RESERVATION_STALE_MS = 5 * 60_000;

export type SpendSubjectKind = "card" | "ad_budget";

export interface ReservationSubject {
  readonly tenantId: string;
  readonly memorySpaceId: MemorySpace;
  readonly subjectKind: SpendSubjectKind;
  readonly subjectId: string;
  readonly toolId: string;
  readonly action: string;
  readonly currency: string;
  readonly actorPersonId?: string;
  readonly sessionId?: string;
}

export interface Reservation {
  readonly reservationId: string;
  /** Tilstanden raden får ved sikkert avslag: en gjenbrukt rad fra et ukjent utfall blir ukjent igjen, aldri frigitt. */
  readonly releaseTo: "released" | "unknown";
}

export type ReservationOutcome = "confirmed" | "released" | "unknown";

/** Et tidligere, uavklart forsøk på nøyaktig samme endring av samme mål (ingen bekreftet endring av målet etter det). */
async function findReusable(client: pg.PoolClient, subject: ReservationSubject, after: ExposureFrames, increase: ExposureIncrease): Promise<string | null> {
  const { rows } = await client.query(
    `SELECT r.reservation_id FROM finance_payout_cap_reservations r
      WHERE r.tenant_id = $1 AND r.subject_kind = $2 AND r.subject_id = $3 AND r.currency = $4 AND r.day_minor = $5 AND r.month_minor = $6
        AND r.day_frame_minor IS NOT DISTINCT FROM $7::bigint AND r.month_frame_minor IS NOT DISTINCT FROM $8::bigint
        AND (r.state = 'unknown' OR (r.state = 'reserved' AND r.reserved_at < now() - make_interval(secs => $9)))
        AND r.seq > COALESCE((SELECT max(c.seq) FROM finance_payout_cap_reservations c
                               WHERE c.tenant_id = $1 AND c.subject_kind = $2 AND c.subject_id = $3 AND c.state = 'confirmed'), 0)
      ORDER BY r.seq DESC LIMIT 1`,
    [subject.tenantId, subject.subjectKind, subject.subjectId, subject.currency, String(increase.dayMinor), String(increase.monthMinor),
      after.dayMinor === null ? null : String(after.dayMinor), after.monthMinor === null ? null : String(after.monthMinor), RESERVATION_STALE_MS / 1000]
  );
  return (rows[0] as { reservation_id: string } | undefined)?.reservation_id ?? null;
}

/**
 * Reserverer økningen i kallerens transaksjon (READ COMMITTED, med `jarvis.tenant_id`/`jarvis.memory_spaces` satt). Med en økning: ta utbetalingsgrensens lås (ALLTID den siste låsen), vurder mot summen av alt forpliktet og
 * kast `FinancePayoutCapError` ved avslag (transaksjonen rulles tilbake: ingenting reserveres). Uten økning kreves ingen grense, men rammen noteres.
 */
export async function reserveExposure(client: pg.PoolClient, subject: ReservationSubject, after: ExposureFrames, increase: ExposureIncrease): Promise<Reservation> {
  let reusable: string | null = null;
  if (increase.dayMinor > 0n || increase.monthMinor > 0n) {
    await lockPayoutCap(client, subject.tenantId, subject.currency);
    reusable = await findReusable(client, subject, after, increase);
    const code = await judgePayoutCap(client, subject.tenantId, {
      kind: "reservation", id: "", currency: subject.currency, amountMinor: increase.dayMinor, monthAmountMinor: increase.monthMinor,
      excludeReservationIds: reusable === null ? [] : [reusable]
    });
    if (code !== null) throw new FinancePayoutCapError(code, subject.currency, subject.subjectKind);
  }
  if (reusable !== null) {
    await client.query(
      `UPDATE finance_payout_cap_reservations SET state = 'reserved', resolved_at = NULL, reserved_at = now(), action = $3, actor_person_id = $4, session_id = $5 WHERE tenant_id = $1 AND reservation_id = $2`,
      [subject.tenantId, reusable, subject.action, subject.actorPersonId ?? null, subject.sessionId ?? null]
    );
    return { reservationId: reusable, releaseTo: "unknown" };
  }
  const reservationId = `capres-${randomUUID()}`;
  await client.query(
    `INSERT INTO finance_payout_cap_reservations
       (reservation_id, tenant_id, memory_space_id, subject_kind, subject_id, tool_id, action, currency, day_minor, month_minor, day_frame_minor, month_frame_minor, actor_person_id, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [reservationId, subject.tenantId, subject.memorySpaceId, subject.subjectKind, subject.subjectId, subject.toolId, subject.action, subject.currency,
      String(increase.dayMinor), String(increase.monthMinor), after.dayMinor === null ? null : String(after.dayMinor), after.monthMinor === null ? null : String(after.monthMinor),
      subject.actorPersonId ?? null, subject.sessionId ?? null]
  );
  return { reservationId, releaseTo: "released" };
}

/** Skriver utfallet: `confirmed` er sluttgyldig; frigjøring og ukjent gjelder bare en rad som fortsatt er reservert (aldri en bekreftet). */
export async function settleReservation(client: pg.PoolClient, tenantId: string, reservation: Reservation, outcome: ReservationOutcome): Promise<void> {
  if (outcome === "confirmed") {
    await client.query(`UPDATE finance_payout_cap_reservations SET state = 'confirmed', resolved_at = now() WHERE tenant_id = $1 AND reservation_id = $2 AND state <> 'confirmed'`, [tenantId, reservation.reservationId]);
    return;
  }
  await client.query(
    `UPDATE finance_payout_cap_reservations SET state = $3, resolved_at = now() WHERE tenant_id = $1 AND reservation_id = $2 AND state = 'reserved'`,
    [tenantId, reservation.reservationId, outcome === "released" ? reservation.releaseTo : "unknown"]
  );
}

/** Rammene Jarvis kan ha satt på målet: siste bekreftede rad og alt ikke-frigitt som er sendt etter den (eller fortsatt pågår). `frames` er det laveste pr vindu; `null` = ingen rader. */
export async function readFrameHistory(client: pg.PoolClient, tenantId: string, subjectKind: SpendSubjectKind, subjectId: string): Promise<{ hasConfirmed: boolean; frames: ExposureFrames | null }> {
  const { rows } = await client.query(
    `WITH latest AS (SELECT seq, reserved_at FROM finance_payout_cap_reservations WHERE tenant_id = $1 AND subject_kind = $2 AND subject_id = $3 AND state = 'confirmed' ORDER BY seq DESC LIMIT 1)
     SELECT r.day_frame_minor::text AS day, r.month_frame_minor::text AS month, l.seq IS NOT NULL AS confirmed
       FROM finance_payout_cap_reservations r LEFT JOIN latest l ON true
      WHERE r.tenant_id = $1 AND r.subject_kind = $2 AND r.subject_id = $3 AND r.state <> 'released'
        AND (l.seq IS NULL OR r.seq >= l.seq OR r.resolved_at IS NULL OR r.resolved_at >= l.reserved_at)`,
    [tenantId, subjectKind, subjectId]
  );
  const typed = rows as Array<{ day: string | null; month: string | null; confirmed: boolean }>;
  const frames = typed.map((row): ExposureFrames => ({ dayMinor: row.day === null ? null : BigInt(row.day), monthMinor: row.month === null ? null : BigInt(row.month) }));
  return { hasConfirmed: typed.some((row) => row.confirmed), frames: frames.length === 0 ? null : frames.reduce(minFrames) };
}

// --- porten for annonseskriverne ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const THREE_DECIMAL: ReadonlySet<string> = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const ZERO_DECIMAL: ReadonlySet<string> = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"]);

/** Øre (1/100 av valutaen) til valutaens minste enhet, som er enheten grensene er satt i. Konservativ avrunding: det gamle rundes NED og det nye OPP, så en økning aldri regnes for lavt. */
function minorFromOre(ore: bigint | null | undefined, currency: string, round: "down" | "up"): bigint | null {
  if (ore === null || ore === undefined) return null;
  if (THREE_DECIMAL.has(currency)) return ore * 10n;
  if (!ZERO_DECIMAL.has(currency)) return ore;
  return round === "up" ? (ore + 99n) / 100n : ore / 100n;
}
const inCurrency = (set: SpendLimitSet, currency: string, round: "down" | "up"): SpendLimitSet => ({
  dayOre: minorFromOre(set.dayOre, currency, round), weekOre: minorFromOre(set.weekOre, currency, round), monthOre: minorFromOre(set.monthOre, currency, round), totalOre: minorFromOre(set.totalOre, currency, round)
});

/**
 * Porten annonseskriverne (growth) får injisert. `reserve` svarer `null` når ingenting øker; ellers holder den økningen til `confirm`/`release`/`unknown`. Avslag kastes som `FinancePayoutCapError` og revideres
 * (`finance.payout_cap_denied`, uten beløp) før noe når leverandøren.
 */
export function createAdSpendCapPort(pool: pg.Pool): AdSpendCapPort {
  return {
    async reserve(request: AdSpendCapRequest): Promise<SpendCapHold | null> {
      const currency = request.currency !== null && /^[A-Z]{3}$/.test(request.currency) ? request.currency : null;
      // Uten lesbar valuta kan øretallene bare brukes til å avgjøre OM noe øker; en økning nektes uansett under.
      const framesOf = (set: SpendLimitSet, round: "down" | "up"): ExposureFrames => exposureFrames(currency === null ? set : inCurrency(set, currency, round));
      const after = framesOf(request.after, "up");
      const increase = exposureIncrease(request.before === null ? null : framesOf(request.before, "down"), after);
      if (increase !== null && increase.dayMinor === 0n && increase.monthMinor === 0n) return null;
      const correlation = {
        ...(request.actorPersonId !== undefined ? { actorPersonId: request.actorPersonId } : {}),
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {})
      };
      const subject: PayoutCapSubject = {
        tenantId: request.tenantId, toolId: request.toolId, action: request.action, subjectKind: "ad_budget", subjectId: request.subjectId, ...correlation,
        ...(request.deviceId !== undefined ? { deviceId: request.deviceId } : {})
      };
      const reservation = await auditingPayoutCap(pool, subject, async () => {
        if (increase === null) throw new FinancePayoutCapError("payout_cap_limit_required", currency ?? "XXX", "ad_budget");
        if (currency === null) throw new FinancePayoutCapError("payout_cap_unreadable", "XXX", "ad_budget");
        return withMemoryTransaction(pool, request.tenantId, [request.memorySpaceId], (client) => reserveExposure(client, {
          tenantId: request.tenantId, memorySpaceId: request.memorySpaceId, subjectKind: "ad_budget", subjectId: request.subjectId, toolId: request.toolId, action: request.action, currency, ...correlation
        }, after, increase), { isolation: "read committed" });
      });
      const settle = (outcome: ReservationOutcome): Promise<void> =>
        withMemoryTransaction(pool, request.tenantId, [request.memorySpaceId], (client) => settleReservation(client, request.tenantId, reservation, outcome));
      return { confirm: () => settle("confirmed"), release: () => settle("released"), unknown: () => settle("unknown") };
    }
  };
}
