// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { LearningClient } from "./types.ts";

/**
 * Etter en FULLFØRT sletting (tenant, person eller minneområde) kan en kilde som fortsatt har rader fra før slettingen (verktøyledgeren og hendelsesloggen er append-only) ikke gi ny erfaring om det slettede:
 * en kilderad som er opprettet før slettingen ble fullført, undertrykkes. Sletting av en samtale eller av kunnskap fjerner ikke erfaringer (samme grense som `erasure-fence`).
 */
export interface ErasureCutoffs {
  readonly tenantMs: number | undefined;
  readonly personMs: ReadonlyMap<string, number>;
  readonly spaceMs: ReadonlyMap<string, number>;
}

export async function readErasureCutoffs(client: LearningClient, tenantId: string): Promise<ErasureCutoffs> {
  const { rows } = await client.query<{ scope_type: string; person_id: string | null; memory_space_id: string | null; at_ms: number }>(
    `SELECT scope_type, scope_summary ->> 'person_id' AS person_id, scope_summary ->> 'memory_space_id' AS memory_space_id, (extract(epoch FROM completed_at) * 1000)::float8 AS at_ms
       FROM erasure_requests
      WHERE tenant_id = $1 AND status = 'completed' AND completed_at IS NOT NULL AND scope_type IN ('tenant', 'person', 'memory_space')`,
    [tenantId]
  );
  let tenantMs: number | undefined;
  const personMs = new Map<string, number>();
  const spaceMs = new Map<string, number>();
  const later = (map: Map<string, number>, key: string | null, at: number): void => {
    if (key !== null) map.set(key, Math.max(map.get(key) ?? 0, at));
  };
  for (const row of rows) {
    if (row.scope_type === "tenant") tenantMs = Math.max(tenantMs ?? 0, row.at_ms);
    else if (row.scope_type === "person") later(personMs, row.person_id, row.at_ms);
    else later(spaceMs, row.memory_space_id, row.at_ms);
  }
  return { tenantMs, personMs, spaceMs };
}

/** Er kilderaden (opprettet `anchorMs`) fra før en sletting som gjelder den? Sammenligningen er inkluderende: i tvil utelates raden. */
export function erasedSince(cutoffs: ErasureCutoffs, anchorMs: number, persons: ReadonlyArray<string | null | undefined>, space: string | null): boolean {
  const limits: number[] = [];
  if (cutoffs.tenantMs !== undefined) limits.push(cutoffs.tenantMs);
  for (const person of persons) {
    const at = typeof person === "string" ? cutoffs.personMs.get(person) : undefined;
    if (at !== undefined) limits.push(at);
  }
  const spaceAt = space === null ? undefined : cutoffs.spaceMs.get(space);
  if (spaceAt !== undefined) limits.push(spaceAt);
  return limits.some((limit) => anchorMs <= limit);
}
