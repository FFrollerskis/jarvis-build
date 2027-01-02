import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import {
  ExpertPackTransport, KnowledgeSearchTransport, MemorySearchTransport, crmMergeToolDefinitions, expertToolDefinitions, firstWaveTools, homeAssistantTools, knowledgeToolDefinitions, memoryToolDefinitions,
  type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../../src/run-rate.ts";

/**
 * WP-SECFIX1: produksjonsregisteret slik komposisjonsroten bygger det (første bølge + Home Assistant + executive med ALLE per-senter lese-verktøy + owner_controls + governance + situations + minne + kunnskap + ekspertoppslag + delegering + run-rate),
 * uten nettverk. Delt av registertestene (ekstern tekst, dekningskontroll) slik at sammensetningen ikke kopieres.
 */
export const ALL_CONTROL_CENTERS = ["finance", "memory", "agent", "operations", "value", "privacy", "security", "evolution"] as const;

export function secfix1ProductionDefinitions(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return firstWaveTools({}, {
    additionalTools: [
      ...homeAssistantTools({ invoke: async () => ({}) } as never),
      ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw)), { controlCenters: ALL_CONTROL_CENTERS }),
      ...ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw)),
      ...governanceToolDefinitions(new GovernanceTransport({} as never)),
      ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never)),
      ...memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
      ...knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never)),
      ...expertToolDefinitions(new ExpertPackTransport({} as never)),
      ...tasksDelegateToolDefinitions(new TasksDelegateTransport({} as never, {} as never)),
      ...runRateToolDefinitions(new RunRateTransport({} as never)),
      // WP-JX4b: registreres bak JARVIS_CRM_IMPORT, men står på lese- og handlingsnivået og må derfor være med i dekningen.
      ...crmMergeToolDefinitions({ invoke: async () => ({}) } as never)
    ]
  });
}
