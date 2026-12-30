// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { ciSourceDef } from "@jarvis/contracts";
import { withTenantTransaction } from "@jarvis/core";
import { setLearningSpaces } from "./db.ts";
import { SOURCE_IDS, type ExperiencePorts, type LearningClient, type LearningPool, type RetentionWindows, type SourceId } from "./types.ts";

/**
 * Oppbevaring: en erfaring lever aldri lenger enn kildens vindu. Kildens eget vindu kommer fra kildekartet (`tool_executions` 180 d, situasjonsloggen 30 d), og situasjonsloggens KONFIGURERTE vindu kan bare
 * gjøre det kortere. `tasks` og `events` har ingen oppryddingsjobb i dag: 180 dager her er en midlertidig, forsiktig verdi som eieren må bekrefte (se runbooken, EIERBESLUTNING).
 */
export const OWNER_DECISION_WINDOW_DAYS = 180;
/** Merker (uten innhold) ryddes så mange dager etter at kilderaden har gått ut av vinduet. */
export const MARK_GRACE_DAYS = 7;

function sourceDays(id: "tool_executions" | "situation_signal_log" | "tasks" | "events"): number {
  const retention = ciSourceDef(id)?.retention;
  return retention?.kind === "days" ? retention.days : OWNER_DECISION_WINDOW_DAYS;
}

export function retentionWindows(configuredSignalLogDays?: number): RetentionWindows {
  const sourceSignal = sourceDays("situation_signal_log");
  const signal = configuredSignalLogDays !== undefined && Number.isInteger(configuredSignalLogDays) && configuredSignalLogDays > 0 ? Math.min(sourceSignal, configuredSignalLogDays) : sourceSignal;
  return Object.freeze({
    tool_executions: sourceDays("tool_executions"),
    tasks: sourceDays("tasks"),
    situation_signal_log: signal,
    events: sourceDays("events")
  });
}

export interface PurgeResult {
  experiences: number;
  missed: number;
  deltas: number;
  marks: number;
}

export interface PurgeDeps {
  pool: LearningPool;
  tenantId: string;
  windows: RetentionWindows;
  ports: Pick<ExperiencePorts, "fence" | "audit">;
}

async function deleteCount(client: LearningClient, sql: string, values: unknown[]): Promise<number> {
  return (await client.query(sql, values)).rowCount ?? 0;
}

/** Sletter utløpte rader og gamle merker (aldri `suppressed`: glemt er glemt). Kjøres også under nødbremsen (kun sletting). */
export async function purgeExpiredExperiences(deps: PurgeDeps): Promise<PurgeResult> {
  return withTenantTransaction(deps.pool, deps.tenantId, async (client) => {
    await deps.ports.fence(client, deps.tenantId);
    await setLearningSpaces(client);
    const missed = await deleteCount(client, "DELETE FROM ci_missed_opportunities WHERE tenant_id = $1 AND retain_until <= now()", [deps.tenantId]);
    const deltas = await deleteCount(client, "DELETE FROM ci_session_deltas WHERE tenant_id = $1 AND retain_until <= now()", [deps.tenantId]);
    const experiences = await deleteCount(client, "DELETE FROM ci_experiences WHERE tenant_id = $1 AND retain_until <= now()", [deps.tenantId]);
    let marks = 0;
    for (const source of SOURCE_IDS) {
      marks += await deleteCount(
        client,
        "DELETE FROM ci_capture_marks WHERE tenant_id = $1 AND source_id = $2 AND disposition <> 'suppressed' AND anchor_at < now() - make_interval(days => $3)",
        [deps.tenantId, source, windowDays(deps.windows, source) + MARK_GRACE_DAYS]
      );
    }
    const result = { experiences, missed, deltas, marks };
    if (experiences + missed + deltas > 0) await deps.ports.audit(client, deps.tenantId, { type: "ci.retention_purged", counts: result });
    return result;
  });
}

function windowDays(windows: RetentionWindows, source: SourceId): number {
  return windows[source];
}
