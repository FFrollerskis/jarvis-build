// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { createHash } from "node:crypto";
import type pg from "pg";
import type { MemorySpace } from "@jarvis/contracts";

/**
 * WP-WIRE1b (funn 2): minnegrafen (`memory_links`, `relations`) skrives deterministisk og uten modellkall, i SAMME transaksjon som minneskrivingen (`MemoryWriter.apply`).
 * AV som standard: skriveren får opsjonen `links` av prosessen (`JARVIS_MEMORY_LINKS=on`); modulen leser aldri miljøet. Uten opsjonen kjøres ingen av spørringene her.
 *
 *  - `related`: aktive minner fra SAMME ytring (samme tenant, rom, eier og bevis-episode), maks `MAX_RELATED_LINKS` per skrevet minne, ett ordnet par (`from` < `to`).
 *  - `contradicts`: et forslag i karantene mot den levende raden det strider mot, kun der begge id-ene er fra samme skriving (samme eier og rom). Motstrid på tvers av personer er DEFERRED.
 *  - `co_mentioned` (`relations`): et aktivt minne som nevner minst to entiteter, maks `MAX_CO_MENTION_PAIRS` ordnede par; `source_id` = minnets kilde, så sletting av kilden fjerner nøyaktig dette beviset.
 *  - `similar` er DEFERRED (krever en ekte embedding-modell og en spørring som returnerer id-er; `local-hash-v1` har ingen mening).
 *
 * Lenkene bærer kun id-er. Søket (`MemoryRetriever.search`) utvider ett hopp og viser kun AKTIVE minner; RLS (tenant og rom) gjelder uendret, og `contradicts` fra et forslag i karantene utvider derfor ingenting før eieren har godkjent det.
 */
export const MAX_RELATED_LINKS = 5;
export const MAX_CO_MENTION_PAIRS = 3;
export const CO_MENTIONED_KIND = "co_mentioned";
const CREATED_BY = "memory-writer";

export interface RelatedScope {
  tenantId: string;
  space: MemorySpace;
  ownerPersonId: string;
  episodeId: string;
  itemId: string;
}

/** `related` mellom det skrevne minnet og de andre AKTIVE minnene fra samme episode (samme eier). Beskyttede (`special`) tar bare ledige plasser, så de aldri fortrenger et åpent minne fra de som kobles. */
export async function linkRelatedItems(client: pg.PoolClient, scope: RelatedScope): Promise<void> {
  await client.query(
    `INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by)
     SELECT $1::text, $2::text, LEAST(o.memory_item_id, $5::text), GREATEST(o.memory_item_id, $5::text), 'related', 1, $6::text
       FROM (SELECT memory_item_id FROM memory_items
              WHERE tenant_id = $1 AND space = $2 AND owner_person_id = $3 AND evidence_episode_id = $4 AND status = 'active' AND memory_item_id <> $5
              ORDER BY (sensitivity = 'special'), created_at DESC, memory_item_id LIMIT ${MAX_RELATED_LINKS}) o
     ON CONFLICT DO NOTHING`,
    [scope.tenantId, scope.space, scope.ownerPersonId, scope.episodeId, scope.itemId, CREATED_BY]
  );
}

/** `contradicts` fra forslaget i karantene til den raden det strider mot. */
export async function linkContradiction(client: pg.PoolClient, tenantId: string, space: MemorySpace, quarantinedItemId: string, liveItemId: string): Promise<void> {
  await client.query(
    `INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by)
     VALUES ($1, $2, $3, $4, 'contradicts', 1, $5) ON CONFLICT DO NOTHING`,
    [tenantId, space, quarantinedItemId, liveItemId, CREATED_BY]
  );
}

/** Stabil id: samme (tenant, rom, fra, til, art, kilde) gir samme rad, så gjentatt bevis aldri dupliseres. */
export function coMentionRelationId(tenantId: string, space: MemorySpace, fromEntity: string, toEntity: string, sourceId: string): string {
  return `rel-${createHash("sha256").update([tenantId, space, fromEntity, toEntity, CO_MENTIONED_KIND, sourceId].join("\u0000")).digest("hex").slice(0, 24)}`;
}

/** Ordnede par (`a` < `b`) av de distinkte entitetene, i sortert rekkefølge (uavhengig av rekkefølgen uttrekket nevnte dem i), maks `MAX_CO_MENTION_PAIRS`. */
export function coMentionPairs(entityIds: readonly string[]): Array<[string, string]> {
  const ids = [...new Set(entityIds)].sort();
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length && pairs.length < MAX_CO_MENTION_PAIRS; j++) pairs.push([ids[i] as string, ids[j] as string]);
  }
  return pairs;
}

export async function linkCoMentionedEntities(client: pg.PoolClient, tenantId: string, space: MemorySpace, sourceId: string, entityIds: readonly string[]): Promise<void> {
  for (const [from, to] of coMentionPairs(entityIds)) {
    await client.query(
      `INSERT INTO relations (relation_id, tenant_id, space, from_entity, to_entity, kind, source_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (relation_id) DO NOTHING`,
      [coMentionRelationId(tenantId, space, from, to, sourceId), tenantId, space, from, to, CO_MENTIONED_KIND, sourceId]
    );
  }
}
