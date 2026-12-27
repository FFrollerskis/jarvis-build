import { createHash } from "node:crypto";
import type pg from "pg";

/**
 * Q-20 (docs/DATA_ERASURE.md): trygt fundament delt av `@jarvis/erasure`
 * (skriver ledgeren) og `@jarvis/knowledge` (leser den, for
 * resurrection-suppression - §5). Ligger i `@jarvis/core` fordi begge
 * modulene allerede avhenger av core, og en syklisk avhengighet mellom
 * erasure og knowledge dermed unngås.
 *
 * `erasure_fingerprints` lagrer ALDRI slettet innhold - kun en irreversibel
 * fingerprint av canonical identity (§5 i BO-en: "Ikke lagre slettet
 * body/subject/content").
 */
export function computeErasureFingerprint(
  tenantId: string,
  sourceType: string,
  sourceInstanceId: string,
  externalId: string
): string {
  return createHash("sha256").update(`${tenantId}|${sourceType}|${sourceInstanceId}|${externalId}`).digest("hex");
}

/**
 * Ren lesing (RLS-skopet av kallerens tenant-kontekst) - brukes av
 * `KnowledgeSyncService` FØR den oppretter et nytt canonical document.
 */
export async function isFingerprintErased(
  client: pg.PoolClient | pg.Pool,
  tenantId: string,
  sourceType: string,
  sourceInstanceId: string,
  externalId: string
): Promise<boolean> {
  const fingerprint = computeErasureFingerprint(tenantId, sourceType, sourceInstanceId, externalId);
  const { rows } = await client.query("SELECT 1 FROM erasure_fingerprints WHERE tenant_id = $1 AND fingerprint = $2", [
    tenantId,
    fingerprint
  ]);
  return rows.length > 0;
}

export interface ErasureFingerprintTarget {
  sourceType: string;
  sourceInstanceId: string;
  externalId: string;
}

/** Skriver suppresjons-fingerprints for et sett med slettede knowledge-dokumenter, i samme transaksjon som selve slettingen. */
export async function recordErasureFingerprints(
  client: pg.PoolClient,
  tenantId: string,
  erasureRequestId: string,
  targets: readonly ErasureFingerprintTarget[]
): Promise<void> {
  for (const target of targets) {
    const fingerprint = computeErasureFingerprint(tenantId, target.sourceType, target.sourceInstanceId, target.externalId);
    await client.query(
      `INSERT INTO erasure_fingerprints (fingerprint, tenant_id, source_type, source_instance_id, erasure_request_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, fingerprint) DO NOTHING`,
      [fingerprint, tenantId, target.sourceType, target.sourceInstanceId, erasureRequestId]
    );
  }
}

export type ErasureRequestStatus = "pending" | "completed" | "failed";

export interface ErasureRequestRow {
  request_id: string;
  tenant_id: string;
  scope_type: string;
  scope_summary: Record<string, unknown>;
  status: ErasureRequestStatus;
  record_counts: Record<string, number>;
  /** Det som ble beholdt da slettingen ble utført (317); `null` for kvitteringer fra før kolonnen fantes. */
  retained?: unknown[] | null;
  started_at: string;
  completed_at: string | null;
}

/** Idempotency-sjekk: finnes denne request_id-en allerede, brukes den lagrede tilstanden i stedet for å slette på nytt. */
export async function findErasureRequest(client: pg.PoolClient | pg.Pool, tenantId: string, requestId: string): Promise<ErasureRequestRow | undefined> {
  const { rows } = await client.query("SELECT * FROM erasure_requests WHERE tenant_id = $1 AND request_id = $2", [
    tenantId,
    requestId
  ]);
  return rows[0] as ErasureRequestRow | undefined;
}

export async function insertPendingErasureRequest(
  client: pg.PoolClient,
  requestId: string,
  tenantId: string,
  scopeType: string,
  scopeSummary: Record<string, unknown>,
  actor: { personId?: string; deviceId?: string }
): Promise<void> {
  await client.query(
    `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, actor_person_id, actor_device_id)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6)`,
    [requestId, tenantId, scopeType, JSON.stringify(scopeSummary), actor.personId ?? null, actor.deviceId ?? null]
  );
}

export async function completeErasureRequest(
  client: pg.PoolClient,
  requestId: string,
  recordCounts: Record<string, number>,
  retained?: readonly unknown[]
): Promise<void> {
  // WP-H3 fiksrunde 1 (review A-L1): `error = NULL` - en kvittering som feilet først og lyktes ved et nytt forsøk med samme nøkkel skal ikke beholde den gamle feilkoden ved siden av `status = completed`.
  await client.query(
    `UPDATE erasure_requests SET status = 'completed', record_counts = $2, retained = $3, error = NULL, completed_at = now() WHERE request_id = $1`,
    [requestId, JSON.stringify(recordCounts), retained === undefined ? null : JSON.stringify(retained)]
  );
}

/**
 * WP-H3 fiksrunde 2 (delta-review A-F2): fyller `actor_person_id`/`actor_device_id` på en EKSISTERENDE kvittering som mangler dem, og overskriver ALDRI en aktør som allerede står der (hver kolonne for seg, `COALESCE`).
 * Brukes når en `failed` kvittering (skrevet uten aktør av en eldre kodeversjon) lykkes ved et nytt forsøk med samme nøkkel: ellers ville en FULLFØRT kvittering stå uten aktør. Kjøres i samme transaksjon som `completeErasureRequest`.
 */
export async function fillMissingErasureActor(
  client: pg.PoolClient,
  requestId: string,
  actor: { personId?: string; deviceId?: string }
): Promise<void> {
  await client.query(
    `UPDATE erasure_requests SET actor_person_id = COALESCE(actor_person_id, $2), actor_device_id = COALESCE(actor_device_id, $3) WHERE request_id = $1`,
    [requestId, actor.personId ?? null, actor.deviceId ?? null]
  );
}

/**
 * Kjøres UTENFOR den rullede-tilbake transaksjonen (fail-closed §5: hele
 * slettingen - INKLUSIVE den opprinnelige "pending"-raden - rulles tilbake
 * ved feil, så en ren UPDATE ville ikke funnet raden). UPSERT: skriver en
 * NY `failed`-rad hvis "pending"-raden aldri ble committet, ellers
 * oppdaterer en eksisterende rad. Egen tilkobling + egen tenant-RLS-kontekst.
 *
 * WP-H3 fiksrunde 2 (delta-review A-F2): valgfri SISTE parameter `actor` (hvem som ba om slettingen). En NY `failed`-rad får aktøren; en eksisterende rad beholder sin aktør
 * (`COALESCE(eksisterende, ny)` per kolonne: en manglende aktør fylles, en som finnes overskrives aldri). Uten `actor` er oppførselen den samme som før (kolonnene settes ikke).
 */
export async function failErasureRequest(
  pool: pg.Pool,
  tenantId: string,
  requestId: string,
  scopeType: string,
  scopeSummary: Record<string, unknown>,
  safeErrorMessage: string,
  actor?: { personId?: string; deviceId?: string }
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
    await client.query(
      `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, error, completed_at, actor_person_id, actor_device_id)
       VALUES ($1, $2, $3, $4, 'failed', $5, now(), $6, $7)
       ON CONFLICT (request_id) DO UPDATE SET status = 'failed', error = $5, completed_at = now(),
         actor_person_id = COALESCE(erasure_requests.actor_person_id, EXCLUDED.actor_person_id),
         actor_device_id = COALESCE(erasure_requests.actor_device_id, EXCLUDED.actor_device_id)`,
      [requestId, tenantId, scopeType, JSON.stringify(scopeSummary), safeErrorMessage.slice(0, 200), actor?.personId ?? null, actor?.deviceId ?? null]
    );
    await client.query("COMMIT");
  } catch (err) {
    // Denne funksjonen sin egen, dokumenterte kontrakt er "kaster aldri" (kalleren i
    // erasure-service.ts sin catch-blokk skal aldri selv kunne feile på GRUNN av
    // denne beste-innsats-loggingen) - MEN et `catch { }` uten fanget feil OG uten
    // logging betydde at et INSERT/COMMIT-feil her (i motsetning til et `pool.connect()`-
    // feil, som skjer FØR denne try-blokken og derfor propagerer til kalleren sin egen
    // `.catch()`) forsvant HELT sporløst - kontrakten "kaster aldri" ble reelt "sier
    // aldri fra". Rettet: loggfør BEGGE feilene (selve persisteringen OG en eventuell
    // rollback-feil), fortsatt UTEN å kaste - isolasjonen er bevisst, kun stillheten var feilen.
    console.error(JSON.stringify({
      msg: "erasure_fail_status_persist_write_failed",
      request_id: requestId,
      tenant_id: tenantId,
      scope_type: scopeType,
      error: err instanceof Error ? err.message : String(err)
    }));
    await client.query("ROLLBACK").catch((rollbackErr) => {
      console.error(JSON.stringify({
        msg: "erasure_fail_status_rollback_failed",
        request_id: requestId,
        tenant_id: tenantId,
        error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
      }));
    });
  } finally {
    client.release();
  }
}
