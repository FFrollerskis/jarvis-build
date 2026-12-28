import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import { erasureRetainedFor } from "../src/memory-data-plan.ts";
import { planScope } from "../src/plan.ts";
import type { ErasureScope } from "../src/scope.ts";
// Relative imports of neighbour sources (same precedent as the other erasure tests): no new package dependency only for a test.
import { AgreementsService } from "../../agreements/src/service.ts";
import { BusinessPipelineError, BusinessPipelineService } from "../../business/src/pipeline-service.ts";
import { BusinessService } from "../../business/src/service.ts";
import { ConsentService } from "../../consent/src/service.ts";
import { GrowthService } from "../../growth/src/service.ts";
import { OperationsService } from "../../operations/src/service.ts";
import { ProductService } from "../../product/src/service.ts";
import { SupportService } from "../../support/src/service.ts";
import { applyErasureLedger, readErasureLedger, type ErasureLedger } from "../../watchdog/src/restore-erasure.ts";

/**
 * WP-SECFIX33: CRM-kjernen (selskaper, kontakter, leads, muligheter, aktiviteter, oppfølginger, lead-vurderinger og åpne sløyfer) slettes med minneområdet den ligger i, og av tenant-omfanget i alle områder. Koblinger inn i et slettet
 * område fra andre områder fjernes først (pekeren tømmes, avledede rader slettes), og skrivestiene godtar bare en kobling til en rad i samme område. Ekte skjema, ekte tjenester, en rolle uten BYPASSRLS.
 */
const OWNER = "person-s33-owner";
const ROOMS = "s33-rooms"; // ett område slettes
const WHOLE = "s33-whole"; // hele tenanten slettes
const BYSTANDER = "s33-bystander"; // slettes aldri
const WRITES = "s33-writes"; // skrivestiene
/** Gjenanvendelse etter gjenoppretting: én tenant per tilfelle. */
const REAPPLY = ["s33-re-space-old", "s33-re-space-null", "s33-re-space-new", "s33-re-tenant-old", "s33-re-tenant-null", "s33-re-tenant-new"] as const;
const TENANTS = [ROOMS, WHOLE, BYSTANDER, WRITES, ...REAPPLY] as const;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const embeddings = new LocalHashEmbedding();
const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [...TENANTS] } });
const identity = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `ses-${tenant}`, device_id: `dev-${tenant}`, channel: "api", auth_strength: "active" });

let business: BusinessService;
let support: SupportService;
let agreements: AgreementsService;
let product: ProductService;
let operations: OperationsService;
let consent: ConsentService;
let growth: GrowthService;

/** Tabellene sletteplanen tar hele av et område (CRM-kjernen og radene som peker inn i den). */
const ROOM_TABLES = [
  "business_companies", "business_contacts", "business_leads", "business_opportunities", "business_activities", "business_followups", "business_scores", "business_open_loops", "business_change_log",
  "business_churn_assessments", "product_usage_accounts", "support_tickets", "contracts", "product_items", "operations_vendors", "consent_decisions", "consent_enforcement_events",
  "conversation_identities", "situations", "decision_log", "marketing_campaigns", "marketing_campaign_action_recommendations"
] as const;

interface Graph {
  company: string; contact: string; lead: string; opportunity: string; activity: string; followup: string; crmLoop: string; ticketLoop: string; ticket: string; contract: string; item: string; vendor: string;
  decisionContact: string; enforcement: string; identity: string; account: string; campaign: string; recommendation: string;
}

async function sql(text: string, params: unknown[]): Promise<void> {
  await admin.query(text, params);
}

/** En komplett CRM-graf i ETT område, med radene andre moduler henger på den. */
async function graph(tenant: string, space: MemorySpace): Promise<Graph> {
  const tag = `${space}-${randomUUID().slice(0, 8)}`;
  const company = (await business.createCompany(tenant, space, { name: `Firma ${tag}` })).company_id;
  const contact = (await business.createContact(tenant, space, { name: `Kontakt ${tag}`, company_id: company, email: `${tag}@example.test` })).contact_id;
  const lead = (await business.createLead(tenant, space, { title: `Lead ${tag}`, company_id: company, contact_id: contact })).lead_id;
  const opportunity = (await business.createOpportunity(tenant, space, { title: `Mulighet ${tag}`, company_id: company, contact_id: contact, lead_id: lead })).opportunity_id;
  const activity = (await business.recordActivity(tenant, space, { activity_type: "note", summary: `Notat ${tag}`, company_id: company, contact_id: contact, lead_id: lead, opportunity_id: opportunity })).activity_id;
  const followup = (await business.createFollowup(tenant, space, { title: `Oppfolging ${tag}`, due_at: "2026-01-01T00:00:00Z", company_id: company, contact_id: contact, lead_id: lead, opportunity_id: opportunity, activity_id: activity })).followup_id;
  for (const [type, id, score] of [["lead", lead, "lead_priority"], ["opportunity", opportunity, "opportunity_risk"]] as const) {
    await sql("INSERT INTO business_scores (score_id, tenant_id, memory_space_id, entity_type, entity_id, score_type, rule_version, score, factor_summary) VALUES ($1, $2, $3, $4, $5, $6, 'v1', 10, '[]')",
      [`sc-${randomUUID()}`, tenant, space, type, id, score]);
  }
  const crmLoop = `ol-crm-${tag}`;
  await sql("INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, company_id, contact_id, opportunity_id, lead_id, followup_id, activity_id) VALUES ($1, $2, $3, 'overdue_followup', $1, 'r', $4, $5, $6, $7, $8, $9)",
    [crmLoop, tenant, space, company, contact, opportunity, lead, followup, activity]);
  await sql("INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason) VALUES ($1, $2, $3, 'overdue_followup', $1, 'r')", [`ol-bare-${tag}`, tenant, space]);
  const ticket = (await support.createTicket(tenant, space, { subject: `Sak ${tag}`, company_id: company, contact_id: contact })).ticket_id;
  const ticketLoop = `ol-ticket-${tag}`;
  await sql("INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, ticket_id, company_id, contact_id) VALUES ($1, $2, $3, 'support_ticket_needs_reply', $1, 'r', $4, $5, $6)",
    [ticketLoop, tenant, space, ticket, company, contact]);
  // Situasjonsbroen peker på sløyfene (også på dem sletteplanen tar tidlig); en beslutning peker på situasjonen.
  for (const [n, loop] of [["a", crmLoop], ["b", ticketLoop]] as const) {
    await sql("INSERT INTO situations (situation_id, tenant_id, memory_space_id, domain, detection_key, reason, source_open_loop_id) VALUES ($1, $2, $3, 'pipeline', $1, 'r', $4)", [`sit-${n}-${tag}`, tenant, space, loop]);
  }
  await sql("INSERT INTO decision_log (decision_id, tenant_id, memory_space_id, title, rationale, decision_maker, related_situation_id) VALUES ($1, $2, $3, 'B', 'r', 'owner', $4)", [`dec-${tag}`, tenant, space, `sit-a-${tag}`]);
  await sql("INSERT INTO business_change_log (change_id, tenant_id, memory_space_id, entity_type, entity_id, action, changed_fields, after_state) VALUES ($1, $2, $3, 'lead', $4, 'create', '{created}', '{}')", [`chg-${tag}`, tenant, space, lead]);
  const contract = (await agreements.createContract(tenant, space, { title: `Avtale ${tag}`, company_id: company, contact_id: contact })).contract_id;
  const item = (await product.createItem(tenant, space, { title: `Punkt ${tag}`, company_id: company, contact_id: contact })).item_id;
  const vendor = (await operations.createVendor(tenant, space, { name: `Leverandor ${tag}`, company_id: company, contact_id: contact })).vendor_id;
  const decisionContact = (await consent.recordConsentDecision(tenant, space, { contact_id: contact, purpose: "tracking", state: "granted", legal_basis: "consent", evidence: {}, policy_version: "v1" })).decision_id;
  const enforcement = `enf-${tag}`;
  await sql("INSERT INTO consent_enforcement_events (event_id, tenant_id, memory_space_id, contact_id, purpose, operation, enforcement_mode, processing_outcome, enforcement_result) VALUES ($1, $2, $3, $4, 'tracking', 'op', 'audit', 'ALLOWED', 'proceed')",
    [enforcement, tenant, space, contact]);
  const identityId = `conv-${tag}`;
  await sql("INSERT INTO conversation_identities (identity_id, tenant_id, memory_space_id, linked_business_contact_id) VALUES ($1, $2, $3, $4)", [identityId, tenant, space, contact]);
  const account = `acct-${randomUUID()}`;
  await sql("INSERT INTO product_usage_accounts (tenant_id, memory_space_id, account_ref, company_id, linked_by, linked_at) VALUES ($1, $2, $3, $4, $5, now())", [tenant, space, account, company, OWNER]);
  await sql("INSERT INTO business_churn_assessments (tenant_id, memory_space_id, account_ref, company_id, rule_version, risk_score, risk_level, signals, metrics) VALUES ($1, $2, $3, $4, 'v1', 10, 'low', '[]', '{}')",
    [tenant, space, account, company]);
  const campaign = (await growth.createCampaign(tenant, space, { channel: "google_ads", name: `Kampanje ${tag}` })).campaign_id;
  const recommendation = `rec-${tag}`;
  await sql("INSERT INTO marketing_campaign_action_recommendations (recommendation_id, tenant_id, memory_space_id, campaign_id, open_loop_id, recommendation_type, rationale, evidence, detection_key) VALUES ($1, $2, $3, $4, $5, 'investigate', 'r', '{}', $1)",
    [recommendation, tenant, space, campaign, ticketLoop]);
  return { company, contact, lead, opportunity, activity, followup, crmLoop, ticketLoop, ticket, contract, item, vendor, decisionContact, enforcement, identity: identityId, account, campaign, recommendation };
}

/**
 * Koblinger slik eldre skrivinger kunne etterlate dem: radene i `child` pekes rett inn i grafen `parent` i et ANNET område (tjenestene avviser dem nå). Antall pekere som skal tømmes står i `POINTERS`; samtykkeradene og
 * churn-vurderingen kan ikke tømmes og slettes sammen med det de peker på.
 */
const POINTERS = 1 + 2 + 3 + 4 + 5 + 6 + 2 + 2 + 2 + 2 + 2 + 1 + 1 + 1;
async function linkAcross(tenant: string, child: Graph, parent: Graph): Promise<void> {
  await sql("UPDATE business_contacts SET company_id = $3 WHERE tenant_id = $1 AND contact_id = $2", [tenant, child.contact, parent.company]);
  await sql("UPDATE business_leads SET company_id = $3, contact_id = $4 WHERE tenant_id = $1 AND lead_id = $2", [tenant, child.lead, parent.company, parent.contact]);
  await sql("UPDATE business_opportunities SET company_id = $3, contact_id = $4, lead_id = $5 WHERE tenant_id = $1 AND opportunity_id = $2", [tenant, child.opportunity, parent.company, parent.contact, parent.lead]);
  await sql("UPDATE business_activities SET company_id = $3, contact_id = $4, lead_id = $5, opportunity_id = $6 WHERE tenant_id = $1 AND activity_id = $2", [tenant, child.activity, parent.company, parent.contact, parent.lead, parent.opportunity]);
  await sql("UPDATE business_followups SET company_id = $3, contact_id = $4, lead_id = $5, opportunity_id = $6, activity_id = $7 WHERE tenant_id = $1 AND followup_id = $2",
    [tenant, child.followup, parent.company, parent.contact, parent.lead, parent.opportunity, parent.activity]);
  await sql("UPDATE business_open_loops SET company_id = $3, contact_id = $4, opportunity_id = $5, lead_id = $6, followup_id = $7, activity_id = $8 WHERE tenant_id = $1 AND open_loop_id = $2",
    [tenant, child.crmLoop, parent.company, parent.contact, parent.opportunity, parent.lead, parent.followup, parent.activity]);
  await sql("UPDATE business_open_loops SET company_id = $3, contact_id = $4 WHERE tenant_id = $1 AND open_loop_id = $2", [tenant, child.ticketLoop, parent.company, parent.contact]);
  await sql("UPDATE support_tickets SET company_id = $3, contact_id = $4 WHERE tenant_id = $1 AND ticket_id = $2", [tenant, child.ticket, parent.company, parent.contact]);
  await sql("UPDATE contracts SET company_id = $3, contact_id = $4 WHERE tenant_id = $1 AND contract_id = $2", [tenant, child.contract, parent.company, parent.contact]);
  await sql("UPDATE product_items SET company_id = $3, contact_id = $4 WHERE tenant_id = $1 AND item_id = $2", [tenant, child.item, parent.company, parent.contact]);
  await sql("UPDATE operations_vendors SET company_id = $3, contact_id = $4 WHERE tenant_id = $1 AND vendor_id = $2", [tenant, child.vendor, parent.company, parent.contact]);
  await sql("UPDATE conversation_identities SET linked_business_contact_id = $3 WHERE tenant_id = $1 AND identity_id = $2", [tenant, child.identity, parent.contact]);
  await sql("UPDATE product_usage_accounts SET company_id = $3 WHERE tenant_id = $1 AND account_ref = $2", [tenant, child.account, parent.company]);
  await sql("UPDATE business_churn_assessments SET company_id = $3 WHERE tenant_id = $1 AND account_ref = $2", [tenant, child.account, parent.company]);
  await sql("UPDATE consent_decisions SET contact_id = $3 WHERE tenant_id = $1 AND decision_id = $2", [tenant, child.decisionContact, parent.contact]);
  await sql("UPDATE consent_enforcement_events SET contact_id = $3 WHERE tenant_id = $1 AND event_id = $2", [tenant, child.enforcement, parent.contact]);
  await sql("UPDATE marketing_campaign_action_recommendations SET open_loop_id = $3 WHERE tenant_id = $1 AND recommendation_id = $2", [tenant, child.recommendation, parent.crmLoop]);
}

const readPointers = async (tenant: string, text: string, id: string): Promise<Array<string | null>> => Object.values((await admin.query<Record<string, string | null>>(text, [tenant, id])).rows[0]!);

/** Pekerne `linkAcross` setter i CRM-radene og den rene CRM-sløyfen: de eneste radene en tenant-sletting uten CRM-kjernen lar stå. */
async function crmPointersOf(tenant: string, g: Graph): Promise<Array<string | null>> {
  const read = (text: string, id: string): Promise<Array<string | null>> => readPointers(tenant, text, id);
  return [
    ...(await read("SELECT company_id FROM business_contacts WHERE tenant_id = $1 AND contact_id = $2", g.contact)),
    ...(await read("SELECT company_id, contact_id FROM business_leads WHERE tenant_id = $1 AND lead_id = $2", g.lead)),
    ...(await read("SELECT company_id, contact_id, lead_id FROM business_opportunities WHERE tenant_id = $1 AND opportunity_id = $2", g.opportunity)),
    ...(await read("SELECT company_id, contact_id, lead_id, opportunity_id FROM business_activities WHERE tenant_id = $1 AND activity_id = $2", g.activity)),
    ...(await read("SELECT company_id, contact_id, lead_id, opportunity_id, activity_id FROM business_followups WHERE tenant_id = $1 AND followup_id = $2", g.followup)),
    ...(await read("SELECT company_id, contact_id, opportunity_id, lead_id, followup_id, activity_id FROM business_open_loops WHERE tenant_id = $1 AND open_loop_id = $2", g.crmLoop))
  ];
}

/** Alle pekerne i radene `linkAcross` setter, slik de står nå (anbefalingens sløyfepeker til slutt). */
async function pointersOf(tenant: string, g: Graph): Promise<Array<string | null>> {
  const read = (text: string, id: string): Promise<Array<string | null>> => readPointers(tenant, text, id);
  return [
    ...(await crmPointersOf(tenant, g)),
    ...(await read("SELECT company_id, contact_id FROM business_open_loops WHERE tenant_id = $1 AND open_loop_id = $2", g.ticketLoop)),
    ...(await read("SELECT company_id, contact_id FROM support_tickets WHERE tenant_id = $1 AND ticket_id = $2", g.ticket)),
    ...(await read("SELECT company_id, contact_id FROM contracts WHERE tenant_id = $1 AND contract_id = $2", g.contract)),
    ...(await read("SELECT company_id, contact_id FROM product_items WHERE tenant_id = $1 AND item_id = $2", g.item)),
    ...(await read("SELECT company_id, contact_id FROM operations_vendors WHERE tenant_id = $1 AND vendor_id = $2", g.vendor)),
    ...(await read("SELECT linked_business_contact_id FROM conversation_identities WHERE tenant_id = $1 AND identity_id = $2", g.identity)),
    ...(await read("SELECT company_id FROM product_usage_accounts WHERE tenant_id = $1 AND account_ref = $2", g.account)),
    ...(await read("SELECT open_loop_id FROM marketing_campaign_action_recommendations WHERE tenant_id = $1 AND recommendation_id = $2", g.recommendation))
  ];
}

async function perRoom(tenant: string, space: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ROOM_TABLES) out[table] = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2`, [tenant, space])).rows[0]!.n;
  return out;
}

/** Hele radene i et område (eller hele tenanten), for å vise at en sletting ikke endrer noe der. */
async function rows(tenant: string, space?: string): Promise<string[]> {
  const out: string[] = [];
  for (const table of ROOM_TABLES) {
    const { rows: found } = await admin.query<{ row: string }>(`SELECT to_jsonb(t.*)::text AS row FROM ${table} t WHERE tenant_id = $1${space === undefined ? "" : " AND memory_space_id = $2"} ORDER BY 1`, space === undefined ? [tenant] : [tenant, space]);
    out.push(`${table} ${found.length}`, ...found.map((r) => r.row));
  }
  return out;
}

/** Forhåndsvis og utfør; utførelsen må gi nøyaktig de forhåndsviste tallene. */
async function erase(scope: ErasureScope): Promise<Record<string, number>> {
  const service = new ErasureService(app, policy, embeddings);
  const preview = (await service.previewErasure(scope)).affected;
  const result = await service.executeErasure({ scope, requestId: `req-s33-${randomUUID()}`, identity: identity(scope.tenant_id), expectedCounts: preview });
  expect(result.error, scope.tenant_id).toBeUndefined();
  expect(result.status, scope.tenant_id).toBe("completed");
  expect(result.record_counts, scope.tenant_id).toEqual(preview);
  return result.record_counts;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix33-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s33 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_s33");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_s33", password: "pw2" });
  for (const pool of [admin, app]) pool.on("error", () => undefined);

  await sql("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  for (const tenant of TENANTS) {
    await sql("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    for (const space of ["personal", "business", "health"]) await sql("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
    await sql("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    await sql("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}`, tenant, OWNER]);
    await sql("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'closed')", [`ses-${tenant}`, tenant, OWNER, `dev-${tenant}`]);
  }
  business = new BusinessService(app);
  support = new SupportService(app);
  agreements = new AgreementsService(app);
  product = new ProductService(app);
  operations = new OperationsService(app);
  consent = new ConsentService(app);
  growth = new GrowthService(app);
}, 240_000);

afterAll(async () => {
  for (const pool of [app, admin]) await pool?.end();
  await stop?.();
}, 120_000);

describe("CRM-kjernen slettes med området den ligger i", () => {
  it("minneområde: CRM i området slettes, forhåndsvisning = utførelse, koblinger fra andre områder fjernes, andre områder og tenanter er urørt", async () => {
    const target = await graph(ROOMS, "business");
    const local = await graph(ROOMS, "personal");
    const linked = await graph(ROOMS, "personal");
    await linkAcross(ROOMS, linked, target);
    await graph(ROOMS, "health");
    const bystanderTarget = await graph(BYSTANDER, "business");
    const bystanderLinked = await graph(BYSTANDER, "personal");
    await linkAcross(BYSTANDER, bystanderLinked, bystanderTarget);
    const before = await perRoom(ROOMS, "business");
    for (const table of ROOM_TABLES) expect(before[table], table).toBeGreaterThan(0);
    const health = await rows(ROOMS, "health");
    const localPointers = await pointersOf(ROOMS, local);
    const bystander = await rows(BYSTANDER);
    expect((await pointersOf(ROOMS, linked)).filter((p) => p !== null)).toHaveLength(POINTERS);

    const counts = await erase({ type: "memory_space", tenant_id: ROOMS, memory_space_id: "business" });

    expect(await perRoom(ROOMS, "business")).toEqual(Object.fromEntries(ROOM_TABLES.map((t) => [t, 0])));
    // Hver tabell teller nøyaktig radene området hadde; samtykke og churn-vurdering i et annet område som pekte hit, slettes og telles med.
    const elsewhere: Record<string, number> = { consent_decisions: 1, consent_enforcement_events: 1, business_churn_assessments: 1 };
    for (const table of ROOM_TABLES) expect(counts[table], table).toBe(before[table]! + (elsewhere[table] ?? 0));
    expect(counts.cross_room_links_removed).toBe(POINTERS);
    expect(await pointersOf(ROOMS, linked)).toEqual(Array.from({ length: POINTERS }, () => null));
    expect(await pointersOf(ROOMS, local)).toEqual(localPointers);
    for (const [table, column, id] of [["business_contacts", "contact_id", linked.contact], ["business_followups", "followup_id", linked.followup], ["support_tickets", "ticket_id", linked.ticket], ["business_open_loops", "open_loop_id", linked.crmLoop]] as const) {
      expect((await admin.query(`SELECT 1 FROM ${table} WHERE tenant_id = $1 AND ${column} = $2`, [ROOMS, id])).rowCount, table).toBe(1);
    }
    expect(await rows(ROOMS, "health")).toEqual(health);
    expect(await rows(BYSTANDER)).toEqual(bystander);
  });

  it("tenant: CRM i alle områder slettes (også helse og et område uten `memory_spaces`-rad), med koblinger mellom dem", async () => {
    const businessGraph = await graph(WHOLE, "business");
    const personalGraph = await graph(WHOLE, "personal");
    const healthGraph = await graph(WHOLE, "health");
    const homeGraph = await graph(WHOLE, "home"); // ingen `memory_spaces`-rad for home
    await linkAcross(WHOLE, homeGraph, businessGraph);
    await linkAcross(WHOLE, businessGraph, personalGraph);
    await linkAcross(WHOLE, personalGraph, healthGraph);
    const before: Record<string, number> = {};
    for (const table of ROOM_TABLES) before[table] = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [WHOLE])).rows[0]!.n;
    const bystander = await rows(BYSTANDER);
    const others = await rows(ROOMS);

    const counts = await erase({ type: "tenant", tenant_id: WHOLE });

    for (const table of ROOM_TABLES) {
      expect((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [WHOLE])).rows[0]!.n, table).toBe(0);
      expect(counts[table], table).toBe(before[table]);
    }
    expect(counts.cross_room_links_removed).toBeUndefined(); // alle radene slettes: ingenting beholdes uten peker
    expect(await rows(BYSTANDER)).toEqual(bystander);
    expect(await rows(ROOMS)).toEqual(others);
  });

  it("person-omfanget er uendret: ingen CRM-rader telles, og katalogen sier CRM beholdes bare for omfang som ikke sletter dem", async () => {
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      const plan = await planScope(client, "count", { type: "person", tenant_id: BYSTANDER, person_id: OWNER });
      expect(Object.keys(plan.recordCounts).filter((t) => t.startsWith("business_") && plan.recordCounts[t]! > 0)).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const crm = (scope: ErasureScope["type"]): boolean => erasureRetainedFor(scope).some((r) => r.id === "crm_core");
    expect(["person", "conversation", "knowledge_source", "knowledge_document", "memory_space", "tenant"].map((s) => crm(s as ErasureScope["type"]))).toEqual([true, true, true, true, false, false]);
  });
});

describe("gjenanvendelse etter gjenoppretting gjentar den opprinnelige slettingen: kvitteringens liste styrer CRM-kjernen", () => {
  const CRM_TABLES = ["business_companies", "business_contacts", "business_leads", "business_opportunities", "business_activities", "business_followups", "business_scores"] as const;
  /** Listen en kvittering fra før CRM-kjernen ble en del av planen har: `crm_core` sto i den for alle omfang. */
  const OLD_RECEIPT = [{ id: "backups" }, { id: "crm_core" }];

  /** Gjenanvender ett tidligere utført omfang gjennom gjenopprettingens egen vei (`applyErasureLedger`): basens egen journal pluss denne ene raden. */
  async function reapply(scope: ErasureScope, retained: unknown): Promise<void> {
    const ledger = await readErasureLedger({ kind: "database", pool: admin });
    const request: ErasureLedger["requests"][number] = {
      request_id: `req-s33-re-${randomUUID()}`, tenant_id: scope.tenant_id, scope_type: scope.type, scope_summary: scope, status: "completed", record_counts: {}, retained,
      actor_person_id: null, actor_device_id: null, started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:01Z"
    };
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await applyErasureLedger(client, { ...ledger, requests: [...ledger.requests, request] });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Rommet som slettes (`business`), et annet rom med koblinger inn i det, og et tredje med en anbefaling mot saks-sløyfen (en sløyfe de smale uttrykkene tar). */
  async function fixture(tenant: string): Promise<{ target: Graph; linked: Graph; other: Graph }> {
    const target = await graph(tenant, "business");
    const linked = await graph(tenant, "personal");
    await linkAcross(tenant, linked, target);
    const other = await graph(tenant, "health");
    await sql("UPDATE marketing_campaign_action_recommendations SET open_loop_id = $3 WHERE tenant_id = $1 AND recommendation_id = $2", [tenant, other.recommendation, target.ticketLoop]);
    return { target, linked, other };
  }

  const count = async (text: string, params: unknown[]): Promise<number> => (await admin.query<{ n: number }>(text, params)).rows[0]!.n;
  /** Antall rader per tabell i området som slettes (`memory_space`) eller i hele tenanten. */
  async function counts(tenant: string, type: "memory_space" | "tenant"): Promise<Record<string, number>> {
    const where = type === "memory_space" ? "tenant_id = $1 AND memory_space_id = 'business'" : "tenant_id = $1";
    const out: Record<string, number> = {};
    for (const table of ROOM_TABLES) out[table] = await count(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, [tenant]);
    out.pure_loops = await count(`SELECT count(*)::int AS n FROM business_open_loops WHERE ${where} AND ticket_id IS NULL`, [tenant]);
    return out;
  }
  const scopeFor = (tenant: string, type: "memory_space" | "tenant"): ErasureScope => (type === "tenant" ? { type, tenant_id: tenant } : { type, tenant_id: tenant, memory_space_id: "business" });

  it.each([
    ["s33-re-space-old", "memory_space", OLD_RECEIPT],
    ["s33-re-space-null", "memory_space", null],
    ["s33-re-tenant-old", "tenant", OLD_RECEIPT],
    ["s33-re-tenant-null", "tenant", null]
  ] as const)("%s: en kvittering uten CRM-kjernen (liste med `crm_core`, eller ingen liste) gjentar slettingen slik den var", async (tenant, type, retained) => {
    const { linked, other } = await fixture(tenant);
    const before = await counts(tenant, type);
    const pointers = await pointersOf(tenant, linked);
    const crmPointers = await crmPointersOf(tenant, linked); // CRM-rader som peker til CRM-rader i et annet område
    expect(crmPointers.filter((p) => p === null)).toEqual([]);

    await reapply(scopeFor(tenant, type), retained);

    const after = await counts(tenant, type);
    for (const table of CRM_TABLES) expect(after[table], table).toBe(before[table]);
    // Koblingene mellom beholdte CRM-rader i ulike områder står, også når hele tenanten gjenanvendes.
    expect(await crmPointersOf(tenant, linked)).toEqual(crmPointers);
    // De rene CRM-sløyfene står; sløyfene de smale uttrykkene tar (saken) og resten av rommet er borte.
    expect(after.business_open_loops).toBe(before.pure_loops);
    for (const table of ["support_tickets", "contracts", "product_items", "operations_vendors"]) expect(after[table], table).toBe(0);
    if (type === "memory_space") {
      // Pekeren til den slettede saks-sløyfen tømmes; koblinger inn til CRM-radene fra andre områder røres ikke, og samtykker og churn-vurderingen om dem står.
      expect((await pointersOf(tenant, other)).at(-1)).toBeNull();
      expect(await pointersOf(tenant, linked)).toEqual(pointers);
      expect(await count("SELECT count(*)::int AS n FROM consent_decisions WHERE tenant_id = $1 AND decision_id = $2", [tenant, linked.decisionContact])).toBe(1);
      expect(await count("SELECT count(*)::int AS n FROM consent_enforcement_events WHERE tenant_id = $1 AND event_id = $2", [tenant, linked.enforcement])).toBe(1);
      expect(await count("SELECT count(*)::int AS n FROM business_churn_assessments WHERE tenant_id = $1 AND account_ref = $2", [tenant, linked.account])).toBe(1);
    }
  });

  it.each([
    ["s33-re-space-new", "memory_space"],
    ["s33-re-tenant-new", "tenant"]
  ] as const)("%s: en kvittering uten `crm_core` i listen tar CRM-kjernen slik slettingen gjorde", async (tenant, type) => {
    const { linked, other } = await fixture(tenant);
    const before = await counts(tenant, type);
    for (const table of CRM_TABLES) expect(before[table], table).toBeGreaterThan(0);

    await reapply(scopeFor(tenant, type), erasureRetainedFor(type));

    expect(Object.entries(await counts(tenant, type)).filter(([, n]) => n > 0)).toEqual([]);
    if (type === "memory_space") {
      expect((await pointersOf(tenant, other)).at(-1)).toBeNull();
      expect((await pointersOf(tenant, linked)).filter((p) => p !== null)).toEqual([]);
    }
  });
});

describe("skrivestiene godtar bare en kobling til en rad i samme område", () => {
  let parent: Graph;

  beforeAll(async () => {
    parent = await graph(WRITES, "business");
  });

  it("CRM-tjenesten: en ukjent id og en id i et annet område gir samme feil og skriver ingenting; i samme område godtas de", async () => {
    const before = await rows(WRITES);
    const cases: Array<[string, () => Promise<unknown>]> = [
      ["company_id", () => business.createContact(WRITES, "personal", { name: "K", company_id: parent.company })],
      ["contact_id", () => business.createLead(WRITES, "personal", { title: "L", contact_id: parent.contact })],
      ["lead_id", () => business.createOpportunity(WRITES, "personal", { title: "O", lead_id: parent.lead })],
      ["opportunity_id", () => business.recordActivity(WRITES, "personal", { activity_type: "note", summary: "A", opportunity_id: parent.opportunity })],
      ["activity_id", () => business.createFollowup(WRITES, "personal", { title: "F", due_at: "2026-01-01T00:00:00Z", activity_id: parent.activity })],
      ["opportunity_id", () => business.createFollowup(WRITES, "personal", { title: "F", due_at: "2026-01-01T00:00:00Z", opportunity_id: parent.opportunity })],
      ["company_id", () => business.createLead(WRITES, "business", { title: "L", company_id: "finnes-ikke" })]
    ];
    for (const [field, call] of cases) await expect(call(), field).rejects.toThrow(`business_cross_scope_reference:${field}:`);
    // En forbindelse uten radsikkerhet avviser også (sjekkene bærer området selv).
    const unguarded = new BusinessService(admin);
    await expect(unguarded.createContact(WRITES, "personal", { name: "K", company_id: parent.company })).rejects.toThrow("business_cross_scope_reference:company_id:");
    expect(await rows(WRITES)).toEqual(before);
    const same = await business.createContact(WRITES, "business", { name: "K2", company_id: parent.company });
    expect(same.company_id).toBe(parent.company);
  });

  it("idempotent gjentakelse av en kilde-hendelse gir den eksisterende raden", async () => {
    const source = { source_type: "s", source_instance_id: "i", external_id: `e-${randomUUID()}` };
    const first = await business.createLead(WRITES, "business", { title: "L", company_id: parent.company, ...source });
    await sql("UPDATE business_leads SET company_id = NULL WHERE tenant_id = $1 AND lead_id = $2", [WRITES, first.lead_id]);
    const again = await business.createLead(WRITES, "business", { title: "L", company_id: "finnes-ikke", ...source });
    expect(again.lead_id).toBe(first.lead_id);
    const activity = await business.recordActivity(WRITES, "business", { activity_type: "email", summary: "E", company_id: parent.company, ...source });
    const replay = await business.recordActivity(WRITES, "business", { activity_type: "email", summary: "E", company_id: "finnes-ikke", ...source });
    expect(replay.activity_id).toBe(activity.activity_id);
    const key = `fu-${randomUUID()}`;
    const followup = await business.createFollowup(WRITES, "business", { title: "F", due_at: "2026-01-01T00:00:00Z", company_id: parent.company, idempotency_key: key });
    const repeated = await business.createFollowup(WRITES, "business", { title: "F", due_at: "2026-01-01T00:00:00Z", company_id: "finnes-ikke", idempotency_key: key });
    expect(repeated.followup_id).toBe(followup.followup_id);
    const pipeline = new BusinessPipelineService(app);
    const pipelineSource = { source_type: "s", source_instance_id: "i", external_id: `p-${randomUUID()}` };
    const created = await pipeline.createLead(WRITES, "business", { title: "L", company_id: parent.company, ...pipelineSource });
    const resent = await pipeline.createLead(WRITES, "business", { title: "L", company_id: "finnes-ikke", ...pipelineSource });
    expect(resent.entity?.lead_id).toBe(created.entity?.lead_id);
    expect(resent.changed).toBe(false);
  });

  it("pipeline: opprettelse og endring med en kobling til et annet område gir reference_not_found; en eldre kobling hindrer ikke andre endringer", async () => {
    const pipeline = new BusinessPipelineService(app);
    const elsewhere = await graph(WRITES, "personal");
    const before = await rows(WRITES);
    const rejected = [
      () => pipeline.createLead(WRITES, "business", { title: "L", company_id: elsewhere.company }),
      () => pipeline.createOpportunity(WRITES, "business", { title: "O", lead_id: elsewhere.lead }),
      () => pipeline.updateLead(WRITES, "business", parent.lead, { contact_id: elsewhere.contact }),
      () => pipeline.updateOpportunity(WRITES, "business", parent.opportunity, { company_id: elsewhere.company }),
      () => pipeline.updateOpportunity(WRITES, "business", parent.opportunity, { lead_id: elsewhere.lead })
    ];
    for (const call of rejected) await expect(call()).rejects.toMatchObject({ code: "reference_not_found" });
    await expect(new BusinessPipelineService(admin).createLead(WRITES, "business", { title: "L", contact_id: elsewhere.contact })).rejects.toBeInstanceOf(BusinessPipelineError);
    expect(await rows(WRITES)).toEqual(before);
    await sql("UPDATE business_leads SET company_id = $3 WHERE tenant_id = $1 AND lead_id = $2", [WRITES, parent.lead, elsewhere.company]);
    const updated = await pipeline.updateLead(WRITES, "business", parent.lead, { title: "Ny tittel" });
    expect(updated.changed_fields).toEqual(["title"]);
  });

  it("produkt og samtykke: rapportør og kontakt må ligge i samme område", async () => {
    const own = (await product.createItem(WRITES, "personal", { title: "P" })).item_id;
    const before = await rows(WRITES);
    await expect(product.createItem(WRITES, "personal", { title: "P2", company_id: parent.company })).rejects.toThrow("product_cross_scope_reference:company_id:");
    await expect(product.linkReporter(WRITES, "personal", own, null, parent.contact)).rejects.toThrow("product_cross_scope_reference:contact_id:");
    await expect(new ProductService(admin).linkReporter(WRITES, "personal", own, parent.company, null)).rejects.toThrow("product_cross_scope_reference:company_id:");
    const decision = { contact_id: parent.contact, purpose: "tracking" as const, state: "granted" as const, legal_basis: "consent" as const, evidence: {}, policy_version: "v1" };
    await expect(consent.recordConsentDecision(WRITES, "personal", decision)).rejects.toThrow("consent_cross_scope_reference:contact_id:");
    await expect(new ConsentService(admin).recordConsentDecision(WRITES, "personal", decision)).rejects.toThrow("consent_cross_scope_reference:contact_id:");
    expect(await rows(WRITES)).toEqual(before);
    expect((await product.linkReporter(WRITES, "personal", own, null, null))?.item_id).toBe(own);
  });

  it("produkt: en uendret, eldre kobling til et annet område hindrer ikke at den andre endres eller at koblingen fjernes", async () => {
    const own = (await product.createItem(WRITES, "personal", { title: "P3" })).item_id;
    const contact = (await business.createContact(WRITES, "personal", { name: "K-egen" })).contact_id;
    await sql("UPDATE product_items SET company_id = $3 WHERE tenant_id = $1 AND item_id = $2", [WRITES, own, parent.company]);
    const linked = await product.linkReporter(WRITES, "personal", own, parent.company, contact);
    expect([linked?.company_id, linked?.contact_id]).toEqual([parent.company, contact]);
    const unlinked = await product.linkReporter(WRITES, "personal", own, null, contact);
    expect([unlinked?.company_id, unlinked?.contact_id]).toEqual([null, contact]);
  });

  it("samtykke: en tilbaketrekking eller et avslag kan alltid registreres der området alt har en beslutning for kontakten, også når den ligger i et annet område", async () => {
    const contact = (await business.createContact(WRITES, "business", { name: "K-samtykke" })).contact_id;
    for (const purpose of ["tracking", "attribution"]) {
      await sql("INSERT INTO consent_decisions (decision_id, tenant_id, memory_space_id, contact_id, purpose, state, legal_basis, evidence, policy_version) VALUES ($1, $2, 'personal', $3, $4, 'granted', 'consent', '{}', 'v1')",
        [`dec-old-${randomUUID()}`, WRITES, contact, purpose]);
    }
    const outcome = async (purpose: "tracking" | "attribution"): Promise<string> => (await consent.evaluateProcessingDecision(WRITES, "personal", contact, purpose)).outcome;
    expect([await outcome("tracking"), await outcome("attribution")]).toEqual(["ALLOWED", "ALLOWED"]);

    const withdrawn = { contact_id: contact, purpose: "tracking" as const, state: "withdrawn" as const, legal_basis: "consent" as const, evidence: {}, policy_version: "v1" };
    await consent.recordConsentDecision(WRITES, "personal", withdrawn);
    await consent.recordConsentDecision(WRITES, "personal", { ...withdrawn, purpose: "attribution", state: "denied" });
    expect([await outcome("tracking"), await outcome("attribution")]).toEqual(["DENIED", "DENIED"]);

    // `granted` krever fortsatt samme område; uten en tidligere beslutning i området avvises også en tilbaketrekking, og en ukjent id gir samme feil.
    const before = await rows(WRITES);
    await expect(consent.recordConsentDecision(WRITES, "personal", { ...withdrawn, state: "granted" })).rejects.toThrow("consent_cross_scope_reference:contact_id:");
    await expect(consent.recordConsentDecision(WRITES, "health", withdrawn)).rejects.toThrow("consent_cross_scope_reference:contact_id:");
    await expect(new ConsentService(admin).recordConsentDecision(WRITES, "health", withdrawn)).rejects.toThrow("consent_cross_scope_reference:contact_id:"); // uten radsikkerhet: sjekken bærer området selv
    await expect(consent.recordConsentDecision(WRITES, "personal", { ...withdrawn, contact_id: "finnes-ikke" })).rejects.toThrow("consent_cross_scope_reference:contact_id:");
    expect(await rows(WRITES)).toEqual(before);
  });

  it("vekst: en attribusjon gjelder en lead eller mulighet i samme område; ukjent id og et annet område gir samme feil og skriver ingenting", async () => {
    const campaign = (await growth.createCampaign(WRITES, "personal", { channel: "google_ads", name: "Attribusjon" })).campaign_id;
    const attributions = async (): Promise<number> => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM marketing_attributions WHERE tenant_id = $1", [WRITES])).rows[0]!.n;
    for (const [type, foreign] of [["lead", parent.lead], ["opportunity", parent.opportunity]] as const) {
      for (const id of [foreign, "finnes-ikke"]) {
        for (const service of [growth, new GrowthService(admin)]) {
          await expect(service.attributeToCampaign(WRITES, "personal", campaign, { entity_type: type, entity_id: id })).rejects.toThrow(`growth_cross_scope_reference:${type}_id:${id}`);
        }
      }
    }
    expect(await attributions()).toBe(0);
    const lead = (await business.createLead(WRITES, "personal", { title: "L-egen" })).lead_id;
    expect((await growth.attributeToCampaign(WRITES, "personal", campaign, { entity_type: "lead", entity_id: lead })).entity_id).toBe(lead);
    expect(await attributions()).toBe(1);
  });
});
