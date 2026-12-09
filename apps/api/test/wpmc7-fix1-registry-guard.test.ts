import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commsToolDefinitions } from "@jarvis/comms";
import { PC1_CROSS_ENTITY_ACTIONS, PC1_TARGET_TENANT_KEYS } from "@jarvis/contracts";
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
