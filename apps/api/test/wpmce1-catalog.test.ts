import { describe, expect, it } from "vitest";
import { PROVIDER_CREDENTIAL_REFS } from "@jarvis/comms";
import { deriveInventory, type ConnectionFact, type InventoryFacts } from "@jarvis/empire-runtime";
import { CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, type ToolDefinition } from "@jarvis/tool-gateway";
import { classDReachableConnectorIds, empireConnectorCatalog } from "../src/empire-catalog.ts";
import { COVERED_FACTORIES, productionDefinitions } from "./support/production-registry.ts";

/**
 * WP-MCE1: connector-katalogen bak nivåberegningen må aldri undervurdere hva en tilkobling kan. Et verktøy som velger leverandøren ved kjøring (`connector_ids_for`) eier ingen connector i registeret, så uten denne regelen
 * ville comms, telefoni og bankbetaling gitt klasse C eller lavere for en connector et klasse D-verktøy kan nå. Drifttesten lister ALLE slike klasse D-verktøy fra de REELLE produksjonsdefinisjonene: et nytt verktøy eller en ny
 * leverandør feller den til katalogen dekker det.
 */
const definitions = productionDefinitions();
const catalog = empireConnectorCatalog();
const registryIds = new Set(CONNECTOR_REGISTRY.map((connector) => connector.id));
const candidateRefs = new Set<string>([
  ...CONNECTOR_REGISTRY.flatMap((connector) => [...connector.credential_refs, ...(connector.optional_credential_refs ?? [])]),
  ...definitions.flatMap((definition) => (definition.credential_ref === undefined ? [] : [definition.credential_ref])),
  ...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS),
  ...Object.values(PROVIDER_CREDENTIAL_REFS)
]);
/** Det verktøyet SELV erklærer. Frys-dekningen (`withFreezeCoverage`) legger i tillegg connectoren bak en fast credential inn i `connector_ids_for`; den klassen dekkes av credential-testen nederst. */
const declaredBy = (definition: ToolDefinition) => definition.declared_connector_ids_for ?? definition.connector_ids_for;
const reachedBy = (definition: ToolDefinition): string[] => [...new Set([...candidateRefs].flatMap((ref) => declaredBy(definition)?.(ref) ?? []))].sort();
const reaching = definitions.filter((definition) => definition.capability_class === "D" && reachedBy(definition).length > 0);
const reached = new Set(reaching.flatMap(reachedBy));

describe("MCE1 drift: klasse D-verktøy som velger connector ved kjøring", () => {
  it("verktøyene er nøyaktig disse (et nytt verktøy må vurderes mot katalogen)", () => {
    expect(reaching.map((definition) => `${definition.tool_id}.${definition.action}`).sort()).toEqual([
      "car.charge_set", "car.climate_set", "car.lock", "car.unlock",
      "comms.delete_message", "comms.send", "comms.start_call",
      "finance.submit_payment_intent", "finance_stripe.submit_refund", "finance_vipps.submit_capture", "finance_vipps.submit_refund",
      "growth_googleads.enable_ad", "growth_googleads.enable_ad_group", "growth_googleads.enable_campaign", "growth_googleads.remove_campaign", "growth_googleads.remove_keyword",
      "growth_googleads.set_ad_group_bid", "growth_googleads.set_campaign_budget",
      "growth_metaads.delete_campaign", "growth_metaads.enable_ad", "growth_metaads.enable_ad_set", "growth_metaads.enable_campaign", "growth_metaads.set_ad_set_bid", "growth_metaads.set_ad_set_budget",
      "home-assistant.critical_alarm", "home-assistant.critical_climate_mode", "home-assistant.critical_cover", "home-assistant.critical_lock",
      "home-assistant.critical_scene", "home-assistant.critical_script", "home-assistant.critical_switch", "home-assistant.critical_valve",
      "telephony.place_call"
    ].sort());
  });

  it("klasse D-verktøy som velger connector, men ikke oppgir noen, bruker heller ingen credential som en registrert connector eier", () => {
    const owned = new Set(CONNECTOR_REGISTRY.flatMap((connector) => [...connector.credential_refs, ...(connector.optional_credential_refs ?? [])]));
    // Rå fabrikker, uten dekningen: bare der vises det om verktøyet selv erklærte et valg. Klasse D-verktøyene i `firstWaveTools` som erklærer et, oppgir alle en id og står i listen over.
    const raw = Object.values(COVERED_FACTORIES).flatMap((build) => build());
    const silent = raw.filter((definition) => definition.capability_class === "D" && definition.connector_ids_for !== undefined && reachedBy(definition).length === 0);
    expect(silent.length).toBeGreaterThan(0);
    for (const definition of silent) expect(owned.has(definition.credential_ref ?? ""), `${definition.tool_id}.${definition.action}`).toBe(false);
  });

  it("hver registrert connector de kan nå har klasse D i katalogen", () => {
    const registered = [...reached].filter((id) => registryIds.has(id)).sort();
    expect(registered).toEqual(["discord", "fiken", "home_assistant", "microsoft_outlook", "neonomics", "slack", "stripe", "telnyx", "twilio", "vipps", "whatsapp"]);
    for (const id of registered) expect(catalog.get(id)?.max_class, id).toBe("D");
  });

  it("ID-ene uten registeroppføring er nøyaktig disse: de kan ikke registreres som tilkobling (ukjent connector avvises, uavklart)", () => {
    expect([...reached].filter((id) => !registryIds.has(id)).sort()).toEqual(["car", "googleads", "metaads"]);
  });

  it("comms, telefoni og finans velger leverandør ved kjøring: katalogen tar dem fra de samme funksjonene", () => {
    expect([...classDReachableConnectorIds()].sort()).toEqual(["discord", "fiken", "microsoft_outlook", "neonomics", "slack", "stripe", "telnyx", "twilio", "vipps", "whatsapp"]);
  });
});

/**
 * Katalogen leser klassene av connector-verktøyene (`productionConnectorDefinitions()`), ikke av alt api-et legger til. Et nytt klasse C/D-verktøy utenfor det speilet, med en credential en registrert connector eier, ville gitt
 * connectoren for lav klasse: denne sjekken går over ALLE reelle produksjonsdefinisjoner. Unntakene er den dokumenterte delte Google-credential-en (runbook §3): `google_calendar` eier tokenet Drive-verktøyene også bruker.
 */
const SHARED_CREDENTIAL_GAPS = [
  "drive.create_permission:google_calendar", "drive.delete_permanent:google_calendar", "drive.delete_permission:google_calendar", "drive.update_permission:google_calendar"
];

describe("MCE1 drift: klasse C/D-verktøy med fast credential", () => {
  it("hver registrert connector som eier credential-en har minst verktøyets klasse, bortsett fra nøyaktig de dokumenterte unntakene", () => {
    const order = { none: 0, A: 1, B: 2, C: 3, D: 4 } as const;
    const short: string[] = [];
    let compared = 0;
    for (const definition of definitions) {
      const ref = definition.credential_ref;
      if ((definition.capability_class !== "C" && definition.capability_class !== "D") || ref === undefined) continue;
      for (const connector of CONNECTOR_REGISTRY) {
        if (![...connector.credential_refs, ...(connector.optional_credential_refs ?? [])].includes(ref)) continue;
        compared += 1;
        const max = catalog.get(connector.id)?.max_class ?? "none";
        if (order[max] < order[definition.capability_class]) short.push(`${definition.tool_id}.${definition.action}:${connector.id}`);
      }
    }
    expect(compared, "sjekken sammenligner faktisk noe").toBeGreaterThan(50);
    expect(short.sort()).toEqual(SHARED_CREDENTIAL_GAPS);
  });
});

const EMPTY: InventoryFacts = {
  lifecycle_state: "active", connections: [], bank_consent_scopes: [], bank_accounts: false, payment_cards: false, payment_intents: false, payment_bindings: false, outbound_accounts: false,
  customer_records: false, contract_records: false, recovery_secrets: false, non_owner_members: false
};
const derive = (connection: Partial<ConnectionFact> & Pick<ConnectionFact, "connector_id">) =>
  deriveInventory("t-a", { ...EMPTY, connections: [{ mode: "organization_owned", data_class: "PUBLIC_OR_LOW_SENSITIVITY", ...connection }] }, catalog);

describe("MCE1 katalogen gir riktig nivå for de virkelige connectorene", () => {
  it("en privat Slack-tilkobling gir T3 (klasse D-sending), Neonomics gir betalingsevne, og en modell-connector har ingen verktøy", () => {
    const slack = derive({ connector_id: "slack", data_class: "PRIVATE" });
    expect(slack).toMatchObject({ ok: true, floor: "T3", inputs: { authority_class: "D" } });
    const bank = derive({ connector_id: "neonomics", mode: "restricted_finance", data_class: "SECRET_RESTRICTED" });
    expect(bank.ok && bank.inputs.resources).toEqual(["business_app", "financial_read", "payment_write"]);
    expect(catalog.get("openai")?.max_class).toBe("none");
  });

  it("Vercel er et produksjonssystem uten klasse D-verktøy: T2 for lite følsomme data", () => {
    expect(catalog.get("vercel")?.max_class).not.toBe("D");
    expect(derive({ connector_id: "vercel" })).toMatchObject({ ok: true, floor: "T2" });
  });
});
