import type pg from "pg";

/**
 * Vern mot at en skriving som pågår under en sletting etterlater data (docs/DATA_ERASURE.md §11). To deler, begge i samme transaksjon som skrivingen:
 *
 *  1. En rådgivende lås per tenant: slettingen tar den EKSKLUSIVT før den sletter noe, og hver skriver tar den DELT som FØRSTE setning i transaksjonen. En skriving kommer derfor enten helt FØR slettingen (og slettes av den) eller helt ETTER.
 *  2. Et merke (antall fullførte slettinger som gjelder) tatt FØR innholdet leses: har det endret seg når skriveren har låsen, ble en sletting fullført etter lesingen, og ingenting skrives.
 *
 * Kun slettinger av tenant, person og minneområde teller: sletting av en samtale eller av kunnskap fjerner ikke minnet.
 */
const FENCE_KEY = (tenantId: string): string => `jarvis_erasure_fence:${tenantId}`;

export interface ErasureMark {
  /** Personen merket gjelder (null = en hvilken som helst person, for data som bygger på flere). */
  person_id: string | null;
  completed: number;
}

/** Feilen en skriver kaster (eller fanger) når en sletting ble fullført mens den arbeidet. */
export class ErasedDuringWriteError extends Error {
  constructor() {
    super("erasure_completed_during_write");
    this.name = "ErasedDuringWriteError";
  }
}

/** Slettingens side: tas før noe slettes, holdes til transaksjonen er ferdig. */
export async function lockErasureFenceForErasure(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [FENCE_KEY(tenantId)]);
}

/** Skriverens side: FØRSTE setning i skrivetransaksjonen (før andre låser, ellers kan en skriver og en sletting vente på hverandre). */
export async function lockErasureFenceForWrite(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [FENCE_KEY(tenantId)]);
}

/** Leses i en transaksjon med tenant-konteksten satt. */
export async function readErasureMark(client: pg.PoolClient, tenantId: string, personId: string | null = null): Promise<ErasureMark> {
  const result = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM erasure_requests
      WHERE tenant_id = $1 AND status = 'completed'
        AND (scope_type IN ('tenant', 'memory_space') OR (scope_type = 'person' AND ($2::text IS NULL OR scope_summary->>'person_id' = $2::text)))`,
    [tenantId, personId]
  );
  return { person_id: personId, completed: result.rows[0]?.n ?? 0 };
}

/**
 * Går inn i vernet FØRST i skrivetransaksjonen: tar den delte låsen og, når et merke er gitt, bekrefter at ingen sletting som gjelder er fullført siden det ble tatt. Kaster `ErasedDuringWriteError` ellers.
 */
export async function enterErasureFence(client: pg.PoolClient, tenantId: string, mark?: ErasureMark): Promise<void> {
  await lockErasureFenceForWrite(client, tenantId);
  if (mark === undefined) return;
  const now = await readErasureMark(client, tenantId, mark.person_id);
  if (now.completed !== mark.completed) throw new ErasedDuringWriteError();
}

/**
 * Om jobben får skrive et artefakt: `false` når innholdet til jobben er slettet (jobbraden er tømt av en personsletting, eller tenanten er slettet etter at jobben ble opprettet).
 * Tar vernet FØRST i transaksjonen; skriveren gjør INSERT-en i SAMME transaksjon, så ingen sletting kan komme imellom. Selve skrivingen står hos skriveren (ett skrivested per innholdskilde).
 */
export async function mayStoreTaskArtifact(client: pg.PoolClient, tenantId: string, taskId: string): Promise<boolean> {
  await lockErasureFenceForWrite(client, tenantId);
  const erased = await client.query(
    `SELECT 1 FROM tasks t WHERE t.task_id = $1 AND t.tenant_id = $2
        AND (t.contract->>'erased' = 'true'
             OR EXISTS (SELECT 1 FROM erasure_requests e WHERE e.tenant_id = t.tenant_id AND e.status = 'completed' AND e.scope_type = 'tenant' AND e.completed_at >= t.created_at))`,
    [taskId, tenantId]
  );
  return erased.rows.length === 0;
}
