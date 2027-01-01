import { createHash } from "node:crypto";
import { CONNECTION_MODES, DataSensitivitySchema, canonicalStringify, type CapabilityClass, type DataSensitivity, type JsonValue, type OrgLifecycleState } from "@jarvis/contracts";
import {
  DATA_CLASSES, REGULATORY_FLAGS, RESOURCE_KINDS, computeEffectiveTier,
  type DataClass, type EntityLifecycle, type ResourceKind, type Tier, type TierInputs
} from "@jarvis/empire";

/**
 * WP-MCE1 (HF4 del a): REN avledning av tier-gulvets innganger fra autoritative fakta (ingen database, ingen klokke). Fakta hentes av `inventory-source.ts`; tabellen «kilde -> signal» står i `docs/runbooks/WPMCE_EMPIRE.md`.
 *
 * Reglene er strenge og feil-lukket: en connector, datakasse, modus eller et samtykkeomfang koden ikke kjenner gir en AVVIST avledning (virksomheten er uavklart, ingen tildeling og ingen grant), aldri et lavere gulv.
 * Gulvet bygger KUN på det som er registrert i tabellene; miljøkonfigurerte (eldre) connectorer uten registerrad telles ikke (dokumentert begrensning).
 */

/** Hva en connector MAKSIMALT kan (høyeste capability-klasse blant verktøyene den eier) og registerkategorien. Bygges i api fra connector-registeret (`apps/api/src/empire-catalog.ts`). */
export interface ConnectorCapability {
  readonly category: string;
  readonly max_class: "none" | CapabilityClass;
}
export type ConnectorCapabilityCatalog = ReadonlyMap<string, ConnectorCapability>;

export interface ConnectionFact {
  readonly connector_id: string;
  readonly mode: string;
  readonly data_class: string;
}

/** Rå fakta om én virksomhet (alt fra autoritative tabeller; se `inventory-source.ts`). */
export interface InventoryFacts {
  readonly lifecycle_state: string;
  /** Levende tilkoblinger (pending, active, degraded, suspended). */
  readonly connections: readonly ConnectionFact[];
  /** Omfanget til bank-samtykker som verken er avvist, tilbakekalt eller utløpt. */
  readonly bank_consent_scopes: readonly string[];
  readonly bank_accounts: boolean;
  readonly payment_cards: boolean;
  /** Betalingsutkast som verken er avlyst eller feilet. */
  readonly payment_intents: boolean;
  /** Aktive bindinger leverandørkonto -> betalingsleverandør (finans): virksomheten kan betale leverandører. */
  readonly payment_bindings: boolean;
  /** Aktive, eier-autoriserte kommunikasjonskontoer Jarvis kan SENDE fra (comms.send er klasse D). */
  readonly outbound_accounts: boolean;
  /** Kunde-, selskaps-, sak- eller produktbruksdata. */
  readonly customer_records: boolean;
  readonly contract_records: boolean;
  /** Levende root-/recovery-hemmeligheter (`secret_refs` med risikoklasse `special`, verken tilbakekalt eller pensjonert). */
  readonly recovery_secrets: boolean;
  /** Aktive medlemmer som ikke er eier: virksomheten behandler ansatt-/brukerdata. */
  readonly non_owner_members: boolean;
}

export type InventoryRejection = "lifecycle_unknown" | "unknown_connector" | "unknown_connection_value" | "unknown_consent_scope";

export type DerivedInventory =
  | {
      readonly ok: true;
      readonly lifecycle: EntityLifecycle;
      readonly inputs: TierInputs;
      /** Gulvet = maks av gulvene fra inngangene. */
      readonly floor: Tier;
      /** Lukkede koder `<kilde>:<signal>` for ALLE bidragende gulv (høyest nivå først). */
      readonly reasons: readonly string[];
      /** Avtrykk av inventaret; en klasse D-godkjenning bindes til det. */
      readonly digest: string;
    }
  | { readonly ok: false; readonly rejection: InventoryRejection };

const AUTHORITY_REASON_CLASSES: readonly CapabilityClass[] = Object.freeze(["A", "B", "C", "D"]);

/** Hele den lukkede mengden gulvårsaker (databasen har samme mengde i `jarvis_empire_reasons_ok`; en test holder dem i takt). */
export const FLOOR_REASON_CODES: readonly string[] = Object.freeze([
  ...RESOURCE_KINDS.map((k) => `resource:${k}`),
  ...DATA_CLASSES.map((k) => `data_class:${k}`),
  ...AUTHORITY_REASON_CLASSES.map((k) => `authority:${k}`),
  ...REGULATORY_FLAGS.map((k) => `regulatory:${k}`)
]);

/** Connectorer som selv er produksjonssystemer (utrulling, DNS, overvåking). Øvrige (postkasse, repo, kalender ...) er `business_app`. */
export const PRODUCTION_SYSTEM_CONNECTORS: ReadonlySet<string> = new Set(["vercel", "cloudflare", "grafana", "prometheus", "sentry"]);

const LIFECYCLE: Readonly<Record<OrgLifecycleState, EntityLifecycle>> = Object.freeze({
  active: "active",
  suspended: "suspended",
  offboarding: "suspended",
  archived: "suspended",
  delete_pending: "removed",
  deleted: "removed"
});

const CONNECTION_DATA_CLASS: Readonly<Record<DataSensitivity, DataClass>> = Object.freeze({
  PUBLIC_OR_LOW_SENSITIVITY: "public",
  PRIVATE: "customer_data",
  BUSINESS_CONFIDENTIAL: "confidential_ip",
  SECRET_RESTRICTED: "high_sensitivity"
});

const CLASS_RANK: Readonly<Record<"none" | CapabilityClass, number>> = Object.freeze({ none: 0, A: 1, B: 2, C: 3, D: 4 });
const maxClass = (a: "none" | CapabilityClass, b: "none" | CapabilityClass): "none" | CapabilityClass => (CLASS_RANK[b] > CLASS_RANK[a] ? b : a);

const lifecycleOf = (state: string): EntityLifecycle | undefined => (Object.prototype.hasOwnProperty.call(LIFECYCLE, state) ? LIFECYCLE[state as OrgLifecycleState] : undefined);

export function deriveInventory(tenantId: string, facts: InventoryFacts, catalog: ConnectorCapabilityCatalog): DerivedInventory {
  const lifecycle = lifecycleOf(facts.lifecycle_state);
  if (lifecycle === undefined) return { ok: false, rejection: "lifecycle_unknown" };

  const resources = new Set<ResourceKind>();
  const data = new Set<DataClass>();
  let authority: "none" | CapabilityClass = "none";

  for (const connection of facts.connections) {
    const capability = catalog.get(connection.connector_id);
    if (capability === undefined) return { ok: false, rejection: "unknown_connector" };
    const sensitivity = DataSensitivitySchema.safeParse(connection.data_class);
    if (!sensitivity.success || !(CONNECTION_MODES as readonly string[]).includes(connection.mode)) return { ok: false, rejection: "unknown_connection_value" };
    resources.add("business_app");
    if (PRODUCTION_SYSTEM_CONNECTORS.has(connection.connector_id)) resources.add("production_system");
    data.add(CONNECTION_DATA_CLASS[sensitivity.data]);
    if (connection.mode === "delegated_user") data.add("employee_data");
    if (capability.category === "finance" || connection.mode === "restricted_finance") {
      resources.add("financial_read");
      data.add("financial_reporting");
      if (capability.max_class === "C" || capability.max_class === "D") resources.add("payment_write");
    }
    authority = maxClass(authority, capability.max_class);
  }

  for (const scope of facts.bank_consent_scopes) {
    if (scope !== "ais" && scope !== "pis" && scope !== "ais_pis") return { ok: false, rejection: "unknown_consent_scope" };
    resources.add("financial_read");
    data.add("financial_reporting");
    if (scope !== "ais") resources.add("payment_write");
  }
  if (facts.bank_accounts) {
    resources.add("financial_read");
    data.add("financial_reporting");
  }
  if (facts.payment_cards || facts.payment_intents || facts.payment_bindings) resources.add("payment_write");
  if (facts.outbound_accounts) {
    resources.add("business_app");
    authority = maxClass(authority, "D");
  }
  if (facts.customer_records) data.add("customer_data");
  if (facts.contract_records) data.add("confidential_ip");
  if (facts.recovery_secrets) resources.add("recovery_root");
  if (facts.non_owner_members) data.add("employee_data");

  const inputs: TierInputs = {
    resources: [...resources].sort(),
    data_classes: [...data].sort(),
    authority_class: authority,
    // Ingen autoritativ kilde setter regulatoriske flagg i dag (helsetabellen er lukket for andre moduler, se runbooken).
    regulatory_flags: []
  };
  const computation = computeEffectiveTier(inputs);
  return {
    ok: true,
    lifecycle,
    inputs,
    floor: computation.effective_tier,
    reasons: computation.floors.map((floor) => `${floor.source}:${floor.signal}`),
    digest: inventoryDigest(tenantId, lifecycle, inputs, facts.connections)
  };
}

/** SHA-256 over virksomheten, livssyklusen, inngangene og de UNIKE tilkoblingene (connector, modus, datakasse): enhver ny kobling eller kapabilitet gir et annet avtrykk. Uavhengig av rekkefølge, antall og tid. */
export function inventoryDigest(tenantId: string, lifecycle: EntityLifecycle, inputs: TierInputs, connections: readonly ConnectionFact[]): string {
  const tuples = [...new Set(connections.map((c) => JSON.stringify([c.connector_id, c.mode, c.data_class])))].sort();
  const payload: JsonValue = {
    tenant_id: tenantId,
    lifecycle,
    resources: [...inputs.resources].sort(),
    data_classes: [...inputs.data_classes].sort(),
    authority_class: inputs.authority_class,
    regulatory_flags: [...inputs.regulatory_flags].sort(),
    connections: tuples
  };
  return createHash("sha256").update(`jarvis.empire.inventory.v1\n${canonicalStringify(payload)}`, "utf8").digest("hex");
}
