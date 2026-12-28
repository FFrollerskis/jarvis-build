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

/**
 * WP-SECFIX33: CRM-kjernen (selskaper, kontakter, leads, muligheter, aktiviteter, oppfølginger, lead-vurderinger og åpne sløyfer) slettes med minneområdet den ligger i, og av tenant-omfanget i alle områder. Koblinger inn i et slettet
 * område fra andre områder fjernes først (pekeren tømmes, avledede rader slettes), og skrivestiene godtar bare en kobling til en rad i samme område. Ekte skjema, ekte tjenester, en rolle uten BYPASSRLS.
 */
const OWNER = "person-s33-owner";
const ROOMS = "s33-rooms"; // ett område slettes
const WHOLE = "s33-whole"; // hele tenanten slettes
const BYSTANDER = "s33-bystander"; // slettes aldri
const WRITES = "s33-writes"; // skrivestiene
const TENANTS = [ROOMS, WHOLE, BYSTANDER, WRITES] as const;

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

/** Alle pekerne i radene `linkAcross` setter, slik de står nå. */
async function pointersOf(tenant: string, g: Graph): Promise<Array<string | null>> {
  const read = async (text: string, id: string): Promise<Array<string | null>> => Object.values((await admin.query<Record<string, string | null>>(text, [tenant, id])).rows[0]!);
  return [
    ...(await read("SELECT company_id FROM business_contacts WHERE tenant_id = $1 AND contact_id = $2", g.contact)),
    ...(await read("SELECT company_id, contact_id FROM business_leads WHERE tenant_id = $1 AND lead_id = $2", g.lead)),
    ...(await read("SELECT company_id, contact_id, lead_id FROM business_opportunities WHERE tenant_id = $1 AND opportunity_id = $2", g.opportunity)),
    ...(await read("SELECT company_id, contact_id, lead_id, opportunity_id FROM business_activities WHERE tenant_id = $1 AND activity_id = $2", g.activity)),
    ...(await read("SELECT company_id, contact_id, lead_id, opportunity_id, activity_id FROM business_followups WHERE tenant_id = $1 AND followup_id = $2", g.followup)),
    ...(await read("SELECT company_id, contact_id, opportunity_id, lead_id, followup_id, activity_id FROM business_open_loops WHERE tenant_id = $1 AND open_loop_id = $2", g.crmLoop)),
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
      () => pipeline.updateOpportunity(WRITES, "business", parent.opportunity, { company_id: elsewhere.company })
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
});
