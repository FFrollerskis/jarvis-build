import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import {
  KnowledgeSearchTransport, MemorySearchTransport, classCExtensionTools, cloudControlToolDefinitions, firstWaveTools, homeAssistantSituationReadTools, homeAssistantTools, knowledgeToolDefinitions, memoryToolDefinitions, applyIdempotencyDecisions, crmMergeToolDefinitions,
  type ToolDefinition, type ToolGateway, type ToolTransport
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../../src/run-rate.ts";
import { EvalLabTransport, evalLabToolDefinitions } from "../../src/eval-lab.ts";

/**
 * WP-T1: produksjonsregisteret slik komposisjonsroten bygger det (samme sammensetning som `part3-tool-manifest.test.ts` og `wpt1-idempotency-decisions.test.ts`): `firstWaveTools` + tilleggsdefinisjonene, stemplet med nøkkelkravet.
 * Delt av vaktene som trenger «hva er `required`» (kaller-vakten og beslutningsfixturen), slik at sammensetningen ikke kopieres.
 *
 * Hermetisk mot miljøet (WP-AUTH2b fiksrunde 1, A-L4): flagget `JARVIS_CLASS_C_PIPELINE` (`observe`/`enforce`) legger to utvidelsesverktøy til på slutten av `firstWaveTools()`. Dette er registeret med flagget AV (standard,
 * identisk med main), så `classCExtensions: false` er pinnet; de to flaggstyrte verktøyene står i `conditionalDefinitionsStamped()` (repoets konvensjon for familier som registreres kun med eget flagg).
 */
export function productionDefinitions(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return firstWaveTools({}, {
    classCExtensions: false,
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

/**
 * Definisjoner som registreres KUN med egne flagg og derfor ikke står i `firstWaveTools`, stemplet likt: skykontroll-skrivingene (docker/gce/cloudflare/langfuse/infisical/postgres_ops; klasse D = `required`), de to
 * lese-handlingene for hjem-broen (`JARVIS_SITUATION_HOME=on`; klasse A) og de to utvidelsesverktøyene for klasse C-adapterne (`JARVIS_CLASS_C_PIPELINE=observe|enforce`: `github.get_issue_comment` klasse A, `drive.untrash` klasse C).
 */
export function conditionalDefinitionsStamped(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return applyIdempotencyDecisions([
    ...cloudControlToolDefinitions(),
    ...homeAssistantSituationReadTools({ invoke: async () => ({}) } as never),
    // WP-AUTH2b (A-L4): utvidelsesverktøyene registreres kun med klasse C-flagget på (`classCExtensionsEnabled()`); stemplet her slik at hver av dem har en eksplisitt nøkkelkrav-beslutning.
    ...classCExtensionTools(() => ({ invoke: async () => ({}) }) as never),
    // WP-MC4a: «logg ut alle enheter» registreres KUN med JARVIS_MC_DEVICE_TRUST=observe|enforce (kun den ene handlingen; resten av familiene står i `productionDefinitions`).
    ...ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw), { deviceTrust: true }).filter((d) => d.action === "revoke_all_devices"),
    ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw)), { deviceTrust: true }).filter((d) => d.action === "revoke_all_devices"),
    // WP-AUTONOMY1: gi/gjenopprett autonomi registreres KUN med JARVIS_CONTROL_AUTONOMY_GRANT=on (kun de flaggstyrte handlingene; resten av familiene står i `productionDefinitions`).
    ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw)), { autonomyGrant: true }).filter((d) => d.action === "set_autonomy_binding" || d.action === "restore_autonomy_binding"),
    ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never), { autonomyGrant: true }).filter((d) => d.action === "restore_autonomy_policy"),
    // WP-JX4b: CRM-sammenslåingsverktøyene registreres KUN med JARVIS_CRM_IMPORT=on.
    ...crmMergeToolDefinitions({} as unknown as ToolTransport),
    // WP-EV4: eval-laboratoriet registreres KUN med JARVIS_EV_EVAL_RUNS=on.
    ...evalLabToolDefinitions(new EvalLabTransport({} as never, { person_id: "eier", tenant_ids: ["t"] }))
  ]);
}
