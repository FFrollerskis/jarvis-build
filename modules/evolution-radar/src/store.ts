import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { RadarFacts, RadarFormat, RadarKind, RadarQuarantineCause, RadarTrust } from "@jarvis/contracts";
import { scanStructuredForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { RadarOpportunityDraft } from "./opportunity.ts";

/**
 * SKRIVELAGET (eneste som skriver radarens to tabeller; lesingen ligger i `reader.ts`). ÉN transaksjonsgrense: `inTenant` (RLS FORCE, tenant-kontekst server-side); databasefeil blir en lukket feil (kun SQLSTATE,
 * aldri databasens egen tekst). Hemmelighetsskanneren (`scanStructuredForSecrets`, SEC2: den ENE kilden) kjøres over ALT som ville blitt lagret FØR noe skrives (den ukuttede teksten skannes av vurderingen): et funn
 * betyr at elementet ikke lagres i det hele tatt (kun kode og telling); traff vurderingen kun i sammendragets ulagrede hale, skrives raden uten sammendrag og treffet revideres. Karantene lagrer kun metadata (CHECK i migrasjon 286). Revisjonen av en karantene skrives i SAMME transaksjon som raden, så de aldri kan
 * skille lag. Køen speiler det som faktisk observeres: muligheten for et emne vurderes på nytt ved hver observasjon (også nedover), og noe som ikke kan gi en mulighet, lukker de gamle.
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
  /** Emnet elementet gjelder (sha256 over kilde og stabil nøkkel). */
  readonly subject_key: string;
  /** Muligheten elementet HOLDER for emnet; `null` for karantene og for øvrige elementer med samme emne. */
  readonly opportunity: RadarOpportunityDraft | null;
  /** Observasjonen av emnet kan ikke gi noen mulighet (karantene, motsigelse, tilbaketrukket, hemmelighet): emnets åpne muligheter erstattes. */
  readonly retire: boolean;
  /** Årsaken når elementet settes i karantene. */
  readonly cause: Exclude<RadarQuarantineCause, "secret_detected"> | null;
  /** Noe som ville blitt lagret, hadde en mulig hemmelighet: ingen rad. */
  readonly secret: boolean;
  /** Kun sammendragets ulagrede hale hadde en mulig hemmelighet: `item` er uten sammendrag, lagres som ellers, og treffet revideres. */
  readonly secretTail: boolean;
}

export type RadarSaveOutcome =
  /** Skanneren fant en hemmelighet: ingen rad (kun revisjon). Er hemmeligheten i selve kildenavnet, brukes navnet verken i revisjonen eller i sluket. */
  | { readonly kind: "secret"; readonly source_name_clean: boolean; readonly superseded: number }
  | { readonly kind: "inserted"; readonly item_id: string; readonly superseded: number }
  /** Et lagret element motsier nå primærkilden eller treffer mønstrene: erstattet av en karantenerad. */
  | { readonly kind: "replaced"; readonly item_id: string; readonly superseded: number }
  /** Samme innhold, ny vurdering av muligheten: bekreftelsen kom (`upgraded`) eller forsvant (`downgraded`), eller elementet observeres igjen etter å ha vært erstattet (`renewed`). */
  | { readonly kind: "upgraded" | "downgraded" | "renewed"; readonly item_id: string; readonly superseded: number }
  | { readonly kind: "duplicate"; readonly superseded: number };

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

/** Erstatter (`superseded`) åpne muligheter for emnet eller elementet, uansett type (en endret `kind` på kilden gir en ny type for samme element). */
async function supersede(client: pg.PoolClient, tenantId: string, subjectKey: string, itemId: string | null): Promise<number> {
  const r = await client.query("UPDATE evolution_radar_opportunities SET status = 'superseded' WHERE tenant_id = $1 AND status = 'open' AND (subject_key = $2 OR item_id = $3)", [tenantId, subjectKey, itemId]);
  return r.rowCount ?? 0;
}

async function insertOpportunity(client: pg.PoolClient, tenantId: string, itemId: string, taskId: string, subjectKey: string, opportunity: RadarOpportunityDraft): Promise<void> {
  const f = opportunity.factors;
  await client.query(
    `INSERT INTO evolution_radar_opportunities (tenant_id, opportunity_id, item_id, subject_key, opportunity_type, next_step, quality_gain, cost_reduction, reliability_gain, security_urgency, business_value, complexity, reversibility,
       blast_radius, credential_or_external_dependency, evidence_quality, score, primary_status, evidence_ready, class_hint, actor_ref, task_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
    [tenantId, `radar-opp-${randomUUID()}`, itemId, subjectKey, opportunity.opportunity_type, opportunity.next_step, f.quality_gain, f.cost_reduction, f.reliability_gain, f.security_urgency, f.business_value, f.complexity,
      f.reversibility, f.blast_radius, f.credential_or_external_dependency, f.evidence_quality, opportunity.score, opportunity.primary_status, opportunity.evidence_ready, opportunity.class_hint, RADAR_ACTOR_REF, taskId]
  );
}

/** Det som faktisk observeres, vinner: muligheten for et allerede lagret element vurderes på nytt, også nedover. En avvist mulighet gjenopprettes aldri. */
async function reconcile(client: pg.PoolClient, tenantId: string, itemId: string, taskId: string, subjectKey: string, draft: RadarOpportunityDraft): Promise<RadarSaveOutcome> {
  const rows = (
    await client.query(
      "SELECT item_id, opportunity_type, primary_status, status FROM evolution_radar_opportunities WHERE tenant_id = $1 AND ((status = 'open' AND (subject_key = $2 OR item_id = $3)) OR (status = 'dismissed' AND item_id = $3))",
      [tenantId, subjectKey, itemId]
    )
  ).rows as Array<{ item_id: string; opportunity_type: string; primary_status: string; status: string }>;
  const open = rows.filter((r) => r.status === "open");
  const mine = open.find((r) => r.item_id === itemId);
  if (open.length === 1 && mine !== undefined && mine.opportunity_type === draft.opportunity_type && mine.primary_status === draft.primary_status) return { kind: "duplicate", superseded: 0 };
  const superseded = await supersede(client, tenantId, subjectKey, itemId);
  if (rows.some((r) => r.status === "dismissed")) return { kind: "duplicate", superseded };
  await insertOpportunity(client, tenantId, itemId, taskId, subjectKey, draft);
  const before = mine?.primary_status;
  const kind = before === undefined || before === draft.primary_status ? "renewed" : draft.primary_status === "verified" ? "upgraded" : before === "verified" ? "downgraded" : "renewed";
  return { kind, item_id: itemId, superseded };
}

/** Lagrer ETT vurdert element (egen transaksjon: ett dårlig element velter aldri resten av sveipet). */
export async function saveRadarElement(pool: pg.Pool, tenantId: string, input: RadarSaveInput): Promise<RadarSaveOutcome> {
  const { item, subject_key: subjectKey, opportunity, retire, cause } = input;
  const scanned = scanStructuredForSecrets({ source_name: item.source_name, source_url: item.source_url, title: item.title, summary: item.summary, facts: item.facts, findings: [...item.findings] });
  if (input.secret || scanned.findings.length > 0) {
    const nameIsClean = scanStructuredForSecrets(item.source_name).findings.length === 0;
    const superseded = await inTenant(pool, tenantId, async (client) => {
      await auditQuarantine(client, tenantId, "secret_detected", { radar_kind: item.radar_kind, source_format: item.source_format, ...(nameIsClean ? { source_name: item.source_name } : {}) });
      return supersede(client, tenantId, subjectKey, null);
    });
    return { kind: "secret", source_name_clean: nameIsClean, superseded };
  }
  return inTenant(pool, tenantId, async (client): Promise<RadarSaveOutcome> => {
    // Kildenavnet er allerede skannet (inngår i `scanned` over).
    if (input.secretTail) await auditQuarantine(client, tenantId, "secret_detected", { radar_kind: item.radar_kind, source_format: item.source_format, source_name: item.source_name });
    const auditPayload = (itemId: string): Record<string, unknown> => ({ item_id: itemId, source_name: item.source_name, radar_kind: item.radar_kind, source_format: item.source_format, findings: [...item.findings] });
    const retireSubject = async (): Promise<number> => (retire ? supersede(client, tenantId, subjectKey, null) : 0);
    /** Plasserer muligheten for et NYTT element, eller lukker emnets gamle når elementet ikke kan ha noen. */
    const place = async (itemId: string): Promise<number> => {
      if (opportunity === null) return retireSubject();
      const superseded = await supersede(client, tenantId, subjectKey, itemId);
      await insertOpportunity(client, tenantId, itemId, item.task_id, subjectKey, opportunity);
      return superseded;
    };
    const inserted = await insertItem(client, tenantId, item);
    if (inserted !== null) {
      if (cause !== null) await auditQuarantine(client, tenantId, cause, auditPayload(inserted));
      return { kind: "inserted", item_id: inserted, superseded: await place(inserted) };
    }
    const existing = (await client.query("SELECT item_id, trust FROM evolution_radar_items WHERE tenant_id = $1 AND source_name = $2 AND content_digest = $3", [tenantId, item.source_name, item.content_digest])).rows[0] as
      | { item_id: string; trust: string }
      | undefined;
    if (existing === undefined) return { kind: "duplicate", superseded: 0 };
    // Innhold som holdes i karantene gir aldri en mulighet, uansett hva denne observasjonen ville gitt.
    if (existing.trust !== "untrusted") return { kind: "duplicate", superseded: retire || opportunity !== null ? await supersede(client, tenantId, subjectKey, null) : 0 };
    // Samme innhold er nå mistenkelig (motsagt eller truffet av mønstrene): raden erstattes av en karantenerad.
    if (cause !== null) {
      await client.query("DELETE FROM evolution_radar_items WHERE tenant_id = $1 AND item_id = $2", [tenantId, existing.item_id]);
      const replacement = await insertItem(client, tenantId, item);
      if (replacement === null) return { kind: "duplicate", superseded: 0 };
      await auditQuarantine(client, tenantId, cause, auditPayload(replacement));
      return { kind: "replaced", item_id: replacement, superseded: await place(replacement) };
    }
    if (opportunity !== null) return reconcile(client, tenantId, existing.item_id, item.task_id, subjectKey, opportunity);
    return { kind: "duplicate", superseded: await retireSubject() };
  });
}

/** Tilbaketrukne varsler: kildens egne muligheter om dem, og for en primærkilde alle muligheter om dem i dens økosystem, erstattes. */
export async function retireWithdrawnOpportunities(pool: pg.Pool, tenantId: string, source: { readonly sourceName: string; readonly primaryFor: string | null }, advisoryIds: readonly string[]): Promise<number> {
  return inTenant(pool, tenantId, async (client) => {
    const r = await client.query(
      `UPDATE evolution_radar_opportunities AS o SET status = 'superseded'
        WHERE o.tenant_id = $1 AND o.status = 'open' AND EXISTS (
          SELECT 1 FROM evolution_radar_items AS i
           WHERE i.tenant_id = o.tenant_id AND i.item_id = o.item_id AND i.facts->>'advisory_id' = ANY($2::text[])
             AND (i.source_name = $3 OR COALESCE(i.facts->>'ecosystem', $4::text) = $4::text))`,
      [tenantId, [...advisoryIds], source.sourceName, source.primaryFor]
    );
    return r.rowCount ?? 0;
  });
}

/** Oppbevaring: rader eldre enn `cutoffIso` (hentetidspunkt) slettes; mulighetene følger med (FK ON DELETE CASCADE). */
export async function deleteExpiredRadarItems(pool: pg.Pool, tenantId: string, cutoffIso: string): Promise<number> {
  return inTenant(pool, tenantId, async (client) => (await client.query("DELETE FROM evolution_radar_items WHERE tenant_id = $1 AND fetched_at < $2", [tenantId, cutoffIso])).rowCount ?? 0);
}
