import { describe, expect, it } from "vitest";
import { CONTROL_CENTER_READ_TOOLS, ExecutiveService, ExecutiveTransport, executiveToolDefinitions, type ControlCenterId } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import {
  KnowledgeSearchTransport, MemorySearchTransport, firstWaveTools, homeAssistantTools, knowledgeToolDefinitions, memoryToolDefinitions, resolveModelToolSurface, selectSurfaceTools,
  type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { createControlCenterRegistry } from "../src/control-center/register.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-H3 (WPH2 INFO e, delvis): hverdagsord som «lease» (bil/leilighet) og «oppetid» (kurs) valgte tidligere Agent-/Drift-senterets lese-verktøy med flaggene PÅ. De to uttrykkene krever nå senter-/Jarvis-kontekst.
 * Ordene som eksisterende tester LÅSER som bevisste valg («hva ligger i karantene», «hvor mye spart tid har jeg», «hva er bruksfrekvens») er uendret (eierens avgjørelse; se runbook). Flagg AV: verktøyene finnes ikke og
 * utvalget er identisk med main (bevist av `wph1-flag-off-selection-baseline`).
 */
const ALL_CENTERS: ControlCenterId[] = CONTROL_CENTER_READ_TOOLS.map((t) => t.center);
const ownerOnly = createControlCenterRegistry({ authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-owner"] } });
function definitions(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return firstWaveTools({}, {
    additionalTools: [
      ...homeAssistantTools({ invoke: async () => ({}) } as never),
      ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw, { controlCenters: ownerOnly })), { controlCenters: ALL_CENTERS }),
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
const gw = { list: () => definitions() } as unknown as ToolGateway;
const surface = resolveModelToolSurface(gw, { includeChatReadTier: true });
const keys = (text: string): string[] => selectSurfaceTools("web_chat", text, surface).selected.map((m) => `${m.tool_id}.${m.action}`);
const AGENT = "executive.get_agent_center";
const OPS = "executive.get_operations_center";

describe("Agent-senteret: «lease» alene (bil, leilighet) velger ikke senteret", () => {
  it.each(["min lease på bilen går ut i mars", "kan jeg si opp leasen på leiligheten", "hva koster en lease for en elbil"])("«%s»", (text) => {
    expect(keys(text)).not.toContain(AGENT);
  });
  it.each(["vis agentsenteret", "hvilke agenter kjører", "vis utløpte leaser", "hvilke aktive leaser finnes", "agent-lease status", "lease for agentene"])("«%s» velger fortsatt senteret", (text) => {
    expect(keys(text)).toContain(AGENT);
  });
});

describe("Drift-senteret: «oppetid» alene (kurs, bokser) velger ikke senteret", () => {
  it.each(["jeg tok et oppetid-kurs i går", "oppetid i kurset var lang", "hvor lang oppetid har en lastebil"])("«%s»", (text) => {
    expect(keys(text)).not.toContain(OPS);
  });
  it.each(["vis driftssenteret", "hva er oppetiden til systemet", "jarvis oppetid siste uke", "hva er oppetidsprosenten", "oppetid for jarvis"])("«%s» velger fortsatt senteret", (text) => {
    expect(keys(text)).toContain(OPS);
  });
});
