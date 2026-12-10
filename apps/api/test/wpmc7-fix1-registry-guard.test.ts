import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commsToolDefinitions } from "@jarvis/comms";
import {
  DIRECT_ROUTE_BRAKES, PC1_CROSS_ENTITY_ACTIONS, PC1_TARGET_TENANT_KEYS, SAFETY_SWITCH_ACTIONS, SAFETY_TIGHTENING_ACTIONS, isSafetySwitchAction, isSafetyTighteningAction
} from "@jarvis/contracts";
import { ALL_CONTROL_CENTER_IDS, ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GROWTH_WRITE_PROVIDERS, growthExperimentToolDefinitions, growthWriteConfigFromEnv, growthWriteToolDefinitions } from "@jarvis/growth";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationSignalsTransport, SituationsTransport, situationSignalsToolDefinitions, situationsToolDefinitions } from "@jarvis/situations";
import {
  KnowledgeSearchTransport, MemorySearchTransport, allMeshTools, carCriticalConfigFromEnv, carCriticalToolDefinitions, cloudControlToolDefinitions, firstWaveTools, homeAssistantTools,
  homeCriticalConfigFromEnv, homeCriticalToolDefinitions, knowledgeToolDefinitions, memoryToolDefinitions, type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";
import { STEP_UP_EXEMPT_ACTIONS, actionRequiresStepUp } from "../src/step-up.ts";

/**
 * WP-MC7 fiks-runde 1 (B-L1): PC-1 («kryss-enhet-grensen») er NAVNEBASERT: den ser kun de fem mål-tenant-nøklene på toppnivå (`PC1_TARGET_TENANT_KEYS`) og de seks reserverte `verktøy.handling`-navnene. Et fremtidig verktøy som tar en
 * tenant-/organisasjonsreferanse under et annet navn (`targetTenantId`, `org_id`, `to_organization`, en nøstet `destination.tenant_id` ...) ville IKKE blitt sett av PC-1 og kunne flyttet noe mellom to juridiske enheter uten å bli styrt.
 * Denne guarden går gjennom ALLE skjemanøkler (rekursivt) i de REELLE produksjonsdefinisjonene og feiler når en nøkkel som ligner på tenant/organisasjon IKKE er ett av:
 *   1. `tenant_id` på toppnivå (identitetens egen tenant; aldri en kryss-enhet-referanse), eller
 *   2. en av de fem PC-1-nøklene på toppnivå (da leser PC-1 den), eller
 *   3. en BEGRUNNET unntaksoppføring i `JUSTIFIED_EXCEPTIONS` under (nøkkel + verktøy + hvorfor den ikke er en tenant-referanse).
 * Å legge til et nytt verktøy med en slik nøkkel krever derfor et bevisst valg: gjør den til en PC-1-nøkkel (og la PC-1 styre den), eller begrunn unntaket her og i review.
 *
 * Kilden til definisjonene er `firstWaveTools(...)` + hver fabrikk `main.ts` spreder inn i `additionalTools` (kilde-vakten under feiler når main.ts får en fabrikk denne testen ikke kjenner), med tomme/stubbede transporter og ALLE flagg på,
 * slik at de flaggstyrte verktøyene også er med.
 *
 * FIKS-RUNDE 2 (D-497, dB-L2 og dB-L3 b) bruker SAMME definisjoner til to ting til: (C) en tripwire som feller en registrert handling (klasse B-D) med et brems- eller frigjøringsnavn som verken er en sikkerhetsbryter (`SAFETY_SWITCH_ACTIONS`) eller en BEGRUNNET unntaksoppføring, og som
 * låser at hver registerbaserte bryter fortsatt finnes med forventet klasse; (D) paritet mellom stramming (`SAFETY_TIGHTENING_ACTIONS`) og step-up-unntakene (`STEP_UP_EXEMPT_ACTIONS`, navnebasert), med begrunnede unntak i begge retninger.
 */

const TENANT_ORG_LIKE = /tenant|org/i;
/**
 * Skjemanøkler som ligner på tenant/organisasjon, men BEVISST ikke er en tenant-referanse. Nøkkel: `<tool_id>.<action>#<nøkkel>` (eksakt), verdi: hvorfor det ikke er en tenant-referanse. Et unntak som ikke lenger treffer feiler testen
 * (ingen døde unntak), og et nytt treff feiler til det enten blir en PC-1-nøkkel eller får en begrunnelse her.
 */
const JUSTIFIED_EXCEPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "comms.contacts_create#organization": "fritekst (maks 100 tegn): firmanavnet på kontaktkortet (leverandørens organizations[0].name), ikke en tenant-id; verdien tolkes aldri som en tenant",
  "comms.contacts_update#organization": "som contacts_create: kontaktkortets firmanavn (fritekst), ikke en tenant-referanse"
});

const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;

/** Alle fabrikkene `main.ts` spreder inn i `additionalTools`, og hvordan denne testen bygger dem (offline). */
const COVERED_FACTORIES: Readonly<Record<string, () => ToolDefinition[]>> = {
  homeAssistantTools: () => homeAssistantTools({ invoke: async () => ({}) } as never),
  situationsToolDefinitions: () => situationsToolDefinitions(new SituationsTransport({} as never, {} as never), { autonomyExpiry: true, autonomyScope: true }),
  executiveToolDefinitions: () => executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw)), {
    goldenSuite: true, autonomyRevoke: true, evolutionApproval: true, deviceTrust: true, controlCenters: [...ALL_CONTROL_CENTER_IDS]
  }),
  ownerControlsToolDefinitions: () => ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw), { deviceTrust: true }),
  governanceToolDefinitions: () => governanceToolDefinitions(new GovernanceTransport({} as never)),
  memoryToolDefinitions: () => memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
  knowledgeToolDefinitions: () => knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never), { claimWrites: true }),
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
  "personal.tools": () => [
    ...homeCriticalToolDefinitions({} as never, homeCriticalConfigFromEnv({})),
    ...carCriticalToolDefinitions({} as never, carCriticalConfigFromEnv({}))
  ]
};

function productionDefinitions(): ToolDefinition[] {
  const additional = Object.values(COVERED_FACTORIES).flatMap((build) => build());
  return firstWaveTools({}, { additionalTools: additional });
}

/** Alle navn i et JSON-skjema (parameternavn under `properties`, `required`-oppføringer) med dybde (0 = toppnivå). Går gjennom `items`/`anyOf`/`oneOf`/`allOf`/`additionalProperties`/`not` og alle andre objektverdier. */
function schemaNames(node: unknown, depth: number, out: Array<{ name: string; depth: number }>): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) schemaNames(child, depth, out);
    return;
  }
  const record = node as Record<string, unknown>;
  const properties = record["properties"];
  const isObjectWithProps = properties !== null && typeof properties === "object" && !Array.isArray(properties);
  if (isObjectWithProps) {
    for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
      out.push({ name, depth });
      schemaNames(child, depth + 1, out);
    }
  }
  if (Array.isArray(record["required"])) for (const name of record["required"]) if (typeof name === "string") out.push({ name, depth });
  for (const [key, child] of Object.entries(record)) {
    if (key === "properties" || key === "required" || key === "enum" || key === "default" || key === "example" || key === "examples") continue;
    schemaNames(child, depth, out);
  }
}

const defs = productionDefinitions();
const mappings = allMeshTools({ list: () => defs } as unknown as ToolGateway);
const PC1_KEYS = new Set<string>(PC1_TARGET_TENANT_KEYS);

describe("B-L1: ingen verktøyskjema har en tenant-/organisasjonsnøkkel PC-1 ikke ser", () => {
  it("registeret er bredt nok til at guarden betyr noe (alle fabrikkene bygget, mange definisjoner, kjente verktøy er med)", () => {
    expect(defs.length).toBeGreaterThan(450);
    const ids = new Set(defs.map((d) => d.tool_id));
    for (const id of ["finance", "owner_controls", "executive", "governance", "memory", "knowledge", "situations", "comms"]) expect(ids.has(id), id).toBe(true);
    // ingen duplikater i `tool_id:action` (samme invariant som ToolGateway.register)
    expect(new Set(defs.map((d) => `${d.tool_id}:${d.action}`)).size).toBe(defs.length);
    expect(mappings.length).toBe(defs.length);
  });

  it("hver nøkkel som ligner på tenant/org (utenom `tenant_id` på toppnivå) er en PC-1-nøkkel på toppnivå eller et begrunnet unntak", () => {
    const offenders: string[] = [];
    const usedExceptions = new Set<string>();
    let scanned = 0;
    for (const mapping of mappings) {
      const names: Array<{ name: string; depth: number }> = [];
      schemaNames(mapping.def.input_schema, 0, names);
      scanned += names.length;
      for (const { name, depth } of names) {
        if (!TENANT_ORG_LIKE.test(name)) continue;
        if (name === "tenant_id" && depth === 0) continue;
        if (PC1_KEYS.has(name) && depth === 0) continue;
        const key = `${mapping.tool_id}.${mapping.action}#${name}`;
        if (Object.hasOwn(JUSTIFIED_EXCEPTIONS, key)) { usedExceptions.add(key); continue; }
        offenders.push(`${key} (dybde ${depth})`);
      }
    }
    expect(scanned, "skjema-skanningen fant parameternavn").toBeGreaterThan(1500);
    expect(offenders).toEqual([]);
    // et unntak som ikke lenger treffer skal fjernes (ingen døde unntak)
    expect([...Object.keys(JUSTIFIED_EXCEPTIONS)].filter((key) => !usedExceptions.has(key))).toEqual([]);
  });

  it("de seks reserverte kryss-enhet-handlingene finnes ikke som verktøy i dag (PC-1 reserverer navnene; en fremtidig handling styres fra dag én)", () => {
    const keys = new Set(defs.map((d) => `${d.tool_id}.${d.action}`));
    for (const reserved of PC1_CROSS_ENTITY_ACTIONS) expect(keys.has(reserved), reserved).toBe(false);
  });

  it("detektoren selv: en skjemanøkkel som ligner på tenant/org på feil sted, med feil navn eller nøstet, blir funnet", () => {
    const names: Array<{ name: string; depth: number }> = [];
    schemaNames({
      type: "object",
      properties: {
        tenant_id: { type: "string" },
        target_tenant_id: { type: "string" },
        targetTenantId: { type: "string" },
        destination: { type: "object", properties: { tenant_id: { type: "string" }, org_id: { type: "string" } } },
        list: { type: "array", items: { type: "object", properties: { to_organization: { type: "string" } } } },
        either: { anyOf: [{ type: "object", properties: { recipient_org: { type: "string" } } }] }
      },
      required: ["tenant_id", "hidden_org"]
    }, 0, names);
    const hits = names.filter(({ name, depth }) => TENANT_ORG_LIKE.test(name) && !(name === "tenant_id" && depth === 0) && !(PC1_KEYS.has(name) && depth === 0)).map(({ name, depth }) => `${name}@${depth}`);
    // dybde teller `properties`-nøsting (en liste/`anyOf` legger ikke til dybde): `destination.tenant_id` og `list[].to_organization` ligger begge på dybde 1
    expect(hits.sort()).toEqual(["hidden_org@0", "org_id@1", "recipient_org@1", "targetTenantId@0", "tenant_id@1", "to_organization@1"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C. fiks-runde 2 (dB-L2): tripwire for brems- og frigjøringsnavn
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Navn som ser ut som en BREMSE eller en FRIGJØRING: leads regex (fiks-runde 2) pluss stopp-familien (`stop`, `halt`, `terminate`, `kill`, `cancel`, `deactivate`, `disable`, `block`, `unblock`, `isolate`, `shutdown`, `abort`). Kun klasse B-D vurderes: en lesing (klasse A) kan verken stramme eller frigjøre noe.
 * Et fremtidig verktøy med et slikt navn må klassifiseres med vilje: en sikkerhetsbryter (`SAFETY_SWITCH_ACTIONS` i kontraktene) eller en BEGRUNNET unntaksoppføring under.
 */
const BRAKE_RELEASE_NAME = /^(freeze|unfreeze|revoke|pause|unpause|resume|degrade|activate_kill|deactivate_kill|enable_.*kill|disable_.*kill|lock|unlock|quarantine|suspend|restore|stop|halt|terminate|kill|cancel|deactivate|disable|block|unblock|isolate|shutdown|abort)/;

const BRAKE_REASON = {
  physical: "fysisk lås (dør eller bil) i smarthus- og bilflaten: egen klasse D-rørledning (eier-kun, step-up, taint-grenser); handlingen virker i den fysiske verden og endrer ikke Jarvis' egen tilgang, autoritet eller kill switch",
  ads: "annonse- eller kampanjehandling hos en ekstern annonseleverandør (growth, eier-kun og step-up): forretningsdrift mot én kampanje, annonse eller ett nøkkelord, ikke en bremse på Jarvis' tilgang eller autoritet",
  finance_flow: "avbryter eller pauser én enkelt finansiell forretningshandling (betaling, innkjøp, forpliktelse) i økonomiflyten; kill switch, step-up og binding styrer den som annen finans, men den er ingen bryter på Jarvis' egen tilgang eller autoritet",
  vendor_binding: "fjerner en leverandørbinding eller et leverandørsamtykke i finansoppsettet (leverandørbinding, bankamtykke); frigjøring er en ny binding eller et nytt samtykke gjennom leverandørens egen flyt, ikke en bryter for Jarvis",
  account_admin: "kontoadministrasjon: kobler en kommunikasjonskonto fra Jarvis (klasse C, eier-kun); den raske bremsen for en connector er `freeze_connector`, og kill switchen stopper alt",
  infra_resource: "virker på én ekstern drifts- eller utviklingsressurs hos en leverandør (container, instans, kjøring, forespørsel, utrulling, arbeidsflyt); ikke en bremse på Jarvis' egen tilgang, og klasse-, step-up- og leverandørreglene gjelder som for enhver skrivehandling",
  biz_flow: "avbryter én planlagt forretningsoppfølging eller kommando (CRM-oppfølging, growth-kommando); intern forretningsflyt, ikke en bryter",
  task_cancel: "avbryter én bakgrunnsjobb eller agent (eier-kun via verktøydefinisjonens parameterAuthorizer, step-up-unntatt, ingen frigjøring); stopper én jobb, ikke Jarvis' tilgang eller autoritet. MULIG UTVIDELSE (forslag til lead): vurder den som containment"
} as const;
type BrakeReason = keyof typeof BRAKE_REASON;

/** `<tool_id>:<action>` -> grunnkategori. Hver oppføring er et BEVISST valg: handlingen ser ut som en bremse eller frigjøring, men berører ikke Jarvis' egen tilgang, autoritet eller kill switch. */
const BRAKE_NAME_EXCEPTIONS: Readonly<Record<string, BrakeReason>> = Object.freeze({
  "car:lock": "physical", "car:unlock": "physical", "home-assistant:lock_set": "physical",
  "growth_googleads:pause_ad": "ads", "growth_googleads:pause_ad_group": "ads", "growth_googleads:pause_campaign": "ads", "growth_googleads:pause_keyword": "ads",
  "growth_linkedin:pause_campaign": "ads", "growth_metaads:pause_ad": "ads", "growth_metaads:pause_ad_set": "ads", "growth_metaads:pause_campaign": "ads", "growth_tiktok:pause_campaign": "ads",
  "finance_spend:pause_recurring_commitment": "finance_flow", "finance_spend:resume_recurring_commitment": "finance_flow", "finance_spend:cancel_recurring_commitment": "finance_flow",
  "finance_spend:cancel_procurement_item": "finance_flow", "finance:cancel_payment_intent": "finance_flow", "finance_vipps:cancel_payment": "finance_flow",
  "finance:revoke_vendor_provider_binding": "vendor_binding", "finance_neonomics:revoke_consent": "vendor_binding",
  "comms:revoke_account": "account_admin",
  "docker:stop_container": "infra_resource", "gce:stop_instance": "infra_resource", "github:cancel_workflow_run": "infra_resource", "n8n:deactivate_workflow": "infra_resource",
  "postgres_ops:cancel_query": "infra_resource", "postgres_ops:terminate_backend": "infra_resource", "vercel:cancel_deployment": "infra_resource",
  "business:cancel_followup": "biz_flow", "growth:cancel_execution_command": "biz_flow",
  "executive:cancel_task": "task_cancel"
});

interface TripDef { readonly tool_id: string; readonly action: string; readonly capability_class: string }

/** Selve tripwiren som en ren funksjon (så den kan selvtestes med syntetiske definisjoner): hvilke klasse B-D-handlinger med brems-/frigjøringsnavn er verken bryter eller unntak, hvilke unntak er også brytere, og hvilke unntak treffer ingenting lenger. */
function brakeNameTripwire(definitions: readonly TripDef[], isSwitch: (key: string) => boolean, exceptions: Readonly<Record<string, string>>): { checked: number; unclassified: string[]; both: string[]; dead: string[] } {
  const matched = new Set(definitions.filter((d) => d.capability_class !== "A" && BRAKE_RELEASE_NAME.test(d.action)).map((d) => `${d.tool_id}:${d.action}`));
  return {
    checked: matched.size,
    unclassified: [...matched].filter((key) => !isSwitch(key) && !Object.hasOwn(exceptions, key)).sort(),
    both: Object.keys(exceptions).filter((key) => isSwitch(key)).sort(),
    dead: Object.keys(exceptions).filter((key) => !matched.has(key)).sort()
  };
}

/** Produksjonsklassen til HVER registerbaserte bryter (de tre direkte bremserutene er ikke registerverktøy). Håndskrevet: en endret klasse eller en omdøpt handling feller testen, og `classOf` i policytestene hviler på denne tabellen. */
const REGISTRY_SWITCH_CLASS: Readonly<Record<string, "A" | "B" | "C" | "D">> = Object.freeze({
  "owner_controls:activate_kill_switch": "D", "owner_controls:deactivate_kill_switch": "D", "executive:activate_kill_switch": "D", "executive:deactivate_kill_switch": "D",
  "executive:enable_finance_kill_switch": "D", "executive:disable_finance_kill_switch": "D", "finance:enable_kill_switch": "D", "finance:disable_kill_switch": "D",
  "owner_controls:get_control_state": "A", "executive:get_control_surface_status": "A", "situations:get_pause_state": "A", "finance:get_kill_switch": "A",
  "owner_controls:restore_credential": "C", "executive:restore_credential": "C",
  "owner_controls:freeze_connector": "C", "owner_controls:unfreeze_connector": "C", "owner_controls:revoke_credential": "C", "owner_controls:revoke_device": "C", "owner_controls:revoke_all_devices": "C",
  "executive:freeze_connector": "C", "executive:unfreeze_connector": "C", "executive:revoke_credential": "C", "executive:revoke_device": "C", "executive:revoke_all_devices": "C",
  "executive:pause_domain": "C", "executive:resume_domain": "C", "executive:revoke_autonomy_binding": "C",
  "situations:pause_domain": "C", "situations:unpause_domain": "C", "situations:pause_all": "C", "situations:unpause_all": "C",
  "finance_wallester:freeze_card": "B", "finance_wallester:unfreeze_card": "C"
});

describe("C (fiks-runde 2, dB-L2): hver registrert handling med brems- eller frigjøringsnavn er en sikkerhetsbryter eller et begrunnet unntak", () => {
  const isSwitchKey = (key: string): boolean => isSafetySwitchAction(...(key.split(":") as [string, string]));

  it("tripwiren over ALLE registrerte definisjoner: ingen uklassifisert handling, ingen unntak som også er en bryter, ingen døde unntak; antall sjekkede og unntak er pinnet", () => {
    const result = brakeNameTripwire(defs, isSwitchKey, BRAKE_NAME_EXCEPTIONS);
    expect(result.unclassified, "klassifiser disse: en bryter i `SAFETY_SWITCH_ACTIONS` eller et begrunnet unntak her").toEqual([]);
    expect(result.both, "et unntak kan ikke også være en bryter").toEqual([]);
    expect(result.dead, "et unntak som ikke lenger treffer skal fjernes").toEqual([]);
    // 31 unntak + de 29 registerbaserte klasse B-D-bryterne (alle har bremse- eller frigjøringsnavn; de fire lesingene er klasse A og vurderes ikke) = 60 sjekkede handlinger
    expect(Object.keys(BRAKE_NAME_EXCEPTIONS)).toHaveLength(31);
    expect(result.checked).toBe(60);
    for (const reason of Object.values(BRAKE_REASON)) expect(reason.length).toBeGreaterThan(80);
    for (const category of new Set(Object.values(BRAKE_NAME_EXCEPTIONS))) expect(Object.hasOwn(BRAKE_REASON, category), category).toBe(true);
    // hver kategori er brukt (ingen ubrukt begrunnelse)
    expect(new Set(Object.values(BRAKE_NAME_EXCEPTIONS))).toEqual(new Set(Object.keys(BRAKE_REASON)));
  });

  it("detektoren selv (syntetiske definisjoner): en ny `halt_all_agents` (klasse C) uten klassifisering, et unntak som også er en bryter og et dødt unntak blir funnet; en lesing (klasse A) med bremsenavn og en vanlig handling ignoreres", () => {
    const synthetic: TripDef[] = [
      { tool_id: "executive", action: "halt_all_agents", capability_class: "C" },
      { tool_id: "executive", action: "freeze_status", capability_class: "A" },
      { tool_id: "notes", action: "create_note", capability_class: "B" },
      { tool_id: "owner_controls", action: "freeze_connector", capability_class: "C" },
      { tool_id: "executive", action: "stop_everything", capability_class: "D" }
    ];
    const none = brakeNameTripwire(synthetic, (key) => key === "owner_controls:freeze_connector", { "executive:stop_everything": "x" });
    expect(none).toEqual({ checked: 3, unclassified: ["executive:halt_all_agents"], both: [], dead: [] });
    const dirty = brakeNameTripwire(synthetic, (key) => key === "owner_controls:freeze_connector" || key === "executive:stop_everything", { "executive:stop_everything": "x", "ghost:pause_all": "y" });
    expect(dirty.both).toEqual(["executive:stop_everything"]);
    expect(dirty.dead).toEqual(["ghost:pause_all"]);
    // regexen: kjente brems-/frigjøringsnavn treffer, vanlige navn gjør det ikke (ingen treff midt i et navn)
    for (const name of ["freeze_connector", "unfreeze_card", "revoke_device", "pause_all", "unpause_domain", "resume_domain", "degrade", "activate_kill_switch", "deactivate_kill_switch", "enable_finance_kill_switch", "disable_finance_kill_switch", "lock", "unlock_door", "quarantine_device", "suspend_account", "restore_credential", "stop_all", "halt", "terminate_backend", "cancel_task", "disable_feature", "block_sender", "isolate_host", "shutdown_now", "abort_run"]) {
      expect(BRAKE_RELEASE_NAME.test(name), name).toBe(true);
    }
    for (const name of ["create_note", "get_pause_state", "list_blocked", "send_email", "submit_payment_intent", "set_connector_credential", "attempt_recovery", "transition", "test_connector", "read_events", "enable_feature"]) {
      expect(BRAKE_RELEASE_NAME.test(name), name).toBe(false);
    }
  });

  it("hver registerbaserte bryter finnes i registeret med riktig klasse (33 nøkler; en omdøpt eller omklassifisert handling feller testen), og de tre direkte bremserutene finnes IKKE som verktøy", () => {
    const direct = new Set<string>(DIRECT_ROUTE_BRAKES);
    expect(Object.keys(REGISTRY_SWITCH_CLASS).sort()).toEqual(SAFETY_SWITCH_ACTIONS.filter((key) => !direct.has(key)).sort());
    expect(Object.keys(REGISTRY_SWITCH_CLASS)).toHaveLength(33);
    const byKey = new Map<string, ToolDefinition>(defs.map((d): [string, ToolDefinition] => [`${d.tool_id}:${d.action}`, d]));
    for (const [key, cls] of Object.entries(REGISTRY_SWITCH_CLASS)) expect(byKey.get(key)?.capability_class, key).toBe(cls);
    for (const key of DIRECT_ROUTE_BRAKES) expect(byKey.has(key), `${key} er en direkte rute, ikke et registerverktøy`).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D. fiks-runde 2 (dB-L3 b): stramming mot step-up-unntakene
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `STEP_UP_EXEMPT_ACTIONS` (`apps/api/src/step-up.ts`, endres IKKE her) er navnebasert og sier hvilke handlinger som «reduserer risiko og må virke selv under stress/redusert autentisering». Stramming (`SAFETY_TIGHTENING_ACTIONS`) bygger på samme prinsipp for policyens `min_auth_strength`.
 * Pariteten: (1) hver registrert handling med et step-up-unntatt NAVN er en stramming eller et begrunnet unntak, aldri en frigjøring; (2) hver stramming som IKKE har et unntatt navn har en begrunnelse (legacy step-up gjelder uendret); (3) en frigjøring er aldri step-up-unntatt.
 */
const STEP_UP_EXEMPT_NOT_SWITCH: Readonly<Record<string, string>> = Object.freeze({
  "executive:cancel_task": "avbryter én bakgrunnsjobb (eier-kun, step-up-unntatt fordi den STOPPER noe); ingen frigjøring, og Jarvis' tilgang eller autoritet berøres ikke. MULIG UTVIDELSE (forslag til lead): vurder den som containment",
  "executive:resolve_situation": "lukker en situasjon (løser et varsel); lav risiko og step-up-unntatt, men verken en stramming eller en frigjøring av Jarvis' bremser",
  "owner_controls:test_connector": "klasse A: tester en connector (probe/lesing); ingen bremse"
});

const TIGHTENING_WITHOUT_EXEMPT_NAME: Readonly<Record<string, string>> = Object.freeze({
  "finance:enable_kill_switch": "gjennomslaget bak `executive:enable_finance_kill_switch` (som ER step-up-unntatt): step-up er navnebasert på kontrollflatens handling, så finansverktøyet selv bærer ikke navnet",
  "infra:pause": "direkte policy-rute (ikke registerverktøy) som aldri kaller `stepUpDenial`: ruten har kun eier-porten i infra-modusen, så step-up-unntaket er uten betydning for den",
  "infra:degrade": "som `infra:pause`: direkte policy-rute uten step-up-kall",
  "owner_controls:revoke_credential": "kontrollsenteret krever step-up for tilbakekall av en credential (`actionRequiresStepUp`): legacy er uendret, v2 verken skjerper eller svekker det",
  "executive:revoke_credential": "som `owner_controls:revoke_credential`: legacy step-up gjelder uendret",
  "owner_controls:revoke_device": "enhetstilbakekall krever step-up i legacy (`step-up.ts`-hodet nevner enhetstilbakekall): uendret",
  "executive:revoke_device": "som `owner_controls:revoke_device`: legacy step-up gjelder uendret",
  "owner_controls:revoke_all_devices": "som `owner_controls:revoke_device` (tilbakekall av alle enheter): legacy step-up gjelder uendret",
  "executive:revoke_all_devices": "som `owner_controls:revoke_all_devices`: legacy step-up gjelder uendret",
  "executive:revoke_autonomy_binding": "tilbakekall av en autonomi-binding krever step-up i legacy (klasse C, `server.ts`): uendret",
  "situations:pause_all": "pause av ALLE domener står ikke i unntaksmengden (kun `pause_domain` gjør det): legacy step-up gjelder uendret. MULIG LEGACY-UTVIDELSE (forslag til lead): unnta `pause_all` i `step-up.ts`",
  "finance_wallester:freeze_card": "kortfrysing (spend-reduserende) har ingen kontrollflate-rute som sjekker step-up på navnet: legacy er uendret"
});

describe("D (fiks-runde 2, dB-L3 b): stramming og step-up-unntakene er konsistente, med begrunnede unntak i begge retninger", () => {
  const actionOf = (key: string): string => key.split(":")[1] as string;
  const tightening = new Set<string>(SAFETY_TIGHTENING_ACTIONS);

  it("unntaksmengden er nøyaktig disse syv navnene (en endring i `step-up.ts` krever en bevisst gjennomgang av stramming og frigjøring her)", () => {
    expect([...STEP_UP_EXEMPT_ACTIONS].sort()).toEqual(["activate_kill_switch", "cancel_task", "enable_finance_kill_switch", "freeze_connector", "pause_domain", "resolve_situation", "test_connector"]);
  });

  it("(1) hver registrert handling med et step-up-unntatt NAVN er en stramming ELLER et begrunnet unntak (aldri begge, aldri en frigjøring); ingen døde unntak", () => {
    const exemptKeys = defs.filter((d) => STEP_UP_EXEMPT_ACTIONS.has(d.action)).map((d) => `${d.tool_id}:${d.action}`).sort();
    const asTightening = exemptKeys.filter((key) => tightening.has(key));
    const asException = exemptKeys.filter((key) => Object.hasOwn(STEP_UP_EXEMPT_NOT_SWITCH, key));
    expect(asTightening.sort()).toEqual([
      "executive:activate_kill_switch", "executive:enable_finance_kill_switch", "executive:freeze_connector", "executive:pause_domain", "owner_controls:activate_kill_switch", "owner_controls:freeze_connector", "situations:pause_domain"
    ]);
    expect(asException.sort()).toEqual(["executive:cancel_task", "executive:resolve_situation", "owner_controls:test_connector"]);
    expect([...asTightening, ...asException].sort(), "alle registrerte step-up-unntatte handlinger er klassifisert").toEqual(exemptKeys);
    for (const key of exemptKeys) expect(tightening.has(key) && Object.hasOwn(STEP_UP_EXEMPT_NOT_SWITCH, key), `${key} kan ikke være begge`).toBe(false);
    for (const key of Object.keys(STEP_UP_EXEMPT_NOT_SWITCH)) {
      expect(exemptKeys, `${key} treffer en registrert, step-up-unntatt handling`).toContain(key);
      expect(isSafetySwitchAction(...(key.split(":") as [string, string])), `${key} er ikke en bryter`).toBe(false);
    }
  });

  it("(2) hver stramming UTEN et step-up-unntatt navn har en begrunnelse (legacy step-up gjelder uendret eller ruten har ingen); ingen døde rader; `actionRequiresStepUp` er sann for dem", () => {
    const withoutExemptName = [...SAFETY_TIGHTENING_ACTIONS].filter((key) => !STEP_UP_EXEMPT_ACTIONS.has(actionOf(key))).sort();
    expect(Object.keys(TIGHTENING_WITHOUT_EXEMPT_NAME).sort()).toEqual(withoutExemptName);
    for (const key of withoutExemptName) {
      expect(TIGHTENING_WITHOUT_EXEMPT_NAME[key]?.length, key).toBeGreaterThan(40);
      expect(actionRequiresStepUp(actionOf(key)), key).toBe(true);
      expect(isSafetyTighteningAction(...(key.split(":") as [string, string])), key).toBe(true);
    }
    // de to `infra`-radene er direkte ruter; resten er registerverktøy
    for (const key of withoutExemptName) expect(DIRECT_ROUTE_BRAKES.includes(key) || defs.some((d) => `${d.tool_id}:${d.action}` === key), key).toBe(true);
  });

  it("(3) en FRIGJØRING eller gjenoppretting (en bryter som ikke strammer og ikke er en lesing) er aldri step-up-unntatt: navnet står ikke i unntaksmengden", () => {
    const releases = SAFETY_SWITCH_ACTIONS.filter((key) => !tightening.has(key) && !actionOf(key).startsWith("get_"));
    expect(releases).toHaveLength(13);
    for (const key of releases) {
      expect(STEP_UP_EXEMPT_ACTIONS.has(actionOf(key)), key).toBe(false);
      expect(actionRequiresStepUp(actionOf(key)), key).toBe(true);
    }
  });
});

describe("B-L1: kilde-vakt: hver fabrikk main.ts spreder inn i additionalTools er dekket av guarden", () => {
  const mainSource = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");
  const start = mainSource.indexOf("additionalTools: [");
  const end = mainSource.indexOf("}))) toolGateway.register(tool);", start);

  it("blokken finnes og er avgrenset", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  /** Kilder i blokken som er VALG til en fabrikk (ikke en fabrikk selv); guarden slår valget på når den bygger fabrikken (`controlCenters`, `deviceTrust`). */
  const OPTION_SOURCES = ["controlCentersWithTools", "deviceTrust.tools"];

  it("sett av spredte fabrikker = nøyaktig de guarden bygger (en ny fabrikk i main.ts krever en bevisst oppføring i COVERED_FACTORIES)", () => {
    const block = mainSource.slice(start, end);
    const found = new Set<string>();
    for (const match of block.matchAll(/\b([A-Za-z0-9_]+(?:ToolDefinitions|Tools))\(/g)) found.add(match[1]!);
    for (const match of block.matchAll(/(?:\.\.\.|, )([A-Za-z0-9_]+)\.tools\b/g)) found.add(`${match[1]}.tools`);
    // valgkildene finnes fortsatt i blokken (en omdøpt kilde skal ikke stille falle ut av guarden) ...
    for (const option of OPTION_SOURCES) expect(found.has(option), option).toBe(true);
    // ... og det som gjenstår er nøyaktig fabrikkene guarden bygger
    expect([...found].filter((name) => !OPTION_SOURCES.includes(name)).sort()).toEqual(Object.keys(COVERED_FACTORIES).sort());
  });

  it("valgene guarden slår på finnes i fabrikkenes typer (executive: controlCenters/deviceTrust, owner_controls: deviceTrust)", () => {
    const executive = readFileSync(fileURLToPath(new URL("../../../modules/executive/src/transport.ts", import.meta.url)), "utf8");
    const owner = readFileSync(fileURLToPath(new URL("../../../modules/owner-controls/src/transport.ts", import.meta.url)), "utf8");
    for (const option of ["controlCenters?:", "deviceTrust?:", "goldenSuite?:", "autonomyRevoke?:", "evolutionApproval?:"]) expect(executive.includes(option), option).toBe(true);
    expect(owner.includes("deviceTrust?:")).toBe(true);
  });
});
