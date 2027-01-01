import type pg from "pg";
import type { MemorySpace } from "@jarvis/contracts";

/**
 * WP-SECFIX33: en kobling til CRM-kjernen (selskap, kontakt, lead, mulighet, aktivitet) må peke til en rad i SAMME minneområde. Fremmednøklene har ingen rom-kolonne, og referansekontrollen i Postgres går forbi radsikkerheten, så skrivestiene
 * kontrollerer det selv, med SAMME feil for en ukjent id og en id i et annet område. Ellers ville en rad i ett område peke inn i et annet, og sletting av det andre området måtte rydde etter.
 */
export class BusinessCrossScopeReferenceError extends Error {
  constructor(
    public readonly field: string,
    public readonly id: string
  ) {
    super(`business_cross_scope_reference:${field}:${id}`);
    this.name = "BusinessCrossScopeReferenceError";
  }
}

const TARGETS = {
  company_id: "business_companies",
  contact_id: "business_contacts",
  lead_id: "business_leads",
  opportunity_id: "business_opportunities",
  activity_id: "business_activities"
} as const;

export type BusinessReferenceField = keyof typeof TARGETS;
export type BusinessReferences = Partial<Record<BusinessReferenceField, string | null | undefined>>;

/**
 * WP-JX4b: en sammenslått rad (tombstone) er ikke et gyldig mål for en ny kobling. Uten sammenslåinger er `merged_into_id` alltid null og svaret uendret. Databasevakten i migrasjon 226 håndhever det samme for alle skrivere.
 */
const ACTIVE_ONLY: Partial<Record<keyof typeof TARGETS, string>> = { company_id: " AND merged_into_id IS NULL", contact_id: " AND merged_into_id IS NULL" };

/** Det første oppgitte feltet med en id som ikke finnes i dette området (i feltenes faste rekkefølge), eller `null`. */
export async function findCrossScopeReference(
  client: pg.PoolClient,
  tenantId: string,
  memorySpace: MemorySpace,
  references: BusinessReferences
): Promise<{ field: BusinessReferenceField; id: string } | null> {
  for (const field of Object.keys(TARGETS) as BusinessReferenceField[]) {
    const id = references[field];
    if (id === null || id === undefined) continue;
    const { rows } = await client.query(`SELECT 1 FROM ${TARGETS[field]} WHERE ${field} = $1 AND tenant_id = $2 AND memory_space_id = $3${ACTIVE_ONLY[field] ?? ""}`, [id, tenantId, memorySpace]);
    if (rows.length === 0) return { field, id };
  }
  return null;
}

export async function assertSameSpaceReferences(client: pg.PoolClient, tenantId: string, memorySpace: MemorySpace, references: BusinessReferences): Promise<void> {
  const bad = await findCrossScopeReference(client, tenantId, memorySpace, references);
  if (bad !== null) throw new BusinessCrossScopeReferenceError(bad.field, bad.id);
}
