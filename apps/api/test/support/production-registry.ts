import { commsToolDefinitions } from "@jarvis/comms";
import { ALL_CONTROL_CENTER_IDS, ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GROWTH_WRITE_PROVIDERS, growthExperimentToolDefinitions, growthWriteConfigFromEnv, growthWriteToolDefinitions } from "@jarvis/growth";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationSignalsTransport, SituationsTransport, situationSignalsToolDefinitions, situationsToolDefinitions } from "@jarvis/situations";
import { telephonyToolDefinitions } from "@jarvis/telephony";
import {
  ExpertPackTransport, KnowledgeSearchTransport, MemorySearchTransport, carCriticalConfigFromEnv, carCriticalToolDefinitions, cloudControlToolDefinitions, expertToolDefinitions, firstWaveTools,
  homeAssistantTools, homeCriticalConfigFromEnv, homeCriticalToolDefinitions, knowledgeToolDefinitions, memoryToolDefinitions, crmMergeToolDefinitions, type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../../src/run-rate.ts";
import { EvalLabTransport, evalLabToolDefinitions } from "../../src/eval-lab.ts";

/**
 * De REELLE produksjonsdefinisjonene (`firstWaveTools(...)` + hver fabrikk `main.ts` spreder inn i `additionalTools`), bygget offline med tomme/stubbede transporter og ALLE flagg på, slik at de flaggstyrte verktøyene også er med.
 * Flyttet hit fra `wpmc7-fix1-registry-guard.test.ts` (WP-SECFIX6, R8/R15) slik at ALLE registervaktene deler ÉN liste: kilde-vakten i den testen feiler når `main.ts` får en fabrikk denne listen ikke kjenner, og da er hver vakt som bygger på
 * listen dekket samtidig. Innholdet er ordrett det samme som før flyttingen.
 */
export const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;

/** Alle fabrikkene `main.ts` spreder inn i `additionalTools`, og hvordan guardene bygger dem (offline). */
export const COVERED_FACTORIES: Readonly<Record<string, () => ToolDefinition[]>> = {
  homeAssistantTools: () => homeAssistantTools({ invoke: async () => ({}) } as never),
  // WP-JX4b: registreres kun med JARVIS_CRM_IMPORT=on (her: alle flagg på).
  crmMergeToolDefinitions: () => crmMergeToolDefinitions({ invoke: async () => ({}) } as never),
  situationsToolDefinitions: () => situationsToolDefinitions(new SituationsTransport({} as never, {} as never), { autonomyExpiry: true, autonomyScope: true, autonomyGrant: true }),
  executiveToolDefinitions: () => executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw)), {
    goldenSuite: true, autonomyRevoke: true, autonomyGrant: true, evolutionApproval: true, deviceTrust: true, controlCenters: [...ALL_CONTROL_CENTER_IDS]
  }),
  ownerControlsToolDefinitions: () => ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw), { deviceTrust: true }),
  governanceToolDefinitions: () => governanceToolDefinitions(new GovernanceTransport({} as never)),
  memoryToolDefinitions: () => memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
  knowledgeToolDefinitions: () => knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never), { claimWrites: true }),
  // WP-EX1: ekspertoppslaget (fabrikken i main.ts er av uten JARVIS_EXPERT_LOOKUP og vakten); her bygges definisjonene direkte.
  expertLookupTools: () => expertToolDefinitions(new ExpertPackTransport({} as never)),
  tasksDelegateToolDefinitions: () => tasksDelegateToolDefinitions(new TasksDelegateTransport({} as never, {} as never)),
  runRateToolDefinitions: () => runRateToolDefinitions(new RunRateTransport({} as never)),
  cloudControlToolDefinitions: () => cloudControlToolDefinitions({ cloudflare: {} as never, langfuse: {} as never, infisical: {} as never, postgres_ops: {} as never }, {}),
  growthWriteToolDefinitions: () => growthWriteToolDefinitions(
    growthWriteConfigFromEnv({ JARVIS_GROWTH_WRITE_PLATFORMS: GROWTH_WRITE_PROVIDERS.join(",") }),
    Object.fromEntries(GROWTH_WRITE_PROVIDERS.map((provider) => [provider, {} as never]))
  ),
  growthExperimentToolDefinitions: () => growthExperimentToolDefinitions({} as never),
  "situationSignals.tools": () => situationSignalsToolDefinitions(new SituationSignalsTransport({} as never), { feedback: true }),
  "commsRuntime.tools": () => commsToolDefinitions({ transport: {} as never, store: {} as never, vendorReads: true, calls: true, contacts: true, meetings: true }),
  // WP-JX5a: alle telefonihandlingene (også de utgående, som kun finnes med ringing på).
  "telephonyRuntime.tools": () => telephonyToolDefinitions({ transport: {} as never, outbound: {} as never }),
  "personal.tools": () => [
    ...homeCriticalToolDefinitions({} as never, homeCriticalConfigFromEnv({})),
    ...carCriticalToolDefinitions({} as never, carCriticalConfigFromEnv({}))
  ],
  "evalLab.tools": () => evalLabToolDefinitions(new EvalLabTransport({} as never, { person_id: "eier", tenant_ids: ["t"] }))
};

export function productionDefinitions(): ToolDefinition[] {
  const additional = Object.values(COVERED_FACTORIES).flatMap((build) => build());
  return firstWaveTools({}, { additionalTools: additional });
}
