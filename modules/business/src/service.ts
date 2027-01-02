import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withMemoryTransaction } from "@jarvis/memory";
import type { MemorySpace } from "@jarvis/contracts";
import { assertSameSpaceReferences } from "./references.ts";
import type {
  BusinessActivity,
  BusinessCompany,
  BusinessContact,
  BusinessFollowup,
  BusinessLead,
  BusinessMetrics,
  BusinessOpportunity,
  CustomerTimelineEntry,
  FollowupStatus,
  OpportunityStage
} from "./types.ts";

export interface CreateCompanyInput {
  name: string;
  domain?: string;
  status?: BusinessCompany["status"];
  source?: string;
  owner_person_id?: string;
}

export interface CreateContactInput {
  name: string;
  company_id?: string;
  email?: string;
  phone?: string;
  title?: string;
  source?: string;
  owner_person_id?: string;
}

export interface CreateLeadInput {
  title: string;
  company_id?: string;
  contact_id?: string;
  status?: BusinessLead["status"];
  source?: string;
  /** Idempotent ingestion (§22): samme (source_type, source_instance_id, external_id) -> samme rad. */
  source_type?: string;
  source_instance_id?: string;
  external_id?: string;
  owner_person_id?: string;
}

export interface CreateOpportunityInput {
  title: string;
  company_id?: string;
  contact_id?: string;
  lead_id?: string;
  stage?: OpportunityStage;
  value_ore?: number;
  currency?: string;
  expected_close_date?: string;
  owner_person_id?: string;
}

export interface RecordActivityInput {
  activity_type: BusinessActivity["activity_type"];
  summary: string;
  company_id?: string;
  contact_id?: string;
  opportunity_id?: string;
  lead_id?: string;
  source_type?: string;
  source_instance_id?: string;
  external_id?: string;
  canonical_uri?: string;
  owner_person_id?: string;
  occurred_at?: string;
}

export interface CreateFollowupInput {
  title: string;
  company_id?: string;
  contact_id?: string;
  opportunity_id?: string;
  lead_id?: string;
  activity_id?: string;
  reason?: string;
  next_action?: string;
  due_at: string;
  priority?: BusinessFollowup["priority"];
  owner_person_id?: string;
  /** Idempotent oppfoelging-opprettelse (§22): dupliserte agent-kjøringer gir aldri doble oppgaver. */
  idempotency_key?: string;
}

// WP-JX4b (merge-bevisste lesinger, datadrevet: ingen flagg). Uten sammenslåinger er hver lesing nøyaktig som før: samme spørring, samme rader, og `merged_into_id` vises aldri når den er null.
const MERGE_TABLES = Object.freeze({
  company: Object.freeze({ table: "business_companies", id: "company_id" }),
  contact: Object.freeze({ table: "business_contacts", id: "contact_id" })
});

/** En aktiv rad vises uten `merged_into_id` (nøyaktig formen den hadde før migrasjon 226). */
function withoutNullMergeMarker<T>(row: T): T {
  if (row !== null && typeof row === "object" && (row as { merged_into_id?: unknown }).merged_into_id === null) delete (row as { merged_into_id?: unknown }).merged_into_id;
  return row;
}

/** Følger `merged_into_id` til den aktive raden (uten sammenslåinger: samme id). Databasevakten hindrer sirkler; dybden er likevel begrenset. */
async function canonicalId(client: pg.PoolClient, kind: "company" | "contact", tenantId: string, id: string): Promise<string> {
  const { table, id: column } = MERGE_TABLES[kind];
  const { rows } = await client.query(
    `WITH RECURSIVE chain(id, into_id, depth) AS (
       SELECT ${column}, merged_into_id, 0 FROM ${table} WHERE tenant_id = $1 AND ${column} = $2
       UNION ALL
       SELECT p.${column}, p.merged_into_id, c.depth + 1 FROM chain c JOIN ${table} p ON p.tenant_id = $1 AND p.${column} = c.into_id WHERE c.depth < 32
     ) SELECT id FROM chain WHERE into_id IS NULL LIMIT 1`,
    [tenantId, id]
  );
  return (rows[0] as { id: string } | undefined)?.id ?? id;
}

/** Finnes det minst én sammenslått rad av denne typen (i de synlige rommene)? Kun da trenger søket den merge-bevisste spørringen. */
async function hasMergedRows(client: pg.PoolClient, kind: "company" | "contact", tenantId: string): Promise<boolean> {
  return (await client.query(`SELECT 1 FROM ${MERGE_TABLES[kind].table} WHERE tenant_id = $1 AND merged_into_id IS NOT NULL LIMIT 1`, [tenantId])).rows.length > 0;
}

/** Søk med sammenslåinger: et treff på en sammenslått rad gir den aktive raden (aldri tombstonen), ellers samme filter, rekkefølge og grense. `match` er søkets eget filter. */
function mergedSearchSql(kind: "company" | "contact", match: string, order: string): string {
  const { table, id } = MERGE_TABLES[kind];
  return `WITH RECURSIVE hit(id, into_id, depth) AS (
      SELECT ${id}, merged_into_id, 0 FROM ${table} WHERE tenant_id = $1 AND (${match})
      UNION
      SELECT p.${id}, p.merged_into_id, h.depth + 1 FROM hit h JOIN ${table} p ON p.tenant_id = $1 AND p.${id} = h.into_id WHERE h.depth < 32
    )
    SELECT * FROM ${table} WHERE tenant_id = $1 AND ${id} IN (SELECT id FROM hit WHERE into_id IS NULL) ORDER BY ${order}`;
}

const COMPANY_MATCH = "name ILIKE $2 ESCAPE '\\' OR domain ILIKE $2 ESCAPE '\\'";
const COMPANY_ORDER = "(lower(name) = lower($3)) DESC, name ASC LIMIT $4";
const CONTACT_MATCH = "name ILIKE $2 ESCAPE '\\' OR email ILIKE $2 ESCAPE '\\'";
const CONTACT_ORDER = "name ASC LIMIT $3";

/**
 * UA-3 P0: kjerne-domenetjeneste for Business Graph. Gjenbruker
 * `withMemoryTransaction` (samme RLS-kontekst-primitiv som Memory/Knowledge/
 * Erasure) - ingen ny sikkerhetsmodell. Alle skrivinger scopes til
 * identity.tenant_id/memory_space via kalleren (se transport.ts).
 */
export class BusinessService {
  constructor(private readonly pool: pg.Pool) {}

  async createCompany(tenantId: string, memorySpace: MemorySpace, input: CreateCompanyInput): Promise<BusinessCompany> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const company_id = `biz-co-${randomUUID()}`;
      const { rows } = await client.query(
        `INSERT INTO business_companies (company_id, tenant_id, memory_space_id, name, domain, status, source, owner_person_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [
          company_id, tenantId, memorySpace, input.name, input.domain ?? null,
          input.status ?? "prospect", input.source ?? null, input.owner_person_id ?? null
        ]
      );
      return withoutNullMergeMarker(rows[0] as BusinessCompany);
    });
  }

  async createContact(tenantId: string, memorySpace: MemorySpace, input: CreateContactInput): Promise<BusinessContact> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      await assertSameSpaceReferences(client, tenantId, memorySpace, { company_id: input.company_id });
      const contact_id = `biz-ct-${randomUUID()}`;
      const { rows } = await client.query(
        `INSERT INTO business_contacts (contact_id, tenant_id, memory_space_id, company_id, name, email, phone, title, source, owner_person_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [
          contact_id, tenantId, memorySpace, input.company_id ?? null, input.name,
          input.email ?? null, input.phone ?? null, input.title ?? null,
          input.source ?? null, input.owner_person_id ?? null
        ]
      );
      return withoutNullMergeMarker(rows[0] as BusinessContact);
    });
  }

  /** Idempotent naar source_type/source_instance_id/external_id oppgis (§22): re-kjøring returnerer eksisterende rad. */
  async createLead(tenantId: string, memorySpace: MemorySpace, input: CreateLeadInput): Promise<BusinessLead> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      if (!(await sourceEventExists(client, "business_leads", tenantId, input))) {
        await assertSameSpaceReferences(client, tenantId, memorySpace, { company_id: input.company_id, contact_id: input.contact_id });
      }
      const lead_id = `biz-ld-${randomUUID()}`;
      const { rows } = await client.query(
        `INSERT INTO business_leads (lead_id, tenant_id, memory_space_id, company_id, contact_id, title, status, source, source_type, source_instance_id, external_id, owner_person_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (tenant_id, source_type, source_instance_id, external_id) DO UPDATE SET title = business_leads.title
         RETURNING *`,
        [
          lead_id, tenantId, memorySpace, input.company_id ?? null, input.contact_id ?? null,
          input.title, input.status ?? "new", input.source ?? null,
          input.source_type ?? null, input.source_instance_id ?? null, input.external_id ?? null,
          input.owner_person_id ?? null
        ]
      );
      return rows[0] as BusinessLead;
    });
  }

  async updateLeadStatus(tenantId: string, memorySpace: MemorySpace, leadId: string, status: BusinessLead["status"]): Promise<BusinessLead | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `UPDATE business_leads SET status = $1, updated_at = now() WHERE tenant_id = $2 AND lead_id = $3 RETURNING *`,
        [status, tenantId, leadId]
      );
      return (rows[0] as BusinessLead) ?? null;
    });
  }

  async createOpportunity(tenantId: string, memorySpace: MemorySpace, input: CreateOpportunityInput): Promise<BusinessOpportunity> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      await assertSameSpaceReferences(client, tenantId, memorySpace, { company_id: input.company_id, contact_id: input.contact_id, lead_id: input.lead_id });
      const opportunity_id = `biz-op-${randomUUID()}`;
      const { rows } = await client.query(
        `INSERT INTO business_opportunities (opportunity_id, tenant_id, memory_space_id, company_id, contact_id, lead_id, title, stage, value_ore, currency, expected_close_date, owner_person_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [
          opportunity_id, tenantId, memorySpace, input.company_id ?? null, input.contact_id ?? null,
          input.lead_id ?? null, input.title, input.stage ?? "new", input.value_ore ?? null,
          input.currency ?? "NOK", input.expected_close_date ?? null, input.owner_person_id ?? null
        ]
      );
      return rows[0] as BusinessOpportunity;
    });
  }

  /**
   * `valueOre` er valgfri: en deal sin endelige verdi ved lukking (typisk
   * "won") avviker ofte fra estimatet satt ved opprettelse - uten dette
   * parameteret fantes det INGEN kanonisk, RLS-trygg vei til å oppdatere
   * `value_ore` etter opprettelse (HOST FIX #1, D-75).
   */
  async updateOpportunityStage(
    tenantId: string,
    memorySpace: MemorySpace,
    opportunityId: string,
    stage: OpportunityStage,
    valueOre?: number
  ): Promise<BusinessOpportunity | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `UPDATE business_opportunities SET stage = $1, value_ore = COALESCE($4, value_ore), updated_at = now()
         WHERE tenant_id = $2 AND opportunity_id = $3 RETURNING *`,
        [stage, tenantId, opportunityId, valueOre ?? null]
      );
      return (rows[0] as BusinessOpportunity) ?? null;
    });
  }

  /**
   * Idempotent naar source_type/source_instance_id/external_id oppgis
   * (§22/§9 i BO-en): trygg re-prosessering av kilde-hendelser.
   *
   * Arkitekt-review MERGE BLOCKER (D-130, PR #79): selve INSERT-logikken bor
   * naa i `recordActivityInTransaction()` (frittstående funksjon under, tar
   * en ALLEREDE ÅPEN `pg.PoolClient`) - denne metoden er en TYNN wrapper som
   * åpner sin EGEN, frittstående transaksjon (uendret utad signatur/
   * oppførsel for eksisterende kallere, f.eks. `business-event-sync.ts`
   * sin Gmail/Calendar-synk). Support/Agreements kaller derimot
   * `recordActivityInTransaction()` DIREKTE med sin EGEN allerede-åpne
   * `client`, slik at tidslinje-raden skrives i SAMME transaksjon som selve
   * ticket-/kontrakt-raden - se `recordTicketTimelineActivity()`/
   * `recordContractTimelineActivity()` i `modules/support/src/service.ts`/
   * `modules/agreements/src/service.ts`.
   */
  async recordActivity(tenantId: string, memorySpace: MemorySpace, input: RecordActivityInput): Promise<BusinessActivity> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      // Koblingene kontrolleres her (offentlig inngang). `recordActivityInTransaction` brukes av tjenester som kontrollerer selv, og av pipelinens lukking, som kopierer radens egne koblinger.
      if (!(await sourceEventExists(client, "business_activities", tenantId, input))) {
        await assertSameSpaceReferences(client, tenantId, memorySpace, { company_id: input.company_id, contact_id: input.contact_id, opportunity_id: input.opportunity_id, lead_id: input.lead_id });
      }
      return recordActivityInTransaction(client, tenantId, memorySpace, input);
    });
  }

  /**
   * §9 i UA-3 business-event-linkage-byggeordren: deterministisk kontakt-
   * gjenkjenning via e-postadresse - PRIMÆR nøkkel for Gmail/Calendar-
   * hendelseslenking (aldri en LLM-gjetning). Case-insensitiv (samme
   * `lower(email)`-indeks som `021_business_contact_email_lookup.sql`).
   * Returnerer ALLE treff - kalleren avgjør selv om >1 betyr tvetydig
   * (§9: "never silently link the wrong company" - fail safe, ikke gjett).
   */
  async findContactsByEmail(tenantId: string, memorySpace: MemorySpace, email: string): Promise<BusinessContact[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM business_contacts WHERE tenant_id = $1 AND lower(email) = lower($2)`,
        [tenantId, email]
      );
      const found = rows as BusinessContact[];
      if (!found.some((c) => c.merged_into_id != null)) return found.map(withoutNullMergeMarker);
      // Et treff på en sammenslått kontakt er den aktive kontakten den gikk inn i (aldri tombstonen, aldri to ganger).
      const ids: string[] = [];
      for (const contact of found) {
        const id = contact.merged_into_id == null ? contact.contact_id : await canonicalId(client, "contact", tenantId, contact.contact_id);
        if (!ids.includes(id)) ids.push(id);
      }
      const active = (await client.query(`SELECT * FROM business_contacts WHERE tenant_id = $1 AND contact_id = ANY($2::text[])`, [tenantId, ids])).rows as BusinessContact[];
      return ids.flatMap((id) => active.filter((c) => c.contact_id === id)).map(withoutNullMergeMarker);
    });
  }

  /** WP-SECFIX1 (L3 b): ÉN kontakt på id (tenant-/space-skopet, kun lesing), `null` hvis den ikke finnes. */
  async getContact(tenantId: string, memorySpace: MemorySpace, contactId: string): Promise<BusinessContact | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const read = async (id: string): Promise<BusinessContact | undefined> =>
        (await client.query(`SELECT * FROM business_contacts WHERE tenant_id = $1 AND contact_id = $2`, [tenantId, id])).rows[0] as BusinessContact | undefined;
      let contact = await read(contactId);
      if (contact !== undefined && contact.merged_into_id != null) contact = await read(await canonicalId(client, "contact", tenantId, contactId));
      return contact === undefined ? null : withoutNullMergeMarker(contact);
    });
  }

  /**
   * D-396 (JARVIS-049): navnebasert oppslag. «Hva skjer med kunde X?» krevde tidligere en `company_id` modellen ikke kunne vite - nå finner
   * den selskapet fra navn/domene først. ILIKE-jokertegn i søket (`%`, `_`, `\\`) escapes slik at søket alltid er en ren delstreng.
   */
  async findCompanies(tenantId: string, memorySpace: MemorySpace, query: string, limit = 10): Promise<BusinessCompany[]> {
    const q = escapeLike(query.trim());
    if (!q) return [];
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const parameters = [tenantId, `%${q}%`, query.trim(), clampLimit(limit)];
      const { rows } = (await hasMergedRows(client, "company", tenantId))
        ? await client.query(mergedSearchSql("company", COMPANY_MATCH, COMPANY_ORDER), parameters)
        : await client.query(`SELECT * FROM business_companies WHERE tenant_id = $1 AND (${COMPANY_MATCH}) ORDER BY ${COMPANY_ORDER}`, parameters);
      return (rows as BusinessCompany[]).map(withoutNullMergeMarker);
    });
  }

  async findContacts(tenantId: string, memorySpace: MemorySpace, query: string, limit = 10): Promise<BusinessContact[]> {
    const q = escapeLike(query.trim());
    if (!q) return [];
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const parameters = [tenantId, `%${q}%`, clampLimit(limit)];
      const { rows } = (await hasMergedRows(client, "contact", tenantId))
        ? await client.query(mergedSearchSql("contact", CONTACT_MATCH, CONTACT_ORDER), parameters)
        : await client.query(`SELECT * FROM business_contacts WHERE tenant_id = $1 AND (${CONTACT_MATCH}) ORDER BY ${CONTACT_ORDER}`, parameters);
      return (rows as BusinessContact[]).map(withoutNullMergeMarker);
    });
  }

  /** Samlet kundebilde: selskap + kontakter + åpne muligheter/oppfølginger/loops + siste aktiviteter (alt tenant-/space-skopet, kun lesing). */
  async customerOverview(tenantId: string, memorySpace: MemorySpace, companyId: string, activityLimit = 10): Promise<CustomerOverview | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const readCompany = async (id: string): Promise<BusinessCompany | undefined> =>
        (await client.query(`SELECT * FROM business_companies WHERE tenant_id = $1 AND company_id = $2`, [tenantId, id])).rows[0] as BusinessCompany | undefined;
      let found = await readCompany(companyId);
      // Et sammenslått selskap viser kundebildet til selskapet det gikk inn i (radene er flyttet dit).
      if (found !== undefined && found.merged_into_id != null) {
        companyId = await canonicalId(client, "company", tenantId, companyId);
        found = await readCompany(companyId);
      }
      if (!found) return null;
      const company = withoutNullMergeMarker(found);
      const contacts = (await client.query(`SELECT * FROM business_contacts WHERE tenant_id = $1 AND company_id = $2 AND merged_into_id IS NULL ORDER BY name LIMIT 50`, [tenantId, companyId])).rows.map(withoutNullMergeMarker) as BusinessContact[];
      const opportunities = (await client.query(
        `SELECT opportunity_id, title, stage, value_ore, next_action, next_action_due_at FROM business_opportunities WHERE tenant_id = $1 AND company_id = $2 AND stage NOT IN ('won','lost') ORDER BY updated_at DESC LIMIT 20`,
        [tenantId, companyId]
      )).rows;
      const followups = (await client.query(
        `SELECT followup_id, title, due_at FROM business_followups WHERE tenant_id = $1 AND company_id = $2 AND status = 'open' ORDER BY due_at ASC LIMIT 20`,
        [tenantId, companyId]
      )).rows;
      const openLoops = (await client.query(
        `SELECT open_loop_id, loop_type, reason, priority, due_at FROM business_open_loops WHERE tenant_id = $1 AND company_id = $2 AND status = 'open'
         ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, due_at ASC NULLS LAST LIMIT 20`,
        [tenantId, companyId]
      )).rows;
      const recent = (await client.query(
        `SELECT activity_id, activity_type, summary, canonical_uri, occurred_at FROM business_activities WHERE tenant_id = $1 AND company_id = $2
         ORDER BY occurred_at DESC LIMIT $3`,
        [tenantId, companyId, clampLimit(activityLimit)]
      )).rows as CustomerTimelineEntry[];
      // WP-D2 (UA-3 «churn/product usage»): siste churn-vurdering(er) for kunden, i klartekst (signalene), uten konto-pseudonymer. Tom liste = ingen koblet produktkonto / ingen vurdering ennå.
      const churn = (await client.query(
        `SELECT risk_score::float8 AS risk_score, risk_level, signals, calculated_at FROM business_churn_assessments WHERE tenant_id = $1 AND company_id = $2
          ORDER BY risk_score DESC, account_ref ASC LIMIT 5`,
        [tenantId, companyId]
      )).rows as Array<{ risk_score: number; risk_level: string; signals: Array<{ label: string }>; calculated_at: Date }>;
      const churnRisk = churn.map((c) => ({ risk_score: c.risk_score, risk_level: c.risk_level, signals: c.signals.map((x) => x.label), calculated_at: new Date(c.calculated_at).toISOString() }));
      return { company, contacts, open_opportunities: opportunities, open_followups: followups, open_loops: openLoops, recent_activities: recent, churn_risk: churnRisk };
    });
  }

  /** "Hva skjer med kunde X?" (akseptansekriterium 1): komplett, kilde-forankret tidslinje for ett selskap. */
  async companyTimeline(tenantId: string, memorySpace: MemorySpace, companyId: string): Promise<CustomerTimelineEntry[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      companyId = await canonicalId(client, "company", tenantId, companyId);
      const { rows } = await client.query(
        `SELECT activity_id, activity_type, summary, canonical_uri, occurred_at
         FROM business_activities WHERE tenant_id = $1 AND company_id = $2
         ORDER BY occurred_at DESC`,
        [tenantId, companyId]
      );
      return rows as CustomerTimelineEntry[];
    });
  }

  /**
   * HOST FIX #1 (D-58): TIDLIGERE en ikke-atomisk SELECT-så-INSERT (SELECT
   * finner ingenting -> INSERT) - to samtidige kall med SAMME
   * `idempotency_key` kunne begge passere SELECT-sjekken FØR noen av dem
   * hadde committet sin INSERT (klassisk TOCTOU-race), og den andre INSERT-en
   * feilet da med `business_followups_tenant_id_idempotency_key_key`
   * unique-constraint-brudd i stedet for å returnere den EKSISTERENDE raden
   * (funnet av en genuin CI-race, ikke host-relatert - se D-58). Fikset til
   * SAMME atomiske `ON CONFLICT ... DO UPDATE ... RETURNING *`-mønster som
   * `createLead()`/`recordActivity()` allerede bruker for sine egne
   * nullable idempotens-nøkler - Postgres behandler NULL <> NULL i unique
   * constraints, så fravær av `idempotency_key` fortsatt ALDRI trigger en
   * konflikt (hver kall uten nøkkel forblir en ny rad, uendret oppførsel).
   */
  async createFollowup(tenantId: string, memorySpace: MemorySpace, input: CreateFollowupInput): Promise<BusinessFollowup> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const replay = input.idempotency_key === undefined ? false
        : (await client.query("SELECT 1 FROM business_followups WHERE tenant_id = $1 AND idempotency_key = $2", [tenantId, input.idempotency_key])).rows.length > 0;
      if (!replay) {
        await assertSameSpaceReferences(client, tenantId, memorySpace, {
          company_id: input.company_id, contact_id: input.contact_id, opportunity_id: input.opportunity_id, lead_id: input.lead_id, activity_id: input.activity_id
        });
      }
      const followup_id = `biz-fu-${randomUUID()}`;
      const { rows } = await client.query(
        `INSERT INTO business_followups (followup_id, tenant_id, memory_space_id, company_id, contact_id, opportunity_id, lead_id, activity_id, title, reason, next_action, due_at, priority, owner_person_id, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET title = business_followups.title
         RETURNING *`,
        [
          followup_id, tenantId, memorySpace, input.company_id ?? null, input.contact_id ?? null,
          input.opportunity_id ?? null, input.lead_id ?? null, input.activity_id ?? null,
          input.title, input.reason ?? null, input.next_action ?? null, input.due_at,
          input.priority ?? "normal", input.owner_person_id ?? null, input.idempotency_key ?? null
        ]
      );
      return rows[0] as BusinessFollowup;
    });
  }

  async completeFollowup(tenantId: string, memorySpace: MemorySpace, followupId: string): Promise<BusinessFollowup | null> {
    return this.setFollowupStatus(tenantId, memorySpace, followupId, "completed");
  }

  async cancelFollowup(tenantId: string, memorySpace: MemorySpace, followupId: string): Promise<BusinessFollowup | null> {
    return this.setFollowupStatus(tenantId, memorySpace, followupId, "cancelled");
  }

  private async setFollowupStatus(
    tenantId: string,
    memorySpace: MemorySpace,
    followupId: string,
    status: Exclude<FollowupStatus, "open">
  ): Promise<BusinessFollowup | null> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const timestampColumn = status === "completed" ? "completed_at" : "cancelled_at";
      const { rows } = await client.query(
        `UPDATE business_followups SET status = $1, ${timestampColumn} = now(), updated_at = now()
         WHERE tenant_id = $2 AND followup_id = $3 AND status = 'open' RETURNING *`,
        [status, tenantId, followupId]
      );
      return (rows[0] as BusinessFollowup) ?? null;
    });
  }

  /** Hvem trenger oppfoelging / forfalt arbeid (§9 i BO-en) - fra strukturert state, ikke fri-form LLM-minne. */
  async overdueFollowups(tenantId: string, memorySpace: MemorySpace, asOf: string = new Date().toISOString()): Promise<BusinessFollowup[]> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM business_followups WHERE tenant_id = $1 AND status = 'open' AND due_at < $2 ORDER BY due_at ASC`,
        [tenantId, asOf]
      );
      return rows as BusinessFollowup[];
    });
  }

  /** §19: grunnleggende drifts-metrikker avledet fra autoritativ state - ikke et eget BI-lag. */
  async metrics(tenantId: string, memorySpace: MemorySpace): Promise<BusinessMetrics> {
    return withMemoryTransaction(this.pool, tenantId, [memorySpace], async (client) => {
      // Sekvensielle spørringer, IKKE Promise.all() - en enkelt pg.PoolClient betjener ÉN
      // forespørsel om gangen over samme tilkobling; samtidige .query()-kall på SAMME client er
      // deprecated i node-postgres (fjernes i pg@9) og skal aldri brukes, selv om det tilfeldigvis
      // fungerer i dag (host-funn, HOST FIX #2).
      const leads = await client.query(
        `SELECT count(*)::int AS n FROM business_leads WHERE tenant_id = $1 AND status IN ('new','contacted','qualified')`, [tenantId]
      );
      const opportunities = await client.query(
        `SELECT count(*)::int AS n, COALESCE(sum(value_ore), 0)::bigint AS value FROM business_opportunities
         WHERE tenant_id = $1 AND stage NOT IN ('won','lost')`,
        [tenantId]
      );
      const followups = await client.query(
        `SELECT count(*)::int AS n FROM business_followups WHERE tenant_id = $1 AND status = 'open' AND due_at < now()`, [tenantId]
      );
      const won = await client.query(
        `SELECT count(*)::int AS n FROM business_opportunities WHERE tenant_id = $1 AND stage = 'won' AND updated_at > now() - interval '30 days'`,
        [tenantId]
      );
      return {
        open_leads: leads.rows[0].n,
        active_opportunities: opportunities.rows[0].n,
        // D-396 (JARVIS-082): sum(::int) kastet «integer out of range» over ~21 MNOK; bigint kommer som streng fra pg.
        open_pipeline_value_ore: Number(opportunities.rows[0].value),
        overdue_followups: followups.rows[0].n,
        won_opportunities_30d: won.rows[0].n
      };
    });
  }
}

/** En gjentakelse av samme kildehendelse gir den eksisterende raden (`ON CONFLICT`): da skrives ingen ny kobling, og det er ingenting å kontrollere. */
async function sourceEventExists(
  client: pg.PoolClient, table: "business_leads" | "business_activities", tenantId: string,
  input: { source_type?: string; source_instance_id?: string; external_id?: string }
): Promise<boolean> {
  if (input.source_type === undefined || input.source_instance_id === undefined || input.external_id === undefined) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM ${table} WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = $4`,
    [tenantId, input.source_type, input.source_instance_id, input.external_id]
  );
  return rows.length > 0;
}

/**
 * Arkitekt-review MERGE BLOCKER (D-130, PR #79): den faktiske
 * business_activities-INSERT-en, trukket ut fra `recordActivity()` til en
 * frittstående funksjon som tar en ALLEREDE ÅPEN `pg.PoolClient` - INGEN
 * egen transaksjon her. Dette lar Support/Agreements skrive tidslinje-raden
 * i SAMME transaksjon som selve ticket-/kontrakt-raden: enten committer
 * BEGGE, eller ingen av dem (kaster INSERT-en, ruller `withMemoryTransaction`
 * sin BEGIN/COMMIT/ROLLBACK i `modules/memory/src/spaces.ts` automatisk
 * tilbake HELE transaksjonen, ticket/kontrakt-raden inkludert). Samme
 * `ON CONFLICT`-idempotens som før - uendret oppførsel, kun flyttet ut av
 * sin egen transaksjonsgrense.
 */
export async function recordActivityInTransaction(
  client: pg.PoolClient,
  tenantId: string,
  memorySpace: MemorySpace,
  input: RecordActivityInput
): Promise<BusinessActivity> {
  const activity_id = `biz-ac-${randomUUID()}`;
  const { rows } = await client.query(
    `INSERT INTO business_activities (activity_id, tenant_id, memory_space_id, company_id, contact_id, opportunity_id, lead_id, activity_type, summary, source_type, source_instance_id, external_id, canonical_uri, owner_person_id, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, COALESCE($15, now()))
     ON CONFLICT (tenant_id, source_type, source_instance_id, external_id) DO UPDATE SET summary = business_activities.summary
     RETURNING *`,
    [
      activity_id, tenantId, memorySpace, input.company_id ?? null, input.contact_id ?? null,
      input.opportunity_id ?? null, input.lead_id ?? null, input.activity_type, input.summary,
      input.source_type ?? null, input.source_instance_id ?? null, input.external_id ?? null,
      input.canonical_uri ?? null, input.owner_person_id ?? null, input.occurred_at ?? null
    ]
  );
  return rows[0] as BusinessActivity;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function clampLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(Number.isFinite(limit) ? limit : 10), 1), 50);
}

/** D-396 (JARVIS-049): samlet, skrivebeskyttet kundebilde. */
export interface CustomerOverview {
  company: BusinessCompany;
  contacts: BusinessContact[];
  open_opportunities: Array<Record<string, unknown>>;
  open_followups: Array<Record<string, unknown>>;
  open_loops: Array<Record<string, unknown>>;
  recent_activities: CustomerTimelineEntry[];
  /** WP-D2: churn-vurdering(er) fra koblede produktkontoer (signalene i klartekst). Tom = ingen koblet konto/vurdering. */
  churn_risk: Array<{ risk_score: number; risk_level: string; signals: string[]; calculated_at: string }>;
}
