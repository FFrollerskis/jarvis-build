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
import { ERASURE_NON_DELETION_KEYS } from "../src/memory-data-plan.ts";
import { planScope } from "../src/plan.ts";
import type { ErasureScope } from "../src/scope.ts";
// Relative imports of neighbour sources (same precedent as the other erasure tests): no new package dependency only for a test.
import { CardService } from "../../finance/src/card-service.ts";
import { FinanceService } from "../../finance/src/service.ts";
import { SpendService } from "../../finance/src/spend-service.ts";
import { ExperimentRegistryService } from "../../growth/src/experiments/registry-service.ts";
import { GrowthService } from "../../growth/src/service.ts";

/**
 * Koblinger mellom rader i forskjellige minneområder. Fremmednøklene har ingen rom-kolonne, og oppslaget deres omgår RLS. Kravet: skrivestiene godtar bare en kobling til en rad i samme område, og koblinger som
 * finnes fra før hindrer ikke slettingen: en rad som beholdes mister pekeren, en hendelse i en slettet kampanjes tidslinje forsvinner med kampanjen. Ekte skjema, ekte tjenester, en rolle uten BYPASSRLS.
 */
const OWNER = "person-s26l-owner";
const A = "s26l-a";
const B = "s26l-b";
const C = "s26l-c";
const D = "s26l-d";
const TENANTS = [A, B, C, D] as const;
const PROVENANCE = { source: "owner" as const, actor_person_id: OWNER };

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const embeddings = new LocalHashEmbedding();
const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [...TENANTS] } });
const identity = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `ses-${tenant}`, device_id: `dev-${tenant}`, channel: "api", auth_strength: "active" });

let cards: CardService;
let finance: FinanceService;
let spend: SpendService;
let growth: GrowthService;
let experiments: ExperimentRegistryService;

interface Parents {
  campaign: string;
  commitment: string;
  intent: string;
}
interface Children {
  card: string;
  commitment: string;
  procurement: string;
  experiment: string;
  variant: string;
}

async function parentsIn(tenant: string, space: MemorySpace): Promise<Parents> {
  const tag = `${tenant}-${space}-${randomUUID()}`;
  const campaign = await growth.createCampaign(tenant, space, { channel: "google_ads", name: `Kampanje ${tag}` });
  const commitment = await spend.createCommitment(tenant, space, { vendor_name: "Leverandor", description: "Abonnement", cadence: "monthly", expected_amount_ore: 1000, start_date: "2026-01-01" });
  const intent = await finance.createPaymentIntent(tenant, space, { idempotency_key: `pi-${tag}`, purpose: "Faktura", amount_ore: 5000, vendor_name: "Leverandor", account_code: "6540" });
  return { campaign: campaign.campaign_id, commitment: commitment.commitment_id, intent: intent.payment_intent_id };
}

/** Radene i `space` som kan bære en kobling, opprettet uten noen. */
async function childrenIn(tenant: string, space: MemorySpace): Promise<Children> {
  const tag = `${tenant}-${space}-${randomUUID()}`;
  const card = await cards.createCard(tenant, space, { idempotency_key: `card-${tag}`, name: "Kort", purpose: "Verktoy", card_type: "virtual" });
  const commitment = await spend.createCommitment(tenant, space, { vendor_name: "Annen", description: "Lisens", cadence: "yearly", expected_amount_ore: 2000, start_date: "2026-01-01" });
  const procurement = await spend.createProcurementItem(tenant, space, { vendor_name: "Annen", description: "Utstyr", expected_amount_ore: 3000, expected_date: "2026-02-01" });
  const experiment = await growth.createExperiment(tenant, space, { name: `Forsok ${tag}` });
  const variant = await experiments.addVariant(tenant, space, experiment.experiment_id, { variant_key: "a", label: "A", variant_kind: "creative" }, PROVENANCE);
  return { card: card.card_id, commitment: commitment.commitment_id, procurement: procurement.procurement_item_id, experiment: experiment.experiment_id, variant: variant.variant_id };
}

/** Koblinger slik eldre skrivinger kunne etterlate dem: lagt rett inn i databasen (tjenestene avviser dem nå). */
async function linkAcross(tenant: string, space: MemorySpace, child: Children, parent: Parents): Promise<void> {
  await admin.query("UPDATE provider_cards SET campaign_id = $3, commitment_id = $4 WHERE tenant_id = $1 AND card_id = $2", [tenant, child.card, parent.campaign, parent.commitment]);
  await admin.query("UPDATE finance_recurring_commitments SET payment_intent_id = $3 WHERE tenant_id = $1 AND commitment_id = $2", [tenant, child.commitment, parent.intent]);
  await admin.query("UPDATE finance_procurement_items SET payment_intent_id = $3 WHERE tenant_id = $1 AND procurement_item_id = $2", [tenant, child.procurement, parent.intent]);
  await admin.query("UPDATE marketing_experiments SET campaign_id = $3 WHERE tenant_id = $1 AND experiment_id = $2", [tenant, child.experiment, parent.campaign]);
  await admin.query("UPDATE marketing_experiment_variants SET campaign_id = $3 WHERE tenant_id = $1 AND variant_id = $2", [tenant, child.variant, parent.campaign]);
  await admin.query(
    "INSERT INTO marketing_campaign_events (event_id, tenant_id, memory_space_id, campaign_id, event_type, summary, metadata) VALUES ($1, $2, $3, $4, 'experiment_created', 'Eksperiment opprettet', '{}')",
    [`ev-${randomUUID()}`, tenant, space, parent.campaign]
  );
}

async function linksOf(tenant: string, child: Children): Promise<Record<string, string | null>> {
  const one = async (sql: string, id: string): Promise<Record<string, string | null>> => (await admin.query<Record<string, string | null>>(sql, [tenant, id])).rows[0]!;
  const card = await one("SELECT campaign_id, commitment_id FROM provider_cards WHERE tenant_id = $1 AND card_id = $2", child.card);
  const commitment = await one("SELECT payment_intent_id FROM finance_recurring_commitments WHERE tenant_id = $1 AND commitment_id = $2", child.commitment);
  const procurement = await one("SELECT payment_intent_id FROM finance_procurement_items WHERE tenant_id = $1 AND procurement_item_id = $2", child.procurement);
  const experiment = await one("SELECT campaign_id FROM marketing_experiments WHERE tenant_id = $1 AND experiment_id = $2", child.experiment);
  const variant = await one("SELECT campaign_id FROM marketing_experiment_variants WHERE tenant_id = $1 AND variant_id = $2", child.variant);
  return {
    card_campaign: card["campaign_id"]!, card_commitment: card["commitment_id"]!, commitment_intent: commitment["payment_intent_id"]!,
    procurement_intent: procurement["payment_intent_id"]!, experiment_campaign: experiment["campaign_id"]!, variant_campaign: variant["campaign_id"]!
  };
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n;
}

const TABLES = [
  "provider_cards", "card_spend_policies", "finance_recurring_commitments", "finance_procurement_items", "marketing_experiments", "marketing_experiment_variants", "marketing_campaigns", "payment_intents",
  "marketing_campaign_events", "marketing_campaign_action_recommendations", "business_open_loops"
];

/** En sløyfe om en kampanje i samme område (den slettes med området; rene CRM-sløyfer beholdes, se docs/DATA_ERASURE.md §10). */
async function openLoopIn(tenant: string, space: MemorySpace, campaign: string): Promise<string> {
  const id = `ol-${randomUUID()}`;
  await admin.query("INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, campaign_id) VALUES ($1, $2, $3, 'overdue_followup', $1, 'r', $4)", [id, tenant, space, campaign]);
  return id;
}

/** En anbefaling lagt rett inn i databasen (tjenesten avviser en kobling til et annet område). */
async function recommendationIn(tenant: string, space: MemorySpace, campaign: string, openLoop: string | null): Promise<string> {
  const id = `rec-${randomUUID()}`;
  await admin.query(
    "INSERT INTO marketing_campaign_action_recommendations (recommendation_id, tenant_id, memory_space_id, campaign_id, open_loop_id, recommendation_type, rationale, evidence, detection_key) VALUES ($1, $2, $3, $4, $5, 'investigate', 'r', '{}', $1)",
    [id, tenant, space, campaign, openLoop]
  );
  return id;
}

/** `id` -> `open_loop_id` for anbefalingene som står igjen. */
async function recommendationsOf(tenant: string): Promise<Record<string, string | null>> {
  const { rows } = await admin.query<{ id: string; loop: string | null }>("SELECT recommendation_id AS id, open_loop_id AS loop FROM marketing_campaign_action_recommendations WHERE tenant_id = $1", [tenant]);
  return Object.fromEntries(rows.map((r) => [r.id, r.loop]));
}
async function rowsPerRoom(tenant: string): Promise<string[]> {
  const out: string[] = [];
  for (const table of TABLES) {
    const { rows } = await admin.query<{ space: string; n: number }>(`SELECT memory_space_id AS space, count(*)::int AS n FROM ${table} WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`, [tenant]);
    out.push(`${table} ${JSON.stringify(rows)}`);
  }
  return out;
}

/** Forhåndsvis og utfør; utførelsen må gi nøyaktig de forhåndsviste tallene. */
async function erase(scope: ErasureScope): Promise<Record<string, number>> {
  const service = new ErasureService(app, policy, embeddings);
  const preview = (await service.previewErasure(scope)).affected;
  const result = await service.executeErasure({ scope, requestId: `req-s26l-${randomUUID()}`, identity: identity(scope.tenant_id), expectedCounts: preview });
  expect(result.error, scope.tenant_id).toBeUndefined();
  expect(result.status, scope.tenant_id).toBe("completed");
  expect(result.record_counts, scope.tenant_id).toEqual(preview);
  return result.record_counts;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix26l-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s26l LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_s26l");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_s26l", password: "pw2" });
  for (const pool of [admin, app]) pool.on("error", () => undefined);

  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  for (const tenant of TENANTS) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    for (const space of ["personal", "business"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}`, tenant, OWNER]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'closed')", [`ses-${tenant}`, tenant, OWNER, `dev-${tenant}`]);
  }
  cards = new CardService(app);
  finance = new FinanceService(app);
  spend = new SpendService(app);
  growth = new GrowthService(app);
  experiments = new ExperimentRegistryService(app);
}, 240_000);

afterAll(async () => {
  for (const pool of [app, admin]) await pool?.end();
  await stop?.();
}, 120_000);

describe("skrivestiene godtar bare en kobling til en rad i samme område", () => {
  let business: Parents;
  let personal: Children;

  beforeAll(async () => {
    business = await parentsIn(A, "business");
    personal = await childrenIn(A, "personal");
  });

  it("kort: kampanje og forpliktelse i et annet område avvises uten at kortet skrives; i samme område godtas de", async () => {
    const card = (space: MemorySpace, key: string, link: { campaign_id?: string; commitment_id?: string }) =>
      cards.createCard(A, space, { idempotency_key: key, name: "Kort", purpose: "Verktoy", card_type: "virtual", ...link });
    await expect(card("personal", "k-kampanje", { campaign_id: business.campaign })).rejects.toThrow("campaign_not_found");
    await expect(card("personal", "k-forpliktelse", { commitment_id: business.commitment })).rejects.toThrow("finance_recurring_commitment_not_found");
    await expect(card("business", "k-ukjent", { campaign_id: "finnes-ikke" })).rejects.toThrow("campaign_not_found");
    expect(await count("provider_cards WHERE tenant_id = $1 AND idempotency_key LIKE 'k-%'", [A])).toBe(0);
    const same = await card("business", "k-riktig", { campaign_id: business.campaign, commitment_id: business.commitment });
    expect(same).toMatchObject({ campaign_id: business.campaign, commitment_id: business.commitment });
    // En gjentakelse med samme nøkkel gir det samme kortet (sjekken står etter idempotensoppslaget).
    expect((await card("business", "k-riktig", { campaign_id: "finnes-ikke" })).card_id).toBe(same.card_id);
  });

  it("forpliktelse og anskaffelse: betalingsintensjonen må ligge i samme område", async () => {
    const before = await rowsPerRoom(A);
    await expect(spend.createCommitment(A, "personal", { vendor_name: "V", description: "D", cadence: "monthly", expected_amount_ore: 1, start_date: "2026-01-01", payment_intent_id: business.intent })).rejects.toThrow("payment_intent_not_found");
    await expect(spend.createProcurementItem(A, "personal", { vendor_name: "V", description: "D", expected_amount_ore: 1, expected_date: "2026-01-01", payment_intent_id: business.intent })).rejects.toThrow("payment_intent_not_found");
    expect(await rowsPerRoom(A)).toEqual(before);
    const commitment = await spend.createCommitment(A, "business", { vendor_name: "V", description: "D", cadence: "monthly", expected_amount_ore: 1, start_date: "2026-01-01", payment_intent_id: business.intent });
    const procurement = await spend.createProcurementItem(A, "business", { vendor_name: "V", description: "D", expected_amount_ore: 1, expected_date: "2026-01-01", payment_intent_id: business.intent });
    expect([commitment.payment_intent_id, procurement.payment_intent_id]).toEqual([business.intent, business.intent]);
  });

  it("eksperiment og variant: kampanjen må ligge i samme område, og ingen tidslinjehendelse skrives", async () => {
    const before = await rowsPerRoom(A);
    await expect(growth.createExperiment(A, "personal", { name: "X", campaign_id: business.campaign })).rejects.toThrow("campaign_not_found");
    await expect(experiments.addVariant(A, "personal", personal.experiment, { variant_key: "b", label: "B", variant_kind: "creative", campaign_id: business.campaign }, PROVENANCE)).rejects.toThrow("experiment_campaign_not_found");
    expect(await rowsPerRoom(A)).toEqual(before);
    const same = await growth.createExperiment(A, "business", { name: "Y", campaign_id: business.campaign });
    const variant = await experiments.addVariant(A, "business", same.experiment_id, { variant_key: "a", label: "A", variant_kind: "creative", campaign_id: business.campaign }, PROVENANCE);
    expect([same.campaign_id, variant.campaign_id]).toEqual([business.campaign, business.campaign]);
  });

  it("anbefaling: kampanje og åpen sløyfe må ligge i samme område", async () => {
    const own = await parentsIn(A, "personal");
    await admin.query("INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason) VALUES ($1, $2, 'business', 'overdue_followup', $1, 'r')", [`ol-${A}`, A]);
    const input = { recommendation_type: "investigate" as const, rationale: "r", evidence: {}, open_loop_id: null as string | null };
    const before = await rowsPerRoom(A);
    await expect(growth.upsertActionRecommendation(A, "personal", { ...input, campaign_id: business.campaign, detection_key: "r1" })).rejects.toThrow("campaign_not_found");
    await expect(growth.upsertActionRecommendation(A, "personal", { ...input, campaign_id: own.campaign, open_loop_id: `ol-${A}`, detection_key: "r2" })).rejects.toThrow("open_loop_not_found");
    expect(await count("marketing_campaign_action_recommendations WHERE tenant_id = $1", [A])).toBe(0);
    expect(await rowsPerRoom(A)).toEqual(before);
    await growth.upsertActionRecommendation(A, "business", { ...input, campaign_id: business.campaign, open_loop_id: `ol-${A}`, detection_key: "r3" });
    expect(await count("marketing_campaign_action_recommendations WHERE tenant_id = $1", [A])).toBe(1);
  });

  it("sjekkene bærer området selv: også en forbindelse utenom radsikkerheten avviser en kobling til et annet område", async () => {
    const own = await parentsIn(A, "personal");
    const loop = await openLoopIn(A, "business", business.campaign);
    const open = { cards: new CardService(admin), spend: new SpendService(admin), growth: new GrowthService(admin), experiments: new ExperimentRegistryService(admin) };
    const card = (key: string, link: { campaign_id?: string; commitment_id?: string }) => open.cards.createCard(A, "personal", { idempotency_key: key, name: "Kort", purpose: "Verktoy", card_type: "virtual", ...link });
    const recommendation = { recommendation_type: "investigate" as const, rationale: "r", evidence: {} };
    const before = await rowsPerRoom(A);
    await expect(card("u-forpliktelse", { commitment_id: business.commitment })).rejects.toThrow("finance_recurring_commitment_not_found");
    await expect(card("u-kampanje", { campaign_id: business.campaign })).rejects.toThrow("campaign_not_found");
    await expect(open.spend.createCommitment(A, "personal", { vendor_name: "V", description: "D", cadence: "monthly", expected_amount_ore: 1, start_date: "2026-01-01", payment_intent_id: business.intent })).rejects.toThrow("payment_intent_not_found");
    await expect(open.growth.createExperiment(A, "personal", { name: "U", campaign_id: business.campaign })).rejects.toThrow("campaign_not_found");
    await expect(open.growth.upsertActionRecommendation(A, "personal", { ...recommendation, campaign_id: business.campaign, open_loop_id: null, detection_key: "u1" })).rejects.toThrow("campaign_not_found");
    await expect(open.growth.upsertActionRecommendation(A, "personal", { ...recommendation, campaign_id: own.campaign, open_loop_id: loop, detection_key: "u2" })).rejects.toThrow("open_loop_not_found");
    await expect(open.experiments.addVariant(A, "personal", personal.experiment, { variant_key: "u", label: "U", variant_kind: "creative", campaign_id: business.campaign }, PROVENANCE)).rejects.toThrow("experiment_campaign_not_found");
    expect(await rowsPerRoom(A)).toEqual(before);
  });
});

describe("koblinger som finnes fra før hindrer ikke slettingen", () => {
  it("minneområde: pekerne i det beholdte området tømmes, hendelsen om den slettede kampanjen forsvinner, resten står", async () => {
    const targetParents = await parentsIn(B, "business");
    const bystanderChildren = await childrenIn(B, "personal");
    await linkAcross(B, "personal", bystanderChildren, targetParents);
    const bystander = { rows: await rowsPerRoom(B), links: await linksOf(B, bystanderChildren) };

    const parents = await parentsIn(C, "business");
    const sameRoom = await parentsIn(C, "personal");
    const linked = await childrenIn(C, "personal");
    await linkAcross(C, "personal", linked, parents);
    const local = await childrenIn(C, "personal");
    await linkAcross(C, "personal", local, sameRoom);
    const otherLoop = await openLoopIn(C, "business", parents.campaign);
    const ownLoop = await openLoopIn(C, "personal", sameRoom.campaign);
    await recommendationIn(C, "personal", parents.campaign, null); // slettes: kampanjen forsvinner
    await recommendationIn(C, "personal", parents.campaign, otherLoop); // begge: pekeren tømmes, og raden slettes
    const loopOnly = await recommendationIn(C, "personal", sameRoom.campaign, otherLoop); // beholdes uten pekeren
    const untouched = await recommendationIn(C, "personal", sameRoom.campaign, ownLoop);
    const eventsBefore = await count("marketing_campaign_events WHERE tenant_id = $1", [C]);
    const businessEvents = await count("marketing_campaign_events WHERE tenant_id = $1 AND memory_space_id = 'business'", [C]);

    const counts = await erase({ type: "memory_space", tenant_id: C, memory_space_id: "business" });

    expect(counts.cross_room_links_removed).toBe(8); // seks pekere i radene over og to til åpne sløyfer
    expect(ERASURE_NON_DELETION_KEYS.has("cross_room_links_removed")).toBe(true); // radene beholdes: ikke talt som slettede
    expect(counts.marketing_campaign_action_recommendations).toBe(2);
    expect(await recommendationsOf(C)).toEqual({ [loopOnly]: null, [untouched]: ownLoop });
    expect(counts.marketing_campaign_events).toBe(businessEvents + 1); // hendelsen i `personal` om den slettede kampanjen
    expect(await count("marketing_campaign_events WHERE tenant_id = $1", [C])).toBe(eventsBefore - businessEvents - 1);
    expect(await linksOf(C, linked)).toEqual({ card_campaign: null, card_commitment: null, commitment_intent: null, procurement_intent: null, experiment_campaign: null, variant_campaign: null });
    expect(await linksOf(C, local)).toEqual({
      card_campaign: sameRoom.campaign, card_commitment: sameRoom.commitment, commitment_intent: sameRoom.intent,
      procurement_intent: sameRoom.intent, experiment_campaign: sameRoom.campaign, variant_campaign: sameRoom.campaign
    });
    for (const table of TABLES) expect(await count(`${table} WHERE tenant_id = $1 AND memory_space_id = 'business'`, [C]), table).toBe(0);
    expect(await rowsPerRoom(B)).toEqual(bystander.rows);
    expect(await linksOf(B, bystanderChildren)).toEqual(bystander.links);
  });

  it("minneområde: en ren CRM-sløyfe blir stående i det slettede området, og pekeren til den fra et annet område beholdes", async () => {
    const target = await parentsIn(D, "business");
    const own = await parentsIn(D, "personal");
    const crmLoop = `ol-crm-${randomUUID()}`; // ingen typet kobling: ingen av sletteuttrykkene treffer den
    await admin.query("INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason) VALUES ($1, $2, 'business', 'overdue_followup', $1, 'r')", [crmLoop, D]);
    const campaignLoop = await openLoopIn(D, "business", target.campaign);
    const keepsPointer = await recommendationIn(D, "personal", own.campaign, crmLoop);
    const losesPointer = await recommendationIn(D, "personal", own.campaign, campaignLoop);

    const counts = await erase({ type: "memory_space", tenant_id: D, memory_space_id: "business" });

    expect(counts.cross_room_links_removed).toBe(1);
    expect(await recommendationsOf(D)).toEqual({ [keepsPointer]: crmLoop, [losesPointer]: null });
    expect((await admin.query("SELECT open_loop_id AS id FROM business_open_loops WHERE tenant_id = $1 AND memory_space_id = 'business'", [D])).rows).toEqual([{ id: crmLoop }]);
  });

  it("tenant: koblinger i begge retninger og fra et område uten `memory_spaces`-rad", async () => {
    // `home` har ingen rad og gås gjennom etter de kjente områdene, så en kobling derfra inn i `business` ville ellers stoppet slettingen.
    const business = await parentsIn(C, "business");
    const personal = await parentsIn(C, "personal");
    await linkAcross(C, "home", await childrenIn(C, "home"), business);
    await linkAcross(C, "business", await childrenIn(C, "business"), personal);
    await linkAcross(C, "personal", await childrenIn(C, "personal"), business);
    await recommendationIn(C, "home", business.campaign, await openLoopIn(C, "business", business.campaign));
    await recommendationIn(C, "business", personal.campaign, await openLoopIn(C, "personal", personal.campaign));
    const events = await count("marketing_campaign_events WHERE tenant_id = $1", [C]);
    const before = await rowsPerRoom(B);

    const counts = await erase({ type: "tenant", tenant_id: C });

    expect(counts.marketing_campaign_events).toBe(events);
    expect(counts.cross_room_links_removed).toBeUndefined(); // alle radene slettes: ingenting beholdes uten peker
    for (const table of TABLES) expect(await count(`${table} WHERE tenant_id = $1`, [C]), table).toBe(0);
    expect(await rowsPerRoom(B)).toEqual(before);
  });

  it("konteksten: ett område per RLS-kontekst, også for koblingene", async () => {
    const client = await app.connect();
    const seen: string[] = [];
    const spy = new Proxy(client, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property) as unknown;
        return (sql: string, values?: unknown[]) => {
          if (sql.includes("'jarvis.memory_spaces'")) seen.push(String(values?.at(-1)));
          return target.query(sql, values);
        };
      }
    });
    try {
      await client.query("BEGIN");
      await planScope(spy, "count", { type: "memory_space", tenant_id: B, memory_space_id: "business" });
      await planScope(spy, "count", { type: "tenant", tenant_id: B });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(seen.length).toBeGreaterThan(14);
    for (const context of seen) expect(context.split(",")).toHaveLength(1);
  });
});
