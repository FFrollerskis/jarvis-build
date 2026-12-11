import { describe, expect, it } from "vitest";
import { CONNECTION_CONNECTOR_ID_RE, connectorIdsForCall, connectorToolIds, validateConnectionRegistration } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { CONNECTOR_REGISTRY, firstWaveTools } from "@jarvis/tool-gateway";
import { connectorCatalogEntries, connectorCatalogFromRegistry } from "../src/connections-catalog.ts";

/**
 * WP-MC6a (K4, A1): connector-katalogen bygget av det EKSISTERENDE connector-registeret. Mot den ekte listen (ingen ny liste å holde i takt):
 *  - hver connector er med, med påkrevde OG valgfrie credential-NAVN og verktøy-id-ene live-testen bruker (aldri verdier);
 *  - hver connector-id kan registreres (mønsteret) og katalogen avviser ingen;
 *  - delte refs (kalender/disk) skilles på verktøyet; interne markører treffer aldri;
 *  - hvert førstebølge-verktøy med en leverandør-ref treffer NØYAKTIG én connector (ingen tvetydighet), og de som ikke gjør det er en kjent, navngitt liste (interne markører, og fire verktøy uten connector-oppføring): drift i registeret feiler testen.
 */
const catalog = connectorCatalogFromRegistry();

describe("A: katalogen er bygget av registeret", () => {
  it("én oppføring per connector (ingen duplikat), kategorien følger registeret, og navnene er kun NAVN (store bokstaver/understrek)", () => {
    expect(catalog.entries.size).toBe(CONNECTOR_REGISTRY.length);
    expect(CONNECTOR_REGISTRY.length).toBeGreaterThan(50);
    for (const connector of CONNECTOR_REGISTRY) {
      const entry = catalog.entries.get(connector.id);
      expect(entry, connector.id).toBeDefined();
      expect(entry!.category).toBe(connector.category);
      for (const ref of entry!.credential_refs) expect(ref, `${connector.id}:${ref}`).toMatch(/^[A-Z][A-Z0-9_]{2,80}$/);
      expect(new Set(entry!.credential_refs).size).toBe(entry!.credential_refs.length);
      expect(entry!.credential_refs).toEqual(expect.arrayContaining([...connector.credential_refs, ...(connector.optional_credential_refs ?? [])]));
      expect(entry!.tool_ids).toContain(connector.id);
      if (connector.live_test !== undefined) expect(entry!.tool_ids).toContain(connector.live_test.tool_id);
    }
  });

  it("hver connector-id kan registreres (mønsteret), og finans-connectorene er finanskategori (kun restricted_finance)", () => {
    for (const connector of CONNECTOR_REGISTRY) expect(CONNECTION_CONNECTOR_ID_RE.test(connector.id), connector.id).toBe(true);
    const input = (id: string, mode: string, dataClass: string) => ({ tenant_id: "tenant-a", environment: "prod", mode, connector_id: id, account_label: "main_one", data_class: dataClass });
    for (const id of ["fiken", "stripe", "vipps", "neonomics", "wallester"]) {
      expect(catalog.entries.get(id)!.category).toBe("finance");
      expect(validateConnectionRegistration(input(id, "restricted_finance", "SECRET_RESTRICTED"), catalog).ok, id).toBe(true);
      expect(validateConnectionRegistration(input(id, "organization_owned", "SECRET_RESTRICTED"), catalog).ok, id).toBe(false);
    }
    expect(validateConnectionRegistration(input("slack", "organization_owned", "BUSINESS_CONFIDENTIAL"), catalog).ok).toBe(true);
    expect(validateConnectionRegistration(input("slack", "restricted_finance", "SECRET_RESTRICTED"), catalog).ok).toBe(false);
    expect(validateConnectionRegistration(input("not_a_connector", "organization_owned", "BUSINESS_CONFIDENTIAL"), catalog).ok).toBe(false);
  });

  it("den interne markøren treffer aldri en connector, og katalogen bygges rent (tom/ukjent registerlinje er en feil, ikke en stille hopp)", () => {
    expect(catalog.internal_refs.has(BUSINESS_INTERNAL_CREDENTIAL_REF)).toBe(true);
    expect(connectorIdsForCall(catalog, { tool_id: "business", credential_ref: BUSINESS_INTERNAL_CREDENTIAL_REF })).toEqual([]);
    expect(connectorIdsForCall(catalog, { tool_id: "slack", credential_ref: BUSINESS_INTERNAL_CREDENTIAL_REF })).toEqual([]);
    expect(() => connectorCatalogFromRegistry([...CONNECTOR_REGISTRY, CONNECTOR_REGISTRY[0]!])).toThrow("connector_catalog_duplicate_id");
    expect(connectorCatalogEntries([]).length).toBe(0);
  });
});

describe("B: oppslag per kall", () => {
  it("kalender og disk deler JARVIS_GOOGLE_TOKEN og skilles på verktøyet; ukjent verktøy på den delte refen gir begge (fail closed)", () => {
    expect(connectorIdsForCall(catalog, { tool_id: "calendar", credential_ref: "JARVIS_GOOGLE_TOKEN" })).toEqual(["google_calendar"]);
    expect(connectorIdsForCall(catalog, { tool_id: "drive", credential_ref: "JARVIS_GOOGLE_TOKEN" })).toEqual(["google_drive"]);
    expect(connectorIdsForCall(catalog, { tool_id: "something_else", credential_ref: "JARVIS_GOOGLE_TOKEN" })).toEqual(["google_calendar", "google_drive"]);
    expect(connectorToolIds(catalog, "google_calendar")).toEqual(expect.arrayContaining(["google_calendar", "calendar"]));
    expect(connectorToolIds(catalog, "gmail")).toEqual(expect.arrayContaining(["gmail", "email"]));
    expect(connectorToolIds(catalog, "no_such_connector")).toEqual([]);
  });

  it("en ref uten connector faller tilbake på verktøyet (hjemmeassistent: tool-id med bindestrek), og ingenting treffer for ukjent verktøy og ukjent ref", () => {
    expect(connectorIdsForCall(catalog, { tool_id: "home-assistant", credential_ref: "JARVIS_HA_TOKEN" })).toEqual(["home_assistant"]);
    expect(connectorIdsForCall(catalog, { tool_id: "cloudflare", credential_ref: "JARVIS_SOMETHING_ELSE" })).toEqual(["cloudflare"]);
    expect(connectorIdsForCall(catalog, { tool_id: "nonexistent_tool", credential_ref: "JARVIS_NOT_IN_CATALOG" })).toEqual([]);
  });

  it("alle førstebølge-verktøy: de med en leverandør-ref treffer NØYAKTIG én connector; unntakene er en kjent, navngitt liste", () => {
    const none = new Set<string>();
    const ambiguous: string[] = [];
    for (const tool of firstWaveTools()) {
      const ids = connectorIdsForCall(catalog, { tool_id: tool.tool_id, credential_ref: tool.credential_ref });
      if (ids.length === 0) none.add(`${tool.tool_id}:${tool.credential_ref}`);
      else if (ids.length > 1) ambiguous.push(`${tool.tool_id}:${tool.credential_ref}->${ids.join("|")}`);
    }
    expect(ambiguous).toEqual([]);
    // Interne markører (forretningsdomenet: styres aldri av en leverandørtilkobling) og FIRE verktøy som mangler en connector-oppføring i registeret (googleads, metaads, docker, gce):
    // de kan ikke registreres som tilkoblinger (connector_unknown) og går legacy. Skal de styres, må de få en oppføring i connector-registeret (egen pakke; DEFERRED i rapporten).
    const external = [...none].filter((x) => !x.endsWith(`:${BUSINESS_INTERNAL_CREDENTIAL_REF}`)).sort();
    expect(external).toEqual(["docker:JARVIS_DOCKER_BIN", "gce:JARVIS_GOOGLE_CLOUD_REFRESH_TOKEN", "googleads:JARVIS_GOOGLE_ADS_REFRESH_TOKEN", "metaads:JARVIS_META_ADS_ACCESS_TOKEN"]);
    const internal = [...none].filter((x) => x.endsWith(`:${BUSINESS_INTERNAL_CREDENTIAL_REF}`));
    expect(internal.length).toBeGreaterThan(5);
  });

  it("finansverktøyene styres via den LØSTE refen (statisk ref er den interne markøren; resolveren velger leverandørens ref per kall)", () => {
    for (const [tool, ref, connector] of [["finance_stripe", "JARVIS_STRIPE_SECRET_KEY", "stripe"], ["finance_vipps", "JARVIS_VIPPS_CLIENT_SECRET", "vipps"], ["finance_neonomics", "JARVIS_NEONOMICS_CLIENT_SECRET", "neonomics"], ["finance_wallester", "JARVIS_WALLESTER_API_KEY", "wallester"]] as const) {
      expect(connectorIdsForCall(catalog, { tool_id: tool, credential_ref: ref }), tool).toEqual([connector]);
      expect(connectorIdsForCall(catalog, { tool_id: tool, credential_ref: BUSINESS_INTERNAL_CREDENTIAL_REF }), `${tool} (statisk intern ref)`).toEqual([]);
    }
  });
});
