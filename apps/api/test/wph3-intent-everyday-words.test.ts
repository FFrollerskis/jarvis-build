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
 * WP-H3 fiksrunde 1 (D5, review A-L5/B-5): WPH2 INFO e (hverdagsord som «lease» og «oppetid» i intent-uttrykkene for Agent-/Drift-senteret) er `DEFERRED` - IKKE løst av H3.
 * Den første innsnevringen av `AGENT_CENTER_INTENT`/`OPERATIONS_CENTER_INTENT` er TATT TILBAKE: `modules/tool-gateway/src/turn-context.ts` er byte-lik main. Grunn: endringen var ikke styrt av H3-flaggene (verktøyvalget
 * endret seg også med alle H3-flagg AV, så «flagg AV = main» gjaldt ikke), og den mistet formuleringer som er ønsket («hvordan er oppetiden», «sjekk oppetiden», «jarvis sin oppetid»). En smal port som bevarer treffsikkerheten
 * uten hverdagsordene er et eget arbeidspakke- og eierspørsmål (se runbook, INFO e).
 * Denne filen er derfor kun (a) en REGRESJONSVAKT: eksplisitte formuleringer SKAL fortsatt velge senteret (en framtidig innsnevring må bevare dem), og (b) `todo`-oppføringer som dokumenterer den ÅPNE forbedringen uten å påstå
 * noen atferd som ikke finnes. Flagg AV: verktøyene finnes ikke og utvalget er identisk med main (bevist av `wph1-flag-off-selection-baseline`).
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

describe("Agent-senteret: eksplisitte formuleringer velger senteret (regresjonsvakt for en framtidig innsnevring)", () => {
  it.each(["vis agentsenteret", "hvilke agenter kjører", "vis utløpte leaser", "hvilke aktive leaser finnes", "agent-lease status", "lease for agentene", "job lease"])("«%s» velger senteret", (text) => {
    expect(keys(text)).toContain(AGENT);
  });
  // ÅPEN forbedring (DEFERRED, WPH2 INFO e): i dag velger også en hverdagsbruk («min lease på bilen går ut i mars») senteret når senterflaggene er PÅ. Ingen atferd påstås her.
  it.todo("«lease» alene (bil, leilighet) bør IKKE velge Agent-senteret - ÅPEN forbedring (INFO e, DEFERRED), må bevare formuleringene over");
});

describe("Drift-senteret: eksplisitte formuleringer velger senteret (regresjonsvakt for en framtidig innsnevring)", () => {
  it.each([
    "vis driftssenteret", "hva er oppetiden til systemet", "jarvis oppetid siste uke", "hva er oppetidsprosenten", "oppetid for jarvis", "hvordan er oppetiden", "sjekk oppetiden", "hva er oppetid i prosent", "jarvis sin oppetid", "har tjenesten hatt god oppetid"
  ])("«%s» velger senteret", (text) => {
    expect(keys(text)).toContain(OPS);
  });
  // ÅPEN forbedring (DEFERRED, WPH2 INFO e): i dag velger også «oppetid» i en annen sammenheng (kurs, lastebil) senteret når senterflaggene er PÅ. Ingen atferd påstås her.
  it.todo("«oppetid» alene (kurs, bokser) bør IKKE velge Drift-senteret - ÅPEN forbedring (INFO e, DEFERRED), må bevare formuleringene over");
});
