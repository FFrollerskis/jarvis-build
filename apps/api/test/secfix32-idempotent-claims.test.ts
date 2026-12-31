import { describe, expect, it } from "vitest";
import { repeatMakesNewEffect, type ToolDefinition } from "@jarvis/tool-gateway";
import { productionDefinitions as registry } from "./support/production-registry.ts";
import { conditionalDefinitionsStamped, productionDefinitions as stamped } from "./support/wpt1-production-definitions.ts";

/**
 * WP-SECFIX32: `idempotent_external` alene sier ikke at en gjentakelse er trygg - interne opprettelser uten dedup gir en ny rad, og «neste»-handlinger (fullfør, hopp over, utsett, veksle) kan gå ett hakk videre
 * for hvert kall. Alle skrivinger (klasse B, C, D) med påstanden OG et slikt verb i navnet må være gjennomgått: enten merket `repeat_effect`, eller ført her med hva som faktisk gjør gjentakelsen trygg.
 */
const CREATION = /(^|_)(create|add|record|register|propose|generate|ingest|submit|request|reply|send|post|publish|upload|run|authorize|subscribe)(_|$)/;
const ADVANCING = /(^|_)(complete|close|done|finish|skip|snooze|toggle|next|previous|advance|defer|postpone|reschedule|extend|renew|increment|decrement|cycle)(_|$)/;
const needsReview = (action: string): boolean => CREATION.test(action) || ADVANCING.test(action);

const SAFE_TO_REPEAT: Record<string, string> = {
  "business.close_lead": "samme utfall endrer ingenting og gir ingen ny hendelse",
  "business.close_opportunity": "samme utfall endrer ingenting og gir ingen ny hendelse",
  "business.complete_followup": "bare åpne oppfølginger endres",
  "business.defer_open_loop": "oppgir den nye fristen selv",
  "business.set_next_action": "erstatter verdien",
  "business.set_open_loop_next_action": "erstatter verdien",
  "contract.complete_obligation": "ugyldig overgang avvises",
  "eval_lab.continue_run": "hver oppgave sendes høyst én gang per kjøring (kravet skrives før kallet): en gjentakelse gjentar ingen kall, den tar bare de gjenstående",
  "eval_lab.create_task": "samme oppgavenøkkel avvises (task_exists)",
  "eval_lab.record_verdict": "dommen skrives én gang (already_judged)",
  "eval_lab.run_suite": "påkrevd request_id: samme nøkkel gir den eksisterende kjøringen uten nye kall",
  "finance_neonomics.complete_consent_callback": "engangs callback-tilstand, gjentak avvises",
  "finance_wallester.close_card": "tilstandsmaskin: lukket kort forblir lukket",
  "trello.close_card": "setter closed=true",
  "cloudflare.delete_dns_record": "sletting",
  "cloudflare.update_dns_record": "setter tilstand",
  "comms.add_reaction": "leverandøren har én reaksjon per avsender og melding",
  "comms.authorize_account": "unik konto, svarer created=false",
  "comms.meeting_ingest_text": "unik innholds-hash",
  "comms.record_opt_out": "unik mottaker, svarer created=false",
  "executive.record_evolution_decision": "nyeste avgjørelse gjelder, uten virkning",
  "finance.create_payment_intent": "domenets påkrevde idempotency_key",
  "finance.submit_payment_intent": "tilstandsmaskin + leverandørnøkkel",
  "finance_neonomics.run_bank_anomaly_detection": "beregning, upsert av funn",
  "finance_neonomics.run_provider_anomaly_detection": "beregning, upsert av funn",
  "finance_spend.run_spend_anomaly_detection": "beregning, upsert av funn",
  "finance_spend.run_spend_reconciliation": "beregning, upsert av funn",
  "finance_stripe.request_refund": "domenets påkrevde idempotency_key",
  "finance_stripe.run_provider_anomaly_detection": "beregning, upsert av funn",
  "finance_stripe.submit_refund": "tilstandsmaskin + leverandørnøkkel",
  "finance_vipps.request_capture": "domenets påkrevde idempotency_key",
  "finance_vipps.request_refund": "domenets påkrevde idempotency_key",
  "finance_vipps.run_provider_anomaly_detection": "beregning, upsert av funn",
  "finance_vipps.submit_capture": "tilstandsmaskin + leverandørnøkkel",
  "finance_vipps.submit_refund": "tilstandsmaskin + leverandørnøkkel",
  "finance_wallester.create_card": "deterministisk idempotent utkast",
  "finance_wallester.run_card_anomaly_detection": "beregning, upsert av flagg",
  "github.create_branch": "leverandøren avviser en gren som finnes",
  "github.create_pr": "leverandøren avviser en PR nummer to for samme gren",
  "github.request_reviewers": "samme forespørsel er uten virkning",
  "growth.add_experiment_variant": "unik variantnøkkel",
  "growth.generate_execution_command": "upsert per anbefaling",
  "growth.generate_marketing_observations": "upsert per observasjonstype",
  "growth.record_experiment_observation": "upsert per variant, dag og kilde",
  "growth.record_spend_event": "upsert per kampanje, dag og kilde",
  "growth.register_campaign_tracking_tag": "upsert på sporingsmerket",
  "growth_ga4.create_key_event": "leverandøren avviser samme navn",
  "growth_gbp.delete_review_reply": "sletting",
  "growth_gbp.reply_to_review": "ett svar per anmeldelse (erstatter)",
  "growth_googleads.add_keywords": "eksisterende hoppes over",
  "growth_googleads.create_responsive_search_ad": "identisk annonse hoppes over",
  "growth_searchconsole.register_sitemap": "PUT av samme adresse",
  "knowledge.add_claim_evidence": "upsert per påstand, kilde og standpunkt",
  "knowledge.propose_claim_promotion": "minnet har NOOP på likt innhold",
  "knowledge.register_claim": "unik innholds-hash",
  "memory.propose": "minnet har NOOP på likt innhold",
  "situations.subscribe": "upsert på kilde, hendelse og filter",
  "support.ingest_message": "unik kilde-meldings-id",
  "support.reply": "domenets påkrevde idempotency_key",
  "telephony.close_call": "tilstandsmaskin: samme avklaring igjen returnerer raden uendret, et annet utfall avvises"
};

const all = [...registry(), ...stamped(), ...conditionalDefinitionsStamped()];
const byKey = new Map<string, ToolDefinition>(all.map((d) => [`${d.tool_id}.${d.action}`, d]));
const claimed = [...byKey.values()].filter((d) => d.capability_class !== "A" && d.idempotent_external);
const keyOf = (d: ToolDefinition): string => `${d.tool_id}.${d.action}`;

describe("påstanden om at en gjentakelse er trygg", () => {
  it("hver opprettende eller «neste»-skriving med påstanden er vurdert", () => {
    const unreviewed = claimed.filter((d) => needsReview(d.action) && d.repeat_effect === undefined && SAFE_TO_REPEAT[keyOf(d)] === undefined).map(keyOf);
    expect(unreviewed).toEqual([]);
  });

  it("vakten fanger «neste»-verb, ikke bare opprettelsesverb", () => {
    expect(["close_task", "complete_item", "skip_occurrence", "snooze_reminder", "toggle_switch", "next_track"].filter((a) => !needsReview(a))).toEqual([]);
    expect(["update_task", "set_status", "pause_campaign"].filter(needsReview)).toEqual([]);
  });

  it("vurderingslisten har ingen foreldede eller dobbeltførte oppføringer", () => {
    const stale = Object.keys(SAFE_TO_REPEAT).filter((k) => {
      const d = byKey.get(k);
      return d === undefined || d.capability_class === "A" || !d.idempotent_external || d.repeat_effect !== undefined;
    });
    expect(stale).toEqual([]);
  });

  it("de merkede er nøyaktig disse", () => {
    const marked = Object.fromEntries(claimed.filter((d) => d.repeat_effect !== undefined).map((d) => [keyOf(d), d.repeat_effect]));
    const triple = { deduped_by: ["source_type", "source_instance_id", "external_id"] };
    expect(marked).toEqual({
      "business.create_followup": { deduped_by: ["idempotency_key"] },
      "business.create_lead": triple,
      "business.record_activity": triple,
      "eval_lab.record_label": "new_effect",
      "finance_spend.create_procurement_item": "new_effect",
      "finance_spend.create_recurring_commitment": "new_effect",
      "governance.add_key_result": "new_effect",
      "governance.create_decision": "new_effect",
      "governance.create_goal": "new_effect",
      "governance.create_risk": "new_effect",
      "governance.create_scenario": "new_effect",
      "run_rate.record_connector_maintenance": "new_effect",
      "situations.record_feedback": "new_effect",
      "todoist.close_task": "new_effect"
    });
  });

  it.each([
    { name: "uten nøkkel", key: "business.create_followup", parameters: {}, expected: true },
    { name: "med nøkkel", key: "business.create_followup", parameters: { idempotency_key: "k-1" }, expected: false },
    { name: "med tom nøkkel", key: "business.create_followup", parameters: { idempotency_key: "" }, expected: true },
    { name: "hele kilde-trippelen", key: "business.create_lead", parameters: { source_type: "email", source_instance_id: "i", external_id: "e" }, expected: false },
    { name: "uten external_id", key: "business.create_lead", parameters: { source_type: "email", source_instance_id: "i" }, expected: true },
    { name: "nøkkel hjelper ikke leads", key: "business.create_lead", parameters: { idempotency_key: "k-1" }, expected: true },
    { name: "ny rad uansett nøkkel", key: "governance.create_goal", parameters: { idempotency_key: "k-1" }, expected: true },
    { name: "setter tilstand", key: "governance.update_risk", parameters: {}, expected: false }
  ])("gjentakelse med ny effekt: $name", ({ key, parameters, expected }) => {
    expect(repeatMakesNewEffect(byKey.get(key)!, parameters)).toBe(expected);
  });
});
