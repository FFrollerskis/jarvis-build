import { createHash } from "node:crypto";
import type { ErasurePreview } from "./erasure-service.ts";
import type { ErasureScope } from "./scope.ts";

/**
 * WP-H3 (JARVIS-060): SLETTEPLANEN som eieren ser FØR en bekreftet sletting (`POST /owner/memory-data`, action `erasure_plan`). Bygges av `ErasureService.previewErasure` (kun tellinger per tabell, ingen skriving, aldri innhold) pluss en FAST
 * katalog over det som beholdes og hvorfor (kilden er `docs/DATA_ERASURE.md` §2/§8/§10 og baselinen i `d395-erasure-coverage.test.ts`). Katalogen er ikke utledet av data: den er en bevisst, lukket liste - en tabell som sletteplanen ikke
 * dekker er IKKE «slettet», og står her som beholdt med begrunnelse (aldri stille utelatt).
 * HÅNDHEVET (fiksrunde 1, review A-L2): dekningsvakten `d395-erasure-coverage.test.ts` (blokk C) feiler hvis en tabell i den begrunnede baselinen hverken står ved navn i en `tables`-liste under, er slettet av FK-kaskaden (CASCADED, bevist mot
 * databasen: da er den ikke «beholdt») eller hører til den ene, navngitte «ikke uttømmende»-gruppen `append_only_evidence`. Katalogteksten inngår ikke i `plan_digest`: en utvidelse av listen endrer ikke digesten.
 *
 * `plan_digest` er en SHA-256 over scope + tellinger per tabell + katalogversjon (kanonisk JSON). Eieren må sende den tilbake (`confirm_plan_digest`) for å utføre slettingen: har tellingene endret seg mellom plan og bekreftelse
 * (nytt minne, ny samtale), avvises bekreftelsen (`plan_changed`) og planen må sees på nytt. Digesten er ikke en hemmelighet og ingen engangsverdi: den beviser at eieren så DENNE planen.
 * HVA SOM ER BUNDET (fiksrunde 1, review A-M2/B-2): omfang + ANTALL rader per tabell + katalogversjon, og selve slettingen avbrytes (ROLLBACK, 409 `plan_changed`) hvis de eksakte slette-antallene per tabell avviker fra de bekreftede
 * (`expectedCounts` i `ErasureService.executeErasure`, kontrollert etter slettingen og før COMMIT). HVA SOM IKKE ER BUNDET (PARTIAL, bevisst): HVILKE rader. Digesten er ikke en hash av radidentitetene, så en bytting av rader med
 * samme antall i samme omfang mellom plan og sletting oppdages ikke.
 *
 * Ingen node:fs her, ingen database her: ren funksjon over `ErasurePreview` (testbar uten Postgres).
 */

export const ERASURE_PLAN_CONTRACT_VERSION = 1;
export const ERASURE_PLAN_KIND = "jarvis.erasure_plan";
/** Økes når katalogen under endres på en måte som gjør en tidligere sett plan ugyldig. Inngår i `plan_digest`. */
export const ERASURE_CATALOGUE_VERSION = 5;

/** Tabeller som er AVLEDET av andre rader (slettes sammen med kilden): vektorer, grafer, versjonshistorikk, sammendrag og profiler. Resten med tellinger > 0 er innhold/domenedata. */
export const ERASURE_DERIVED_TABLES: ReadonlySet<string> = new Set([
  "embeddings", "memory_vectors", "knowledge_embeddings", "memory_links", "memory_item_entities", "entities", "relations", "memory_versions", "summaries", "memory_profiles",
  "knowledge_links", "knowledge_entities", "claim_evidence", "claim_verifications",
  // WP-UA2a (310): synk-tilstanden er avledet av kildene (markør, målepunkt, sjekkpunkt) og bærer aldri innhold.
  "knowledge_sync_state",
  // WP-EX0b (migrasjon 190): claim- og kilde-projeksjonene er rene funksjoner av versjonens kanoniske tekst (`expert_versions.canonical_json`) og slettes sammen med den.
  "expert_claims", "expert_sources",
  // WP-JX3a (migrasjon 220): historikk, kildelenker og idempotensnøkler hører til en `commitment_items`-rad og slettes sammen med den.
  "commitment_events", "commitment_source_links", "commitment_command_keys",
  // WP-JX5a (migrasjon 223): samtalehistorikken hører til en `telephony_call_sessions`-rad og slettes sammen med den.
  "telephony_call_session_events",
  // WP-DX3a (migrasjon 251): diagnoseindeksen er en projeksjon av hendelsene (avtrykk, treff, kanter) og slettes sammen med dem.
  "fault_fingerprints", "incident_fingerprint_matches", "incident_edges",
  // WP-CI1a (migrasjon 255): erfaringsregisteret er en projeksjon av kildene (referanser og lukkede trekk) og slettes sammen med dem.
  "ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks",
  // WP-JX7a (migrasjon 224): kunnskapshullene er avledet av signalene (koder, digester og referanser) og slettes sammen med kildens rom, person, samtale eller instans.
  "knowledge_gap_requests"
]);

export type ErasureRetainedId =
  | "append_only_evidence" | "deletion_ledger" | "identity_scaffold" | "memory_source_pointers" | "tasks_and_tool_state" | "external_traces" | "backups" | "crm_core"
  | "identity_links_and_devices" | "secret_pointers_and_recovery" | "infra_and_deploy_journal" | "owner_policies_and_markers" | "short_lived_operational_state"
  | "experience_ledger_marks" | "confirmation_cards" | "confirmation_cards_unscoped" | "self_modification_history"
  | "person_scope_knowledge" | "person_scope_tasks" | "person_scope_unlinked" | "person_scope_business_governance" | "person_scope_shared_data" | "conversation_history" | "memory_space_shared_entities" | "tenant_row";

export interface ErasureRetainedEntry {
  id: ErasureRetainedId;
  /** Tabeller/lagre som beholdes (navn, aldri innhold). */
  tables: string[];
  reason_no: string;
  /** Hvor begrunnelsen er dokumentert. */
  doc: string;
  /** Hvilke scope-typer oppføringen gjelder for (utelatt = alle). */
  scopes?: ReadonlyArray<ErasureScope["type"]>;
}

/** Katalogen over det som BEHOLDES etter en bekreftet sletting, og hvorfor. Fast og lukket (se filhodet). */
export const ERASURE_RETAINED: readonly ErasureRetainedEntry[] = [
  {
    id: "append_only_evidence", tables: ["audit_events", "audit_event_chain", "audit_checkpoints", "audit_chain_genesis", "events", "approvals", "cost_events", "policy_decisions"],
    reason_no: "Revisjons- og bevisspor er append-only i bruk: runtime-rollen har ikke DELETE-rettighet på noen av dem (kontrollert i dekningsvakten), og audit_events og events har i tillegg en trigger som forbyr endring og sletting også for administrator; unntaket er policy_decisions, som en egen retensjonsfunksjon rydder etter 90 dager (standard). De slettes ikke av noe omfang; nyttelasten kan inneholde identifikatorer og innhold (for eksempel spørsmålene og svarene fra AI-råd og samarbeid i events, som ikke kan slettes). Listen er ikke uttømmende: dette er den navngitte «ikke uttømmende»-gruppen, og alle append-only bevistabeller i den begrunnede baselinen i dekningsvakten (APPEND_ONLY_EVIDENCE) beholdes. Vakten feiler hvis en baseline-tabell verken står i en liste her eller hører til denne gruppen. Pseudonymisering ved sletting er en åpen eierbeslutning.",
    doc: "docs/DATA_ERASURE.md §2 D; modules/erasure/test/d395-erasure-coverage.test.ts (APPEND_ONLY_EVIDENCE)"
  },
  {
    id: "confirmation_cards", tables: ["action_confirmations"], scopes: ["person", "tenant", "conversation"],
    reason_no: "Bekreftelseskortene beholdes som spor av hva som ble forespurt og besluttet, men innholdet (sammendrag, parametre og resultat) tømmes, og kort som fortsatt kunne godkjennes eller utføres utløper (telles som «confirmations_content»).",
    doc: "docs/DATA_ERASURE.md §3; modules/erasure/src/plan.ts"
  },
  {
    id: "confirmation_cards_unscoped", tables: ["action_confirmations"], scopes: ["memory_space", "knowledge_source", "knowledge_document"],
    reason_no: "Bekreftelseskortene har ingen kobling til minneområde eller kunnskapskilde og beholdes uendret, med innholdet. Person-, tenant- eller samtale-omfanget tømmer dem.",
    doc: "docs/DATA_ERASURE.md §3; modules/erasure/src/plan.ts"
  },
  {
    id: "self_modification_history", tables: ["self_modification_requests"],
    reason_no: "Selvendringsforespørslene (status, gren og PR-nummer) beholdes i alle omfang. Fritekstsammendraget fjernes ved person- og tenant-sletting (telles som «self_modification_requests_content») og beholdes ellers. Tekst som allerede er sendt til kodeverten (commit og pull request) ligger utenfor databasen og fjernes ikke.",
    doc: "docs/DATA_ERASURE.md §3; modules/erasure/src/plan.ts"
  },
  {
    id: "deletion_ledger", tables: ["erasure_requests", "erasure_fingerprints"],
    reason_no: "Slettekvitteringene og de irreversible fingeravtrykkene beholdes: de er beviset på at noe ble slettet og hindrer at slettet innhold kommer tilbake ved neste synk. De inneholder kun identifikatorer og tellere, aldri innhold.",
    doc: "docs/DATA_ERASURE.md §5, §6"
  },
  {
    id: "identity_scaffold", tables: ["tenants", "people", "person_tenants", "devices", "memory_spaces", "organizations", "projects", "sites", "rooms", "entity_security_tiers", "empires", "empire_entities"],
    reason_no: "Identitets- og strukturrader (hvem og hvor) beholdes: en sletting av innholdet fjerner ikke personen, tenanten eller enhetene.",
    doc: "docs/DATA_ERASURE.md §2 C"
  },
  {
    id: "memory_source_pointers", tables: ["memory_sources"],
    reason_no: "Kildepekerne (art, referanse, tillitsnivå) beholdes: de er ikke selve innholdet, men en kildereferanse kan inneholde tekst (for eksempel en dokumentreferanse). Kjent gap i sletteplanen.",
    doc: "docs/DATA_ERASURE.md §2 C; modules/erasure/test/d395-erasure-coverage.test.ts (OPERATIONAL)"
  },
  {
    id: "tasks_and_tool_state", tables: ["tasks", "tool_executions"],
    reason_no: "Jobb- og verktøytilstand (mål, resultat, før/etter-bilde) kan teoretisk inneholde brukerinnhold, men har ingen stabil, strukturert kobling til et minne eller en samtale og kan ikke slettes målrettet uten å skade urelatert historikk. Reelt gap, ikke skjult.",
    doc: "docs/DATA_ERASURE.md §2 C (residual-notatet), §10; modules/erasure/test/d395-erasure-coverage.test.ts (OPERATIONAL)",
    scopes: ["tenant", "memory_space", "conversation", "knowledge_source", "knowledge_document"]
  },
  {
    id: "external_traces", tables: ["Langfuse-spor", "var/traces.jsonl"],
    reason_no: "Modellspor (ledetekst og svar) går til en ekstern sink eller en lokal fil utenfor databasen. Det finnes ingen slettevei mot dem; de er ikke berørt av denne slettingen.",
    doc: "docs/DATA_ERASURE.md §2 (Observability), §10"
  },
  {
    id: "backups", tables: ["databasens sikkerhetskopier"],
    reason_no: "En sikkerhetskopi tatt FØR slettingen inneholder fortsatt innholdet. Ved gjenoppretting utføres fullførte slettinger på nytt fra den nyeste slettejournalen (en gjenoppretting fra en databasedump krever et eget steg); uten en nyere journal enn sikkerhetskopien kan slettinger gjort etter den komme tilbake.",
    doc: "docs/DATA_ERASURE.md §8"
  },
  {
    id: "crm_core", tables: ["business_companies", "business_contacts", "business_leads", "business_opportunities", "business_activities", "business_followups", "business_scores", "business_merge_ledger"],
    reason_no: "CRM (selskaper, kontakter, leads, muligheter, aktiviteter, oppfølginger og vurderinger av leads) hører til et minneområde og slettes ikke av dette omfanget. Det slettes når du sletter området det ligger i, eller hele tenanten.",
    doc: "docs/DATA_ERASURE.md §3", scopes: ["person", "conversation", "knowledge_source", "knowledge_document"]
  },
  // Fiksrunde 1 (review A-L2, D9): de fem gruppene under er tabellene i den begrunnede baselinen som katalogen tidligere ikke nevnte. HVER tabell har sin egen korte begrunnelse i teksten (navnet står der; dekningsvakten krever det),
  // og alle er kontrollert mot migrasjonene og databasen: ingen står i sletteplanen, og ingen fjernes av en FK-kaskade fra en planlagt tabell (blokk C i dekningsvakten). `incident_repair_tasks` står IKKE her: den slettes av kaskaden fra `incidents`.
  {
    id: "identity_links_and_devices", tables: ["identity_provider_links", "device_enrollment_tickets", "device_posture_evidence", "business_units"],
    reason_no: "Identitets- og enhetsstruktur beholdes (hvem og hvilken enhet, ikke innhold): identity_provider_links er koblingen fra en ekstern innlogging (utsteder og subjekt) til personen, og en tilbakekalt kobling står igjen som sperre mot å koble samme subjekt om til en annen person; device_enrollment_tickets er engangsbilletter for enhetsregistrering (kun en hash av hemmeligheten, bundet til person og tenant, med utløpstid); device_posture_evidence er det serveren vet om en enhet (korte, validerte versjons- og måteverdier, aldri fritekst) og følger enheten; business_units er organisasjonens forretningsenheter (navn og status; ingen kode skriver til tabellen ennå). Person- og enhets-id-er kan stå i klartekst. Ingen sletteomfang rører dem.",
    doc: "docs/DATA_ERASURE.md §2 C; modules/erasure/test/d395-erasure-coverage.test.ts (IDENTITY_SCAFFOLD)"
  },
  {
    id: "secret_pointers_and_recovery", tables: ["secret_refs", "recovery_contacts", "succession_tenants", "succession_custodians", "service_connections", "provider_verifications"],
    reason_no: "Pekere og eierstyrt konfigurasjon for hemmeligheter og gjenoppretting beholdes, aldri verdier: secret_refs er tenantens register over pekere til hvelvet (lokator, miljø, klasse og status; aldri en verdi), og en trigger avviser sletting også for administrator (avvikling er statusen retired); recovery_contacts er kun pekere til hemmelighetslageret (aldri et nummer, en adresse eller et token) og en trigger avviser sletting også for administrator; succession_tenants er eierens av/på-bryter for suksesjon og succession_custodians er hvem som kan overta, begge eierstyrt konfigurasjon som runtime-rollen kun kan lese; service_connections er tenantens register over tilkoblinger (miljø, connector, modus, status og en peker til et secret_ref; aldri en verdi) og provider_verifications er tenantens godkjenningslivssyklus for en provider (status, ugjennomsiktig evidensreferanse, frister), begge uten DELETE-rettighet for runtime-rollen (en trigger avviser sletting også for administrator; avvikling er statusen retired), og historikken i service_connection_events og provider_verification_events er append-only evidens. Person-id-er og aktørreferanser står i klartekst. Ingen sletteomfang rører dem.",
    doc: "docs/DATA_ERASURE.md §2 C; modules/erasure/test/d395-erasure-coverage.test.ts (IDENTITY_SCAFFOLD)"
  },
  {
    id: "infra_and_deploy_journal", tables: ["deployments", "infra_executions", "infra_recovery_actions", "incident_producer_runs"],
    reason_no: "Drifts- og infrastrukturjournal uten minneområde-nøkkel, bevisst utenfor sletteplanen: deployments er utrullingsregisteret (repo, commit, referanse, kjøring og status) og infra_recovery_actions er forsøkte gjenopprettinger (verktøy, handling, strategi og status), begge ren infra-revisjon i samme klasse som tool_executions og audit_events; infra_executions er utførte infrastrukturhandlinger (mål, verktøy, handling, før- og etter-tilstand og resultat) og har person-id og enhets-id i klartekst; incident_producer_runs er sist kjørte tilstand per hendelsesprodusent (tellere og en kort, renset feilbeskrivelse). Når en hendelse slettes, settes incident_id til NULL i infra_executions og infra_recovery_actions, og radene beholdes.",
    doc: "modules/erasure/src/plan.ts (D-104: deployments og infra_recovery_actions bevisst utenfor planen); modules/erasure/test/d395-erasure-coverage.test.ts (OPERATIONAL)"
  },
  {
    id: "owner_policies_and_markers", tables: ["situation_notification_policies", "situation_autonomy_policies", "brief_seen", "event_consumer_cursors"],
    reason_no: "Eierens konfigurasjon og posisjonsmarkører beholdes, ikke innhold: situation_notification_policies er varslingspolicyen per minneområde (stille timer og demping, og eventuelt aktørens person-id); situation_autonomy_policies er eierens binding av en handling til et domene (verktøy, handling, faste parametre og aktørens person-id); brief_seen er morgenbriefens sett-markører (kun nøkkelen kilde:referanse og tidsstempler, aldri innholdet); event_consumer_cursors er hendelsestransportens leseposisjon per konsument (posisjon og feilklasse; runtime-rollen kan ikke slette dem, og en sletting ville fått konsumenten til å spille av hele historikken på nytt). Aktørens person-id står i klartekst. Ingen sletteomfang rører dem.",
    doc: "docs/DATA_ERASURE.md §2 C; modules/erasure/src/plan.ts (UA-10: situasjonspolicyene bevisst utelatt); modules/erasure/test/d395-erasure-coverage.test.ts (OPERATIONAL)"
  },
  {
    id: "short_lived_operational_state", tables: ["oidc_login_attempts", "recovery_attempts", "vision_snapshot_tombstones", "worker_registry", "worker_measurements"],
    reason_no: "Kortlivet driftstilstand og arbeidskøer beholdes, uten innhold og uten persondata i klartekst: oidc_login_attempts er innloggingsforsøk (engangsverdier som utløper etter 15 minutter og ryddes av tjenesten); recovery_attempts er telleren for gjenopprettingsforsøk (kun HMAC-pseudonymer, ryddes etter 25 timer); vision_snapshot_tombstones er arbeidskøen for sletting av bildeobjekter (kun lagringsnøkler; en bildesletting LEGGER TIL rader her til opprydderen har fått bekreftet at objektet er borte); worker_registry og worker_measurements er prosessregisteret og målingene til kontrollsenteret (prosess-id, rolle, bygg-merke, tellere og tidsstempler, aldri sti eller fritekst; registeret rydder selv etter 7 og 8 døgn). Ingen sletting fjerner dem.",
    doc: "modules/erasure/src/plan.ts (WP-G3: gravsteinene bevisst utenfor planen); modules/erasure/test/d395-erasure-coverage.test.ts (OPERATIONAL)"
  },
  {
    id: "experience_ledger_marks", tables: ["ci_capture_marks"], scopes: ["person", "memory_space", "conversation", "knowledge_source", "knowledge_document"],
    reason_no: "Erfaringsregisterets merker (ci_capture_marks) beholdes: kun kildetype, en digest av kildenøkkelen, tilstand og tidspunkt (ingen person og ingen innhold). De hindrer at slettede eller glemte kilderader fanges på nytt. Selve erfaringene, korreksjonene og unnlatelsene slettes (se tabellene over). En tenant-sletting fjerner merkene også.",
    doc: "docs/runbooks/WPCI1A_EXPERIENCE_LEDGER.md; modules/erasure/src/plan.ts"
  },
  {
    id: "conversation_history", tables: ["messages", "sessions"],
    reason_no: "Samtalene (økter og meldinger) hører ikke til noe minneområde og beholdes ved dette omfanget. Person- eller tenant-omfanget sletter dem.",
    doc: "docs/DATA_ERASURE.md §3", scopes: ["memory_space"]
  },
  {
    id: "memory_space_shared_entities", tables: ["entities"],
    reason_no: "En entitet i grafen (kun art og navn) skapes i området den først nevnes i og kan lenkes fra minner i andre områder. Bruker et annet område den fortsatt (lenke eller relasjon), beholdes den, ellers ville slettingen endret det andre området. En entitet bare dette området brukte slettes, også når den ligger i et annet område. Tenant-omfanget sletter alle.",
    doc: "docs/DATA_ERASURE.md §3; modules/erasure/src/plan.ts", scopes: ["memory_space"]
  },
  {
    id: "person_scope_knowledge", tables: ["knowledge_documents", "knowledge_embeddings", "knowledge_entities", "knowledge_links", "knowledge_sync_state"],
    reason_no: "Kunnskapsdokumenter (med vektorer, entiteter, lenker og synk-tilstand) har ingen personkolonne: en sletting på person-nivå kan ikke treffe en bestemt persons dokumenter (kun kilde-, dokument- eller områdenivå).",
    doc: "docs/DATA_ERASURE.md §3, §10", scopes: ["person"]
  },
  {
    id: "person_scope_tasks", tables: ["tasks", "tool_executions"],
    reason_no: "Personens jobbrader beholdes uten innhold: mål, kontrakt, resultat, sjekkpunkt og feilmelding fjernes og jobben avbrytes (telles som «tasks_content»; artefaktene slettes). Verktøyutførelser bærer en aktør-referanse (person- og økt-id, som revisjonssporet), er append-only i bruk og beholdes med før- og etter-tilstand, som kan inneholde tekst fra handlingen.",
    doc: "docs/DATA_ERASURE.md §3, §10", scopes: ["person"]
  },
  {
    id: "person_scope_unlinked", tables: ["entities", "relations", "decisions", "commitments", "deadlines"],
    reason_no: "Beslutninger og forpliktelser uten sporbar kilde i personens samtaler eller minner, og alle frister, har ingen personkobling i databasen og beholdes. Entiteter (med relasjoner) som andre personers minner bruker, er deres og beholdes. Andre personers minner, samtaler og jobber slettes aldri, heller ikke når de omtaler personen.",
    doc: "docs/DATA_ERASURE.md §3, §10", scopes: ["person"]
  },
  {
    id: "person_scope_business_governance",
    tables: ["goals", "goal_key_results", "decision_log", "risks", "scenarios", "commitment_items", "commitment_events", "commitment_source_links", "commitment_command_keys"],
    reason_no: "Mål (med nøkkelresultater), beslutninger, risikoer, scenarier og forpliktelsene i forpliktelsesmotoren (med historikk, kildelenker og idempotensnøkler) i virksomhetsrommene (business og project) er virksomhetens data og beholdes, også når personen er eier. Rader andre eier beholdes også. Personens egne utenfor disse rommene slettes.",
    doc: "docs/DATA_ERASURE.md §3", scopes: ["person"]
  },
  {
    id: "person_scope_shared_data",
    tables: [
      "bank_account_balances", "bank_accounts", "bank_consents", "bank_transactions", "business_change_log", "business_churn_assessments", "business_open_loops",
      "card_authorizations", "card_events", "card_spend_policies", "card_transactions", "comms_authorized_accounts", "comms_contact_conflicts", "comms_inbound_events",
      "comms_inbound_receipts", "comms_meeting_commitments", "comms_meeting_participants", "comms_meetings", "comms_outbound_log", "comms_recipient_opt_outs",
      "consent_decisions", "consent_enforcement_events", "consent_enforcement_policies", "contract_events", "contract_obligations", "contract_versions", "contracts",
      "conversation_channel_links", "conversation_identities", "conversation_identity_merges", "evolution_radar_items", "evolution_radar_opportunities", "experts", "fault_fingerprints", "finance_kill_switch",
      "finance_payout_cap_reservations", "finance_procurement_items", "finance_reconciliation_findings", "finance_reconciliation_runs", "finance_recurring_commitments", "finance_spend_records",
      "finance_spend_sync_cursors", "finance_vendor_provider_bindings", "finance_vendors", "growth_write_journal",
      "health_retention_policies", "incident_diagnoses", "incident_evidence", "incidents", "location_retention_policies", "marketing_attributions",
      "marketing_campaign_action_recommendations", "marketing_campaign_events", "marketing_campaign_execution_commands", "marketing_campaign_observations",
      "marketing_campaign_tracking_tags", "marketing_campaigns", "marketing_experiment_observations", "marketing_experiment_outcomes", "marketing_experiment_plans",
      "marketing_experiment_variants", "marketing_experiments", "marketing_spend_events", "neonomics_webhook_events", "operations_runbooks", "operations_task_events",
      "operations_tasks", "operations_vendors", "payment_intent_events", "payment_intents", "product_item_events", "product_items", "product_usage_accounts",
      "product_usage_events", "provider_cards", "situation_rule_tuning", "situations", "stripe_refunds", "stripe_webhook_events",
      "support_ticket_events", "support_tickets", "telephony_call_session_events", "telephony_call_sessions", "telephony_numbers", "vipps_captures", "vipps_refunds", "vipps_webhook_events",
      "vision_retention_policies", "wallester_webhook_events"
    ],
    reason_no: "Virksomhetens og tenantens delte data og konfigurasjon (økonomi, betalinger, kontrakter, support, vekst, drift, produkt, kommunikasjon, telefoni, samtalegraf, samtykker, hendelser med diagnoseindeksen over dem, situasjoner, retensjonsvalg, leverandørhendelser og radarfunn fra offentlige kilder) er ikke personens minne. Noen rader bærer en person-id som ansvarlig eller aktør, og innholdet kan omtale personen; alt beholdes. Ekspertpakker som ikke er personens private, beholdes også. Bruk minneområde- eller tenant-omfanget for å fjerne dette.",
    doc: "docs/DATA_ERASURE.md §3", scopes: ["person"]
  },
  {
    id: "tenant_row", tables: ["tenants"],
    reason_no: "Selve tenant-raden slettes ikke av en tenant-sletting: tenanten finnes videre (tom), og identitetsradene beholdes.",
    doc: "docs/DATA_ERASURE.md §3", scopes: ["tenant"]
  }
];

export interface ErasurePlanTable {
  table: string;
  count: number;
  /** `derived` = avledet av andre rader (vektorer, grafer, historikk, sammendrag); `content` = innhold og domenedata. */
  class: "content" | "derived";
}

export interface ErasurePlanView {
  contract_version: typeof ERASURE_PLAN_CONTRACT_VERSION;
  kind: typeof ERASURE_PLAN_KIND;
  catalogue_version: typeof ERASURE_CATALOGUE_VERSION;
  scope: { type: ErasureScope["type"]; tenant_id: string; person_id: string | null; memory_space: string | null };
  /** Alltid `false`: planen skriver ikke. */
  writes: false;
  explanation_no: string;
  /** Tabellene med minst én rad som slettes, med antall. */
  deleted: ErasurePlanTable[];
  /** Tabellene planen dekker for dette omfanget og som er tomme (kun navn). */
  checked_empty: string[];
  totals: { tables_with_rows: number; content_rows: number; derived_rows: number };
  /** Andres data som gjøres aktive igjen fordi sammendraget som bar dem slettes. Ikke slettede rader, og ikke med i `totals`. */
  restored: Array<{ table: string; count: number }>;
  /** Deterministiske merknader fra forhåndsvisningen (for eksempel `scope_matches_nothing`). */
  blockers: string[];
  /** Det som beholdes og hvorfor. */
  retained: Array<{ id: ErasureRetainedId; tables: string[]; reason_no: string; doc: string }>;
  derived_note_no: string;
  plan_digest: string;
}

const SCOPE_EXPLANATION_NO: Record<ErasureScope["type"], string> = {
  person: "Sletter alt personen har i minnet, i alle områder: minner med versjonshistorikk og lenker, det ordrette som ble sagt (episoder), vektorer, sammendrag og profiler som bygger på personens minner, entiteter i grafen bare personens minner brukte (med relasjonene deres), beslutninger og forpliktelser som kan spores til personens samtaler eller minner, samtalene (økter og meldinger), artefakter fra personens jobber og innholdet i jobbene (raden står igjen tom; telles som «tasks_content»), og personens kontekst-, helse-, posisjons-, syn-, familie- og situasjonsdata (også erfaringsregisterets erfaringer, korreksjoner og unnlatelser), og egne mål, beslutninger, risikoer og scenarier utenfor virksomhetsrommene. Andres minner som et slettet dagssammendrag erstattet, gjøres aktive igjen (vises som gjenopprettet, ikke som slettet). Andres elementer i familielister slettes ikke. Bekreftelseskort tømmes. Virksomhetens delte data (blant annet CRM), kunnskapsdokumenter, revisjon og sikkerhetskopier slettes IKKE (se «beholdes»). Øktene slettes også: du må logge inn på nytt etterpå.",
  memory_space: "Sletter dette minneområdet: minnene og avledet data, kunnskapsdokumentene og domenedata som ligger i området, blant annet CRM (selskaper, kontakter, leads, muligheter, aktiviteter og oppfølginger), finans, kontrakter, support, vekst, kommunikasjon og syn (se tabellene under). Koblingene sletteplanen kjenner fra andre områder inn hit fjernes: pekeren tømmes i radene som beholdes, og samtykker og churn-vurderinger om slettede kontakter og selskaper slettes. Referanser lagret som ren tekst i andre områder (for eksempel i attribusjonsrader og forpliktelser) blir stående som en id uten innhold. Samtalene (økter og meldinger) hører ikke til noe område og beholdes, entiteter i grafen som andre områder fortsatt bruker beholdes, og det som står under «beholdes» slettes ikke (blant annet revisjonssporet og sikkerhetskopier). Bokførte bilag og regnskapet føres i regnskapssystemet utenfor Jarvis og slettes ikke herfra, og ingenting hos bank eller betalingsleverandører endres; Jarvis' egne finansrader i området slettes.",
  tenant: "Sletter innholdet og domenedataene i hele tenanten (alle områder), inkludert CRM (selskaper, kontakter, leads, muligheter, aktiviteter og oppfølginger), samtaler og artefakter. Selve tenanten og identitetsradene beholdes, og det som står under «beholdes» slettes ikke (blant annet revisjonssporet, slettekvitteringene og sikkerhetskopier). Bokførte bilag og regnskapet føres i regnskapssystemet utenfor Jarvis og slettes ikke herfra, og ingenting hos bank eller betalingsleverandører endres; Jarvis' egne finansrader slettes, unntatt budsjettversjonene, som beholdes som historikk over hvilke tak som gjaldt. Øktene slettes også: du må logge inn på nytt etterpå.",
  knowledge_source: "Sletter alle dokumenter fra én kunnskapskilde og det som er avledet av dem.",
  knowledge_document: "Sletter ett kunnskapsdokument og det som er avledet av det.",
  conversation: "Sletter én samtale (økten og meldingene)."
};

const DERIVED_NOTE_NO = "Avledet data (vektorer, entitetsgrafer, versjonshistorikk, sammendrag, profiler, lenker) står som «avledet» i tabelloversikten der planen teller det, og slettes sammen med radene det er avledet av. Lenker mellom minner telles som avledet data (også i person-omfanget, der ett av personens minner er den ene enden); en lenke som ligger i et annet område enn minnet den peker på kan i uvanlige tilfeller bare slettes av kaskaden uten å bli telt. I person-omfanget slettes et sammendrag eller en profil HELT når det bygger på minst ett av personens minner, også om det bygger på andres; avledede rader som peker på noe som ikke finnes lenger, slettes med. Fulltekstindekser er generert av radene og forsvinner med dem.";

/** Nøkler i tellingene som er INNHOLD eller en personpeker fjernet fra en rad som beholdes (ikke en slettet rad). */
export const ERASURE_CONTENT_REMOVAL_KEYS: ReadonlySet<string> = new Set([
  "tasks_content", "confirmations_content", "self_modification_requests_content", "family_list_items_unlinked", "family_lists_anonymized", "family_events_unlinked",
  // WP-SECFIX26: pekere (i rader som beholdes) til en rad i et slettet område.
  "cross_room_links_removed"
]);

/** Nøkler i tellingene som GJØR andres data aktive igjen (et dagssammendrag som erstattet dem slettes): ingen sletting. */
export const ERASURE_RESTORED_KEYS: ReadonlySet<string> = new Set(["memory_items_reactivated"]);

/** Alle nøkler som IKKE teller som slettede rader. */
export const ERASURE_NON_DELETION_KEYS: ReadonlySet<string> = new Set([...ERASURE_CONTENT_REMOVAL_KEYS, ...ERASURE_RESTORED_KEYS]);

/** Det som beholdes etter en sletting i dette omfanget, med begrunnelse. Planen OG kvitteringen bruker samme liste. */
export function erasureRetainedFor(scopeType: ErasureScope["type"]): ErasurePlanView["retained"] {
  return ERASURE_RETAINED.filter((r) => r.scopes === undefined || r.scopes.includes(scopeType)).map((r) => ({ id: r.id, tables: [...r.tables], reason_no: r.reason_no, doc: r.doc }));
}

/** Kanonisk JSON: nøklene sortert på alle nivåer (stabil digest uavhengig av innsettingsrekkefølge). */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Digesten bindes til scope, ALLE tellinger (også nuller) og katalogversjonen. */
export function erasurePlanDigest(scope: ErasureScope, affected: Readonly<Record<string, number>>): string {
  return createHash("sha256").update(canonicalJson({ v: ERASURE_PLAN_CONTRACT_VERSION, catalogue: ERASURE_CATALOGUE_VERSION, scope, affected })).digest("hex");
}

/** Omfanget slik planvisningen og kvitteringene viser det (kun identifikatorer). */
export function erasureScopeView(scope: ErasureScope): ErasurePlanView["scope"] {
  return {
    type: scope.type, tenant_id: scope.tenant_id,
    person_id: scope.type === "person" ? scope.person_id : null,
    memory_space: scope.type === "memory_space" ? scope.memory_space_id : null
  };
}

/** Bygger planvisningen av en forhåndsvisning. Ren funksjon: ingen skriving, ingen database. */
export function buildErasurePlanView(scope: ErasureScope, preview: Pick<ErasurePreview, "affected" | "blockers">): ErasurePlanView {
  const affected: Record<string, number> = {};
  for (const [table, count] of Object.entries(preview.affected)) affected[table] = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const tables = Object.keys(affected).sort();
  const deletions = tables.filter((t) => !ERASURE_RESTORED_KEYS.has(t));
  const deleted: ErasurePlanTable[] = deletions
    .filter((t) => (affected[t] as number) > 0)
    .map((table) => ({ table, count: affected[table] as number, class: ERASURE_DERIVED_TABLES.has(table) ? "derived" as const : "content" as const }));
  const contentRows = deleted.filter((d) => d.class === "content").reduce((a, d) => a + d.count, 0);
  const derivedRows = deleted.filter((d) => d.class === "derived").reduce((a, d) => a + d.count, 0);
  return {
    contract_version: ERASURE_PLAN_CONTRACT_VERSION,
    kind: ERASURE_PLAN_KIND,
    catalogue_version: ERASURE_CATALOGUE_VERSION,
    scope: erasureScopeView(scope),
    writes: false,
    explanation_no: SCOPE_EXPLANATION_NO[scope.type],
    deleted,
    checked_empty: deletions.filter((t) => affected[t] === 0),
    totals: { tables_with_rows: deleted.length, content_rows: contentRows, derived_rows: derivedRows },
    restored: tables.filter((t) => ERASURE_RESTORED_KEYS.has(t) && (affected[t] as number) > 0).map((table) => ({ table, count: affected[table] as number })),
    blockers: [...preview.blockers],
    retained: erasureRetainedFor(scope.type),
    derived_note_no: DERIVED_NOTE_NO,
    plan_digest: erasurePlanDigest(scope, affected)
  };
}
