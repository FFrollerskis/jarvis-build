import { describe, expect, it } from "vitest";
import { GuardSwitchInvalidError } from "@jarvis/contracts";
import { DATA_CLASSES, REGULATORY_FLAGS, RESOURCE_KINDS } from "@jarvis/empire";
import { FLOOR_REASON_CODES, PRODUCTION_SYSTEM_CONNECTORS, deriveInventory, empireFlagOn, inventoryDigest, type ConnectionFact, type InventoryFacts } from "../src/index.ts";
import { TEST_CATALOG } from "./support/db.ts";

const EMPTY: InventoryFacts = {
  lifecycle_state: "active", connections: [], bank_consent_scopes: [], bank_accounts: false, payment_cards: false, payment_intents: false, payment_bindings: false, outbound_accounts: false,
  customer_records: false, contract_records: false, recovery_secrets: false, non_owner_members: false
};
const facts = (patch: Partial<InventoryFacts>): InventoryFacts => ({ ...EMPTY, ...patch });
const conn = (connector_id: string, patch: Partial<ConnectionFact> = {}): ConnectionFact => ({ connector_id, mode: "organization_owned", data_class: "PUBLIC_OR_LOW_SENSITIVITY", ...patch });
const derive = (patch: Partial<InventoryFacts>, tenant = "t-a") => {
  const result = deriveInventory(tenant, facts(patch), TEST_CATALOG);
  if (!result.ok) throw new Error(`avvist: ${result.rejection}`);
  return result;
};
const rejection = (patch: Partial<InventoryFacts>) => {
  const result = deriveInventory("t-a", facts(patch), TEST_CATALOG);
  return result.ok ? null : result.rejection;
};

describe("MCE1 inventar: avledning av gulvet", () => {
  it("tomt inventar gir T1 uten årsaker", () => {
    const empty = derive({});
    expect(empty.floor).toBe("T1");
    expect(empty.reasons).toEqual([]);
    expect(empty.lifecycle).toBe("active");
    expect(empty.inputs).toEqual({ resources: [], data_classes: [], authority_class: "none", regulatory_flags: [] });
  });

  it("en tilkobling med lesing av offentlig innhold gir T1: business_app og public", () => {
    const result = derive({ connections: [conn("wiki")] });
    expect(result.floor).toBe("T1");
    expect(result.inputs.resources).toEqual(["business_app"]);
    expect(result.inputs.data_classes).toEqual(["public"]);
    expect(result.inputs.authority_class).toBe("A");
  });

  it("en klasse C-connector gir T2 og en klasse D-connector T3 (autoritet)", () => {
    expect(derive({ connections: [conn("slack")] }).floor).toBe("T2");
    const github = derive({ connections: [conn("github")] });
    expect(github.floor).toBe("T3");
    expect(github.reasons).toContain("authority:D");
    expect(github.reasons).not.toContain("authority:C");
  });

  it("høyeste klasse vinner når flere connectorer er koblet til; modelleverandøren gir ingen autoritet", () => {
    expect(derive({ connections: [conn("wiki"), conn("github"), conn("slack")] }).inputs.authority_class).toBe("D");
    expect(derive({ connections: [conn("openai", { mode: "ai_provider" })] }).inputs.authority_class).toBe("none");
  });

  it("datakassen på tilkoblingen blir dataklasse (PRIVATE, BUSINESS_CONFIDENTIAL, SECRET_RESTRICTED)", () => {
    expect(derive({ connections: [conn("wiki", { data_class: "PRIVATE" })] }).inputs.data_classes).toEqual(["customer_data"]);
    expect(derive({ connections: [conn("wiki", { data_class: "BUSINESS_CONFIDENTIAL" })] }).floor).toBe("T2");
    const secret = derive({ connections: [conn("wiki", { data_class: "SECRET_RESTRICTED" })] });
    expect(secret.inputs.data_classes).toEqual(["high_sensitivity"]);
    expect(secret.floor).toBe("T3");
  });

  it("en delegert tilkobling gir ansattdata; en vanlig gjør ikke det", () => {
    expect(derive({ connections: [conn("wiki", { mode: "delegated_user", data_class: "PRIVATE" })] }).inputs.data_classes).toEqual(["customer_data", "employee_data"]);
    expect(derive({ connections: [conn("wiki", { data_class: "PRIVATE" })] }).inputs.data_classes).not.toContain("employee_data");
  });

  it("produksjonssystemer (utrulling/overvåking) gir production_system; postkasse/repo gjør det ikke", () => {
    expect(derive({ connections: [conn("vercel")] }).inputs.resources).toContain("production_system");
    expect(derive({ connections: [conn("github")] }).inputs.resources).not.toContain("production_system");
  });

  it("finans: kategorien finance eller modusen restricted_finance gir financial_read; betaling kun når connectoren kan C eller D", () => {
    const fiken = derive({ connections: [conn("fiken", { mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })] });
    expect(fiken.inputs.resources).toEqual(["business_app", "financial_read", "payment_write"]);
    expect(fiken.inputs.data_classes).toContain("financial_reporting");
    expect(fiken.floor).toBe("T3");
    const classC = derive({ connections: [conn("wallester", { mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })] });
    expect(classC.inputs.resources, "klasse C i finans er betalingsevne").toContain("payment_write");
    const readOnly = derive({ connections: [conn("neonomics", { mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })] });
    expect(readOnly.inputs.resources).toContain("financial_read");
    expect(readOnly.inputs.resources).not.toContain("payment_write");
    expect(derive({ connections: [conn("wiki", { mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })] }).inputs.resources).toContain("financial_read");
  });

  it("bank-samtykker: ais gir lesing, pis og ais_pis gir betaling", () => {
    expect(derive({ bank_consent_scopes: ["ais"] }).inputs.resources).toEqual(["financial_read"]);
    expect(derive({ bank_consent_scopes: ["ais"] }).inputs.data_classes).toEqual(["financial_reporting"]);
    for (const scope of ["pis", "ais_pis"]) {
      const result = derive({ bank_consent_scopes: [scope] });
      expect(result.inputs.resources, scope).toEqual(["financial_read", "payment_write"]);
      expect(result.floor, scope).toBe("T3");
    }
  });

  it("bankkontoer, kort og betalingsutkast; kunder, kontrakter og medlemmer", () => {
    expect(derive({ bank_accounts: true }).inputs).toMatchObject({ resources: ["financial_read"], data_classes: ["financial_reporting"] });
    expect(derive({ payment_cards: true }).inputs.resources).toEqual(["payment_write"]);
    expect(derive({ payment_intents: true }).inputs.resources).toEqual(["payment_write"]);
    expect(derive({ customer_records: true }).inputs.data_classes).toEqual(["customer_data"]);
    expect(derive({ contract_records: true }).inputs.data_classes).toEqual(["confidential_ip"]);
    expect(derive({ non_owner_members: true }).inputs.data_classes).toEqual(["employee_data"]);
    // Ingen kilde setter regulatoriske flagg (helsetabellen leses ikke: utførelsesvernet i wpg2-health-intake lukker den for andre moduler).
    expect(derive({ bank_accounts: true, non_owner_members: true }).inputs.regulatory_flags).toEqual([]);
  });

  it("leverandørbindinger gir betaling; en aktiv sendekonto gir business_app og autoritet D; root-/recovery-hemmeligheter gir T4", () => {
    expect(derive({ payment_bindings: true }).inputs).toMatchObject({ resources: ["payment_write"], authority_class: "none" });
    const outbound = derive({ outbound_accounts: true });
    expect(outbound.inputs).toMatchObject({ resources: ["business_app"], authority_class: "D" });
    expect(outbound.floor).toBe("T3");
    expect(derive({ outbound_accounts: true, connections: [conn("wiki")] }).inputs.authority_class).toBe("D");
    const recovery = derive({ recovery_secrets: true });
    expect(recovery.inputs.resources).toEqual(["recovery_root"]);
    expect(recovery.floor).toBe("T4");
    expect(recovery.reasons).toEqual(["resource:recovery_root"]);
    expect(recovery.digest).not.toBe(derive({}).digest);
  });

  it("produksjonssystem-connectorene er nøyaktig disse, og hver av dem gir production_system", () => {
    const production = ["vercel", "cloudflare", "grafana", "prometheus", "sentry"];
    expect([...PRODUCTION_SYSTEM_CONNECTORS].sort()).toEqual([...production].sort());
    const catalog = new Map([...TEST_CATALOG, ...production.map((id) => [id, { category: "tool_gateway", max_class: "A" }] as const)]);
    for (const id of production) {
      const result = deriveInventory("t-a", facts({ connections: [conn(id)] }), catalog);
      expect(result.ok && result.inputs.resources, id).toEqual(["business_app", "production_system"]);
      expect(result.ok && result.floor, id).toBe("T2");
    }
  });

  it("livssyklus: suspendert, under avvikling og arkivert er suspended; slettet er removed", () => {
    for (const state of ["suspended", "offboarding", "archived"]) expect(derive({ lifecycle_state: state }).lifecycle, state).toBe("suspended");
    for (const state of ["delete_pending", "deleted"]) expect(derive({ lifecycle_state: state }).lifecycle, state).toBe("removed");
  });

  it("ukjent livssyklus, connector, modus, datakasse eller samtykkeomfang avviser (uavklart), aldri et lavere gulv", () => {
    for (const state of ["bogus", "", "constructor", "__proto__", "toString"]) expect(rejection({ lifecycle_state: state }), state).toBe("lifecycle_unknown");
    expect(rejection({ connections: [conn("wiki"), conn("ukjent_connector")] })).toBe("unknown_connector");
    expect(rejection({ connections: [conn("wiki", { mode: "shared" })] })).toBe("unknown_connection_value");
    expect(rejection({ connections: [conn("wiki", { data_class: "S4" })] })).toBe("unknown_connection_value");
    expect(rejection({ bank_consent_scopes: ["ais", "full"] })).toBe("unknown_consent_scope");
  });

  it("årsakskodene er den lukkede mengden (alle 32) og hver kode fra gulvberegningen finnes i den", () => {
    expect(FLOOR_REASON_CODES.length).toBe(RESOURCE_KINDS.length + DATA_CLASSES.length + 4 + REGULATORY_FLAGS.length);
    expect(FLOOR_REASON_CODES.length).toBe(32);
    expect(new Set(FLOOR_REASON_CODES).size).toBe(32);
    const everything = derive({
      connections: [conn("github", { mode: "delegated_user", data_class: "PRIVATE" }), conn("vercel", { data_class: "SECRET_RESTRICTED" }), conn("fiken", { mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })],
      customer_records: true, contract_records: true
    });
    for (const reason of everything.reasons) expect(FLOOR_REASON_CODES, reason).toContain(reason);
  });
});

describe("MCE1 inventar-avtrykk", () => {
  it("er 64 heks, uavhengig av rekkefølge og duplikater, og endres av enhver ny connector, datakasse, modus, livssyklus eller tenant", () => {
    const base = derive({ connections: [conn("wiki"), conn("slack")] });
    expect(base.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(derive({ connections: [conn("slack"), conn("wiki"), conn("wiki")] }).digest).toBe(base.digest);
    const changed = [
      derive({ connections: [conn("wiki"), conn("slack"), conn("openai", { mode: "ai_provider" })] }),
      derive({ connections: [conn("wiki", { data_class: "PRIVATE" }), conn("slack")] }),
      derive({ connections: [conn("wiki"), conn("slack", { mode: "delegated_user", data_class: "PRIVATE" })] }),
      derive({ connections: [conn("wiki"), conn("slack")], lifecycle_state: "suspended" }),
      derive({ connections: [conn("wiki"), conn("slack")], customer_records: true }),
      derive({ connections: [conn("wiki"), conn("slack")] }, "t-b")
    ];
    for (const other of changed) expect(other.digest).not.toBe(base.digest);
    expect(new Set(changed.map((c) => c.digest)).size).toBe(changed.length);
    // En ny connector uten ny kapabilitetstype (samme signaler) endrer likevel avtrykket: en klasse D-godkjenning er bundet til det.
    const github = derive({ connections: [conn("github")] });
    const githubAndVercel = derive({ connections: [conn("github"), conn("openai", { mode: "ai_provider" })] });
    expect(githubAndVercel.floor).toBe(github.floor);
    expect(githubAndVercel.digest).not.toBe(github.digest);
  });

  it("inngangene inngår sortert (rekkefølgen i fakta gir samme avtrykk)", () => {
    const inputs = { resources: ["payment_write", "business_app"] as const, data_classes: [] as const, authority_class: "none" as const, regulatory_flags: [] as const };
    expect(inventoryDigest("t-a", "active", { ...inputs, resources: [...inputs.resources], data_classes: [], regulatory_flags: [] }, [])).toBe(
      inventoryDigest("t-a", "active", { resources: ["business_app", "payment_write"], data_classes: [], authority_class: "none", regulatory_flags: [] }, [])
    );
  });
});

describe("MCE1 flagget JARVIS_EMPIRE", () => {
  it("kun eksakt «on» slår på; usatt, tom og «off» er AV", () => {
    expect(empireFlagOn({})).toBe(false);
    expect(empireFlagOn({ JARVIS_EMPIRE: "" })).toBe(false);
    expect(empireFlagOn({ JARVIS_EMPIRE: "off" })).toBe(false);
    expect(empireFlagOn({ JARVIS_EMPIRE: "on" })).toBe(true);
  });

  it("enhver annen verdi nekter (kaster) uten å gjengi verdien", () => {
    for (const value of ["ON", "On", "true", "1", "yes", " on", "on ", "enforce"]) {
      let caught: unknown;
      try {
        empireFlagOn({ JARVIS_EMPIRE: value });
      } catch (err) {
        caught = err;
      }
      expect(caught, value).toBeInstanceOf(GuardSwitchInvalidError);
      expect((caught as Error).message, value).not.toContain(`«${value}»`);
    }
  });
});
