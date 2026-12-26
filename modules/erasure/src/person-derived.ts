import type pg from "pg";
import { setSpaceContext, setTenantOnlyContext } from "./context.ts";

/** Sletting på personomfang: id-mengdene for personens AVLEDEDE data, i tillegg til radene som bærer person-id direkte. Kun LESING (tellingen og slettingen står i `plan.ts`). */
export interface PersonDerived {
  itemIds: string[];
  episodeIds: string[];
  summaryIds: string[];
  entityIds: string[];
  sourceIds: string[];
  observationIds: string[];
  /** Andres minner som gjøres aktive igjen fordi sammendraget som bar dem slettes (se `collectPersonDerived`). */
  reactivateItemIds: string[];
}

/**
 * Mengdene hentes ÉN gang, FØR noe slettes, og brukes både i tellemodus og slettemodus: predikatene leser rader slettingen selv fjerner, så et ferskt oppslag per tabell ville gitt ulike tall (falsk `plan_changed`).
 * Rommene leses gruppevis (`health` i egen RLS-kontekst) og mengdene samles på tvers før noe slettes: en entitet kan være koblet fra et annet rom enn den bor i.
 *  - Økter: personens økter, pluss øktene i personens episoder (rester etter en tidligere sletting av selve øktraden). Episoder avgjøres av eieren, aldri av økten alene.
 *  - Kilder: samtale- og forslagskildene i disse øktene og kildene personens egne minner bruker, UNNTATT kilder en annen persons minne også bygger på (beslutninger og forpliktelser følger kilden).
 *  - Entiteter: alle i tenanten som INGEN annen persons minne er koblet til (også foreldreløse rester); en entitet andre bruker står.
 *  - Sammendrag: bygger på minst ett av personens minner (også om det bygger på andres), på et minne som ikke finnes lenger, eller har innhold uten kilde.
 *  - Reaktivering: et dagssammendrag erstatter minnene det bygger på (de ugyldiggjøres). Slettes sammendraget, ville andres minner i det gå tapt: de gjøres derfor aktive igjen, KUN når det SISTE ugyldiggjøringssporet deres er nettopp
 *    konsolideringen (`consolidated_into_daily_summary`), aldri når eieren har glemt eller avvist minnet senere. Et nytt sveip kan konsolidere dem på nytt, uten personens innhold.
 */
export async function collectPersonDerived(client: pg.PoolClient, tenantId: string, personId: string, groups: readonly string[][]): Promise<PersonDerived> {
  const column = async (sql: string, values: unknown[]): Promise<string[]> => (await client.query<{ id: string }>(sql, values)).rows.map((row) => row.id);
  await setTenantOnlyContext(client, tenantId);
  const ownSessions = await column("SELECT session_id AS id FROM sessions WHERE tenant_id = $1 AND person_id = $2", [tenantId, personId]);
  const items = new Set<string>();
  const itemSources = new Set<string>();
  const sessions = new Set(ownSessions);
  const episodes = new Set<string>();
  const observations = new Set<string>();
  for (const group of groups) {
    await setSpaceContext(client, tenantId, group);
    const owned = await client.query<{ memory_item_id: string; source_id: string }>("SELECT memory_item_id, source_id FROM memory_items WHERE tenant_id = $1 AND owner_person_id = $2", [tenantId, personId]);
    for (const row of owned.rows) {
      items.add(row.memory_item_id);
      itemSources.add(row.source_id);
    }
    const spoken = await client.query<{ episode_id: string; session_id: string }>("SELECT episode_id, session_id FROM memory_episodes WHERE tenant_id = $1 AND owner_person_id = $2", [tenantId, personId]);
    for (const row of spoken.rows) {
      episodes.add(row.episode_id);
      sessions.add(row.session_id);
    }
    for (const id of await column("SELECT observation_id AS id FROM vision_event_observations WHERE tenant_id = $1 AND person_id = $2", [tenantId, personId])) observations.add(id);
  }
  const itemIds = [...items];
  const sessionSources = await column(
    `SELECT s.source_id AS id FROM memory_sources s
      WHERE s.tenant_id = $1 AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS u(sid)
             WHERE (s.kind = 'conversation' AND (s.ref = u.sid OR left(s.ref, length(u.sid) + 1) = u.sid || ':'))
                OR (s.kind = 'tool' AND s.ref IN ('memory.propose:' || u.sid, 'memory.propose.owner:' || u.sid)))`,
    [tenantId, [...sessions]]
  );
  const candidateSources = [...new Set([...sessionSources, ...itemSources])];
  const entities = new Set<string>();
  const sharedEntities = new Set<string>();
  const sharedSources = new Set<string>();
  const summaries = new Set<string>();
  const reactivate = new Set<string>();
  for (const group of groups) {
    await setSpaceContext(client, tenantId, group);
    for (const id of await column("SELECT entity_id AS id FROM entities WHERE tenant_id = $1", [tenantId])) entities.add(id);
    for (const id of await column(
      "SELECT DISTINCT l.entity_id AS id FROM memory_item_entities l JOIN memory_items m ON m.tenant_id = l.tenant_id AND m.memory_item_id = l.memory_item_id WHERE l.tenant_id = $1 AND m.owner_person_id <> $2",
      [tenantId, personId]
    )) sharedEntities.add(id);
    for (const id of await column("SELECT DISTINCT source_id AS id FROM memory_items WHERE tenant_id = $1 AND owner_person_id <> $2 AND source_id = ANY($3::text[])", [tenantId, personId, candidateSources])) sharedSources.add(id);
    const groupSummaries = await column(
      `SELECT s.summary_id AS id FROM summaries s
        WHERE s.tenant_id = $1
          AND (s.evidence_item_ids && $2::text[]
               OR EXISTS (SELECT 1 FROM unnest(s.evidence_item_ids) AS u(item) WHERE NOT EXISTS (SELECT 1 FROM memory_items m WHERE m.tenant_id = s.tenant_id AND m.memory_item_id = u.item))
               OR (cardinality(s.evidence_item_ids) = 0 AND s.content NOT LIKE 'Ingen nye minner %'))`,
      [tenantId, itemIds]
    );
    for (const id of groupSummaries) summaries.add(id);
    // Én gjennomlesning av revisjonssporet for kandidatene (siste ugyldiggjøring per minne), ikke ett oppslag per minne.
    for (const id of await column(
      `WITH candidates AS (
         SELECT m.memory_item_id FROM memory_items m
          WHERE m.tenant_id = $1 AND m.owner_person_id IS DISTINCT FROM $2 AND m.status = 'invalidated'
            AND EXISTS (SELECT 1 FROM summaries s WHERE s.tenant_id = $1 AND s.summary_id = ANY($3::text[]) AND m.memory_item_id = ANY(s.evidence_item_ids))
       ), last_invalidation AS (
         SELECT DISTINCT ON (a.payload->>'memory_item_id') a.payload->>'memory_item_id' AS item_id, a.payload->>'reason' AS reason
           FROM audit_events a
          WHERE a.tenant_id = $1 AND a.type = 'memory.invalidate' AND a.payload->>'memory_item_id' IN (SELECT memory_item_id FROM candidates)
          ORDER BY a.payload->>'memory_item_id', a.audit_id DESC
       )
       SELECT item_id AS id FROM last_invalidation WHERE reason = 'consolidated_into_daily_summary'`,
      [tenantId, personId, groupSummaries]
    )) reactivate.add(id);
  }
  return {
    itemIds,
    episodeIds: [...episodes],
    summaryIds: [...summaries],
    entityIds: [...entities].filter((id) => !sharedEntities.has(id)),
    sourceIds: candidateSources.filter((id) => !sharedSources.has(id)),
    observationIds: [...observations],
    reactivateItemIds: [...reactivate]
  };
}
