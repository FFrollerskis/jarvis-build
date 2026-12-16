import { EXTERNAL_TEXT_FIELDS, type ExternalTextField } from "./external-text-fields.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F2): DEKNINGSKONTROLL for lesinger som modellen ser. Registeret over eksterne tekstfelt (`EXTERNAL_TEXT_FIELDS`) feller bare lesinger som en
 * person husket å liste i `returned_by`; en NY intern lesing over en kolonne med ekstern tekst slapp dermed gjennom uten at noe sa fra. Her er regelen snudd (fail-closed):
 *
 *   hver klasse A-lesing med `output_trust: "internal"` som står på EN modellflate (chat-lesenivå, tale, Telegram, bakgrunn/delegering: `SURFACE_TOOL_GRANTS`) skal stå i NØYAKTIG ett av
 *     (a) `returned_by` i `EXTERNAL_TEXT_FIELDS` (da MÅ den være `untrusted`: `externalTextViolations`), eller
 *     (b) `REVIEWED_INTERNAL_READS` under, med én kort grunn og status `reviewed` (lest: hva SELECT-es/returneres) eller `unreviewed_pending` (ikke lest ennå; navnerommet står i verktøy-id-en).
 *
 * En ny intern lesing uten oppføring = rød test (`apps/api/test/secfix1-internal-read-coverage.test.ts`). NAVNENE på `unreviewed_pending` er PINNET i testen og kan bare krympe (ratchet; et antall alene lot en lesing byttes stille mot en annen).
 * `reviewed` betyr at transport/tjeneste er lest og at ingen kolonne i svaret fylles automatisk fra ekstern tekst (e-post, kalender, leverandør, transkript, nett). Tekst som KUN skrives av eierhandlinger eller
 * bekreftede skrivinger er eier-/modellskrevet (andrehånds-risiko = proveniens over tid, egen pakke SECFIX5), ikke ekstern ingress. Finner du en kilde som likevel fyller feltet utenfra: ommerk lesingen `untrusted` og
 * registrer feltet i `external-text-fields.ts`, aldri bare endre grunnen her.
 *
 * Fiksrunde 2 (F5): vakten er PER VERKTØY, ikke per felt. En lesing som er gjennomgått (`reviewed`) er det for hele svaret, slik det så ut da den ble lest; legges en ny kolonne med ekstern tekst til i en lesing som allerede står her,
 * sier ingen test fra. Den som endrer et svar skal derfor lese grunnen her på nytt. Dekningen sjekker i tillegg at HVER rettighet på HVER flate har en definisjon i registeret den kjøres mot (`grant_without_definition`):
 * en testharness som mangler et registrert verktøy ville ellers skjult en lesing for hele kontrollen.
 */
export type ReviewedReadStatus = "reviewed" | "unreviewed_pending";

export interface ReviewedInternalRead {
  /** `<tool_id>.<action>`. */
  readonly tool: string;
  readonly status: ReviewedReadStatus;
  /** Kort grunn: hva lesingen returnerer (reviewed) eller hvorfor den ikke er lest ennå (unreviewed_pending). */
  readonly reason: string;
}

export type InternalReadCoverageProblem =
  | "unregistered_internal_read"
  | "listed_in_both"
  | "duplicate_entry"
  | "missing_reason"
  | "stale_missing_definition"
  | "stale_not_a_read"
  | "stale_now_untrusted"
  | "stale_not_on_model_surface"
  /** Fiksrunde 2 (F5): en rettighet (på en HVILKEN SOM HELST flate) for et verktøy som ikke finnes i definisjonene kontrollen kjøres mot - en blindsone i harnessen, ikke en lesing kontrollen kan vurdere. */
  | "grant_without_definition";

export interface InternalReadCoverageViolation {
  readonly tool: string;
  readonly problem: InternalReadCoverageProblem;
}

/** Minste lengde på en grunn (ingen tomme/ett-ords-grunner). */
export const MIN_REASON_LENGTH = 12;

/**
 * Fail-closed dekningskontroll. `grants` er flatelistene (`SURFACE_TOOL_GRANTS`, alle flater), `definitions` produksjonsregisteret. Tom liste = OK. Registrene kan overstyres i tester (en tampered kopi skal gi treff).
 */
export function internalReadCoverageViolations(
  definitions: ReadonlyArray<{ tool_id: string; action: string; capability_class: string; output_trust: string }>,
  grants: Readonly<Record<string, ReadonlyArray<{ tool_id: string; action: string }>>>,
  external: readonly ExternalTextField[] = EXTERNAL_TEXT_FIELDS,
  reviewed: readonly ReviewedInternalRead[] = REVIEWED_INTERNAL_READS
): InternalReadCoverageViolation[] {
  const byKey = new Map(definitions.map((d) => [`${d.tool_id}.${d.action}`, d]));
  const onModelSurface = new Set<string>();
  for (const list of Object.values(grants)) for (const g of list) onModelSurface.add(`${g.tool_id}.${g.action}`);
  const externallyReturned = new Set(external.flatMap((f) => f.returned_by));
  const out: InternalReadCoverageViolation[] = [];

  const seen = new Set<string>();
  for (const entry of reviewed) {
    if (seen.has(entry.tool)) out.push({ tool: entry.tool, problem: "duplicate_entry" });
    seen.add(entry.tool);
    if (entry.reason.trim().length < MIN_REASON_LENGTH) out.push({ tool: entry.tool, problem: "missing_reason" });
    if (externallyReturned.has(entry.tool)) out.push({ tool: entry.tool, problem: "listed_in_both" });
    const def = byKey.get(entry.tool);
    if (def === undefined) out.push({ tool: entry.tool, problem: "stale_missing_definition" });
    else if (def.capability_class !== "A") out.push({ tool: entry.tool, problem: "stale_not_a_read" });
    else if (def.output_trust === "untrusted") out.push({ tool: entry.tool, problem: "stale_now_untrusted" });
    if (!onModelSurface.has(entry.tool)) out.push({ tool: entry.tool, problem: "stale_not_on_model_surface" });
  }

  for (const def of definitions) {
    const key = `${def.tool_id}.${def.action}`;
    if (def.capability_class !== "A" || def.output_trust !== "internal" || !onModelSurface.has(key)) continue;
    if (externallyReturned.has(key)) continue; // dekket av regelen i `externalTextViolations` (må være `untrusted`)
    if (!seen.has(key)) out.push({ tool: key, problem: "unregistered_internal_read" });
  }

  // Fiksrunde 2 (F5): hver rettighet på hver flate (også skrivinger, bakgrunn og kodeagent) MÅ ha en definisjon her. Uten den kan kontrollen aldri vurdere verktøyet (en harness som mangler det gir en blindsone). Én melding per verktøy, uansett antall flater.
  const reportedGhost = new Set<string>();
  for (const list of Object.values(grants)) {
    for (const g of list) {
      const key = `${g.tool_id}.${g.action}`;
      if (byKey.has(key) || reportedGhost.has(key)) continue;
      reportedGhost.add(key);
      out.push({ tool: key, problem: "grant_without_definition" });
    }
  }
  return out;
}

/** Oppføringene som ikke er lest ennå (ratchet-tallet i testen). */
export function unreviewedPendingReads(reviewed: readonly ReviewedInternalRead[] = REVIEWED_INTERNAL_READS): ReviewedInternalRead[] {
  return reviewed.filter((r) => r.status === "unreviewed_pending");
}

const reviewed = (tool: string, reason: string): ReviewedInternalRead => ({ tool, status: "reviewed", reason });
const pending = (tool: string, reason: string): ReviewedInternalRead => ({ tool, status: "unreviewed_pending", reason });

/** Felles grunner (samme lesefunn gjelder flere verktøy i samme navnerom). */
const NUMBERS_ONLY = "kun id, status, tall og datoer (ingen fritekstkolonne i svaret)";
const OWNER_TEXT = "navn/tittel/tekst skrives kun av eierhandlinger (transportens create_/update_-handlinger bak bekreftelse); ingen automatisk ekstern ingress funnet (grep over INSERT-kallere)";
/**
 * Fiksrunde 2 (F5): `operations.*` står som `reviewed` UNDER ET VILKÅR. Synken fra Todoist inn i `operations_tasks` (`OperationsService.createTask()` med `source_type: "todoist"`) er ikke bygget (D-329 «gjenstår», se `TodoistTransport` i
 * `live-transports.ts`). Når den bygges, skriver en leverandør tekst inn i oppgavene: da flippes lesingene til `untrusted` og feltet registreres i `external-text-fields.ts` - samme endring som bygger synken, aldri senere.
 */
const OPERATIONS_TEXT = `${OWNER_TEXT}; VILKÅR: Todoist-synk inn i operations_tasks er ikke bygget (D-329 gjenstår) - når den bygges, flippes lesingen til untrusted og feltet registreres i external-text-fields.ts`;
/** Fiksrunde 2 (F5): identitetslesingene viser motpartens adresse; den er den ene kolonnen en ekstern part styrer. Vurdert som lav risiko (ikke fri tekst), ikke utelukket. */
const CHANNEL_ADDRESS_TEXT = "kanalidentifikatoren er motpartens adresse: e-post har ikke mellomrom og nøyaktig én @, men lokaldelen velges av avsenderen og har ingen lengdegrense; øvrige kanaler har lukkede former (nummer, id-er); lav risiko vurdert, ikke utelukket";
const CENTER = "aggregater (tall og tilstandsord) per kontrollsenter; beskrivelsen forbyr titler og innhold, eier-kun med signert enhetsøkt";
const FINANCE_PROVIDER_IDS = "id-er, tilstand, beløp i øre og tidspunkter; leverandørfeil lagres som korte, trygge koder (provider-response/webhook-guard), aldri rå leverandørtekst";

export const REVIEWED_INTERNAL_READS: readonly ReviewedInternalRead[] = [
  // --- business ---
  reviewed("business.explain_score", "regelnavn (eid av Jarvis) og tall"),
  reviewed("business.find_companies", `selskapsnavn/domene: ${OWNER_TEXT}`),
  reviewed("business.find_contacts", `kontaktnavn/e-post: ${OWNER_TEXT}`),
  reviewed("business.get_calibration_report", `treffrate og Brier-score per loop-type: ${NUMBERS_ONLY}`),
  reviewed("business.get_churn_overview", "selskapsnavn, score og regelmerkelapper (Jarvis-eide); konto-/brukerpseudonymer fra webhook vises ikke (se verktøybeskrivelsen)"),
  reviewed("business.get_lead_score", `scorer: ${NUMBERS_ONLY}`),
  reviewed("business.get_opportunity_score", `scorer: ${NUMBERS_ONLY}`),
  reviewed("business.rank_leads", `leadnavn og score: ${OWNER_TEXT}`),
  reviewed("business.rank_opportunities", `muligheter og score: ${OWNER_TEXT}`),
  reviewed("business.read_metrics", `drifts-metrikker: ${NUMBERS_ONLY}`),
  // --- contract (agreements) ---
  ...["cancellable_now", "due_obligations", "get_contract", "get_current_version", "list_by_company", "list_contracts", "list_events", "list_obligations", "list_versions", "overdue_obligations", "search_contracts", "upcoming_renewals", "upcoming_termination_deadlines"]
    .map((a) => reviewed(`contract.${a}`, `kontrakttittel/motpart/vilkår/forpliktelser: ${OWNER_TEXT}`)),
  // --- conversation_graph ---
  reviewed("conversation_graph.list_channel_links", `kanalidentifikator, tillit og lenker; ${CHANNEL_ADDRESS_TEXT}; visningsnavn settes bare av eierhandlinger (sync setter ikke navn)`),
  reviewed("conversation_graph.read_identity", `identitet med lenker og tillit; ${CHANNEL_ADDRESS_TEXT}; visningsnavn settes bare av eierhandlinger`),
  reviewed("conversation_graph.resolve_effective_identity", "identitets-id og oppløsningsstatus"),
  reviewed("conversation_graph.resolve_identity", "identitets-id og oppløsningsstatus"),
  // --- executive (statuslesinger over Jarvis' egen tilstand) ---
  // Fiksrunde 2 (F5): `get_capability_status`, `get_connector_status`, `get_infra_status` og `get_self_diagnosis` står IKKE her: de er `untrusted` og står i `external-text-fields.ts` (kuttet leverandørfeil i helsedetaljen, hendelsestitler og produsentfeil, jobbfeil).
  reviewed("executive.get_ai_mesh_status", "modell-/leverandørstatus og bruk (tall); siste feil er adapterens egen kode (`<leverandør>_<feiltype>`; nettverks- og strømfeil gjengir systemets feilmelding), redigert og kuttet, ikke leverandørens svartekst; holdes tilbake for sky når finansvakten er på"),
  reviewed("executive.get_control_center", `oversikt over senter-id-er og tilstand: ${CENTER}`),
  reviewed("executive.get_control_surface_status", "pause-/nødbryter-/frysestatus; begrunnelser er eierskrevne (formes for sky)"),
  reviewed("executive.get_delegation_board", "autonomi-domener, frosne koblinger og tilbakekalte legitimasjoner: eiereide valg, ikke ekstern tekst"),
  reviewed("executive.get_evolution_report", "evolusjonsporter i observasjonsmodus: tilstandsord og tall"),
  reviewed("executive.get_slo_report", "tjenestemål (tall og tilstandsord)"),
  reviewed("executive.get_value_report", "verdimålinger (tall)"),
  ...["get_finance_center", "get_memory_center", "get_agent_center", "get_operations_center", "get_value_center", "get_privacy_center", "get_security_center", "get_evolution_center"]
    .map((a) => reviewed(`executive.${a}`, CENTER)),
  // --- finance* ---
  ...["get_procurement_item", "get_recurring_commitment", "list_procurement_items", "list_recurring_commitments"]
    .map((a) => reviewed(`finance_spend.${a}`, `beskrivelse/leverandørnavn: ${OWNER_TEXT}`)),
  ...["get_spend_record", "list_spend_records", "list_unresolved_spend_anomalies"]
    .map((a) => reviewed(`finance_spend.${a}`, "utgiftsrader fra interne kilder (markedsføring, modellkost): beløp, kategori, tilstand og proveniens-JSON med synk-merker; leverandørsynkene (stripe/vipps/neonomics/wallester) skriver ikke dit fra src")),
  reviewed("finance_neonomics.get_consent", "samtykke-id, bank, omfang, tilstand og datoer (metadata fra banken, ikke motpartstekst)"),
  reviewed("finance_neonomics.list_consents", "samtykke-id, bank, omfang, tilstand og datoer (metadata fra banken, ikke motpartstekst)"),
  reviewed("finance_neonomics.list_bank_accounts", "kontometadata (maskert identifikator, valuta, type); kontonavn settes av kontoeier, ikke av motparter"),
  reviewed("finance_neonomics.list_balances", `saldoer: ${NUMBERS_ONLY}`),
  reviewed("finance_stripe.get_webhook_event", `webhook-hendelse etter webhook-guard: ${FINANCE_PROVIDER_IDS}`),
  reviewed("finance_stripe.list_refunds", `refusjoner: ${FINANCE_PROVIDER_IDS}`),
  reviewed("finance_vipps.get_webhook_event", `webhook-hendelse etter webhook-guard: ${FINANCE_PROVIDER_IDS}`),
  reviewed("finance_vipps.list_captures", `capture-rader: ${FINANCE_PROVIDER_IDS}`),
  reviewed("finance_vipps.list_refunds", `refusjoner: ${FINANCE_PROVIDER_IDS}`),
  reviewed("finance_wallester.get_card", "kortmetadata (maskert nummer, tilstand, grenser); kortnavn settes av eier"),
  reviewed("finance_wallester.list_cards", "kortmetadata (maskert nummer, tilstand, grenser); kortnavn settes av eier"),
  reviewed("finance_wallester.get_spend_policy", `utgiftsregler: ${NUMBERS_ONLY}`),
  // --- growth: lesingene som viser leverandørsynkede kampanjenavn er `untrusted` (`external-text-fields.ts`); resten er lest ---
  reviewed("growth.get_experiment", `eksperimentnavn/hypotese: ${OWNER_TEXT}`),
  reviewed("growth.list_experiments", `eksperimentnavn/hypotese: ${OWNER_TEXT}`),
  reviewed("growth.list_attributions", "tilskrivinger: entitets-id-er, type og tidspunkter"),
  reviewed("growth.list_campaign_tracking_tags", "sporingsmerker registrert av eier (register_campaign_tracking_tag)"),
  reviewed("growth.list_execution_commands", "budsjettkommandoer: beløp, brøk og tilstand (genereres av Jarvis fra tall)"),
  reviewed("growth.list_marketing_observations", "observasjoner: tekst bygget av Jarvis fra tall (møter/muligheter), ingen kampanjenavn"),
  reviewed("growth.list_spend_events", "utgiftshendelser: dato, beløp og kildetype"),
  reviewed("growth.resolve_campaign_from_tracking", "returnerer kun campaign_id"),
  // --- memory: egen pakke ---
  pending("memory.search", "memory: minneuttrekk er proveniens over tid og hører til SECFIX5 (betinget på at aktivt minne er rent); bevisst utenfor denne pakken"),
  // --- operations, product, run_rate ---
  ...["get_runbook", "get_task", "get_vendor", "list_by_vendor", "list_runbooks", "list_task_events", "list_tasks", "list_vendors", "search_tasks"]
    .map((a) => reviewed(`operations.${a}`, `leverandører, oppgaver og runbooks: ${OPERATIONS_TEXT}`)),
  ...["get_item", "list_by_company", "list_events", "list_items", "search_items"]
    .map((a) => reviewed(`product.${a}`, `produktelementer og hendelser: ${OWNER_TEXT}`)),
  reviewed("run_rate.get_cost_overview", "kostnad per leverandør/modell/formål (tall og interne kategorinavn)"),
  reviewed("run_rate.list_connector_maintenance", "vedlikeholdslogg: tilkoblings-id, hendelsestype, minutter; begrunnelsen skrives av eier og nulles for finans")
];
