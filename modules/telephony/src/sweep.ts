import type { MemorySpace } from "@jarvis/contracts";
import type { CommsStore } from "@jarvis/comms";
import { CALLBACK_TTL_MS } from "./inbound.ts";
import { dialRequestId, settleDialing, type DialAttempt } from "./outbound.ts";
import type { EventContext, SessionRow, TelephonyStore } from "./store.ts";

/**
 * WP-JX5a L2: gjenoppretting og vedlikehold. Ingen ringing og ingen leverandørkall herfra, noensinne:
 *  - utløpt kø og utløpt tilbakeringing avsluttes,
 *  - et anrop som ble stående i `dialing` (krasj midt i utsendelsen) avgjøres fra journalen: uavklart = `unknown`; bevislig usendt = `failed` (aldri tilbake i køen av seg selv),
 *  - innkommende samtaler uten livstegn blir en tilbakeringing; utgående blir `unknown`,
 *  - et `unknown` eieren ikke har avklart på 30 dager avsluttes nøytralt (`expired`, aldri «fullført»/«feilet» uten bevis), så nummer og manus ikke beholdes for alltid,
 *  - utløpte, avsluttede sesjoner slettes (oppbevaringsfrist).
 */
export const STALE_DIALING_MS = 5 * 60_000;
export const STALE_LIVE_MS = 2 * 3_600_000;
export const UNKNOWN_MAX_MS = 30 * 86_400_000;
const SWEEP_SESSION_ID = "telephony-sweep";

export interface SweepDeps {
  readonly store: TelephonyStore;
  /** `null` = utgående er ikke koblet på: et `dialing`-anrop fra før kan da ikke slås opp og blir `unknown`. */
  readonly comms: CommsStore | null;
  readonly provider: string | null;
  readonly warn?: (event: Record<string, unknown>) => void;
}

export interface SweepResult {
  expired: number;
  recovered: number;
  timed_out: number;
  purged: number;
  failed: number;
}

export async function sweepTelephony(deps: SweepDeps, tenantId: string, limit = 100): Promise<SweepResult> {
  const { store } = deps;
  const now = store.now();
  const result: SweepResult = { expired: 0, recovered: 0, timed_out: 0, purged: 0, failed: 0 };
  const due = await store.txAllSpaces(tenantId, (client) =>
    store.listDue(client, tenantId, { now, staleDialing: new Date(now.getTime() - STALE_DIALING_MS), staleLive: new Date(now.getTime() - STALE_LIVE_MS), staleUnknown: new Date(now.getTime() - UNKNOWN_MAX_MS) }, limit));

  for (const row of due) {
    try {
      const attempt = row.state === "dialing" && deps.comms !== null
        ? await deps.comms.findAttempt(tenantId, row.memory_space_id as MemorySpace, dialRequestId(row.call_id, row.version))
        : null;
      await store.tx(tenantId, [row.memory_space_id], async (client) => {
        const current = await store.lockSession(client, tenantId, row.call_id, [row.memory_space_id]);
        if (current === null || current.version !== row.version || current.state !== row.state) return;
        await settle(deps, client, current, attempt, result);
      });
    } catch {
      result.failed += 1;
      deps.warn?.({ msg: "telephony_sweep_row_failed", call_id: row.call_id });
    }
  }
  result.purged = await store.txAllSpaces(tenantId, (client) => store.purgeExpired(client, tenantId, limit));
  return result;
}

async function settle(deps: SweepDeps, client: Parameters<Parameters<TelephonyStore["tx"]>[2]>[0], row: SessionRow, attempt: DialAttempt, result: SweepResult): Promise<void> {
  const { store } = deps;
  const context: EventContext = { actor_kind: "system", channel: "sweep", actor: { person_id: row.actor_person_id, session_id: SWEEP_SESSION_ID } };
  if (row.state === "queued") {
    await store.transition(client, row, { to: "expired", event: "expired", reason: "queue_expired", context, patch: { end_reason: "queue_expired" } });
    result.expired += 1;
  } else if (row.state === "callback_pending") {
    await store.transition(client, row, { to: "expired", event: "callback_expired", reason: "callback_expired", context, patch: { end_reason: "callback_expired" } });
    result.expired += 1;
  } else if (row.state === "unknown") {
    await store.transition(client, row, { to: "expired", event: "expired", reason: "unresolved_expired", context, patch: { end_reason: "unresolved_expired" } });
    result.expired += 1;
  } else if (row.state === "dialing") {
    if (deps.comms === null) await store.transition(client, row, { to: "unknown", event: "recovered", reason: "outcome_unknown", context });
    else await settleDialing(store, client, row, attempt, { provider: deps.provider, context, mode: "recovery" });
    result.recovered += 1;
  } else if (row.direction === "inbound") {
    await store.transition(client, row, { to: "callback_pending", event: "timed_out", reason: "timed_out", context, patch: { expires_at: new Date(store.now().getTime() + CALLBACK_TTL_MS) } });
    result.timed_out += 1;
  } else {
    await store.transition(client, row, { to: "unknown", event: "timed_out", reason: "timed_out", context });
    result.timed_out += 1;
  }
}
