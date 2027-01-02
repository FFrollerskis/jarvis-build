import type pg from "pg";
import type { ErasureScope } from "./scope.ts";
import { erasureRoomGroups, everyRoom, setSpaceContext, setTenantOnlyContext, tenantSpaces } from "./context.ts";
import { collectPersonDerived, type PersonDerived } from "./person-derived.ts";

export interface KnowledgeIdentity {
  source_type: string;
  source_instance_id: string;
  external_id: string;
}

export interface ScopePlanResult {
  recordCounts: Record<string, number>;
  knowledgeIdentities: KnowledgeIdentity[];
}

type Mode = "count" | "delete";

function empty(): ScopePlanResult {
  return { recordCounts: {}, knowledgeIdentities: [] };
}

function add(target: ScopePlanResult, table: string, n: number): void {
  target.recordCounts[table] = (target.recordCounts[table] ?? 0) + n;
}

async function run(client: pg.PoolClient, mode: Mode, table: string, where: string, values: unknown[]): Promise<number> {
  if (mode === "count") {
    const r = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, values);
    return (r.rows[0] as { n: number }).n;
  }
  const r = await client.query(`DELETE FROM ${table} WHERE ${where}`, values);
  return r.rowCount ?? 0;
}

/**
 * Oppdaterer (eller teller) radene som matcher `where`: innhold eller personpeker fjernes fra en rad som BEHOLDES. `statement` står bokstavelig hos kalleren («UPDATE <tabell> SET …», uten WHERE), så skrivevakten ser tabellen;
 * den må gjøre at raden ikke lenger matcher, så tellingen er idempotent.
 */
async function rewrite(client: pg.PoolClient, mode: Mode, statement: string, where: string, values: unknown[]): Promise<number> {
  const table = /^UPDATE ([a-z_]+) SET /.exec(statement)?.[1];
  if (table === undefined) throw new Error("erasure_rewrite_statement_invalid");
  if (mode === "count") {
    const r = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, values);
    return r.rows[0]!.n;
  }
  const r = await client.query(`${statement} WHERE ${where}`, values);
  return r.rowCount ?? 0;
}

/**
 * Bekreftelseskortene bærer det som skulle utføres (sammendrag, parametre, resultat). Raden beholdes (revisjonen peker på id-en), innholdet tømmes, og et kort som fortsatt kunne godkjennes eller utføres settes `expired`. Ferdige kort
 * (utført, avvist, utløpt) beholder status som historikk. `ConfirmationStore.recordResult` skriver aldri et resultat på et tømt kort (`summary ? 'erased'`).
 */
async function clearConfirmations(client: pg.PoolClient, mode: Mode, where: string, values: unknown[]): Promise<number> {
  return rewrite(
    client, mode,
    "UPDATE action_confirmations SET status = CASE WHEN status IN ('pending', 'approved') OR (status = 'consumed' AND executed_at IS NULL) THEN 'expired' ELSE status END, summary = '{\"erased\": true}'::jsonb, parameters = NULL, result = NULL",
    `${where} AND NOT (summary ? 'erased')`, values
  );
}

/** Sammendraget i en selvendringsforespørsel er fritekst fra den som ba om den: fjernes (raden, grenen og PR-nummeret beholdes). */
async function clearSelfModificationSummaries(client: pg.PoolClient, mode: Mode, where: string, values: unknown[]): Promise<number> {
  return rewrite(client, mode, `UPDATE self_modification_requests SET summary = '${REDACTED_TASK_GOAL}'`, `${where} AND summary <> '${REDACTED_TASK_GOAL}'`, values);
}

/** Alle knowledge_documents-identiteter som matcher `where` - trengs FØR sletting for resurrection-protection-fingerprints (§5). */
async function gatherKnowledgeIdentities(client: pg.PoolClient, where: string, values: unknown[]): Promise<KnowledgeIdentity[]> {
  const r = await client.query(`SELECT source_type, source_instance_id, external_id FROM knowledge_documents WHERE ${where}`, values);
  return r.rows as KnowledgeIdentity[];
}

/**
 * WP-D1 (UA-2, migrasjon 087/088): alt som er AVLEDET av et sett kunnskapsdokumenter skal følge dem ut av systemet - ikke bare selve dokumentene:
 *  - `knowledge_links` (dokument <-> entitet),
 *  - `knowledge_entities` som ikke lenger har NOEN lenke igjen (navnene er hentet fra det slettede innholdet - en foreldreløs entitet ville latt et navn overleve sletting),
 *  - `claim_evidence` som peker på dokumentene (utdraget er kopiert fra dokumentet; påstanden selv beholdes, men leses alltid på nytt mot gjenværende evidens).
 * `docsWhere` er et WHERE-uttrykk mot `knowledge_documents` (uten alias). Kalles FØR embeddings/dokumenter slettes, i samme RLS-kontekst som dokumentslettingen.
 */
async function planDocumentDerivedRows(
  client: pg.PoolClient,
  mode: Mode,
  result: ScopePlanResult,
  docsWhere: string,
  values: unknown[]
): Promise<void> {
  const docIds = `SELECT knowledge_document_id FROM knowledge_documents WHERE ${docsWhere}`;
  const tenantAnd = `tenant_id = $1 AND knowledge_document_id IN (${docIds})`;
  if (mode === "count") {
    add(result, "knowledge_links", await run(client, mode, "knowledge_links", tenantAnd, values));
    // Foreldreløse etter slettingen = entiteter som har lenke til settet og ingen lenke utenfor det.
    const orphans = await client.query(
      `SELECT count(DISTINCT l.entity_id)::int AS n FROM knowledge_links l
        WHERE l.tenant_id = $1 AND l.knowledge_document_id IN (${docIds})
          AND NOT EXISTS (SELECT 1 FROM knowledge_links o WHERE o.tenant_id = l.tenant_id AND o.entity_id = l.entity_id
                            AND o.knowledge_document_id NOT IN (${docIds}))`,
      values
    );
    add(result, "knowledge_entities", (orphans.rows[0] as { n: number }).n);
    add(result, "claim_evidence", await run(client, mode, "claim_evidence", tenantAnd, values));
    return;
  }
  const candidates = await client.query(`SELECT DISTINCT entity_id FROM knowledge_links WHERE ${tenantAnd}`, values);
  const entityIds = (candidates.rows as Array<{ entity_id: string }>).map((r) => r.entity_id);
  add(result, "knowledge_links", await run(client, mode, "knowledge_links", tenantAnd, values));
  if (entityIds.length > 0) {
    const gone = await client.query(
      `DELETE FROM knowledge_entities e WHERE e.tenant_id = $1 AND e.entity_id = ANY($2::text[])
         AND NOT EXISTS (SELECT 1 FROM knowledge_links l WHERE l.tenant_id = e.tenant_id AND l.entity_id = e.entity_id)`,
      [values[0], entityIds]
    );
    add(result, "knowledge_entities", gone.rowCount ?? 0);
  }
  add(result, "claim_evidence", await run(client, mode, "claim_evidence", tenantAnd, values));
}

/**
 * Uttrykkene `business_open_loops` slettes med når et rom slettes: ett smalt per kobling (se kommentarene ved hvert kall), og med CRM-kjernen (WP-SECFIX33) til slutt alle som står igjen i rommet (de rene CRM-sløyfene).
 * Uten CRM-kjernen (gjenanvendelse av en eldre kvittering) tas bare de smale, og bare de er mål i kryssromsoppryddingen. Typen binder kallene til listen: et nytt uttrykk må inn her.
 */
const NARROW_OPEN_LOOP_DELETIONS = [
  "ticket_id IS NOT NULL", "contract_id IS NOT NULL", "product_item_id IS NOT NULL", "campaign_id IS NOT NULL", "finance_spend_record_id IS NOT NULL", "finance_recurring_commitment_id IS NOT NULL",
  "finance_procurement_item_id IS NOT NULL", "payment_intent_id IS NOT NULL", "operations_task_id IS NOT NULL", "loop_type = 'customer_churn_risk'"
] as const;
type OpenLoopDeletion = (typeof NARROW_OPEN_LOOP_DELETIONS)[number] | "open_loop_id IS NOT NULL";

/** Ét memory_space (allerede satt som RLS-kontekst av kalleren) - alle tabeller filtrert direkte på (tenant_id, space). `includeCrm` er `false` bare når en eldre sletting gjenanvendes (`restore-reapply.ts`). */
async function planMemorySpaceInContext(client: pg.PoolClient, mode: Mode, tenantId: string, space: string, includeCrm: boolean): Promise<ScopePlanResult> {
  const result = empty();
  const tv = [tenantId, space];
  const spaceCol = "space = $2";
  // WP-H3 fiksrunde 1 (D2b): `business_open_loops` slettes med ti SNEVRE uttrykk (én per nullable kobling, se kommentarene under). En rad som matcher flere (ingen CHECK forbyr to koblinger) slettes av det FØRSTE uttrykket og er borte
  // for de neste, så slettingen teller den ÉN gang. Tellemodus må gjøre det samme: ellers teller forhåndsvisningen raden flere ganger og avviker fra det som faktisk slettes (og kontrollen mot det bekreftede antallet,
  // `expectedCounts` i `executeErasure`, ville avvist en helt vanlig sletting).
  const loopPredicates: string[] = [];
  const openLoops = async (predicate: OpenLoopDeletion): Promise<void> => {
    const earlier = mode === "count" ? loopPredicates.map((p) => ` AND NOT (${p})`).join("") : "";
    add(result, "business_open_loops", await run(client, mode, "business_open_loops", `tenant_id = $1 AND memory_space_id = $2 AND ${predicate}${earlier}`, tv));
    loopPredicates.push(predicate);
  };
  // D-386 Minne v2: memory_links (FK-kaskade fra memory_items, slettes likevel eksplisitt først), memory_vectors (polymorf,
  // ingen FK), memory_episodes (verbatim ytringer) og memory_profiles (kompilert profil) - alle (tenant_id, space)-skopet.
  for (const table of [
    "memory_links", "memory_vectors", "memory_episodes", "memory_profiles",
    "memory_versions", "memory_item_entities", "embeddings", "relations", "summaries", "decisions", "commitments", "deadlines", "memory_items"
  ]) {
    add(result, table, await run(client, mode, table, `tenant_id = $1 AND ${spaceCol}`, tv));
  }
  if (mode === "delete") {
    result.knowledgeIdentities.push(
      ...(await gatherKnowledgeIdentities(client, "tenant_id = $1 AND memory_space_id = $2", tv))
    );
  }
  // WP-D1 (087/088): påstandsverifisering (evidens FØR påstand) og entitetsgrafen (lenker FØR entiteter og dokumenter) - alt (tenant_id, memory_space_id)-skopet.
  add(result, "claim_evidence", await run(client, mode, "claim_evidence", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "claim_verifications", await run(client, mode, "claim_verifications", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "knowledge_links", await run(client, mode, "knowledge_links", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "knowledge_entities", await run(client, mode, "knowledge_entities", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "knowledge_embeddings", await run(client, mode, "knowledge_embeddings", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "knowledge_documents", await run(client, mode, "knowledge_documents", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-UA2a (310): synk-tilstanden (listingmarkør, målepunkt, inntakssjekkpunkt) til kildene i rommet. Den bærer ingen innhold, men er avledet av kildene og hører til rommet: slettes sammen med dokumentene.
  add(result, "knowledge_sync_state", await run(client, mode, "knowledge_sync_state", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-SECFIX33: alt som peker PÅ en åpen sløyfe slettes FØR den første sløyfeslettingen under. FK-ene har ingen kaskade, og hvilken som helst sløyfetype kan ha en situasjon (situasjonsbroen) eller en anbefaling, så med
  // den gamle rekkefølgen (etter sløyfene) stoppet slettingen av rommet på et fremmednøkkelbrudd. Barn før foreldre: kommandoer -> anbefalinger, beslutninger -> situasjoner, situasjonenes barn -> situasjoner.
  // D-87 (030_growth_execution_commands.sql): kommando-tabellen har en FK ->
  // BÅDE marketing_campaigns OG marketing_campaign_action_recommendations -
  // MÅ derfor slettes FØRST (før BEGGE FK-målene).
  add(
    result,
    "marketing_campaign_execution_commands",
    await run(client, mode, "marketing_campaign_execution_commands", "tenant_id = $1 AND memory_space_id = $2", tv)
  );
  // D-85 (029_growth_action_recommendations.sql): anbefaling-tabellen har en
  // FK -> business_open_loops.open_loop_id (nullable, men HÅNDHEVET når
  // satt) - MÅ derfor slettes FØR sløyfene (motsatt
  // rekkefølge av HOST FIX #1/D-67 sitt "open-loop FØR eier"-mønster, fordi
  // her er retningen omvendt: business_open_loops er FK-MÅLET, ikke kilden).
  // Verifisert av en ekte FK-brudd-regresjon i growth-erasure.test.ts FØR
  // denne rekkefølgen ble rettet.
  add(
    result,
    "marketing_campaign_action_recommendations",
    await run(client, mode, "marketing_campaign_action_recommendations", "tenant_id = $1 AND memory_space_id = $2", tv)
  );
  // UA-11 (059): `decision_log` MÅ slettes FØR `situations` - `decision_log_related_situation_scope_fk` er en vanlig (ikke-kaskaderende) fremmednøkkel, en gjenværende `related_situation_id`-peker ville ellers blokkert
  // `situations`-slettingen med et fremmednøkkelbrudd.
  add(result, "decision_log", await run(client, mode, "decision_log", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-10 (056_situations.sql): Proactive Situation Engine. Samme tenant+
  // space-scoped registrering som `business_open_loops` (dens egen
  // nærmeste presedens - se der). `situation_notification_policies`
  // BEVISST utelatt (tenant/space-nivå eier-konfigurert varslingspolicy,
  // IKKE hendelses-/personeid data - samme "ingen dinglende
  // konfigurasjonsrad, men ALDRI heller feilaktig fjernet policy for
  // gjenværende data"-prinsipp som `location_retention_policies`/
  // `health_retention_policies` under). UA-10 P1 (D-160, 057_situations_
  // activation.sql): `situation_autonomy_policies` er OGSÅ eier-konfigurert
  // policy (auto-ACT-binding per domene), IKKE hendelsesdata - BEVISST
  // utelatt på samme grunnlag. De nye `situations.inform_*`-kolonnene
  // slettes sammen med raden under.
  // WP-G4 (D-466, migrasjon 139): signallogg, tilbakemelding og modellvurderinger peker (sammensatt FK, ON DELETE CASCADE) på `situations` og er avledet av eierens egne data; abonnementer og regeltuning er eierens
  // konfigurasjon for rommet (et helseabonnement bærer personens id, et hjemabonnement eierens entitets-id-er). Alle fem er tenant+space-skopet og slettes sammen med rommet. Registrert FØR `situations` (barna eksplisitt, selv om kaskaden
  // uansett ville tatt dem) så tellingene i erasure-resultatet er ærlige.
  add(result, "situation_signal_log", await run(client, mode, "situation_signal_log", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "situation_feedback", await run(client, mode, "situation_feedback", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "situation_assessments", await run(client, mode, "situation_assessments", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "situation_subscriptions", await run(client, mode, "situation_subscriptions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "situation_rule_tuning", await run(client, mode, "situation_rule_tuning", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "situations", await run(client, mode, "situations", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-3 Native Jarvis Support Core (D-66) §21 i byggeordren: registrer
  // support-tabellene i erasure-planen (samme mønster som knowledge_*
  // over). CRM-kjernen (`business_*`) slettes til slutt i denne funksjonen
  // (WP-SECFIX33), etter alt som peker på den.
  //
  // HOST FIX #1 (D-67, ekte host-funn run_id 60f0d682/5457c59a):
  // `business_open_loops.ticket_id` (024_support.sql) peker til
  // `support_tickets` - en support-tilknyttet open-loop-rad blokkerte
  // FAKTISK sletting av ticketen med
  // "business_open_loops_ticket_id_fkey"-FK-brudd. Løsning (§8 i
  // byggeordren): en support-tilknyttet open-loop er REN DERIVERT
  // operasjonell state (auto-gjenkjennes/auto-resolves hver sveip, se
  // OpenLoopService.runSweep()) - Jarvis skal ALDRI beholde en
  // "hengende" derivert rad som peker til en ticket som ikke lenger
  // finnes. Slettes derfor FØRST, SNEVERT avgrenset til
  // `ticket_id IS NOT NULL` (de rene CRM-sløyfene som
  // `overdue_followup`/`stalled_opportunity` tas til slutt, WP-SECFIX33).
  // Ny, snever `GRANT DELETE ON
  // business_open_loops` lagt til i `025_business_open_loops_ticket_grant.sql`
  // (egen migrasjon - IKKE en redigering av allerede kjørte 020/024, som
  // ville latt Tobias sin eksisterende host-database mangle GRANTen
  // permanent siden `schema_migrations` aldri kjører en anvendt fil om
  // igjen).
  await openLoops("ticket_id IS NOT NULL");
  // `support_ticket_events` FØR `support_tickets` (FK -> support_tickets).
  add(result, "support_ticket_events", await run(client, mode, "support_ticket_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "support_tickets", await run(client, mode, "support_tickets", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-3 Native Jarvis Contracts Core (D-71, 026_contracts.sql): registrer
  // kontrakt-tabellene i erasure-planen (SAMME mønster/begrunnelse som
  // support_* over - Q-28). En kontrakt-tilknyttet open-loop (samme
  // FK-lærdom som HOST FIX #1/D-67 for `ticket_id`) slettes FØRST, SNEVERT
  // avgrenset til `contract_id IS NOT NULL` (rører aldri andre loop_type-er).
  await openLoops("contract_id IS NOT NULL");
  // `contract_events`/`contract_obligations`/`contract_versions` FØR
  // `contracts` (alle tre har en direkte FK -> contracts, ingen FK seg imellom).
  add(result, "contract_events", await run(client, mode, "contract_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "contract_obligations", await run(client, mode, "contract_obligations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "contract_versions", await run(client, mode, "contract_versions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "contracts", await run(client, mode, "contracts", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-3 Native Jarvis Product Core (D-128, 047_product.sql): registrer
  // produkt-tabellene i erasure-planen (SAMME mønster/begrunnelse som
  // support_*/contract_* over). En produkt-tilknyttet open-loop slettes
  // FØRST, SNEVERT avgrenset til `product_item_id IS NOT NULL` (rører
  // aldri andre loop_type-er).
  await openLoops("product_item_id IS NOT NULL");
  // `product_item_events` FØR `product_items` (FK -> product_items).
  add(result, "product_item_events", await run(client, mode, "product_item_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "product_items", await run(client, mode, "product_items", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-D2 (089_business_pipeline_writes.sql): før/etter-loggen for lead-/opportunity-endringer holder KOPIER av pipeline-radene (tittel, neste handling, lukkegrunn)
  // og er derfor KUNDEDATA som følger memory-space-slettingen (ikke append-only systemrevisjon som `audit_events`, som aldri får fritekst - se pipeline-service.ts
  // `inspect()`). Ingen FK inn eller ut (løs entity_id-peker) - rekkefølgen er likegyldig. `jarvis_app` har DELETE kun for dette (089).
  add(result, "business_change_log", await run(client, mode, "business_change_log", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-4 Native Jarvis Growth Core (D-74, 027_growth.sql): registrer
  // vekst-tabellene i erasure-planen (SAMME mønster/begrunnelse som
  // support_*/contract_* over). Kommandoer og anbefalinger (D-85/D-87) er
  // slettet allerede før den første sløyfeslettingen øverst.
  // En kampanje-tilknyttet open-loop (samme FK-lærdom som HOST FIX #1/D-67
  // for `ticket_id`) slettes FØRST, SNEVERT avgrenset til `campaign_id IS
  // NOT NULL` (rører aldri andre loop_type-er).
  await openLoops("campaign_id IS NOT NULL");
  // `marketing_attributions`/`marketing_spend_events`/`marketing_campaign_events`/
  // `marketing_campaign_tracking_tags` (D-82) FØR `marketing_campaigns` (alle
  // fire har en direkte FK -> marketing_campaigns).
  // `marketing_experiments.campaign_id` er NULLABLE (et eksperiment kan stå
  // uten kampanje) - ingen FK-blokkering fra den siden, men slettes likevel
  // FØR marketing_campaigns for konsistens med de andre barnetabellene.
  add(result, "marketing_attributions", await run(client, mode, "marketing_attributions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_spend_events", await run(client, mode, "marketing_spend_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_campaign_events", await run(client, mode, "marketing_campaign_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_campaign_tracking_tags", await run(client, mode, "marketing_campaign_tracking_tags", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-89 (031_growth_marketing_observations.sql): observasjon-tabellen har
  // KUN en FK -> marketing_campaigns (INGEN FK mot anbefalinger/kommandoer -
  // evidence.recommendation_ids/command_ids er LØSE jsonb-pekere, ALDRI en
  // hard FK) - samme barnetabell-tier som marketing_attributions/
  // marketing_spend_events over, slettes FØR marketing_campaigns.
  add(result, "marketing_campaign_observations", await run(client, mode, "marketing_campaign_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-D3 (D-459, 112-114): plattform-skrivejournalen (komposittnøkkel -> marketing_campaigns; `marketing_campaign_execution_commands.execution_write_id` peker på den, og kommandoene er
  // slettet ALLEREDE først i denne blokken). Så eksperimentregisteret: utfall -> observasjoner -> varianter (komposittnøkler til eksperimentet og til kampanjen) -> planer, alle FØR
  // `marketing_experiments` og `marketing_campaigns`. Kundedata (ikke append-only systemrevisjon), samme klassifisering som resten av marketing_*.
  add(result, "growth_write_journal", await run(client, mode, "growth_write_journal", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_experiment_outcomes", await run(client, mode, "marketing_experiment_outcomes", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_experiment_observations", await run(client, mode, "marketing_experiment_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_experiment_variants", await run(client, mode, "marketing_experiment_variants", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_experiment_plans", await run(client, mode, "marketing_experiment_plans", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_experiments", await run(client, mode, "marketing_experiments", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-6 Finance & Spend Integrity Gateway - ANDRE slice (Slice 2,
  // 039_finance_spend_integrity.sql): `finance_spend_records` har en FK ->
  // `marketing_campaigns` (valgfri kampanje-kobling for kildefamilien
  // 'marketing') - MÅ DERFOR slettes FØR `marketing_campaigns` under, IKKE
  // etter (i motsetning til `payment_intents`-blokken, som IKKE har noen FK
  // mot marketing_campaigns og derfor trygt kan stå etter). To nye utgifts-
  // tilknyttede open-loop-typer slettes FØRST, SNEVERT avgrenset til hver
  // sin nullable FK (rører aldri andre loop_type-er). `finance_spend_records`
  // har OGSÅ FK -> BÅDE `finance_recurring_commitments` OG
  // `finance_procurement_items` - MÅ derfor slettes FØR begge (motsatt
  // retning: `finance_procurement_items` har INGEN FK tilbake til
  // `finance_spend_records` - se migrasjonens toppkommentar for
  // begrunnelsen om å unngå en sirkulær FK). Denne rekkefølgen ble
  // OPPRINNELIG plassert FEIL (etter marketing_campaigns) - fanget av
  // `growth-erasure.test.ts` sin schema-drevne FK-audit (ekte
  // `information_schema`-spørring, ikke antatt), IKKE antatt riktig.
  await openLoops("finance_spend_record_id IS NOT NULL");
  await openLoops("finance_recurring_commitment_id IS NOT NULL");
  add(result, "finance_spend_records", await run(client, mode, "finance_spend_records", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-112 (UA-6 Slice 6, 043_wallester.sql): kortdomenet. MÅ slettes FØR
  // BÅDE `finance_recurring_commitments` OG `marketing_campaigns` under -
  // `provider_cards.commitment_id`/`campaign_id` og
  // `card_transactions.matched_commitment_id` har alle en direkte FK mot
  // dem (fanget av `growth-erasure.test.ts` sin schema-drevne FK-audit,
  // IKKE antatt riktig - samme lærdom som `finance_spend_records`-
  // kommentaren over allerede dokumenterer for søsken-tabellen). Intern
  // avhengighets-rekkefølge: webhook_events/transactions -> authorizations
  // -> events/policies -> provider_cards (FK-kjede). §24-distinksjonen
  // (slettbar bruker-metadata vs finansielt revisjonsbevis): en TENANT-
  // SLETTING (Q-20, hele tenants livssyklus avsluttes) fjerner ALT -
  // retensjon av finansbevis for en LEVENDE tenant håndteres ved at
  // ingenting annet enn full tenant-erasure sletter
  // korttransaksjoner/hendelser.
  add(result, "wallester_webhook_events", await run(client, mode, "wallester_webhook_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "card_transactions", await run(client, mode, "card_transactions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "card_authorizations", await run(client, mode, "card_authorizations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "card_events", await run(client, mode, "card_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "card_spend_policies", await run(client, mode, "card_spend_policies", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-SECFIX34 (320): reservasjonene i utbetalingsgrensen (kort- og annonseeksponering; ingen FK til kortet).
  add(result, "finance_payout_cap_reservations", await run(client, mode, "finance_payout_cap_reservations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "provider_cards", await run(client, mode, "provider_cards", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "finance_recurring_commitments", await run(client, mode, "finance_recurring_commitments", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-6 closeout (D-115, 044_finance_procurement_openloop.sql):
  // `business_open_loops.finance_procurement_item_id` er en NY FK ->
  // `finance_procurement_items` - MÅ derfor slettes FØR, SAMME "barn-FK FØR
  // forelder"-regel/SNEVER avgrensning (rører aldri andre loop_type-er) som
  // `finance_recurring_commitment_id`-blokken over.
  await openLoops("finance_procurement_item_id IS NOT NULL");
  add(result, "finance_procurement_items", await run(client, mode, "finance_procurement_items", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "marketing_campaigns", await run(client, mode, "marketing_campaigns", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-6 Finance & Spend Integrity Gateway (D-107, 038_finance.sql):
  // finans-domenet er KUNDEDATA (samme klasse som contracts/marketing_*),
  // registreres her - SAMME FK-lærdom som growth-blokken over. En
  // betalings-tilknyttet open-loop slettes FØRST, SNEVERT avgrenset til
  // `payment_intent_id IS NOT NULL` (rører aldri andre loop_type-er).
  await openLoops("payment_intent_id IS NOT NULL");
  // `payment_intent_events` har en FK -> payment_intents - MÅ slettes FØR.
  add(result, "payment_intent_events", await run(client, mode, "payment_intent_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-F1 (D-462, 100_finance_reconciliation.sql): avstemmingsfunn har en FK -> payment_intents OG -> finance_reconciliation_runs -
  // funnene MÅ slettes FØR både kjøringene og `payment_intents` ("barn-FK FØR forelder").
  add(result, "finance_reconciliation_findings", await run(client, mode, "finance_reconciliation_findings", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "finance_reconciliation_runs", await run(client, mode, "finance_reconciliation_runs", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-109 (UA-6 Slice 3, 040_stripe.sql): `stripe_webhook_events` og
  // `stripe_refunds` har BEGGE en FK -> `payment_intents` (payment_intent_id)
  // - SAMME "barn-FK FØR forelder"-regel som `payment_intent_events` over,
  // MÅ derfor også slettes FØR `payment_intents`. Ingen FK MELLOM de to
  // Stripe-tabellene selv, rekkefølgen dem imellom er derfor vilkårlig.
  add(result, "stripe_webhook_events", await run(client, mode, "stripe_webhook_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "stripe_refunds", await run(client, mode, "stripe_refunds", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-110 (UA-6 Slice 4, 041_vipps.sql): `vipps_webhook_events`/
  // `vipps_captures`/`vipps_refunds` har ALLE en FK -> `payment_intents` -
  // SAMME "barn-FK FØR forelder"-regel, MÅ slettes FØR `payment_intents`.
  // Ingen FK MELLOM de tre Vipps-tabellene selv.
  add(result, "vipps_webhook_events", await run(client, mode, "vipps_webhook_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vipps_captures", await run(client, mode, "vipps_captures", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vipps_refunds", await run(client, mode, "vipps_refunds", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-111 (UA-6 Slice 5, 042_neonomics.sql): bankdomenet. Avhengighets-
  // rekkefølge: balances/transactions -> accounts -> consents (FK-kjede);
  // neonomics_webhook_events har kun payment_intents-FK og slettes før
  // payment_intents (som allerede står SENERE i denne planen).
  add(result, "neonomics_webhook_events", await run(client, mode, "neonomics_webhook_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "bank_account_balances", await run(client, mode, "bank_account_balances", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "bank_transactions", await run(client, mode, "bank_transactions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "bank_accounts", await run(client, mode, "bank_accounts", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "bank_consents", await run(client, mode, "bank_consents", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "payment_intents", await run(client, mode, "payment_intents", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-116 (UA-6 HARDENING, 045_finance_vendor_registry.sql): vendor-
  // identitetsregisteret. `payment_intents.vendor_id` er en FK ->
  // `finance_vendors` - `payment_intents` slettes derfor allerede FØR
  // (linjen over) `finance_vendors` kan slettes. `finance_vendor_provider_
  // bindings` har SIN EGEN FK -> `finance_vendors` (vendor_id) - SAMME
  // "barn-FK FØR forelder"-regel, MÅ derfor slettes FØR `finance_vendors`
  // her under. Ingen FK fra business_open_loops eller andre tabeller inn
  // til vendor-registeret (ingen forhåndsslettet open-loop-blokk nødvendig).
  add(result, "finance_vendor_provider_bindings", await run(client, mode, "finance_vendor_provider_bindings", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "finance_vendors", await run(client, mode, "finance_vendors", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-119 (UA-7 Communications Hub - foerste slice, 046_conversation_graph.sql):
  // `conversation_identity_merges` har FK -> `conversation_identities` (BÅDE
  // source_identity_id OG target_identity_id) - MÅ derfor slettes FØR
  // `conversation_identities` under. `conversation_channel_links` har SIN
  // EGEN FK -> `conversation_identities` (identity_id) - SAMME "barn-FK
  // FØR forelder"-regel, MÅ derfor OGSÅ slettes FØR `conversation_identities`.
  // Ingen FK MELLOM merges og links selv (`affected_link_ids` er en JSONB-
  // array, ALDRI en ekte fremmednøkkel - bevisst, se 046_conversation_
  // graph.sql sitt filhode), rekkefølgen dem imellom er derfor vilkårlig.
  // `conversation_identities.linked_business_contact_id`/`linked_person_id`
  // peker til `business_contacts`/`people`: identitetene slettes FØR
  // `business_contacts` (CRM-blokken til slutt, WP-SECFIX33).
  // WP-G1 (UA-7 resterende deler, D-463, 118_comms_outbound_policy.sql): kommunikasjonstabellene. `comms_inbound_events.identity_id` er en (tenant-sammensatt) FK -> `conversation_identities` -
  // `comms_inbound_events` MÅ derfor slettes FØR `conversation_identities` (under). Mottakers avmelding (`comms_recipient_opt_outs`) slettes også her: en full tenant-/rom-sletting fjerner ALT, også undertrykkelseslisten
  // (en eier som sletter hele rommet har ikke lenger noen avsender som kan sende dit). Øvrige comms_*-tabeller har ingen FK mellom seg.
  // Møtetranskripsjon (119_comms_meetings.sql): forpliktelser og deltakere (deltakerne har FK -> `conversation_identities`, så de MÅ slettes FØR identitetene) slettes før møtene.
  add(result, "comms_meeting_commitments", await run(client, mode, "comms_meeting_commitments", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "comms_meeting_participants", await run(client, mode, "comms_meeting_participants", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "comms_meetings", await run(client, mode, "comms_meetings", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "comms_inbound_events", await run(client, mode, "comms_inbound_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-G1c K4 (143): lagrede kontaktkonflikt-forslag (kun Googles ressursnavn og eierens avgjørelse; ingen FK). Slettes kun her (databasetriggeren tillater DELETE kun i erasure-transaksjonen).
  add(result, "comms_contact_conflicts", await run(client, mode, "comms_contact_conflicts", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-G1c (141): første-mottak av opt-in-/opt-out-hendelser (ingen FK; kun leverandørens hendelsesnøkkel og en sekvens). Slettes i erasure-transaksjonen (databasetriggeren tillater det kun der, og for utløpt retensjon).
  add(result, "comms_inbound_receipts", await run(client, mode, "comms_inbound_receipts", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "comms_outbound_log", await run(client, mode, "comms_outbound_log", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "comms_recipient_opt_outs", await run(client, mode, "comms_recipient_opt_outs", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "comms_authorized_accounts", await run(client, mode, "comms_authorized_accounts", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "conversation_identity_merges", await run(client, mode, "conversation_identity_merges", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "conversation_channel_links", await run(client, mode, "conversation_channel_links", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "conversation_identities", await run(client, mode, "conversation_identities", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-91 (UA-4 NESTE SLICE, 032_consent_governance.sql): samtykke-
  // beslutnings-loggen har en FK -> business_contacts.contact_id og slettes
  // derfor FØR kontaktene (CRM-blokken til slutt, WP-SECFIX33).
  add(result, "consent_decisions", await run(client, mode, "consent_decisions", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-92 (UA-4 NESTE SLICE, 033_consent_enforcement.sql): `consent_
  // enforcement_events` har SAMME FK-egenskap mot business_contacts som
  // consent_decisions over. `consent_enforcement_policies` har
  // INGEN kontakt-FK i det hele tatt (ren tenant/space/formål-konfigurasjon,
  // ikke persondata) - registreres likevel her for konsistens: en HEL
  // memory-space-erasure fjerner ALT growth-/consent-relatert domene for
  // den space-en, og en gjenværende rollout-policy-rad for en nå-tom
  // space ville vært et meningsløst dinglende konfigurasjonsobjekt.
  add(result, "consent_enforcement_events", await run(client, mode, "consent_enforcement_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "consent_enforcement_policies", await run(client, mode, "consent_enforcement_policies", "tenant_id = $1 AND memory_space_id = $2", tv));
  // D-104 (UA-5 Production Operations Control Plane v1, 036_incidents.sql):
  // registrer hendelses-tabellene i erasure-planen (SAMME mønster/
  // begrunnelse som support_*/contract_* over). `incident_evidence` FØR
  // `incidents` (FK -> incidents). `incident_repair_tasks` er BEVISST IKKE
  // registrert her - den har `ON DELETE CASCADE` mot `incidents` (den bærer
  // INGEN eget innhold utover to id-er, se 036_incidents.sql) og har heller
  // INGEN `memory_space_id`-kolonne å filtrere denne spørringen på i det
  // hele tatt - sletting av `incidents` under fjerner lenkeraden automatisk.
  // `deployments`/`infra_recovery_actions` er REN infra-audit (tenant-scoped,
  // ingen memory_space_id, samme klasse som `tool_executions`/`audit_events`)
  // - BEVISST utenfor denne memory-space-erasure-planen, samme presedens.
  // D-105 (037_infra_ops_v2.sql): `incident_diagnoses` FØR BEGGE
  // `incident_evidence` OG `incidents` (FK -> incidents; `incident_diagnosis_
  // evidence` FK -> BÅDE incident_diagnoses OG incident_evidence - uten denne
  // rekkefølgen ville en gjenværende diagnose-bevis-lenke blokkert
  // `incident_evidence`-slettingen under med en fremmednøkkel-feil).
  // `incident_diagnosis_evidence` er BEVISST IKKE registrert selv - `ON
  // DELETE CASCADE` mot `incident_diagnoses` (samme "bærer intet eget
  // innhold"-begrunnelse som `incident_repair_tasks`).
  add(result, "incident_diagnoses", await run(client, mode, "incident_diagnoses", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "incident_evidence", await run(client, mode, "incident_evidence", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "incidents", await run(client, mode, "incidents", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-DX3a (251_diagnostic_index.sql): feilfingeravtrykkene er AVLEDET av hendelsene og slettes ETTER dem. Treff- og kantradene kaskaderer
  // fra `incidents` (linjen over), så rekkefølgen er bindende: et avtrykk med treff på en levende hendelse kan ikke slettes (vakt i databasen).
  add(result, "fault_fingerprints", await run(client, mode, "fault_fingerprints", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-3 Native Jarvis Operations Core (D-129, 048_operations.sql): registrer
  // driftsdomene-tabellene i erasure-planen (SAMME mønster/begrunnelse som
  // support_*/contract_*/product_* over). En driftsoppgave-tilknyttet
  // open-loop (samme FK-lærdom som HOST FIX #1/D-67 for `ticket_id`) slettes
  // FØRST, SNEVERT avgrenset til `operations_task_id IS NOT NULL` (rører
  // aldri andre loop_type-er).
  await openLoops("operations_task_id IS NOT NULL");
  // `operations_task_events` FØR `operations_tasks` (FK -> operations_tasks).
  // `operations_tasks` har FK -> BÅDE `operations_vendors` OG
  // `operations_runbooks` - MÅ derfor slettes FØR begge under (samme "barn-FK
  // FØR forelder"-regel som resten av denne planen). `operations_runbooks`
  // har SIN EGEN FK -> `operations_vendors` - MÅ derfor slettes FØR
  // `operations_vendors` (etter `operations_tasks`, som selv kan peke til
  // et runbook).
  add(result, "operations_task_events", await run(client, mode, "operations_task_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "operations_tasks", await run(client, mode, "operations_tasks", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "operations_runbooks", await run(client, mode, "operations_runbooks", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "operations_vendors", await run(client, mode, "operations_vendors", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-8 Personal Digital Twin (D-130, 049_context_engine.sql): Personal
  // Context Engine. `context_observations` har INGEN FK mot noen annen
  // tabell i denne planen (person_id er en enkel FK -> people, en GLOBAL,
  // tenant-uavhengig identitet - samme presedens som owner_person_id
  // andre steder i denne filen dokumenterer som utenfor denne feilklassen).
  add(result, "context_observations", await run(client, mode, "context_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-8 (D-130, 050_location.sql): provider-nøytral lokasjon/geofencing.
  // `location_zone_visits` har sammensatte FK-er -> BÅDE `location_zones`
  // OG `location_observations` - MÅ derfor slettes FØRST av denne blokken
  // (barn-FK FØR forelder). `location_retention_policies` er ren
  // eier-konfigurert retensjonspolicy uten FK til noen av de tre andre -
  // slettes sist for konsistens (samme "ingen dinglende konfigurasjonsrad"-
  // begrunnelse som consent_enforcement_policies over).
  add(result, "location_zone_visits", await run(client, mode, "location_zone_visits", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "location_observations", await run(client, mode, "location_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "location_zones", await run(client, mode, "location_zones", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "location_retention_policies", await run(client, mode, "location_retention_policies", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-8 (D-130, 051_health.sql): provider-nøytral helse-ingestion.
  // `health_metric_observations` er strukturelt låst til `memory_space_id
  // = 'health'` (database-CHECK) - denne spørringen er likevel den SAMME
  // generiske (tenant_id, memory_space_id)-formen som resten av planen;
  // den treffer naturlig kun rader når `space = 'health'` selv slettes.
  // Ingen FK mellom de to helse-tabellene.
  add(result, "health_metric_observations", await run(client, mode, "health_metric_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "health_retention_policies", await run(client, mode, "health_retention_policies", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-9 (D-153, 055_vision.sql): provider-nøytral vision-hendelses-kjerne.
  // MULTI-SPACE (location-stil, IKKE health-stil enkelt-låst space) - denne
  // spørringen er den SAMME generiske (tenant_id, memory_space_id)-formen
  // som resten av planen. `vision_event_observations` FKer mot
  // `vision_rooms` (composite, NULLABLE `room_id`) - slettes derfor FØRST
  // (barn-FK FØR forelder, samme "sammensatt FK er ikke en autorisasjons-
  // grense"-disiplin som `location_zone_visits`/`location_zones`).
  // `vision_retention_policies` er ren eier-konfigurert retensjonspolicy
  // uten FK til noen av de to andre - slettes sist for konsistens (samme
  // "ingen dinglende konfigurasjonsrad"-begrunnelse som
  // `health_retention_policies` over).
  // WP-G3 (D-465, 133-137): kameraregister, øyeblikksbilder, inventar og opptaksforespørsler. Rekkefølge: opptaksforespørsler (peker på kamera og bilde), så ALLE bildene, så hendelsene (AFTER DELETE-triggeren
  // `vision_observation_release_snapshot` er da en no-op fordi bildene allerede er borte; `vision_observation_release_vector` fjerner hendelsens vektor i `memory_vectors`), inventaret (peker på rom), kameraene og til slutt rommene.
  // BEFORE DELETE-triggeren på `vision_snapshots` skriver en gravstein per slettet bilde, så bildeobjektet også slettes (reaperen i modules/vision/src/snapshots.ts) - `vision_snapshot_tombstones` er BEVISST IKKE med her
  // (arbeidskø uten personopplysninger, se d395-baselinen).
  // WP-H3 fiksrunde 2 (delta-review A-F3 = B-M1): bildene MÅ slettes FØR hendelsene. Hendelsene har en sammensatt FK `snapshot_ref` ... ON DELETE SET NULL (snapshot_ref) (134): slettes bildet først, er det en ren oppdatering av
  // hendelsesradene, og antallet slettede bilder = antallet i tellemodus. Motsatt rekkefølge lot triggeren slette bildet når SISTE hendelse som pekte på det forsvant, så den eksplisitte bildesletingen fant færre bilder enn tellemodus
  // (kun bilder uten hendelse), og `firstCountMismatch` i `executeErasure` ga en falsk, permanent `plan_changed` for ethvert omfang med et hendelseskoblet bilde. Se wph3-vision-parity-db.test.ts (forhåndsvisning = kvittering = faktisk tap).
  add(result, "vision_capture_requests", await run(client, mode, "vision_capture_requests", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vision_snapshots", await run(client, mode, "vision_snapshots", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vision_event_observations", await run(client, mode, "vision_event_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vision_inventory_items", await run(client, mode, "vision_inventory_items", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vision_cameras", await run(client, mode, "vision_cameras", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vision_rooms", await run(client, mode, "vision_rooms", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "vision_retention_policies", await run(client, mode, "vision_retention_policies", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-G2 (D-464, UA-8, migrasjon 125): handlingsjournalen for kritiske hjem-/bilhandlinger. Eneste FK er sammensatt mot `person_tenants` (medlemskap) - ingen barnetabeller, rekkefølgen er likegyldig.
  add(result, "personal_action_journal", await run(client, mode, "personal_action_journal", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-G2 (D-464, UA-8, migrasjon 126/127): familie-/delt-rom-autoritet. Alt bor i `shared`-rommet (CHECK). Rekkefølge etter FK-ene: elementer FØR lister (sammensatt FK), delinger og delegasjoner FØR medlemmer (sammensatte FK-er mot family_members);
  // invitasjoner og hendelser har ingen FK seg imellom eller mot de andre.
  add(result, "family_list_items", await run(client, mode, "family_list_items", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "family_lists", await run(client, mode, "family_lists", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "family_events", await run(client, mode, "family_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "family_shares", await run(client, mode, "family_shares", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "family_delegations", await run(client, mode, "family_delegations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "family_invitations", await run(client, mode, "family_invitations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "family_members", await run(client, mode, "family_members", "tenant_id = $1 AND memory_space_id = $2", tv));
  // UA-11 Executive Mode "K2" (D-64, 059_governance.sql): governance-tabellene
  // er tenant+space-skopet. `goal_key_results` FØR `goals` (bærer EGET innhold -
  // tittel/fremdrift, IKKE en tom lenkerad som `incident_repair_tasks` -
  // registreres derfor EKSPLISITT selv om `ON DELETE CASCADE` uansett ville
  // fjernet den, SAMME presedens som `incident_evidence` FØR `incidents`
  // over). `decision_log` og situasjonene er slettet allerede før den første
  // sløyfeslettingen øverst.
  add(result, "goal_key_results", await run(client, mode, "goal_key_results", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "goals", await run(client, mode, "goals", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "risks", await run(client, mode, "risks", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "scenarios", await run(client, mode, "scenarios", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-D2 (UA-3 «churn/product usage», 090): produktbruk + churn-vurderinger. Churn-loopen er REN DERIVERT state av bruksdataene (detection_key bærer konto-pseudonymet,
  // reason bærer tall utledet av dem) og slettes sammen med dem - snevert avgrenset til loop_type = 'customer_churn_risk' (rører aldri andre loops).
  // Vurderinger og hendelser har FK -> kontoer (ON DELETE CASCADE) men registreres eksplisitt FØR kontoene; kontoene (pseudonym -> selskap-koblingen) slettes sist.
  await openLoops("loop_type = 'customer_churn_risk'");
  add(result, "business_churn_assessments", await run(client, mode, "business_churn_assessments", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "product_usage_events", await run(client, mode, "product_usage_events", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "product_usage_accounts", await run(client, mode, "product_usage_accounts", "tenant_id = $1 AND memory_space_id = $2", tv));
  // WP-SECFIX33: CRM-kjernen hører til rommet. Sletting av rommet (og tenant-omfanget, rom for rom) tar de rene CRM-sløyfene (alle sløyfer som står igjen etter de snevre slettingene over) og deretter selve radene, barn før
  // foreldre (fremmednøklene har ingen kaskade): oppfølginger -> aktiviteter -> lead-/mulighetsvurderinger -> muligheter -> leads -> kontakter -> selskaper. Alt som peker hit fra DETTE rommet (saker, avtaler, produktpunkter,
  // leverandører, brukskontoer, churn-vurderinger, samtykke, samtaleidentiteter) er slettet lenger oppe; pekere fra ANDRE rom fjerner `planCrossRoomLinks` først. Person-omfanget rører ikke CRM.
  if (includeCrm) {
    await openLoops("open_loop_id IS NOT NULL");
    add(result, "business_followups", await run(client, mode, "business_followups", "tenant_id = $1 AND memory_space_id = $2", tv));
    add(result, "business_activities", await run(client, mode, "business_activities", "tenant_id = $1 AND memory_space_id = $2", tv));
    add(result, "business_scores", await run(client, mode, "business_scores", "tenant_id = $1 AND memory_space_id = $2", tv));
    add(result, "business_opportunities", await run(client, mode, "business_opportunities", "tenant_id = $1 AND memory_space_id = $2", tv));
    add(result, "business_leads", await run(client, mode, "business_leads", "tenant_id = $1 AND memory_space_id = $2", tv));
    // WP-JX4b (migrasjon 226): sammenslåingsloggen (kun id-er) slettes KUN sammen med kontaktene, selskapene og samtykket i samme rom: samtykket løses over merge-gruppen fra den, så å slette den uten dem kunne
    // latt et trukket samtykke gjenoppstå. DELETE er kun tillatt i en slettetransaksjon (`jarvis.erasure_in_progress`); ingen FK peker fra den til radene.
    add(result, "business_merge_ledger", await run(client, mode, "business_merge_ledger", "tenant_id = $1 AND memory_space_id = $2", tv));
    add(result, "business_contacts", await run(client, mode, "business_contacts", "tenant_id = $1 AND memory_space_id = $2", tv));
    add(result, "business_companies", await run(client, mode, "business_companies", "tenant_id = $1 AND memory_space_id = $2", tv));
  }
  // WP-EX0b (migrasjon 190): ekspertregisteret. Alle åtte tabellene er tenant+space-skopet (private pakker i `personal`, øvrige i `business`) og har en RESTRICTIVE memory-space-policy; DELETE er kun tillatt i en slettetransaksjon
  // (`jarvis.erasure_in_progress`). BARN FØR FORELDRE: overgangene peker på tilbakekallingene og versjonene, bruks-/eval-/tilbakekallingsradene og projeksjonene på versjonene, versjonene på eksperten. Én eksperts kjede ligger helt i ett rom, så
  // en romsletting fjerner hele kjeder og aldri deler av en (andre eksperters kjeder verifiserer uendret).
  for (const table of ["expert_version_transitions", "expert_usage_events", "expert_recall_events", "expert_evals", "expert_claims", "expert_sources", "expert_versions", "experts"]) {
    add(result, table, await run(client, mode, table, "tenant_id = $1 AND memory_space_id = $2", tv));
  }
  // WP-EV11 (migrasjon 285): utfalls- og evidenslageret (eksperiment, beslutning, handling, observasjon). Fire ORG_OWNED-tabeller med sammensatte FK-er UTEN kaskade (beslutning -> eksperiment, handling/observasjon -> beslutning, observasjon -> forrige
  // observasjon i samme beslutningstre), så barna MÅ slettes FØR foreldrene: observasjoner, handlinger, beslutninger, eksperimenter. Alle fire har en RESTRICTIVE memory-space-RLS-policy og slettes derfor HER, INNENFOR rommets RLS-kontekst (etter
  // `setTenantOnlyContext` ville de stille gitt 0 rader, ikke en feil: samme RLS-blind-spørrings-feilklasse som `context_observations` under person-scope). Lageret er kun i rom som kan læres av (aldri `health`/`guest`), og det er en ren
  // evidensmodell uten fritekst: space- og tenant-scope tar ALT i rommet. `session_id`/`task_id` i radene er rene korrelasjons-id-er (ingen FK), så conversation-scope røres bevisst IKKE (se docs/runbooks/WPEV11_OUTCOME_LEDGER.md).
  await planCommitmentsOfSpace(client, mode, result, tenantId, space);
  await planOutcomeLedgerOfSpace(client, mode, result, tenantId, space);
  await planTelephonyOfSpace(client, mode, result, tenantId, space);
  await planEvalLabOfSpace(client, mode, result, tenantId, space);
  await planExperiencesOfSpace(client, mode, result, tenantId, space);
  // WP-JX6a (migrasjon 225): identitetsprofilens versjoner (eierskrevet tekst, alltid rommet `personal`). Append-only med DELETE kun i en slettetransaksjon.
  add(result, "identity_profile_versions", await run(client, mode, "identity_profile_versions", "tenant_id = $1 AND memory_space_id = $2", [tenantId, space]));
  await planKnowledgeGapsOfSpace(client, mode, result, tenantId, space);
  return result;
}

// WP-JX5a (migrasjon 223): telefonikjernen. Tre tenant+space-skopede tabeller med RESTRICTIVE memory-space-RLS; historikken og sesjonene har motpartens hash og maskerte hint (mens sesjonen er åpen også nummeret og manuset), numrene er eierens
// egne. DELETE er kun tillatt i en slettetransaksjon (`jarvis.erasure_in_progress`) eller, for utløpte sesjoner, i oppbevaringsryddingen. Barn før forelder (sammensatte FK-er uten kaskade): hendelser, sesjoner, numre.
/** Telefonidataene i ÉTT rom, alle aktører. Kalleren har satt rommets RLS-kontekst (nøyaktig dette rommet). */
async function planTelephonyOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  for (const table of ["telephony_call_session_events", "telephony_call_sessions", "telephony_numbers"]) {
    add(result, table, await run(client, mode, table, "tenant_id = $1 AND memory_space_id = $2", [tenantId, space]));
  }
}

// WP-EV4 (migrasjon 287): evalueringslaben (oppgaver, suiteversjoner, kjøringer, resultater, etiketter, sammenligninger, forbruk, budsjett). Oppgavetekst, referansesvar og modellsvar kan inneholde persondata; DELETE er kun tillatt i en
// slettetransaksjon. Alle åtte er tenant+space-skopet med RESTRICTIVE memory-space-RLS. Barn før foreldre: FK-ene kaskaderer, men tellingen må være lik slettingen. Samtale- og kunnskapsomfang rører laben bevisst ikke (radene er eierens
// egne, uttrykkelige handlinger; `session_id`/`task_id` er rene korrelasjons-id-er).
/** Evalueringslaben i ÉTT rom, alle aktører. Kalleren har satt rommets RLS-kontekst. */
async function planEvalLabOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  for (const table of ["eval_comparisons", "eval_labels", "eval_results", "eval_spend", "eval_runs", "eval_suite_versions", "eval_task_versions", "eval_budget_settings"]) {
    add(result, table, await run(client, mode, table, "tenant_id = $1 AND memory_space_id = $2", [tenantId, space]));
  }
}

// WP-JX7a (migrasjon 224): kunnskapshullene er AVLEDET av signalene (koder, digester, referanser og en mal-setning) med RESTRICTIVE memory-space-RLS: de slettes innenfor rommets kontekst. DELETE av et aktivt hull er kun tillatt i en
// slettetransaksjon (`jarvis.erasure_in_progress`).
async function planKnowledgeGapsOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  add(result, "knowledge_gap_requests", await run(client, mode, "knowledge_gap_requests", "tenant_id = $1 AND memory_space_id = $2", [tenantId, space]));
}

// WP-CI1a (migrasjon 255): erfaringsregisteret er AVLEDET av kildene (referanser og lukkede trekk). De tre innholdstabellene har RESTRICTIVE memory-space-RLS og slettes derfor innenfor rommets kontekst; korreksjonene og
// unnlatelsene før erfaringene (kaskaden ville ellers tatt unnlatelsene uten at de telles). Prosjektormerkene (`ci_capture_marks`) har ingen rom og slettes kun ved tenant-sletting.
async function planExperiencesOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  for (const table of ["ci_session_deltas", "ci_missed_opportunities", "ci_experiences"]) {
    add(result, table, await run(client, mode, table, "tenant_id = $1 AND memory_space_id = $2", [tenantId, space]));
  }
}

const EVAL_ROOMS = ["personal", "business", "project", "home", "shared"] as const;

/** WP-EV4: eierens tak gjelder på tvers av rom (nyeste rad). Slettes rommet med det nyeste, slettes taket også i de andre rommene: ellers ville et eldre, kanskje høyere, tak begynt å gjelde igjen (uten tak kjøres ingen betalt modell). Ett rom per RLS-kontekst. */
async function planEvalBudgetElsewhere(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  let newest: { room: string; settingId: number } | undefined;
  for (const room of EVAL_ROOMS) {
    await setSpaceContext(client, tenantId, [room]);
    const { rows } = await client.query<{ setting_id: string }>("SELECT setting_id FROM eval_budget_settings WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY setting_id DESC LIMIT 1", [tenantId, room]);
    const settingId = rows[0] === undefined ? undefined : Number(rows[0].setting_id);
    if (settingId !== undefined && (newest === undefined || settingId > newest.settingId)) newest = { room, settingId };
  }
  if (newest?.room !== space) return;
  for (const room of EVAL_ROOMS.filter((other) => other !== space)) {
    await setSpaceContext(client, tenantId, [room]);
    add(result, "eval_budget_settings", await run(client, mode, "eval_budget_settings", "tenant_id = $1 AND memory_space_id = $2", [tenantId, room]));
  }
}

/**
 * WP-EV4: personens del av laben innenfor den gjeldende RLS-gruppen (kalleren har satt `jarvis.memory_spaces`): egne rader, og det som ikke kan bli stående uten dem - suiteversjoner som inneholder personens oppgaver, kjøringene over
 * slike versjoner og alt under dem.
 */
async function planEvalLabOfPerson(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, personId: string): Promise<void> {
  const values = [tenantId, personId];
  const suites = `SELECT s.memory_space_id, s.suite_id, s.suite_version FROM eval_suite_versions s WHERE s.tenant_id = $1 AND (s.actor_person_id = $2 OR EXISTS (SELECT 1 FROM eval_task_versions t WHERE t.tenant_id = s.tenant_id
      AND t.memory_space_id = s.memory_space_id AND t.suite_id = s.suite_id AND t.actor_person_id = $2 AND s.members @> jsonb_build_array(jsonb_build_object('task_key', t.task_key, 'task_version', t.task_version))))`;
  const runs = `SELECT r.run_id FROM eval_runs r WHERE r.tenant_id = $1 AND (r.actor_person_id = $2 OR (r.memory_space_id, r.suite_id, r.suite_version) IN (${suites}))`;
  const ownTasks = "SELECT memory_space_id, suite_id, task_key, task_version FROM eval_task_versions WHERE tenant_id = $1 AND actor_person_id = $2";
  add(result, "eval_comparisons", await run(client, mode, "eval_comparisons", `tenant_id = $1 AND (actor_person_id = $2 OR current_run_id IN (${runs}) OR candidate_run_id IN (${runs}))`, values));
  add(result, "eval_labels", await run(client, mode, "eval_labels", `tenant_id = $1 AND (actor_person_id = $2 OR run_id IN (${runs}) OR (memory_space_id, suite_id, task_key, task_version) IN (${ownTasks}))`, values));
  add(result, "eval_results", await run(client, mode, "eval_results", `tenant_id = $1 AND (actor_person_id = $2 OR run_id IN (${runs}))`, values));
  add(result, "eval_runs", await run(client, mode, "eval_runs", `tenant_id = $1 AND run_id IN (${runs})`, values));
  add(result, "eval_suite_versions", await run(client, mode, "eval_suite_versions", `tenant_id = $1 AND (memory_space_id, suite_id, suite_version) IN (${suites})`, values));
  add(result, "eval_task_versions", await run(client, mode, "eval_task_versions", "tenant_id = $1 AND actor_person_id = $2", values));
  add(result, "eval_spend", await run(client, mode, "eval_spend", "tenant_id = $1 AND actor_person_id = $2", values));
  add(result, "eval_budget_settings", await run(client, mode, "eval_budget_settings", "tenant_id = $1 AND actor_person_id = $2", values));
}

/**
 * Samme digest som `keyDigest` i `@jarvis/learning` (`k_` + 32 heksadesimale tegn av sha256), skrevet ut her så sletteplanen ikke avhenger av en læringspakke (som for de andre modulenes tabeller). Driver de to
 * fra hverandre, finner ikke sletteplanen signalet som var beviset, og `wpci1a-experience-erasure.test.ts` blir rød. `column` er en konstant kolonnereferanse, aldri inndata.
 */
const signalKeyDigest = (column: string): string => `('k_' || substr(encode(sha256(convert_to(${column}, 'UTF8')), 'hex'), 1, 32))`;

/** Personens egne erfaringer (`$1` = tenant, `$2` = person): de personen selv står på, og de som hører til personens jobber. */
const OWN_EXPERIENCES = "tenant_id = $1 AND (person_id = $2 OR task_id IN (SELECT task_id FROM tasks WHERE tenant_id = $1 AND owner_person_id = $2))";

/**
 * Referansene en korreksjon kan bruke på personens erfaringer (`experience:<id>` og `<slag>:<kildedigest>`, samme former som `correctionRefsOf` i `@jarvis/learning`). Hentes i ALLE romgruppene FØR noe slettes: korreksjonen
 * kan ligge i et annet rom enn erfaringen (et rom uten `memory_spaces`-rad er en egen RLS-gruppe), og inne i én gruppe ser RLS bare gruppens rom. Begge ref-slagene dannes for hver digest; et slag uten treff sletter ingenting.
 */
async function collectExperienceRefsOfPerson(client: pg.PoolClient, tenantId: string, personId: string, groups: readonly string[][]): Promise<string[]> {
  const refs = new Set<string>();
  for (const group of groups) {
    await setSpaceContext(client, tenantId, group);
    const { rows } = await client.query<{ experience_id: string; source_digest: string }>(`SELECT experience_id, source_digest FROM ci_experiences WHERE ${OWN_EXPERIENCES}`, [tenantId, personId]);
    for (const row of rows) for (const ref of [`experience:${row.experience_id}`, `tool_execution:${row.source_digest}`, `task:${row.source_digest}`]) refs.add(ref);
  }
  return [...refs];
}

/**
 * Personens erfaringer, korreksjoner og unnlatelser i den gjeldende RLS-gruppen: egne (`person_id`), de som hører til personens jobber, og korreksjoner som peker på en av personens erfaringer (`experienceRefs`, hentet på
 * tvers av rommene). En unnlatelse der et av personens SIGNALER er det senere beviset tas med (digest av `signal_id`), derfor FØR signalloggen slettes. Unnlatelser og korreksjoner telles og slettes før erfaringene
 * (kaskaden ville ellers tatt unnlatelsene uten at de telles).
 */
async function planExperiencesOfPerson(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, personId: string, experienceRefs: readonly string[]): Promise<void> {
  const values = [tenantId, personId];
  const later = `later_signal_digest IN (SELECT ${signalKeyDigest("s.signal_id")} FROM situation_signal_log s WHERE s.tenant_id = $1 AND s.person_id = $2)`;
  const missed = `tenant_id = $1 AND (person_id = $2 OR ${later} OR experience_id IN (SELECT experience_id FROM ci_experiences WHERE ${OWN_EXPERIENCES}))`;
  add(result, "ci_missed_opportunities", await run(client, mode, "ci_missed_opportunities", missed, values));
  const deltas = "tenant_id = $1 AND (person_id = $2 OR task_id IN (SELECT task_id FROM tasks WHERE tenant_id = $1 AND owner_person_id = $2) OR prior_ref = ANY($3::text[]) OR target_ref = ANY($3::text[]))";
  add(result, "ci_session_deltas", await run(client, mode, "ci_session_deltas", deltas, [...values, experienceRefs]));
  add(result, "ci_experiences", await run(client, mode, "ci_experiences", OWN_EXPERIENCES, values));
}

// WP-JX3a (migrasjon 220): forpliktelsesmotoren. Tittelen er persondata; hendelser, kildelenker og idempotensnøkler har ingen fritekst. Alle fire er tenant+space-skopet med RESTRICTIVE memory-space-RLS, og DELETE er kun tillatt i en
// slettetransaksjon (`jarvis.erasure_in_progress`). Barn før forelder (sammensatte FK-er uten kaskade): lenker, nøkler, hendelser, forpliktelser. Kildene lenkene peker på eies av andre moduler og slettes av deres egne regler.
/** Forpliktelsene i ÉTT rom, alle eiere. Kalleren har satt rommets RLS-kontekst. */
async function planCommitmentsOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  for (const table of ["commitment_source_links", "commitment_command_keys", "commitment_events", "commitment_items"]) {
    add(result, table, await run(client, mode, table, "tenant_id = $1 AND memory_space_id = $2", [tenantId, space]));
  }
}

/**
 * Grafens entiteter i ETT rom, for tenant-omfanget (kalleren har satt rommets RLS-kontekst). Slettes etter lenkene og relasjonene: en entitet skapes i rommet den først nevnes i og lenkes fra minner i andre rom (fremmednøkkelen har ingen
 * kaskade), så tenant-omfanget tar entitetene til slutt, etter at ALLE rommene er gått gjennom. Sletting av ett rom velger entitetene selv (`entitiesToEraseWithSpace`).
 */
async function planEntitiesOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  add(result, "entities", await run(client, mode, "entities", "tenant_id = $1 AND space = $2", [tenantId, space]));
}

/** WP-EV11: utfallslagerets fire tabeller i ÉTT rom, alle aktører. Kalleren har satt rommets RLS-kontekst (nøyaktig dette rommet). Barn før foreldre (FK-ene har ingen kaskade). */
async function planOutcomeLedgerOfSpace(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, space: string): Promise<void> {
  const tv = [tenantId, space];
  add(result, "outcome_ledger_observations", await run(client, mode, "outcome_ledger_observations", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "outcome_ledger_actions", await run(client, mode, "outcome_ledger_actions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "outcome_ledger_decisions", await run(client, mode, "outcome_ledger_decisions", "tenant_id = $1 AND memory_space_id = $2", tv));
  add(result, "outcome_ledger_experiments", await run(client, mode, "outcome_ledger_experiments", "tenant_id = $1 AND memory_space_id = $2", tv));
}

/**
 * Entitetene en sletting av ETT rom skal ta: rommets egne og de rommets lenker og relasjoner peker på, minus dem et ANNET rom fortsatt lenker til eller har en relasjon til. En entitet skapes i rommet den først nevnes i og lenkes fra minner i
 * andre rom (fremmednøklene har ingen rom-kolonne): en delt entitet beholdes derfor (å slette den ville endret det andre rommet eller veltet hele slettingen), og en entitet bare dette rommet brukte tas også når den ligger i et annet rom
 * (ellers ville navnet overlevd slettingen). Kalles FØR rommets lenker slettes. Hvert rom leses i sin egen RLS-kontekst, og svaret avhenger av andre rom kun gjennom hva de selv lenker til, så forhåndsvisning og utførelse får samme liste.
 */
async function entitiesToEraseWithSpace(client: pg.PoolClient, tenantId: string, space: string): Promise<string[]> {
  await setSpaceContext(client, tenantId, [space]);
  const candidates = await client.query<{ entity_id: string }>(
    `SELECT entity_id FROM entities WHERE tenant_id = $1 AND space = $2
     UNION SELECT entity_id FROM memory_item_entities WHERE tenant_id = $1 AND space = $2
     UNION SELECT from_entity FROM relations WHERE tenant_id = $1 AND space = $2
     UNION SELECT to_entity FROM relations WHERE tenant_id = $1 AND space = $2`,
    [tenantId, space]
  );
  let unused = candidates.rows.map((r) => r.entity_id);
  for (const other of everyRoom(await tenantSpaces(client, tenantId))) {
    if (other === space) continue;
    await setSpaceContext(client, tenantId, [other]);
    const used = await client.query<{ entity_id: string }>(
      `SELECT entity_id FROM memory_item_entities WHERE tenant_id = $1 AND entity_id = ANY($2::text[]) AND space = $3
       UNION SELECT from_entity FROM relations WHERE tenant_id = $1 AND from_entity = ANY($2::text[]) AND space = $3
       UNION SELECT to_entity FROM relations WHERE tenant_id = $1 AND to_entity = ANY($2::text[]) AND space = $3`,
      [tenantId, unused, other]
    );
    const taken = new Set(used.rows.map((r) => r.entity_id));
    unused = unused.filter((id) => !taken.has(id));
  }
  return unused;
}

/** Sletter (eller teller) entitetene `ids`, hver i rommet den ligger i (ett rom per RLS-kontekst). */
async function planEntitiesById(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, ids: readonly string[]): Promise<void> {
  for (const room of everyRoom(await tenantSpaces(client, tenantId))) {
    await setSpaceContext(client, tenantId, [room]);
    add(result, "entities", await run(client, mode, "entities", "tenant_id = $1 AND entity_id = ANY($2::text[]) AND space = $3", [tenantId, ids, room]));
  }
}

/**
 * Koblinger fra en rad i ett område til en rad i et annet (fremmednøklene har ingen rom-kolonne). Skrivestiene avviser dem nå; de som finnes fra før ville ellers veltet slettingen av området det pekes til.
 * `statement` tømmer pekeren i raden; `null` = kolonnen kan ikke tømmes (en hendelse i kampanjens tidslinje og en anbefaling om den slettes med kampanjen; samtykke og churn-vurderinger slettes med kontakten/selskapet).
 * `column` heter det samme i `parent`, der den er nøkkelen, når `key` ikke er oppgitt.
 */
const CROSS_ROOM_LINKS: ReadonlyArray<{ table: string; column: string; parent: string; key?: string; statement: string | null }> = [
  { table: "provider_cards", column: "campaign_id", parent: "marketing_campaigns", statement: "UPDATE provider_cards SET campaign_id = NULL" },
  { table: "provider_cards", column: "commitment_id", parent: "finance_recurring_commitments", statement: "UPDATE provider_cards SET commitment_id = NULL" },
  { table: "finance_recurring_commitments", column: "payment_intent_id", parent: "payment_intents", statement: "UPDATE finance_recurring_commitments SET payment_intent_id = NULL" },
  { table: "finance_procurement_items", column: "payment_intent_id", parent: "payment_intents", statement: "UPDATE finance_procurement_items SET payment_intent_id = NULL" },
  { table: "marketing_experiments", column: "campaign_id", parent: "marketing_campaigns", statement: "UPDATE marketing_experiments SET campaign_id = NULL" },
  { table: "marketing_experiment_variants", column: "campaign_id", parent: "marketing_campaigns", statement: "UPDATE marketing_experiment_variants SET campaign_id = NULL" },
  { table: "marketing_campaign_action_recommendations", column: "open_loop_id", parent: "business_open_loops", statement: "UPDATE marketing_campaign_action_recommendations SET open_loop_id = NULL" },
  // WP-SECFIX33: koblinger til CRM-kjernen. En rad som beholdes beskriver sitt eget område og mister bare pekeren.
  { table: "business_contacts", column: "company_id", parent: "business_companies", statement: "UPDATE business_contacts SET company_id = NULL" },
  { table: "business_leads", column: "company_id", parent: "business_companies", statement: "UPDATE business_leads SET company_id = NULL" },
  { table: "business_leads", column: "contact_id", parent: "business_contacts", statement: "UPDATE business_leads SET contact_id = NULL" },
  { table: "business_opportunities", column: "company_id", parent: "business_companies", statement: "UPDATE business_opportunities SET company_id = NULL" },
  { table: "business_opportunities", column: "contact_id", parent: "business_contacts", statement: "UPDATE business_opportunities SET contact_id = NULL" },
  { table: "business_opportunities", column: "lead_id", parent: "business_leads", statement: "UPDATE business_opportunities SET lead_id = NULL" },
  { table: "business_activities", column: "company_id", parent: "business_companies", statement: "UPDATE business_activities SET company_id = NULL" },
  { table: "business_activities", column: "contact_id", parent: "business_contacts", statement: "UPDATE business_activities SET contact_id = NULL" },
  { table: "business_activities", column: "lead_id", parent: "business_leads", statement: "UPDATE business_activities SET lead_id = NULL" },
  { table: "business_activities", column: "opportunity_id", parent: "business_opportunities", statement: "UPDATE business_activities SET opportunity_id = NULL" },
  { table: "business_followups", column: "company_id", parent: "business_companies", statement: "UPDATE business_followups SET company_id = NULL" },
  { table: "business_followups", column: "contact_id", parent: "business_contacts", statement: "UPDATE business_followups SET contact_id = NULL" },
  { table: "business_followups", column: "lead_id", parent: "business_leads", statement: "UPDATE business_followups SET lead_id = NULL" },
  { table: "business_followups", column: "opportunity_id", parent: "business_opportunities", statement: "UPDATE business_followups SET opportunity_id = NULL" },
  { table: "business_followups", column: "activity_id", parent: "business_activities", statement: "UPDATE business_followups SET activity_id = NULL" },
  { table: "business_open_loops", column: "company_id", parent: "business_companies", statement: "UPDATE business_open_loops SET company_id = NULL" },
  { table: "business_open_loops", column: "contact_id", parent: "business_contacts", statement: "UPDATE business_open_loops SET contact_id = NULL" },
  { table: "business_open_loops", column: "opportunity_id", parent: "business_opportunities", statement: "UPDATE business_open_loops SET opportunity_id = NULL" },
  { table: "business_open_loops", column: "lead_id", parent: "business_leads", statement: "UPDATE business_open_loops SET lead_id = NULL" },
  { table: "business_open_loops", column: "followup_id", parent: "business_followups", statement: "UPDATE business_open_loops SET followup_id = NULL" },
  { table: "business_open_loops", column: "activity_id", parent: "business_activities", statement: "UPDATE business_open_loops SET activity_id = NULL" },
  { table: "support_tickets", column: "company_id", parent: "business_companies", statement: "UPDATE support_tickets SET company_id = NULL" },
  { table: "support_tickets", column: "contact_id", parent: "business_contacts", statement: "UPDATE support_tickets SET contact_id = NULL" },
  { table: "contracts", column: "company_id", parent: "business_companies", statement: "UPDATE contracts SET company_id = NULL" },
  { table: "contracts", column: "contact_id", parent: "business_contacts", statement: "UPDATE contracts SET contact_id = NULL" },
  { table: "product_items", column: "company_id", parent: "business_companies", statement: "UPDATE product_items SET company_id = NULL" },
  { table: "product_items", column: "contact_id", parent: "business_contacts", statement: "UPDATE product_items SET contact_id = NULL" },
  { table: "operations_vendors", column: "company_id", parent: "business_companies", statement: "UPDATE operations_vendors SET company_id = NULL" },
  { table: "operations_vendors", column: "contact_id", parent: "business_contacts", statement: "UPDATE operations_vendors SET contact_id = NULL" },
  { table: "conversation_identities", column: "linked_business_contact_id", parent: "business_contacts", key: "contact_id", statement: "UPDATE conversation_identities SET linked_business_contact_id = NULL" },
  // En brukskonto uten selskap er ulenket: `linked_at` og `linked_by` går samme vei (CHECK i databasen, og slik `unlinkAccount` gjør det).
  { table: "product_usage_accounts", column: "company_id", parent: "business_companies", statement: "UPDATE product_usage_accounts SET company_id = NULL, linked_by = NULL, linked_at = NULL" },
  // Slettingene står SIST: en rad som både mister en peker og slettes, telles likt i forhåndsvisning og utførelse.
  { table: "marketing_campaign_events", column: "campaign_id", parent: "marketing_campaigns", statement: null },
  { table: "marketing_campaign_action_recommendations", column: "campaign_id", parent: "marketing_campaigns", statement: null },
  { table: "business_churn_assessments", column: "company_id", parent: "business_companies", statement: null },
  { table: "consent_decisions", column: "contact_id", parent: "business_contacts", statement: null },
  { table: "consent_enforcement_events", column: "contact_id", parent: "business_contacts", statement: null }
];

/** CRM-tabellene noen kobling peker til (`restore-reapply.ts`: en eldre sletting tok dem ikke). */
const CRM_PARENTS: ReadonlySet<string> = new Set(["business_companies", "business_contacts", "business_leads", "business_opportunities", "business_activities", "business_followups"]);

/**
 * Fjerner (eller teller) koblingene INN i områdene `removed` fra andre områder, før målene slettes. En rad i et område som beholdes telles her. En rad i et område som selv slettes mister bare pekeren (den telles i sin tabell når området gås
 * gjennom, derfor ingenting i tellemodus); en hendelse som slettes her telles her, siden den er borte når området gås gjennom. Ett område per RLS-kontekst.
 */
async function planCrossRoomLinks(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, removed: readonly string[], includeCrm: boolean): Promise<void> {
  const visit = everyRoom(await tenantSpaces(client, tenantId)).filter((room) => mode === "delete" || !removed.includes(room));
  if (visit.length === 0) return;
  // Uten CRM-kjernen slettes ingen rad i den: koblingene til den røres ikke, og av sløyfene er bare de de smale uttrykkene tar et mål.
  const links = includeCrm ? CROSS_ROOM_LINKS : CROSS_ROOM_LINKS.filter((link) => !CRM_PARENTS.has(link.parent));
  const targets: Array<{ room: string; parent: string; ids: string[] }> = [];
  for (const room of removed) {
    await setSpaceContext(client, tenantId, [room]);
    for (const [parent, key] of new Map(links.map((link) => [link.parent, link.key ?? link.column]))) {
      const taken = !includeCrm && parent === "business_open_loops" ? ` AND (${NARROW_OPEN_LOOP_DELETIONS.join(" OR ")})` : "";
      const found = await client.query<{ id: string }>(`SELECT ${key} AS id FROM ${parent} WHERE tenant_id = $1 AND memory_space_id = $2${taken}`, [tenantId, room]);
      targets.push({ room, parent, ids: found.rows.map((r) => r.id) });
    }
  }
  for (const room of visit) {
    await setSpaceContext(client, tenantId, [room]);
    for (const link of links) {
      const ids = targets.filter((t) => t.parent === link.parent && t.room !== room).flatMap((t) => t.ids);
      if (ids.length === 0) continue;
      const where = `tenant_id = $1 AND memory_space_id = $2 AND ${link.column} = ANY($3::text[])`;
      if (link.statement === null) {
        add(result, link.table, await run(client, mode, link.table, where, [tenantId, room, ids]));
        continue;
      }
      const changed = await rewrite(client, mode, link.statement, where, [tenantId, room, ids]);
      if (!removed.includes(room)) add(result, "cross_room_links_removed", changed);
    }
  }
}

export async function planMemorySpace(client: pg.PoolClient, mode: Mode, tenantId: string, space: string, includeCrm = true): Promise<ScopePlanResult> {
  const entityIds = await entitiesToEraseWithSpace(client, tenantId, space);
  const links = empty();
  await planCrossRoomLinks(client, mode, links, tenantId, [space], includeCrm);
  await planEvalBudgetElsewhere(client, mode, links, tenantId, space);
  await setSpaceContext(client, tenantId, [space]);
  const result = await planMemorySpaceInContext(client, mode, tenantId, space, includeCrm);
  for (const [table, n] of Object.entries(links.recordCounts)) add(result, table, n);
  await planEntitiesById(client, mode, result, tenantId, entityIds);
  return result;
}

export async function planConversation(client: pg.PoolClient, mode: Mode, tenantId: string, sessionId: string): Promise<ScopePlanResult> {
  const tv = [tenantId, sessionId];
  // WP-JX7a (224): kunnskapshull avledet av samtalen (samme `session_id`) fjernes. Tabellen har en RESTRICTIVE rompolicy, så det gjøres per romgruppe (uten rom i konteksten ville slettingen stille truffet 0 rader).
  const result = await forEachSpaceGroup(client, tenantId, async () => {
    const gaps = empty();
    add(gaps, "knowledge_gap_requests", await run(client, mode, "knowledge_gap_requests", "tenant_id = $1 AND session_id = $2", tv));
    return gaps;
  });
  await setTenantOnlyContext(client, tenantId);
  add(result, "messages", await run(client, mode, "messages", "tenant_id = $1 AND session_id = $2", tv));
  add(result, "confirmations_content", await clearConfirmations(client, mode, "tenant_id = $1 AND session_id = $2", tv));
  add(result, "sessions", await run(client, mode, "sessions", "tenant_id = $1 AND session_id = $2", tv));
  return result;
}

/**
 * Kjører `fn` én gang per RLS-romgruppe (se `erasureRoomGroups`: de kjente
 * rommene uten health samlet, health for seg, og hvert rom uten
 * `memory_spaces`-rad for seg) - trengs når scopet IKKE selv oppgir hvilket
 * rom målet ligger i (knowledge_document/knowledge_source/person). RLS gjør
 * uskyldige forsøk i feil gruppe til et harmløst no-op (0 rader), aldri feil
 * resultat.
 */
async function forEachSpaceGroup(
  client: pg.PoolClient,
  tenantId: string,
  fn: (spacesInContext: readonly string[]) => Promise<ScopePlanResult>
): Promise<ScopePlanResult> {
  const combined = empty();
  for (const group of erasureRoomGroups(await tenantSpaces(client, tenantId))) {
    await setSpaceContext(client, tenantId, group);
    const partial = await fn(group);
    for (const [table, n] of Object.entries(partial.recordCounts)) add(combined, table, n);
    combined.knowledgeIdentities.push(...partial.knowledgeIdentities);
  }
  return combined;
}

export async function planKnowledgeDocument(client: pg.PoolClient, mode: Mode, tenantId: string, documentId: string): Promise<ScopePlanResult> {
  return forEachSpaceGroup(client, tenantId, async () => {
    const result = empty();
    const tv = [tenantId, documentId];
    if (mode === "delete") {
      result.knowledgeIdentities.push(...(await gatherKnowledgeIdentities(client, "tenant_id = $1 AND knowledge_document_id = $2", tv)));
    }
    await planDocumentDerivedRows(client, mode, result, "tenant_id = $1 AND knowledge_document_id = $2", tv);
    add(result, "knowledge_embeddings", await run(client, mode, "knowledge_embeddings", "tenant_id = $1 AND knowledge_document_id = $2", tv));
    add(result, "knowledge_documents", await run(client, mode, "knowledge_documents", "tenant_id = $1 AND knowledge_document_id = $2", tv));
    return result;
  });
}

export async function planKnowledgeSource(
  client: pg.PoolClient,
  mode: Mode,
  tenantId: string,
  sourceType: string,
  sourceInstanceId: string
): Promise<ScopePlanResult> {
  return forEachSpaceGroup(client, tenantId, async () => {
    const result = empty();
    const tv = [tenantId, sourceType, sourceInstanceId];
    const docsWhere = "tenant_id = $1 AND source_type = $2 AND source_instance_id = $3";
    if (mode === "delete") {
      result.knowledgeIdentities.push(...(await gatherKnowledgeIdentities(client, docsWhere, tv)));
    }
    await planDocumentDerivedRows(client, mode, result, docsWhere, tv);
    add(
      result,
      "knowledge_embeddings",
      await run(
        client,
        mode,
        "knowledge_embeddings",
        `tenant_id = $1 AND knowledge_document_id IN (SELECT knowledge_document_id FROM knowledge_documents WHERE ${docsWhere})`,
        tv
      )
    );
    add(result, "knowledge_documents", await run(client, mode, "knowledge_documents", docsWhere, tv));
    // WP-UA2a (310): kildeinstansens synk-tilstand (markør, målepunkt, sjekkpunkt) følger kilden. Uten dette ville en slettet og gjenopprettet kilde fortsette fra en markør som peker forbi innhold som ikke lenger finnes.
    add(result, "knowledge_sync_state", await run(client, mode, "knowledge_sync_state", docsWhere, tv));
    // WP-JX7a (224): hullene om DENNE kilden (samme gjenstands-digest som detektoren regner: `knowledge_source\n<type>\n<instans>`; testet mot hverandre). Instansen lagres aldri i klartekst i hullet.
    add(
      result,
      "knowledge_gap_requests",
      await run(
        client,
        mode,
        "knowledge_gap_requests",
        "tenant_id = $1 AND source_kind IN ('knowledge_source_invalidated', 'knowledge_source_stale') AND subject_digest = encode(sha256(convert_to('knowledge_source' || chr(10) || $2::text || chr(10) || $3::text, 'UTF8')), 'hex')",
        tv
      )
    );
    return result;
  });
}

/**
 * WP-EV11 (migrasjon 285): beslutningene i utfallslageret som en persons sletting fjerner, innenfor den gjeldende RLS-gruppen (kalleren har satt `jarvis.memory_spaces`).
 * Lageret er et TRE per beslutning (beslutning -> handlinger og observasjoner; en observasjon kan erstatte en tidligere i SAMME tre), og barn peker på forelderen med FK uten kaskade. Å slette «bare personens egne rader» ville derfor enten
 * brutt en FK eller kuttet en erstatningskjede. Treet slettes derfor som en enhet: en beslutning er med når personen er aktør på selve beslutningen, på en handling eller observasjon i treet, eller på eksperimentet beslutningen hører til
 * (eksperimentet slettes med personen, og en beslutning kan ikke bli stående med en peker til det). Andre personers rader i samme tre følger treet ut: bevisst konservativt (samme prinsipp som familielistene under: sletting skal ikke etterlate
 * pekere til en slettet person), og et tre uten sin beslutning eller sitt eksperiment er uten bevisverdi.
 * Mengden hentes ÉN gang og brukes både i tellemodus og i slettemodus (predikatet avhenger av radene som slettes, så et ferskt oppslag per tabell ville gitt ulike tall): forhåndsvisningen er da identisk med det som faktisk slettes.
 */
async function outcomeLedgerDecisionIdsOfPerson(client: pg.PoolClient, tenantId: string, personId: string): Promise<string[]> {
  const r = await client.query(
    `SELECT d.id FROM outcome_ledger_decisions d
      WHERE d.tenant_id = $1
        AND (d.actor_person_id = $2
             OR EXISTS (SELECT 1 FROM outcome_ledger_actions a
                         WHERE a.tenant_id = d.tenant_id AND a.memory_space_id = d.memory_space_id AND a.decision_id = d.id AND a.actor_person_id = $2)
             OR EXISTS (SELECT 1 FROM outcome_ledger_observations o
                         WHERE o.tenant_id = d.tenant_id AND o.memory_space_id = d.memory_space_id AND o.decision_id = d.id AND o.actor_person_id = $2)
             OR EXISTS (SELECT 1 FROM outcome_ledger_experiments e
                         WHERE e.tenant_id = d.tenant_id AND e.memory_space_id = d.memory_space_id AND e.id = d.experiment_id AND e.actor_person_id = $2))
      ORDER BY d.id`,
    [tenantId, personId]
  );
  return (r.rows as Array<{ id: string }>).map((row) => row.id);
}

/** WP-EV11: personens beslutningstrær (se `outcomeLedgerDecisionIdsOfPerson`) og egne eksperimenter innenfor den gjeldende RLS-gruppen (kalleren har satt `jarvis.memory_spaces`). Eksperimentene sist: beslutningene som peker på dem er allerede i mengden. */
async function planOutcomeLedgerOfPerson(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, personId: string): Promise<void> {
  const ledgerTreeValues = [tenantId, await outcomeLedgerDecisionIdsOfPerson(client, tenantId, personId)];
  add(result, "outcome_ledger_observations", await run(client, mode, "outcome_ledger_observations", "tenant_id = $1 AND decision_id = ANY($2::text[])", ledgerTreeValues));
  add(result, "outcome_ledger_actions", await run(client, mode, "outcome_ledger_actions", "tenant_id = $1 AND decision_id = ANY($2::text[])", ledgerTreeValues));
  add(result, "outcome_ledger_decisions", await run(client, mode, "outcome_ledger_decisions", "tenant_id = $1 AND id = ANY($2::text[])", ledgerTreeValues));
  add(result, "outcome_ledger_experiments", await run(client, mode, "outcome_ledger_experiments", "tenant_id = $1 AND actor_person_id = $2", [tenantId, personId]));
}

/** Markøren en jobbrad får i stedet for målet når personen den tilhører er slettet (raden beholdes for FK og sporbarhet, innholdet er borte). */
const REDACTED_TASK_GOAL = "[slettet]";

/**
 * Personens avledede minnedata i ÉN romgruppe. MÅ kjøres FØR minneradene slettes: vektorer og profiler avgjøres også av om raden de peker på finnes (rester etter tidligere slettinger),
 * så et ferskt oppslag etter at personens rader er borte ville talt annerledes enn forhåndsvisningen.
 */
async function planPersonDerivedInContext(client: pg.PoolClient, mode: Mode, result: ScopePlanResult, tenantId: string, derived: PersonDerived): Promise<void> {
  const missing = (kindTable: string, idColumn: string): string => `NOT EXISTS (SELECT 1 FROM ${kindTable} t WHERE t.tenant_id = memory_vectors.tenant_id AND t.${idColumn} = memory_vectors.ref_id)`;
  const vectors = `tenant_id = $1 AND ((ref_kind = 'item' AND (ref_id = ANY($2::text[]) OR ${missing("memory_items", "memory_item_id")}))
        OR (ref_kind = 'episode' AND (ref_id = ANY($3::text[]) OR ${missing("memory_episodes", "episode_id")}))
        OR (ref_kind = 'summary' AND (ref_id = ANY($4::text[]) OR ${missing("summaries", "summary_id")}))
        OR (ref_kind = 'vision_event' AND (ref_id = ANY($5::text[]) OR ${missing("vision_event_observations", "observation_id")})))`;
  const profiles = `tenant_id = $1 AND (source_item_ids && $2::text[] OR cardinality(source_item_ids) = 0
        OR EXISTS (SELECT 1 FROM unnest(source_item_ids) AS u(item) WHERE NOT EXISTS (SELECT 1 FROM memory_items m WHERE m.tenant_id = memory_profiles.tenant_id AND m.memory_item_id = u.item)))`;
  add(result, "memory_items_reactivated", await rewrite(client, mode, "UPDATE memory_items SET status = 'active', valid_to = NULL, updated_at = now()", "tenant_id = $1 AND memory_item_id = ANY($2::text[]) AND status = 'invalidated'", [tenantId, derived.reactivateItemIds]));
  add(result, "memory_vectors", await run(client, mode, "memory_vectors", vectors, [tenantId, derived.itemIds, derived.episodeIds, derived.summaryIds, derived.observationIds]));
  add(result, "memory_profiles", await run(client, mode, "memory_profiles", profiles, [tenantId, derived.itemIds]));
  add(result, "memory_episodes", await run(client, mode, "memory_episodes", "tenant_id = $1 AND episode_id = ANY($2::text[])", [tenantId, derived.episodeIds]));
  add(result, "summaries", await run(client, mode, "summaries", "tenant_id = $1 AND summary_id = ANY($2::text[])", [tenantId, derived.summaryIds]));
  add(result, "decisions", await run(client, mode, "decisions", "tenant_id = $1 AND source_id = ANY($2::text[])", [tenantId, derived.sourceIds]));
  add(result, "commitments", await run(client, mode, "commitments", "tenant_id = $1 AND source_id = ANY($2::text[])", [tenantId, derived.sourceIds]));
  add(result, "relations", await run(client, mode, "relations", "tenant_id = $1 AND (from_entity = ANY($2::text[]) OR to_entity = ANY($2::text[]) OR source_id = ANY($3::text[]))", [tenantId, derived.entityIds, derived.sourceIds]));
}

/** Jobbene til personen: raden beholdes (FK og sporbarhet) uten innhold, og kan ikke fortsette. Telles som `tasks_content`, ikke `tasks`: raden slettes ikke. */
async function redactTasksOfPerson(client: pg.PoolClient, mode: Mode, tenantId: string, personId: string): Promise<number> {
  return rewrite(
    client, mode,
    `UPDATE tasks SET goal = $3, contract = jsonb_strip_nulls(jsonb_build_object('erased', true, 'agent_profile', contract->'agent_profile')),
        result = NULL, checkpoint = NULL, last_error = NULL,
        status = CASE WHEN status IN ('completed', 'cancelled') THEN status ELSE 'cancelled' END,
        cancel_requested = cancel_requested OR status IN ('created', 'running', 'paused'),
        worker_id = NULL, lease_expires_at = NULL, finished_at = COALESCE(finished_at, now()), delivered_at = COALESCE(delivered_at, now())`,
    "tenant_id = $1 AND owner_person_id = $2 AND NOT (goal = $3 AND COALESCE(contract->>'erased', '') = 'true' AND result IS NULL AND checkpoint IS NULL AND last_error IS NULL)",
    [tenantId, personId, REDACTED_TASK_GOAL]
  );
}

export async function planPerson(client: pg.PoolClient, mode: Mode, tenantId: string, personId: string): Promise<ScopePlanResult> {
  const groups = erasureRoomGroups(await tenantSpaces(client, tenantId));
  const derived = await collectPersonDerived(client, tenantId, personId, groups);
  const experienceRefs = await collectExperienceRefsOfPerson(client, tenantId, personId, groups);
  // WP-JX3a: personens egne forpliktelser (eieren = personen) UTENFOR virksomhetsrommene, innenfor den gjeldende RLS-konteksten; virksomhetens (business/project) er delte data og beholdes. Barn først (hendelser, lenker og nøkler har ingen person-kolonne som eier).
  const planOwnCommitments = async (result: ScopePlanResult): Promise<void> => {
    const values = [tenantId, personId];
    const own = "SELECT commitment_id FROM commitment_items WHERE tenant_id = $1 AND memory_space_id NOT IN ('business', 'project') AND owner_person_id = $2";
    for (const table of ["commitment_source_links", "commitment_command_keys", "commitment_events"]) {
      add(result, table, await run(client, mode, table, `tenant_id = $1 AND commitment_id IN (${own})`, values));
    }
    add(result, "commitment_items", await run(client, mode, "commitment_items", "tenant_id = $1 AND memory_space_id NOT IN ('business', 'project') AND owner_person_id = $2", values));
  };
  const memory = await forEachSpaceGroup(client, tenantId, async () => {
    const result = empty();
    await planPersonDerivedInContext(client, mode, result, tenantId, derived);
    const ownedSubquery = "SELECT memory_item_id FROM memory_items WHERE tenant_id = $1 AND owner_person_id = $2";
    const ownedValues = [tenantId, personId];
    // WP-H3 fiksrunde 1 (D10d, review A-I2): en lenke (`memory_links`) med ETT av personens minner i en av endene slettes av FK-kaskaden (ON DELETE CASCADE på begge endene) når minnet slettes - men sto verken i planen eller i kvitteringen.
    // Registreres nå eksplisitt FØRST (samme sluttresultat; én lenke telles ÉN gang selv om begge endene er personens). Lenker som ligger i et område utenfor den gjeldende RLS-gruppen ser ikke denne spørringen (de slettes fortsatt av kaskaden).
    add(
      result,
      "memory_links",
      await run(client, mode, "memory_links", `tenant_id = $1 AND (from_item_id IN (${ownedSubquery}) OR to_item_id IN (${ownedSubquery}))`, ownedValues)
    );
    for (const table of ["memory_versions", "memory_item_entities", "embeddings"]) {
      add(result, table, await run(client, mode, table, `memory_item_id IN (${ownedSubquery})`, ownedValues));
    }
    add(result, "memory_items", await run(client, mode, "memory_items", "tenant_id = $1 AND owner_person_id = $2", ownedValues));
    // WP-D1 (088): påstander personen selv har registrert (påstandsteksten kan inneholde personopplysninger). Evidensen FØR påstanden. Kunnskapsdokumenter har fortsatt ingen person-kolonne
    // (kjent gap, jf. docs/DATA_ERASURE.md) - men det de gir opphav til i grafen følger dokumentene (se `planDocumentDerivedRows`).
    add(
      result,
      "claim_evidence",
      await run(client, mode, "claim_evidence", "tenant_id = $1 AND claim_id IN (SELECT claim_id FROM claim_verifications WHERE tenant_id = $1 AND created_by_person_id = $2)", ownedValues)
    );
    add(result, "claim_verifications", await run(client, mode, "claim_verifications", "tenant_id = $1 AND created_by_person_id = $2", ownedValues));
    // UA-8 Personal Digital Twin (D-130, 049_context_engine.sql):
    // `context_observations` HAR en RESTRICTIVE `jarvis.memory_spaces`-RLS-
    // policy (samme mønster som `consent_decisions`) - i MOTSETNING til
    // `messages`/`sessions` under, som ikke har noen `memory_space_id` i det
    // hele tatt og derfor er trygge under `setTenantOnlyContext` alene. Et
    // forsøk på å slette denne tabellen etter `setTenantOnlyContext` (uten
    // `jarvis.memory_spaces` satt) ville stille funnet null rader - RLS
    // ville filtrert bort ALT, IKKE kastet en feil - nøyaktig samme
    // RLS-blind-spørrings-feilklasse som Q-27/D-54 fanget tidligere i dette
    // prosjektet. Slettes derfor HER, INNENFOR `forEachSpaceGroup`, der
    // riktig `jarvis.memory_spaces`-kontekst allerede er satt.
    add(result, "context_observations", await run(client, mode, "context_observations", "tenant_id = $1 AND person_id = $2", ownedValues));
    // MERGE BLOCKER-fiks (ekte arkitekt-review av PR #79, D-130): person-scope
    // erasure lot TIDLIGERE `location_zone_visits`/`location_observations`/
    // `location_zones`/`health_metric_observations` stå UBERØRT - en
    // person-scope Q-20-erasure fjernet dermed IKKE personens faktiske
    // Personal Digital Twin-data (posisjonshistorikk, helsedata), et reelt
    // personvern-/compliance-hull. SAMME RLS-blind-spørrings-feilklasse som
    // `context_observations`-kommentaren over allerede dokumenterer (Q-27/
    // D-54): alle fire tabellene har en RESTRICTIVE `jarvis.memory_spaces`-
    // RLS-policy (se `050_location.sql`/`051_health.sql`) - `setTenantOnlyContext`
    // under (linje ~491) setter ALDRI den session-variabelen, saa et forsøk
    // paa aa slette disse etter den ville stille funnet null rader (RLS ville
    // filtrert bort ALT, IKKE kastet en feil) - IKKE en ekte sletting, bare en
    // usynlig no-op. Slettes derfor HER, INNENFOR `forEachSpaceGroup`, der
    // riktig `jarvis.memory_spaces`-kontekst allerede er satt (SAMME sted som
    // `context_observations`).
    //
    // Rekkefølge (barn-FK FØR forelder, samme "sammensatt FK er ikke en
    // autorisasjonsgrense uten (tenant_id, memory_space_id, ...)"-lærdom som
    // `050_location.sql` sin migrasjons-kommentar dokumenterer):
    //  1. `location_zone_visits` FØRST - har sammensatte FK-er -> BÅDE
    //     `location_zones` OG `location_observations` (begge inkluderer
    //     `person_id` implisitt via visit-raden selv, siden visits alltid
    //     tilhører SAMME person som sonen/observasjonen de peker til i denne
    //     sliceen).
    //  2. `location_observations` - etter visits (visits FK-refererer den).
    //  3. `location_zones` - etter visits (visits FK-refererer den); rekkefølge
    //     relativt til (2) er vilkårlig, INGEN FK mellom `location_observations`
    //     og `location_zones` selv.
    //  4. `health_metric_observations` - ingen dependents, INGEN FK-ordrings-
    //     krav mot noen av de tre location-tabellene (helt separat domene).
    //
    // BEVISST IKKE med her: `location_retention_policies`/
    // `health_retention_policies` - dette er tenant/space-nivå POLICY-
    // KONFIGURASJON (eierens retensjonsvindu-valg), IKKE person-eid data -
    // sletting av ÉN person sitt Digital Twin-innhold skal ALDRI fjerne den
    // konfigurasjonen som fortsatt gjelder resten av tenanten/space-en (samme
    // "ingen dinglende konfigurasjonsrad, men ALDRI heller feilaktig fjernet
    // policy for gjenværende data"-prinsipp som `consent_enforcement_policies`
    // andre steder i denne filen).
    add(result, "location_zone_visits", await run(client, mode, "location_zone_visits", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "location_observations", await run(client, mode, "location_observations", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "location_zones", await run(client, mode, "location_zones", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(
      result,
      "health_metric_observations",
      await run(client, mode, "health_metric_observations", "tenant_id = $1 AND person_id = $2", ownedValues)
    );
    // UA-9 (D-153, 055_vision.sql): SAMME RLS-blind-spørrings-feilklasse som
    // `location_*`/`health_metric_observations` over - `vision_rooms`/
    // `vision_event_observations` har en RESTRICTIVE `jarvis.memory_spaces`-
    // RLS-policy, slettes derfor HER, INNENFOR `forEachSpaceGroup`. `vision_
    // event_observations` FØRST (barn-FK -> `vision_rooms`, samme "barn FØR
    // forelder"-rekkefølge som `location_zone_visits` -> `location_zones`).
    // `vision_retention_policies` BEVISST IKKE med her (tenant/space-nivå
    // POLICY-KONFIGURASJON, ikke person-eid data - samme begrunnelse som
    // `location_retention_policies`/`health_retention_policies` over).
    // WP-G3 (D-465): samme rekkefølge som space-scope over (opptaksforespørsler, bilder, hendelser [vektor-trigger], inventar, kameraer, rom). Fiksrunde 2 (delta-review A-F3 = B-M1): bildene FØR hendelsene, ellers sletter
    // `vision_observation_release_snapshot` de hendelseskoblede bildene og delete-tellingen blir lavere enn tellemodus (falsk `plan_changed`); med bildene først er `snapshot_ref` ... ON DELETE SET NULL en ren oppdatering og triggeren en no-op.
    add(result, "vision_capture_requests", await run(client, mode, "vision_capture_requests", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "vision_snapshots", await run(client, mode, "vision_snapshots", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "vision_event_observations", await run(client, mode, "vision_event_observations", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "vision_inventory_items", await run(client, mode, "vision_inventory_items", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "vision_cameras", await run(client, mode, "vision_cameras", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "vision_rooms", await run(client, mode, "vision_rooms", "tenant_id = $1 AND person_id = $2", ownedValues));
    // WP-G2 (D-464, UA-8): handlingsjournalen er person-eid via `actor_person_id` (RESTRICTIVE memory-space-RLS, derfor HER innenfor `forEachSpaceGroup`).
    add(result, "personal_action_journal", await run(client, mode, "personal_action_journal", "tenant_id = $1 AND actor_person_id = $2", ownedValues));
    // WP-G2 (D-464, UA-8, 126/127): alt om personen i familiesirkelen. Delinger og delegasjoner der personen er subjekt/seer/prinsipal/agent slettes FØR medlemskapet (FK). Av felles innhold slettes det personen la til eller opprettet, og det som gjelder
    // personen («på vegne av»). ANDRE medlemmers elementer, i en liste personen opprettet eller avkrysset av personen, slettes IKKE: listen anonymiseres (navn og personpeker fjernes) når den fortsatt bærer andres elementer, og en avkryssing eller
    // avlysning av andres innhold mister personpekeren. Invitasjoner knyttet til personen slettes. Gjenværende `added_by_person_id`/`invited_by_person_id` hos ANDRE medlemmer peker kun på sirkelens eier og fjernes først når sirkel-tenanten slettes.
    add(result, "family_shares", await run(client, mode, "family_shares", "tenant_id = $1 AND (subject_person_id = $2 OR viewer_person_id = $2)", ownedValues));
    add(result, "family_delegations", await run(client, mode, "family_delegations", "tenant_id = $1 AND (principal_person_id = $2 OR agent_person_id = $2)", ownedValues));
    add(result, "family_list_items", await run(client, mode, "family_list_items", "tenant_id = $1 AND (added_by_person_id = $2 OR on_behalf_of_person_id = $2)", ownedValues));
    add(
      result,
      "family_list_items_unlinked",
      await rewrite(client, mode, "UPDATE family_list_items SET done_by_person_id = NULL", "tenant_id = $1 AND done_by_person_id = $2 AND added_by_person_id <> $2 AND on_behalf_of_person_id IS DISTINCT FROM $2", ownedValues)
    );
    const ownList = "tenant_id = $1 AND (created_by_person_id = $2 OR on_behalf_of_person_id = $2)";
    const othersItems = "EXISTS (SELECT 1 FROM family_list_items i WHERE i.tenant_id = family_lists.tenant_id AND i.list_id = family_lists.list_id AND i.added_by_person_id <> $2 AND i.on_behalf_of_person_id IS DISTINCT FROM $2)";
    add(result, "family_lists", await run(client, mode, "family_lists", `${ownList} AND NOT ${othersItems}`, ownedValues));
    add(
      result,
      "family_lists_anonymized",
      await rewrite(
        client, mode,
        "UPDATE family_lists SET name = 'Slettet liste', created_by_person_id = CASE WHEN created_by_person_id = $2 THEN 'erased-person' ELSE created_by_person_id END, on_behalf_of_person_id = CASE WHEN on_behalf_of_person_id = $2 THEN NULL ELSE on_behalf_of_person_id END",
        `${ownList} AND ${othersItems}`, ownedValues
      )
    );
    add(result, "family_events", await run(client, mode, "family_events", "tenant_id = $1 AND (created_by_person_id = $2 OR on_behalf_of_person_id = $2)", ownedValues));
    add(
      result,
      "family_events_unlinked",
      await rewrite(client, mode, "UPDATE family_events SET cancelled_by_person_id = 'erased-person'", "tenant_id = $1 AND cancelled_by_person_id = $2 AND created_by_person_id <> $2 AND on_behalf_of_person_id IS DISTINCT FROM $2", ownedValues)
    );
    add(result, "family_invitations", await run(client, mode, "family_invitations", "tenant_id = $1 AND (invitee_person_id = $2 OR invited_by_person_id = $2 OR decided_by_person_id = $2)", ownedValues));
    add(result, "family_members", await run(client, mode, "family_members", "tenant_id = $1 AND person_id = $2", ownedValues));
    // WP-G4 (D-466, migrasjon 139; delta-review B, INFO-9): signalloggen, modellvurderingene, tilbakemeldingene og abonnementene er person-merket (`person_id`/`actor_person_id`/`created_by_person_id`: avledet av eller eid av personen) og slettes
    // HER (RESTRICTIVE memory-space-RLS, derfor innenfor `forEachSpaceGroup`). De har ingen FK seg imellom (barn av `situations` kaskaderer kun fra situasjonen), så rekkefølgen er fri. BEVISST IKKE med: `situation_rule_tuning` (eierens
    // regelkonfigurasjon for rommet; `updated_by_person_id` er kun «sist endret av» - sletting ville fjernet terskler som fortsatt gjelder resten av rommet, samme prinsipp som `*_retention_policies` over) og `situations` selv (ingen person-kolonne:
    // rommets avledede kø, som ryddes av G4-retensjonen og forsvinner med memory_space-/tenant-scope; samme mønster som situasjoner avledet av kamera-/helsehendelser over).
    // WP-CI1a: erfaringsregisteret FØR signalloggen (se `planExperiencesOfPerson`).
    await planExperiencesOfPerson(client, mode, result, tenantId, personId, experienceRefs);
    add(result, "situation_signal_log", await run(client, mode, "situation_signal_log", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "situation_assessments", await run(client, mode, "situation_assessments", "tenant_id = $1 AND person_id = $2", ownedValues));
    add(result, "situation_feedback", await run(client, mode, "situation_feedback", "tenant_id = $1 AND actor_person_id = $2", ownedValues));
    add(result, "situation_subscriptions", await run(client, mode, "situation_subscriptions", "tenant_id = $1 AND created_by_person_id = $2", ownedValues));
    // WP-EX0b (migrasjon 190): personens PRIVATE ekspertpakker (`owner_person_id`, kun satt for scope `private`) ligger i `personal`-rommet bak en RESTRICTIVE memory-space-policy: slettes derfor HER, innenfor `forEachSpaceGroup` (utenfor riktig
    // romkontekst ville spørringen stille funnet 0 rader). Barn før foreldre, hver tabell bundet til personens eksperter; hele kjeder fjernes, aldri deler av en. Selskapets pakker (som personen bare har registrert) slettes ikke her: de er selskapets
    // kunnskap og forsvinner med rom-/tenant-sletting (kjent gap, se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md: `actor_ref` på dem er en pseudonym referanse som ikke omskrives).
    // Egne mål, beslutninger, risikoer og scenarier UTENFOR virksomhetsrommene (business/project): «egne» = satt som eier, eller registrert av personen uten annen eier. Virksomhetens rom er delte data og beholdes. Nøkkelresultatene først (FK).
    const ownOutsideBusiness = "tenant_id = $1 AND memory_space_id NOT IN ('business', 'project') AND (owner_person_id = $2 OR (owner_person_id IS NULL AND created_by = $2))";
    add(result, "goal_key_results", await run(client, mode, "goal_key_results", `tenant_id = $1 AND goal_id IN (SELECT goal_id FROM goals WHERE ${ownOutsideBusiness})`, ownedValues));
    add(result, "goals", await run(client, mode, "goals", ownOutsideBusiness, ownedValues));
    add(result, "decision_log", await run(client, mode, "decision_log", ownOutsideBusiness, ownedValues));
    add(result, "risks", await run(client, mode, "risks", ownOutsideBusiness, ownedValues));
    add(result, "scenarios", await run(client, mode, "scenarios", ownOutsideBusiness, ownedValues));
    const ownedExperts = "SELECT expert_id FROM experts WHERE tenant_id = $1 AND owner_person_id = $2";
    for (const table of ["expert_version_transitions", "expert_usage_events", "expert_recall_events", "expert_evals", "expert_claims", "expert_sources", "expert_versions"]) {
      add(result, table, await run(client, mode, table, `tenant_id = $1 AND expert_id IN (${ownedExperts})`, ownedValues));
    }
    add(result, "experts", await run(client, mode, "experts", "tenant_id = $1 AND owner_person_id = $2", ownedValues));
    await planOwnCommitments(result);
    // WP-EV11 (migrasjon 285): utfallslageret er person-merket via `actor_person_id` (RESTRICTIVE memory-space-RLS, derfor HER innenfor `forEachSpaceGroup`). Beslutningstrær slettes som en enhet (se `outcomeLedgerDecisionIdsOfPerson`): observasjoner,
    // handlinger og beslutninger i mengden (hvilken som helst aktør i treet), og deretter personens egne eksperimenter. Eksperimentene sist: alle beslutninger som peker på dem er allerede i mengden (FK uten kaskade). `health`-gruppen har aldri
    // rader her (CHECK forbyr helse og gjest), og gir 0 uten feil.
    await planOutcomeLedgerOfPerson(client, mode, result, tenantId, personId);
    await planEvalLabOfPerson(client, mode, result, tenantId, personId);
    // WP-JX6a: identitetsprofilversjonene personen selv har skrevet (rommet `personal`, RESTRICTIVE memory-space-RLS).
    add(result, "identity_profile_versions", await run(client, mode, "identity_profile_versions", "tenant_id = $1 AND person_id = $2", ownedValues));
    // WP-JX7a (224): kunnskapshullene er person-merket (den signalet tilskrives) bak en RESTRICTIVE romregel: derfor HER, innenfor romgruppene.
    add(result, "knowledge_gap_requests", await run(client, mode, "knowledge_gap_requests", "tenant_id = $1 AND person_id = $2", ownedValues));
    return result;
  });
  // Grafens entiteter til slutt: koblingene og relasjonene er slettet i ALLE romgruppene over (en lenke kan ligge i et annet rom enn entiteten, og fremmednøkkelen har ingen kaskade).
  const graph = await forEachSpaceGroup(client, tenantId, async () => {
    const result = empty();
    add(result, "entities", await run(client, mode, "entities", "tenant_id = $1 AND entity_id = ANY($2::text[])", [tenantId, derived.entityIds]));
    return result;
  });
  for (const [table, n] of Object.entries(graph.recordCounts)) add(memory, table, n);
  await setTenantOnlyContext(client, tenantId);
  const cv = [tenantId, personId];
  add(memory, "artifacts", await run(client, mode, "artifacts", "tenant_id = $1 AND task_id IN (SELECT task_id FROM tasks WHERE tenant_id = $1 AND owner_person_id = $2)", cv));
  add(memory, "tasks_content", await redactTasksOfPerson(client, mode, tenantId, personId));
  add(memory, "self_modification_requests_content", await clearSelfModificationSummaries(client, mode, "coding_tenant_id = $1 AND requested_by_person_id = $2", cv));
  add(memory, "confirmations_content", await clearConfirmations(client, mode, "tenant_id = $1 AND person_id = $2", cv));
  add(
    memory,
    "messages",
    await run(client, mode, "messages", "tenant_id = $1 AND session_id IN (SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2)", cv)
  );
  add(memory, "sessions", await run(client, mode, "sessions", "tenant_id = $1 AND person_id = $2", cv));
  return memory;
}

export async function planTenant(client: pg.PoolClient, mode: Mode, tenantId: string, includeCrm = true): Promise<ScopePlanResult> {
  const combined = empty();
  // ALLE rommene, ett per RLS-kontekst, også de uten `memory_spaces`-rad: ingen romskopet tabell har fremmednøkkel dit, så et rom uten rad kan ha rader, og slettingen skal ikke melde «completed» med dem liggende igjen.
  const spaces = everyRoom(await tenantSpaces(client, tenantId));
  await planCrossRoomLinks(client, mode, combined, tenantId, spaces, includeCrm);
  for (const space of spaces) {
    await setSpaceContext(client, tenantId, [space]);
    const partial = await planMemorySpaceInContext(client, mode, tenantId, space, includeCrm);
    for (const [table, n] of Object.entries(partial.recordCounts)) add(combined, table, n);
    combined.knowledgeIdentities.push(...partial.knowledgeIdentities);
  }
  // Entitetene til slutt, etter lenkene og relasjonene i alle rom (se `planEntitiesOfSpace`).
  for (const space of spaces) {
    await setSpaceContext(client, tenantId, [space]);
    await planEntitiesOfSpace(client, mode, combined, tenantId, space);
  }
  await setTenantOnlyContext(client, tenantId);
  add(combined, "messages", await run(client, mode, "messages", "tenant_id = $1", [tenantId]));
  add(combined, "sessions", await run(client, mode, "sessions", "tenant_id = $1", [tenantId]));
  add(combined, "artifacts", await run(client, mode, "artifacts", "tenant_id = $1", [tenantId]));
  add(combined, "self_modification_requests_content", await clearSelfModificationSummaries(client, mode, "coding_tenant_id = $1", [tenantId]));
  add(combined, "confirmations_content", await clearConfirmations(client, mode, "tenant_id = $1", [tenantId]));
  // UA-6 Finance & Spend Integrity Gateway (D-107): `finance_kill_switch`
  // er IKKE space-skopet (ETT rad per tenant, samme prinsipp som
  // `messages`/`sessions`/`artifacts` over) - registreres derfor her, ikke
  // i `planMemorySpaceInContext()`.
  add(combined, "finance_kill_switch", await run(client, mode, "finance_kill_switch", "tenant_id = $1", [tenantId]));
  // UA-6 Finance & Spend Integrity Gateway - ANDRE slice (Slice 2):
  // `finance_spend_sync_cursors` er OGSÅ IKKE space-skopet (ETT rad per
  // (tenant, kildefamilie), SAMME prinsipp som `finance_kill_switch` over)
  // - registreres derfor her.
  add(combined, "finance_spend_sync_cursors", await run(client, mode, "finance_spend_sync_cursors", "tenant_id = $1", [tenantId]));
  // WP-CI1a: prosjektormerkene (ingen person, ingen innhold) er tenant-skopet. Også «glemt»-merker: vakten i databasen slipper dem bare gjennom en slettetransaksjon.
  add(combined, "ci_capture_marks", await run(client, mode, "ci_capture_marks", "tenant_id = $1", [tenantId]));
  // WP-EV3: radarens rader er tenant-skopet (ikke rom-skopet); mulighetene slettes først, ellers tar FK-kaskaden dem med uten at de telles.
  add(combined, "evolution_radar_opportunities", await run(client, mode, "evolution_radar_opportunities", "tenant_id = $1", [tenantId]));
  add(combined, "evolution_radar_items", await run(client, mode, "evolution_radar_items", "tenant_id = $1", [tenantId]));
  return combined;
}

export async function planScope(client: pg.PoolClient, mode: Mode, scope: ErasureScope, includeCrm = true): Promise<ScopePlanResult> {
  switch (scope.type) {
    case "memory_space":
      return planMemorySpace(client, mode, scope.tenant_id, scope.memory_space_id, includeCrm);
    case "conversation":
      return planConversation(client, mode, scope.tenant_id, scope.session_id);
    case "knowledge_document":
      return planKnowledgeDocument(client, mode, scope.tenant_id, scope.knowledge_document_id);
    case "knowledge_source":
      return planKnowledgeSource(client, mode, scope.tenant_id, scope.source_type, scope.source_instance_id);
    case "person":
      return planPerson(client, mode, scope.tenant_id, scope.person_id);
    case "tenant":
      return planTenant(client, mode, scope.tenant_id, includeCrm);
  }
}
