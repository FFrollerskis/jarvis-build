import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { RadarFacts, RadarFormat, RadarKind, RadarQuarantineCause, RadarTrust } from "@jarvis/contracts";
import { scanStructuredForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { RadarOpportunityDraft } from "./opportunity.ts";

/**
 * SKRIVELAGET (eneste som skriver radarens to tabeller; lesingen ligger i `reader.ts`). ÉN transaksjonsgrense: `inTenant` (RLS FORCE, tenant-kontekst server-side); databasefeil blir en lukket feil (kun SQLSTATE,
 * aldri databasens egen tekst). Hemmelighetsskanneren (`scanStructuredForSecrets`, SEC2: den ENE kilden) kjøres over ALT som ville blitt lagret FØR noe skrives: et funn betyr at elementet ikke lagres i det hele tatt
 * (kun kode og telling). Karantene lagrer kun metadata (CHECK i migrasjon 286). Revisjonen av en karantene skrives i SAMME transaksjon som raden, så de aldri kan skille lag.
 */
export const RADAR_AUDIT_TYPE = "evolution.radar_quarantine";
export const RADAR_ACTOR_REF = "system:evolution-radar";

export class RadarStoreError extends Error {
  constructor(readonly sqlstate: string) {
    super(`radar_store_error:${sqlstate}`);
    this.name = "RadarStoreError";
  }
}

const SQLSTATE_FORMAT = /^[0-9A-Z]{5}$/;
/** En databasefeil bærer alltid en `code`-streng; en programmeringsfeil (`TypeError`) gjør ikke det og skal komme høylytt frem. */
const isDriverError = (error: unknown): boolean => typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string";

export async function inTenant<T>(pool: pg.Pool, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  try {
    return await withTenantTransaction(pool, tenantId, fn);
  } catch (error) {
    if (!isDriverError(error)) throw error;
    const code = (error as { code: string }).code;
    throw new RadarStoreError(SQLSTATE_FORMAT.test(code) ? code : "unknown");
  }
}

export interface RadarItemWrite {
  readonly source_name: string;
  readonly source_url: string;
  readonly radar_kind: RadarKind;
  readonly source_format: RadarFormat;
  readonly adapter_id: string;
  readonly adapter_version: string;
  readonly fetched_at: string;
  readonly content_digest: string;
  readonly bytes: number;
  readonly trust: RadarTrust;
  readonly findings: readonly string[];
  readonly title: string | null;
  readonly summary: string | null;
  readonly facts: RadarFacts;
  readonly task_id: string;
}

export interface RadarSaveInput {
  readonly item: RadarItemWrite;
  /** `null` for karantene. */
  readonly opportunity: (RadarOpportunityDraft & { readonly subject_key: string }) | null;
  /** Årsaken når elementet settes i karantene. */
  readonly cause: Exclude<RadarQuarantineCause, "secret_detected"> | null;
}

export type RadarSaveOutcome =
  /** Skanneren fant en hemmelighet: ingen rad (kun revisjon). Er hemmeligheten i selve kildenavnet, brukes navnet verken i revisjonen eller i sluket. */
  | { readonly kind: "secret"; readonly source_name_clean: boolean }
  | { readonly kind: "inserted"; readonly item_id: string; readonly superseded: number }
  /** Et lagret element motsier nå primærkilden: erstattet av en karantenerad. */
  | { readonly kind: "replaced"; readonly item_id: string }
  /** Primærkilden bekrefter nå et tidligere uverifisert element: muligheten er fornyet. */
  | { readonly kind: "upgraded"; readonly item_id: string; readonly superseded: number }
  | { readonly kind: "duplicate" };

async function auditQuarantine(client: pg.PoolClient, tenantId: string, cause: RadarQuarantineCause, payload: Record<string, unknown>): Promise<void> {
  // Kun koder og id-er: aldri kildeinnhold.
  await writeAudit(client, { tenant_id: tenantId, person_id: "system" }, { type: RADAR_AUDIT_TYPE, decision: "DENY", reason: cause, payload });
}

async function insertItem(client: pg.PoolClient, tenantId: string, item: RadarItemWrite): Promise<string | null> {
  const id = `radar-item-${randomUUID()}`;
  const r = await client.query(
    `INSERT INTO evolution_radar_items (tenant_id, item_id, source_name, source_url, radar_kind, source_format, adapter_id, adapter_version, fetched_at, content_digest, bytes, trust, findings, title, summary, facts, actor_ref, task_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14, $15, $16::jsonb, $17, $18)
     ON CONFLICT (tenant_id, source_name, content_digest) DO NOTHING
     RETURNING item_id`,
    [tenantId, id, item.source_name, item.source_url, item.radar_kind, item.source_format, item.adapter_id, item.adapter_version, item.fetched_at, item.content_digest, item.bytes, item.trust, [...item.findings], item.title, item.summary, JSON.stringify(item.facts), RADAR_ACTOR_REF, item.task_id]
  );
  return (r.rowCount ?? 0) === 1 ? id : null;
}

/** Erstatter eventuelle åpne muligheter om det samme (`superseded`) og setter inn den nye. Returnerer hvor mange som ble erstattet. */
async function insertOpportunity(client: pg.PoolClient, tenantId: string, itemId: string, taskId: string, opportunity: NonNullable<RadarSaveInput["opportunity"]>): Promise<number> {
  const superseded = await client.query(
    "UPDATE evolution_radar_opportunities SET status = 'superseded' WHERE tenant_id = $1 AND opportunity_type = $2 AND subject_key = $3 AND status = 'open'",
    [tenantId, opportunity.opportunity_type, opportunity.subject_key]
  );
  const f = opportunity.factors;
  await client.query(
    `INSERT INTO evolution_radar_opportunities (tenant_id, opportunity_id, item_id, subject_key, opportunity_type, next_step, quality_gain, cost_reduction, reliability_gain, security_urgency, business_value, complexity, reversibility,
       blast_radius, credential_or_external_dependency, evidence_quality, score, primary_status, evidence_ready, class_hint, actor_ref, task_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
    [tenantId, `radar-opp-${randomUUID()}`, itemId, opportunity.subject_key, opportunity.opportunity_type, opportunity.next_step, f.quality_gain, f.cost_reduction, f.reliability_gain, f.security_urgency, f.business_value, f.complexity,
      f.reversibility, f.blast_radius, f.credential_or_external_dependency, f.evidence_quality, opportunity.score, opportunity.primary_status, opportunity.evidence_ready, opportunity.class_hint, RADAR_ACTOR_REF, taskId]
  );
  return superseded.rowCount ?? 0;
}

/** Lagrer ETT vurdert element (egen transaksjon: ett dårlig element velter aldri resten av sveipet). */
export async function saveRadarElement(pool: pg.Pool, tenantId: string, input: RadarSaveInput): Promise<RadarSaveOutcome> {
  const { item, opportunity, cause } = input;
  const scanned = scanStructuredForSecrets({ source_name: item.source_name, source_url: item.source_url, title: item.title, summary: item.summary, facts: item.facts, findings: [...item.findings] });
  if (scanned.findings.length > 0) {
    const nameIsClean = scanStructuredForSecrets(item.source_name).findings.length === 0;
    await inTenant(pool, tenantId, (client) => auditQuarantine(client, tenantId, "secret_detected", { radar_kind: item.radar_kind, source_format: item.source_format, ...(nameIsClean ? { source_name: item.source_name } : {}) }));
    return { kind: "secret", source_name_clean: nameIsClean };
  }
  return inTenant(pool, tenantId, async (client): Promise<RadarSaveOutcome> => {
    const auditPayload = (itemId: string): Record<string, unknown> => ({ item_id: itemId, source_name: item.source_name, radar_kind: item.radar_kind, source_format: item.source_format, findings: [...item.findings] });
    const inserted = await insertItem(client, tenantId, item);
    if (inserted !== null) {
      if (cause !== null) await auditQuarantine(client, tenantId, cause, auditPayload(inserted));
      const superseded = opportunity === null ? 0 : await insertOpportunity(client, tenantId, inserted, item.task_id, opportunity);
      return { kind: "inserted", item_id: inserted, superseded };
    }
    const existing = (await client.query("SELECT item_id, trust FROM evolution_radar_items WHERE tenant_id = $1 AND source_name = $2 AND content_digest = $3", [tenantId, item.source_name, item.content_digest])).rows[0] as
      | { item_id: string; trust: string }
      | undefined;
    if (existing === undefined || existing.trust !== "untrusted") return { kind: "duplicate" };
    if (cause === "primary_mismatch") {
      await client.query("DELETE FROM evolution_radar_items WHERE tenant_id = $1 AND item_id = $2", [tenantId, existing.item_id]);
      const replacement = await insertItem(client, tenantId, item);
      if (replacement === null) return { kind: "duplicate" };
      await auditQuarantine(client, tenantId, cause, auditPayload(replacement));
      return { kind: "replaced", item_id: replacement };
    }
    if (opportunity?.primary_status === "verified") {
      const open = (await client.query("SELECT primary_status FROM evolution_radar_opportunities WHERE tenant_id = $1 AND item_id = $2 AND status = 'open'", [tenantId, existing.item_id])).rows[0] as { primary_status: string } | undefined;
      if (open !== undefined && open.primary_status !== "verified") {
        const superseded = await insertOpportunity(client, tenantId, existing.item_id, item.task_id, opportunity);
        return { kind: "upgraded", item_id: existing.item_id, superseded };
      }
    }
    return { kind: "duplicate" };
  });
}

/** Oppbevaring: rader eldre enn `cutoffIso` (hentetidspunkt) slettes; mulighetene følger med (FK ON DELETE CASCADE). */
export async function deleteExpiredRadarItems(pool: pg.Pool, tenantId: string, cutoffIso: string): Promise<number> {
  return inTenant(pool, tenantId, async (client) => (await client.query("DELETE FROM evolution_radar_items WHERE tenant_id = $1 AND fetched_at < $2", [tenantId, cutoffIso])).rowCount ?? 0);
}
