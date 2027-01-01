// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { GapClient } from "./types.ts";

/**
 * Etter en FULLFØRT sletting (tenant, person, minneområde eller samtale) kan en kilde som fortsatt har rader fra før slettingen (verktøyledgeren og hendelsesloggen er append-only) ikke gi et nytt hull om det slettede:
 * et signal som skjedde før slettingen ble fullført, undertrykkes (samme regel som erfaringsregisteret; sletting av et kunnskapsdokument fjerner ikke hull).
 */
export interface GapErasureCutoffs {
  readonly tenantMs: number | undefined;
  readonly persons: Readonly<Record<string, number>>;
  readonly spaces: Readonly<Record<string, number>>;
  /** Slettede samtaler (`session_id`). */
  readonly sessions: Readonly<Record<string, number>>;
}

export async function readGapErasureCutoffs(client: GapClient, tenantId: string): Promise<GapErasureCutoffs> {
  const { rows } = await client.query<{ scope_type: string; person_id: string | null; memory_space_id: string | null; session_id: string | null; at_ms: number }>(
    `SELECT scope_type, scope_summary ->> 'person_id' AS person_id, scope_summary ->> 'memory_space_id' AS memory_space_id, scope_summary ->> 'session_id' AS session_id, (extract(epoch FROM completed_at) * 1000)::float8 AS at_ms
       FROM erasure_requests
      WHERE tenant_id = $1 AND status = 'completed' AND completed_at IS NOT NULL AND scope_type IN ('tenant', 'person', 'memory_space', 'conversation')`,
    [tenantId]
  );
  let tenantMs: number | undefined;
  const persons: Record<string, number> = Object.create(null) as Record<string, number>;
  const spaces: Record<string, number> = Object.create(null) as Record<string, number>;
  const sessions: Record<string, number> = Object.create(null) as Record<string, number>;
  const later = (map: Record<string, number>, key: string | null, at: number): void => {
    if (key !== null) map[key] = Math.max(map[key] ?? 0, at);
  };
  for (const row of rows) {
    if (row.scope_type === "tenant") tenantMs = Math.max(tenantMs ?? 0, row.at_ms);
    else if (row.scope_type === "person") later(persons, row.person_id, row.at_ms);
    else if (row.scope_type === "memory_space") later(spaces, row.memory_space_id, row.at_ms);
    else later(sessions, row.session_id, row.at_ms);
  }
  return { tenantMs, persons, spaces, sessions };
}

/** Skjedde signalet før en sletting som gjelder det? Inkluderende sammenligning: i tvil utelates signalet. */
export function signalErasedSince(cutoffs: GapErasureCutoffs, atMs: number, personId: string, space: string | null, sessionId: string | null): boolean {
  const limits: number[] = [];
  if (cutoffs.tenantMs !== undefined) limits.push(cutoffs.tenantMs);
  const person = cutoffs.persons[personId];
  if (person !== undefined) limits.push(person);
  const room = space === null ? undefined : cutoffs.spaces[space];
  if (room !== undefined) limits.push(room);
  const session = sessionId === null ? undefined : cutoffs.sessions[sessionId];
  if (session !== undefined) limits.push(session);
  return limits.some((limit) => atMs <= limit);
}
