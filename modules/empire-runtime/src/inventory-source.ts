import type pg from "pg";
import { CONNECTION_LIVE_STATUSES, MemorySpaceSchema } from "@jarvis/contracts";
import type { ConnectionFact, InventoryFacts } from "./inventory.ts";

/**
 * WP-MCE1: leser inventaret for ÉN virksomhet i en ÅPEN transaksjon med tenant-konteksten satt. Hver spørring filtrerer EKSPLISITT på `tenant_id` (CLI-ene kjører på admin-poolen som omgår RLS), og alle minnerom åpnes transaksjonslokalt fordi
 * finans-, CRM- og kontrakttabellene har romregler: et rom som ikke er åpnet ville gitt et for LAVT gulv. Enhver feil kastes (kalleren regner virksomheten som uavklart); ingen feil blir til «tomt inventar».
 *
 * Returnerer `null` når tenanten ikke har en organisasjonsprofil (ikke en virksomhet).
 */
export async function readInventoryFacts(client: pg.PoolClient, tenantId: string): Promise<InventoryFacts | null> {
  await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [MemorySpaceSchema.options.join(",")]);

  const organization = await client.query("SELECT lifecycle_state, owner_person_id FROM organizations WHERE tenant_id = $1", [tenantId]);
  const profile = organization.rows[0] as { lifecycle_state: string; owner_person_id: string | null } | undefined;
  if (profile === undefined) return null;

  const connections = await client.query(
    "SELECT connector_id, mode, data_class FROM service_connections WHERE tenant_id = $1 AND status = ANY($2::text[]) ORDER BY connector_id, mode, data_class",
    [tenantId, [...CONNECTION_LIVE_STATUSES]]
  );
  const consents = await client.query(
    `SELECT DISTINCT requested_scope FROM bank_consents
      WHERE tenant_id = $1 AND state IN ('created', 'authorization_required', 'active') AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
      ORDER BY requested_scope`,
    [tenantId]
  );
  // Avlyste og feilede betalingsutkast er ikke en gjenværende betalingsevne. «Eier» er den EFFEKTIVE eieren (typede roller vinner over den eldre `owner`-etiketten, samme regel som medlemskapstjenesten).
  const flags = await client.query(
    `SELECT
       EXISTS (SELECT 1 FROM bank_accounts WHERE tenant_id = $1 AND active) AS bank_accounts,
       EXISTS (SELECT 1 FROM provider_cards WHERE tenant_id = $1 AND state <> 'closed') AS payment_cards,
       EXISTS (SELECT 1 FROM payment_intents WHERE tenant_id = $1 AND state NOT IN ('cancelled', 'failed')) AS payment_intents,
       EXISTS (SELECT 1 FROM finance_vendor_provider_bindings WHERE tenant_id = $1 AND status = 'active') AS payment_bindings,
       EXISTS (SELECT 1 FROM comms_authorized_accounts WHERE tenant_id = $1 AND status = 'active') AS outbound_accounts,
       (EXISTS (SELECT 1 FROM business_contacts WHERE tenant_id = $1) OR EXISTS (SELECT 1 FROM business_companies WHERE tenant_id = $1)
        OR EXISTS (SELECT 1 FROM support_tickets WHERE tenant_id = $1) OR EXISTS (SELECT 1 FROM product_usage_accounts WHERE tenant_id = $1)) AS customer_records,
       EXISTS (SELECT 1 FROM contracts WHERE tenant_id = $1) AS contract_records,
       EXISTS (SELECT 1 FROM secret_refs WHERE tenant_id = $1 AND risk_class = 'special' AND status NOT IN ('revoked', 'retired')) AS recovery_secrets,
       EXISTS (SELECT 1 FROM person_tenants pt
                WHERE pt.tenant_id = $1 AND pt.person_id IS DISTINCT FROM $2
                  AND NOT COALESCE((cardinality(pt.org_roles) > 0 AND 'owner' = ANY(pt.org_roles)) OR (cardinality(pt.org_roles) = 0 AND pt.role = 'owner'), false)
                  AND pt.status = 'active' AND (pt.valid_from IS NULL OR pt.valid_from <= now()) AND (pt.valid_to IS NULL OR pt.valid_to > now())) AS non_owner_members`,
    [tenantId, profile.owner_person_id]
  );
  const flag = flags.rows[0] as Record<string, boolean>;
  return {
    lifecycle_state: profile.lifecycle_state,
    connections: connections.rows as ConnectionFact[],
    bank_consent_scopes: (consents.rows as { requested_scope: string }[]).map((r) => r.requested_scope),
    bank_accounts: flag["bank_accounts"] === true,
    payment_cards: flag["payment_cards"] === true,
    payment_intents: flag["payment_intents"] === true,
    payment_bindings: flag["payment_bindings"] === true,
    outbound_accounts: flag["outbound_accounts"] === true,
    customer_records: flag["customer_records"] === true,
    contract_records: flag["contract_records"] === true,
    recovery_secrets: flag["recovery_secrets"] === true,
    non_owner_members: flag["non_owner_members"] === true
  };
}
