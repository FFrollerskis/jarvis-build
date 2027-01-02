// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";
import type { ContextDimension, ContextDimensionSnapshot, ContextObservationRow, PersonContextSnapshot } from "./types.ts";

/**
 * Ren LESING av `context_observations` (ingen skrivevei i denne filen). Skilt ut fra `service.ts` (WP-JX6a), så en leser - selvdiagnosens tilstedeværelse - ikke drar med seg motorens skrivestier.
 *
 * Ferskhets-vinduer per dimensjon (millisekunder): en observasjon flagges `stale: true` når `now - observed_at` overstiger vinduet. Dimensjonene blir foreldet i ulikt tempo: et møte har kort levetid
 * og må re-avledes ofte, et sted endrer seg sjeldnere. Konfigurerbart per instans; dette er dokumenterte standardverdier, ikke en påstand om en «riktig» universell verdi.
 */
export const DEFAULT_MAX_AGE_MS: Record<ContextDimension, number> = {
  place: 60 * 60_000, // 1 time - sted endres sjelden brått
  device: 15 * 60_000, // 15 min - "aktiv enhet" regnes gyldig en kort stund etter siste signal
  meeting: 5 * 60_000, // 5 min - møtestatus maa re-avledes ofte (kort levetid per natur, se types.ts)
  activity: 30 * 60_000
};

const ALL_DIMENSIONS: readonly ContextDimension[] = ["place", "device", "meeting", "activity"];

export function mapContextRow(row: Record<string, unknown>): ContextObservationRow {
  return {
    observation_id: row["observation_id"] as string,
    tenant_id: row["tenant_id"] as string,
    person_id: row["person_id"] as string,
    memory_space_id: row["memory_space_id"] as string,
    dimension: row["dimension"] as ContextDimension,
    value: row["value"] as Record<string, unknown>,
    basis: row["basis"] as ContextObservationRow["basis"],
    source_type: row["source_type"] as string,
    source_instance_id: (row["source_instance_id"] as string | null) ?? null,
    confidence: (row["confidence"] as number | null) ?? null,
    observed_at: new Date(row["observed_at"] as string).toISOString(),
    created_at: new Date(row["created_at"] as string).toISOString(),
    updated_at: new Date(row["updated_at"] as string).toISOString()
  };
}

export interface ContextReaderOptions {
  maxAgeMs?: Partial<Record<ContextDimension, number>>;
  guard?: RetrievalGuard;
}

export class ContextReader {
  private readonly maxAgeMs: Record<ContextDimension, number>;
  private readonly guard: RetrievalGuard;

  constructor(private readonly pool: pg.Pool, options: ContextReaderOptions = {}) {
    this.maxAgeMs = { ...DEFAULT_MAX_AGE_MS, ...options.maxAgeMs };
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
  }

  /**
   * Den ferskeste kjente verdien per dimensjon for (tenant, person, space) - ALLTID med eksplisitt `basis`/`stale`, aldri en stille gjetning fremstilt som fakta. En dimensjon uten observasjon gir `null`.
   * Radene valideres mot forespurt tenant, rom og person før retur.
   */
  async current(tenantId: string, personId: string, memorySpace: MemorySpace): Promise<PersonContextSnapshot> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT * FROM context_observations WHERE tenant_id = $1 AND person_id = $2 AND memory_space_id = $3`,
        [tenantId, personId, memorySpace]
      );
      const byDimension = new Map<ContextDimension, ContextObservationRow>();
      for (const raw of this.guard.admit(rows, { entry: "context:ContextReader.current", tenantId, spaces: [memorySpace], person: personId })) {
        const mapped = mapContextRow(raw);
        byDimension.set(mapped.dimension, mapped);
      }
      const now = Date.now();
      const dimensions = {} as Record<ContextDimension, ContextDimensionSnapshot | null>;
      for (const dimension of ALL_DIMENSIONS) {
        const row = byDimension.get(dimension);
        if (!row) {
          dimensions[dimension] = null;
          continue;
        }
        const ageMs = now - new Date(row.observed_at).getTime();
        dimensions[dimension] = {
          value: row.value,
          basis: row.basis,
          source_type: row.source_type,
          source_instance_id: row.source_instance_id,
          confidence: row.confidence,
          observed_at: row.observed_at,
          stale: ageMs > this.maxAgeMs[dimension]
        };
      }
      return {
        tenant_id: tenantId,
        person_id: personId,
        memory_space_id: memorySpace,
        generated_at: new Date(now).toISOString(),
        dimensions
      };
    });
  }
}
