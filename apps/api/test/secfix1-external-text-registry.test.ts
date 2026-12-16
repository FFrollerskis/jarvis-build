import { describe, expect, it } from "vitest";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import {
  CHAT_READ_TIER, EXTERNAL_TEXT_FIELDS, KnowledgeSearchTransport, MemorySearchTransport, externalTextViolations, firstWaveTools, homeAssistantTools, knowledgeToolDefinitions, memoryToolDefinitions,
  type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-SECFIX1 (F3-1, L7/L8): lesinger som returnerer EKSTERN fritekst fra Jarvis-eide tabeller er `untrusted`. Registeret (`EXTERNAL_TEXT_FIELDS`) er kilden; manifesttesten er fail-closed.
 * RØD før L7 (de 19 lesingene var `internal`), grønn etter.
 */
function productionDefinitions(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return firstWaveTools({}, {
    additionalTools: [
      ...homeAssistantTools({ invoke: async () => ({}) } as never),
      ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw))),
      ...ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw)),
      ...governanceToolDefinitions(new GovernanceTransport({} as never)),
      ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never)),
      ...memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
      ...knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never)),
      ...tasksDelegateToolDefinitions(new TasksDelegateTransport({} as never, {} as never)),
      ...runRateToolDefinitions(new RunRateTransport({} as never))
    ]
  });
}

const defs = productionDefinitions();
const byKey = new Map(defs.map((d) => [`${d.tool_id}.${d.action}`, d]));

describe("L8: registeret over ekstern fritekst - ingen `internal` lesing returnerer et registrert felt", () => {
  it("PROBE F3-1: ingen brudd i produksjonsdefinisjonene (rød før L7)", () => {
    expect(externalTextViolations(defs)).toEqual([]);
  });

  it("registeret dekker minst de to feltene fra funnet og alle lesingene i F3-1-tabellen og støtte-lesingene (F1-4)", () => {
    const fields = EXTERNAL_TEXT_FIELDS.map((f) => f.field);
    expect(fields).toContain("business_activities.summary");
    expect(fields).toContain("business_open_loops.reason");
    const tools = new Set(EXTERNAL_TEXT_FIELDS.flatMap((f) => f.returned_by));
    for (const key of [
      "business.read_company_timeline", "conversation_graph.read_identity_timeline", "business.list_open_loops", "business.read_open_loop", "business.get_attention_queue", "business.get_business_brief",
      "conversation_graph.read_cross_channel_commitments", "conversation_graph.read_cross_channel_commitment_view", "conversation_graph.read_cross_channel_attention",
      "executive.get_attention_queue", "executive.get_attention_item", "situations.get_queue", "finance_neonomics.list_bank_transactions",
      "finance_wallester.list_card_transactions", "finance_wallester.list_authorizations", "googleads.list_campaigns", "metaads.list_campaigns",
      "support.get_ticket", "support.list_tickets", "support.search_tickets", "support.list_events",
      // fiksrunde 1 (F1): samlet kundebilde og forfalte oppfølginger returnerer begge eksterne tekstfelt
      "business.get_customer_overview", "business.list_overdue_followups"
    ]) {
      expect(tools.has(key), key).toBe(true);
      expect(byKey.get(key)?.output_trust, key).toBe("untrusted");
    }
  });

  it("fiksrunde 1 (F1): oppfølgingenes tittel og neste handling er registrert som eksternt tekstfelt (fylles fra svar-sveipets avsenderhint og møtetranskripter)", () => {
    const followups = EXTERNAL_TEXT_FIELDS.find((f) => f.field === "business_followups.title / next_action");
    expect(followups?.returned_by).toEqual(expect.arrayContaining(["business.get_customer_overview", "business.list_overdue_followups"]));
    for (const field of ["business_activities.summary", "business_open_loops.reason"]) {
      expect(EXTERNAL_TEXT_FIELDS.find((f) => f.field === field)?.returned_by, field).toContain("business.get_customer_overview");
    }
  });

  it("fiksrunde 1 (F3): vekst-lesingene som viser leverandørsynkede kampanjenavn er `untrusted` og feltene er registrert", () => {
    const campaignReads = ["growth.list_campaigns", "growth.get_campaign", "growth.search_campaigns", "growth.list_by_company", "growth.campaign_performance"];
    const name = EXTERNAL_TEXT_FIELDS.find((f) => f.field === "marketing_campaigns.name");
    expect(name?.returned_by).toEqual(expect.arrayContaining(campaignReads));
    // samme navn gjengis i hendelsesloggens sammendrag og i anbefalingenes begrunnelse (bygd av navnet)
    expect(EXTERNAL_TEXT_FIELDS.find((f) => f.field === "marketing_campaign_events.summary")?.returned_by).toContain("growth.list_events");
    expect(EXTERNAL_TEXT_FIELDS.find((f) => f.field === "marketing_campaign_action_recommendations.rationale")?.returned_by).toContain("growth.list_action_recommendations");
    for (const key of [...campaignReads, "growth.list_events", "growth.list_action_recommendations"]) expect(byKey.get(key)?.output_trust, key).toBe("untrusted");
    // kontroll: lesinger uten kampanjenavn er uendret `internal`
    for (const key of ["growth.list_spend_events", "growth.list_execution_commands", "growth.resolve_campaign_from_tracking"]) expect(byKey.get(key)?.output_trust, key).toBe("internal");
  });

  it("memory.search er BEVISST ikke i registeret (F3-2/SECFIX5) og er uendret", () => {
    const tools = new Set(EXTERNAL_TEXT_FIELDS.flatMap((f) => f.returned_by));
    expect(tools.has("memory.search")).toBe(false);
    expect(byKey.get("memory.search")?.output_trust).toBe("internal");
  });

  it("fail-closed: en `internal` lesing av et registrert felt gir brudd (tampered kopi)", () => {
    const tampered = defs.map((d) => (d.tool_id === "business" && d.action === "list_open_loops" ? { ...d, output_trust: "internal" as const } : d));
    expect(externalTextViolations(tampered)).toEqual([{ field: "business_open_loops.reason", tool: "business.list_open_loops", problem: "not_untrusted" }]);
  });

  it("fail-closed: en registrert lesing som ikke finnes (omdøpt/fjernet) eller som er en skriving gir brudd - testen blir ikke stille tom", () => {
    expect(externalTextViolations(defs.filter((d) => !(d.tool_id === "support" && d.action === "get_ticket")))).toContainEqual({ field: "support_tickets.subject", tool: "support.get_ticket", problem: "missing_definition" });
    const asWrite = defs.map((d) => (d.tool_id === "support" && d.action === "list_tickets" ? { ...d, capability_class: "B" as const } : d));
    expect(externalTextViolations(asWrite)).toContainEqual({ field: "support_tickets.subject", tool: "support.list_tickets", problem: "not_a_read" });
  });

  it("fiksrunde 2 (F5): status- og diagnoselesingene som kan gjengi eksterne feiltekster er `untrusted`, og feltene de returnerer er registrert", () => {
    const returnedBy = (field: string): readonly string[] => EXTERNAL_TEXT_FIELDS.find((f) => f.field === field)?.returned_by ?? [];
    // driftsstatusen gjengir hendelsestitler (maler som setter inn eksterne navn) og produsentenes siste feilmelding
    expect(returnedBy("incidents.title")).toEqual(["executive.get_infra_status"]);
    expect(returnedBy("incident_producer_runs.last_error")).toEqual(["executive.get_infra_status"]);
    // selvdiagnosen gjengir jobbenes siste feilmelding (`scheduled_jobs`-observasjonen)
    expect(returnedBy("scheduler_state.last_error")).toEqual(["executive.get_self_diagnosis"]);
    // tilkoblingenes helsedetalj (kuttet leverandørfeil) vises av BEGGE lesingene: samme data, samme tillit
    expect([...returnedBy("tool_gateway.health.detail")].sort()).toEqual(["executive.get_capability_status", "executive.get_connector_status"]);
    for (const key of ["executive.get_infra_status", "executive.get_connector_status", "executive.get_capability_status", "executive.get_self_diagnosis"]) {
      expect(byKey.get(key)?.capability_class, key).toBe("A");
      expect(byKey.get(key)?.output_trust, key).toBe("untrusted");
    }
    // kontroll: lesingene som gir tall og tilstandsord er uendret `internal` (ingen bred ommerking av executive)
    for (const key of ["executive.get_ai_mesh_status", "executive.get_slo_report", "executive.get_value_report", "executive.get_evolution_report", "executive.get_control_surface_status", "executive.get_delegation_board", "executive.get_pause_state"]) {
      expect(byKey.get(key)?.output_trust, key).toBe("internal");
    }
  });

  it("kontroll: kontrollsenter-lesingene som gir tall er fortsatt `internal` (ingen bred ommerking), og kun attention-lesingene og de fire status-/diagnoselesingene (F5) i executive er `untrusted`", () => {
    const executiveReads = defs.filter((d) => d.tool_id === "executive" && d.capability_class === "A");
    const untrusted = executiveReads.filter((d) => d.output_trust === "untrusted").map((d) => d.action).sort();
    expect(untrusted).toEqual(["get_attention_item", "get_attention_queue", "get_capability_status", "get_connector_status", "get_infra_status", "get_self_diagnosis"]);
    expect(byKey.get("executive.get_control_center")?.output_trust).toBe("internal");
    const situationUntrusted = defs.filter((d) => d.tool_id === "situations" && d.output_trust === "untrusted").map((d) => d.action);
    expect(situationUntrusted).toEqual(["get_queue"]);
  });

  it("alle re-markerte lesinger står fortsatt på chattens lese-nivå (ommerking endrer taint, ikke flaten)", () => {
    const readTier = new Set(CHAT_READ_TIER.map((g) => `${g.tool_id}.${g.action}`));
    for (const key of ["business.read_company_timeline", "business.list_open_loops", "support.get_ticket", "executive.get_attention_queue", "conversation_graph.read_identity_timeline"]) {
      expect(readTier.has(key), key).toBe(true);
    }
  });
});
