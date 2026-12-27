import type pg from "pg";
import { MemorySpaceSchema, serializeMemorySpaces } from "@jarvis/contracts";

/**
 * RLS-kontekst-helpers for erasure (docs/DATA_ERASURE.md §3). Speiler
 * `@jarvis/memory`'s `withMemoryTransaction`-mønster, men uten
 * `assertSpacesAllowed()`-helse-vakten: den regelen (`health` kan ALDRI
 * kombineres med andre spaces i SAMME lesing/skriving) gjelder normal
 * innholds-LESING/SKRIVING der en samtale kan blande innhold fra flere
 * spaces i ett resultatsett. Her partisjonerer vi ALLTID `health` i sin
 * EGEN separate RLS-kontekst (se `partitionSpaces`) - den samme
 * sikkerhetsinvarianten håndheves fortsatt, bare eksplisitt i stedet for
 * via den delte hjelperen.
 */
export async function setSpaceContext(client: pg.PoolClient, tenantId: string, spaces: readonly string[]): Promise<void> {
  await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', $2, true)", [
    tenantId,
    serializeMemorySpaces(spaces)
  ]);
}

export async function setTenantOnlyContext(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
}

/**
 * D-358: transaksjonslokal GUC (`is_local=true`, SAMME mønster som
 * `jarvis.tenant_id` over - forsvinner automatisk ved COMMIT/ROLLBACK,
 * lekker ALDRI til en senere transaksjon/tilkobling) som lar
 * `memory_versions` sin `forbid_mutation()`-trigger (062_memory_erasure_
 * bypass.sql) slippe gjennom NØYAKTIG denne transaksjonens DELETE - append-
 * only-prinsippet gjelder UENDRET for enhver annen tilgang. Kalles KUN av
 * `ErasureService.executeErasure()` sin "delete"-gren, ALDRI "count"/preview.
 */
export async function setErasureInProgress(client: pg.PoolClient): Promise<void> {
  await client.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
}

/** Splitt en liste med spaces i [ikke-health-gruppen, health-gruppen-eller-tom] - aldri blandet i én RLS-kontekst. */
export function partitionSpaces(spaces: readonly string[]): { rest: string[]; health: string[] } {
  const health = spaces.filter((s) => s === "health");
  const rest = spaces.filter((s) => s !== "health");
  return { rest, health };
}

/**
 * Rom-gruppene et omfang som går på tvers av rom (person, kunnskapsdokument, kunnskapskilde) må gå gjennom: de kjente rommene uten `health` samlet, `health` alene, og HVERT rom tenanten ikke har en `memory_spaces`-rad for, alene.
 * Ingen romskopet tabell har fremmednøkkel til `memory_spaces`, og skriverne tar hvert rom kalleren er gitt, så enhver av tabellene kan ha rader i et rom uten rad (en tenant får normalt rad bare for noen av rommene). RLS-konteksten
 * slippes bare gjennom for rommene den nevner, så uten disse gruppene ville radene stille bli liggende mens slettingen meldte «completed». Et rom er aldri i to grupper, så ingen rad telles to ganger.
 */
export function erasureRoomGroups(knownSpaces: readonly string[]): string[][] {
  const { rest, health } = partitionSpaces(knownSpaces);
  return [rest, health, ...unlistedRooms(knownSpaces).map((space) => [space])].filter((group) => group.length > 0);
}

/** Rommene tenanten ikke har en `memory_spaces`-rad for. */
function unlistedRooms(knownSpaces: readonly string[]): string[] {
  return MemorySpaceSchema.options.filter((space) => !knownSpaces.includes(space));
}

/** Hvert rom for seg (tenant-omfanget): de kjente først, i katalogens rekkefølge, deretter rommene uten rad. Rekkefølgen betyr noe for fremmednøkler på tvers av rom: en rad i et kjent rom som peker inn i et rom uten rad, slettes før raden den peker på. */
export function everyRoom(knownSpaces: readonly string[]): string[] {
  return [...knownSpaces, ...unlistedRooms(knownSpaces)];
}

export async function tenantSpaces(client: pg.PoolClient, tenantId: string): Promise<string[]> {
  await setTenantOnlyContext(client, tenantId);
  const { rows } = await client.query("SELECT DISTINCT space FROM memory_spaces WHERE tenant_id = $1", [tenantId]);
  return (rows as Array<{ space: string }>).map((r) => r.space);
}
