/**
 * WP-SECFIX1 (F3-1, L8): register over kolonner/felt i Jarvis-EIDE tabeller som fylles fra EKSTERN fritekst (avsenderens e-postemne, kalendertittel, bankoverføringens referanse, brukerstedets navn ...), og hvilke lesinger som
 * returnerer dem.
 *
 * Proveniens følger dataene, ikke verktøyet: en lesing av en Jarvis-eid tabell er `internal` bare hvis ingen kolonne i resultatet er fylt fra ekstern tekst. Er den det, må lesingen være `output_trust: "untrusted"` - ellers taintes ikke turen (og
 * kortet i chatten får ingen taint-grunn), og modellen leser avsenderens tekst som betrodd verktøydata. Manifesttesten `apps/api/test/secfix1-external-text-registry.test.ts` feiler (fail-closed) når en lesing i registeret er `internal`,
 * når den ikke finnes lenger, eller når den ikke er en ren lesing.
 *
 * Å legge til en ny kolonne med ekstern fritekst: ny oppføring her med ALLE lesinger som returnerer den. Å fjerne en oppføring krever en begrunnelse i PR-en (en lesing som ikke lenger returnerer feltet), aldri at testen er i veien.
 * `memory.search` er BEVISST ikke med: det er F3-2/SECFIX5 (betinget på at aktivt minne er rent).
 */
export interface ExternalTextField {
  /** `<tabell>.<kolonne>` (eller `<leverandør>.<felt>` for rene leverandør-speilinger uten Jarvis-tabell). */
  readonly field: string;
  /** Hvem som styrer teksten og hvor den skrives (kort, uten konkrete personer). */
  readonly origin: string;
  /** Verktøy (`<tool_id>.<action>`) som returnerer feltet: ALLE må være `untrusted`. */
  readonly returned_by: readonly string[];
}

export interface ExternalTextViolation {
  readonly field: string;
  readonly tool: string;
  readonly problem: "missing_definition" | "not_a_read" | "not_untrusted";
}

/**
 * Fail-closed kontroll: hver lesing i registeret MÅ finnes, være en ren lesing (klasse A, ikke en skriving) og være `untrusted`. Tom liste = OK. Brukes av manifesttesten (og kan brukes ved oppstart).
 * `registry` kan overstyres i tester (en tampered kopi skal gi treff).
 */
export function externalTextViolations(
  definitions: ReadonlyArray<{ tool_id: string; action: string; capability_class: string; output_trust: string }>,
  registry: readonly ExternalTextField[] = EXTERNAL_TEXT_FIELDS
): ExternalTextViolation[] {
  const byKey = new Map(definitions.map((d) => [`${d.tool_id}.${d.action}`, d]));
  const out: ExternalTextViolation[] = [];
  for (const entry of registry) {
    for (const tool of entry.returned_by) {
      const def = byKey.get(tool);
      if (def === undefined) out.push({ field: entry.field, tool, problem: "missing_definition" });
      else if (def.capability_class !== "A") out.push({ field: entry.field, tool, problem: "not_a_read" });
      else if (def.output_trust !== "untrusted") out.push({ field: entry.field, tool, problem: "not_untrusted" });
    }
  }
  return out;
}

export const EXTERNAL_TEXT_FIELDS: readonly ExternalTextField[] = [
  {
    field: "business_activities.summary",
    origin: "rått e-postemne/kalendertittel skrevet av synken (`business-event-sync.ts`), lagret uten rensing",
    returned_by: ["business.read_company_timeline", "conversation_graph.read_identity_timeline", "business.get_customer_overview"]
  },
  {
    field: "business_followups.title / next_action",
    origin: "fylles av svar-sveipet (avsenderens visningsnavn i tittelen, `reply-sweep.ts`) og av møtetranskripter (utdrag av transkripttekst, `meetings.ts`)",
    returned_by: ["business.list_overdue_followups", "business.get_customer_overview"]
  },
  {
    field: "business_open_loops.reason",
    origin: "bygges av støttesakens emne (`Ticket \"<emne>\" ...`) og andre kildetitler i `open-loop-service.ts`",
    returned_by: [
      "business.list_open_loops", "business.read_open_loop", "business.get_attention_queue", "business.get_business_brief", "business.get_customer_overview",
      "conversation_graph.read_cross_channel_commitments", "conversation_graph.read_cross_channel_commitment_view", "conversation_graph.read_cross_channel_attention",
      "executive.get_attention_queue", "executive.get_attention_item", "situations.get_queue"
    ]
  },
  {
    field: "support_tickets.subject",
    origin: "avsenderens e-postemne (`ingest_message`)",
    returned_by: ["support.get_ticket", "support.list_tickets", "support.search_tickets"]
  },
  {
    field: "support_ticket_events.summary",
    origin: "kundemeldingens sammendrag (`ingest_message`)",
    returned_by: ["support.list_events"]
  },
  {
    field: "bank_transactions.counterparty_name / reference_text",
    origin: "den som overfører et beløp styrer motpartsnavn og referansetekst",
    returned_by: ["finance_neonomics.list_bank_transactions"]
  },
  {
    field: "card_transactions.merchant_name / card_authorizations.merchant_name",
    origin: "brukerstedets navn (kortnettverket)",
    returned_by: ["finance_wallester.list_card_transactions", "finance_wallester.list_authorizations"]
  },
  {
    field: "marketing_campaigns.name",
    origin: "kampanjenavn importert fra annonseplattformen av leverandør-synken (`sync_campaigns` upserter navnet fra Google Ads/Meta Ads)",
    returned_by: ["growth.list_campaigns", "growth.get_campaign", "growth.search_campaigns", "growth.list_by_company", "growth.campaign_performance"]
  },
  {
    field: "marketing_campaign_events.summary",
    origin: "hendelsessammendrag som gjengir kampanjenavnet (`Kampanje synkronisert fra leverandør: <navn>`)",
    returned_by: ["growth.list_events"]
  },
  {
    field: "marketing_campaign_action_recommendations.rationale",
    origin: "anbefalingens begrunnelse er bygd av kampanjenavnet i anomali-deteksjonen",
    returned_by: ["growth.list_action_recommendations"]
  },
  {
    field: "googleads.campaign_name / metaads.campaign_name",
    origin: "kampanjenavn hentet direkte fra annonseplattformen (ren leverandør-speiling)",
    returned_by: ["googleads.list_campaigns", "metaads.list_campaigns"]
  },
  // --- fiksrunde 2 (F5): status- og diagnoselesinger som viser feiltekster og titler produsert av systemer utenfor Jarvis. Risikoen per felt er LAV (kuttede, redigerte feilkoder og validerte tokens, ikke fri tekst), men feltene fylles automatisk utenfra ---
  {
    field: "incidents.title",
    origin: "hendelsestittel bygget av produsentens mal (`modules/incidents/src/producers/*`); malen setter inn verdier fra kilden: repo og gren (feilet utrulling; grenen er avgrenset til konfigurerte grener), Sentry-prosjekt og -kode (validert slug, høyst 40 tegn) og tilkoblings-, jobb-, tjenestemåls- og sjekknavn (Jarvis-eide). Manuelle titler er eierens egne",
    returned_by: ["executive.get_infra_status"]
  },
  {
    field: "incident_producer_runs.last_error",
    origin: "produsentens siste feil: `<feilnavn>:<melding>` fra unntaket, redigert og kuttet til 200 tegn (`producers/runner.ts`); meldingen kan gjengi leverandørens feilkode eller en token fra kilden",
    returned_by: ["executive.get_infra_status"]
  },
  {
    field: "scheduler_state.last_error",
    origin: "jobbens siste feilmelding (unntakstekst, lagret redigert og kuttet; vist med høyst 120 tegn i `scheduler-health.ts`); kan gjengi leverandørens feilkode eller en token fra kilden jobben leste",
    returned_by: ["executive.get_self_diagnosis"]
  },
  {
    field: "tool_gateway.health.detail",
    origin: "siste leverandørfeil per verktøy, redigert og kuttet til 60 tegn, i gatewayens helsekart i minnet (ingen tabell; `ToolGateway.setHealth`); kan gjengi leverandørens feilkode eller en token fra kilden (filtype, id)",
    returned_by: ["executive.get_connector_status", "executive.get_capability_status"]
  }
];
