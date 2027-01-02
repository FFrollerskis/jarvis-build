import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";
// Relative imports of neighbour sources (same precedent as the other erasure tests): no new package dependency only for a test.
import { BusinessMergeService } from "../../business/src/merge.ts";
import { OWNER, seedCompany, seedContact, seedTenant, startMergeDb, type MergeDb } from "../../business/test/support/merge-db.ts";
import { recordSplitRestrictions } from "../../consent/src/merge-group.ts";
import { ConsentService } from "../../consent/src/service.ts";

/**
 * WP-JX4b: sammenslåingsloggen (`business_merge_ledger`) slettes KUN sammen med CRM-kjernen og samtykket i samme minneområde. Ekte skjema (tombstone-pekere i samme tabell, append-only logg, DELETE kun i slettetransaksjon),
 * ekte `ErasureService`, en rolle uten BYPASSRLS. En annen tenant og et person-omfang rører ingenting av den.
 */
const ERASED = "jx4b-er-a";
const KEPT = "jx4b-er-b";

let db: MergeDb;
const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [ERASED, KEPT] } });
const identity = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `ses-${tenant}`, device_id: `dev-${tenant}`, channel: "api", auth_strength: "active" });

async function merged(tenant: string): Promise<void> {
  const merge = new BusinessMergeService(db.app, { recordSplitRestrictions });
  const consent = new ConsentService(db.app);
  const ctx = { actor_person_id: OWNER };
  await seedCompany(db.admin, tenant, `${tenant}-co-1`, { name: "Selskap En", createdAt: "2026-01-01T00:00:00Z" });
  await seedCompany(db.admin, tenant, `${tenant}-co-2`, { name: "Selskap To", createdAt: "2026-01-02T00:00:00Z" });
  await seedContact(db.admin, tenant, `${tenant}-ct-1`, { name: "Kontakt En", company: `${tenant}-co-1`, createdAt: "2026-01-01T00:00:00Z" });
  await seedContact(db.admin, tenant, `${tenant}-ct-2`, { name: "Kontakt To", company: `${tenant}-co-2`, createdAt: "2026-01-02T00:00:00Z" });
  await consent.recordConsentDecision(tenant, "business" as MemorySpace, {
    contact_id: `${tenant}-ct-2`, purpose: "tracking", state: "withdrawn", legal_basis: "consent", evidence: {}, policy_version: "v1", actor_person_id: OWNER
  });
  await merge.mergeRecords(tenant, "business", { entity_type: "company", source_id: `${tenant}-co-2`, target_id: `${tenant}-co-1`, source_name: "Selskap To", target_name: "Selskap En" }, ctx);
  await merge.mergeRecords(tenant, "business", { entity_type: "contact", source_id: `${tenant}-ct-2`, target_id: `${tenant}-ct-1`, source_name: "Kontakt To", target_name: "Kontakt En" }, ctx);
}

const counts = async (tenant: string): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const table of ["business_merge_ledger", "business_companies", "business_contacts", "consent_decisions", "business_change_log"]) {
    out[table] = (await db.admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0].n as number;
  }
  return out;
};

async function erase(scope: ErasureScope): Promise<Record<string, number>> {
  const service = new ErasureService(db.app, policy, new LocalHashEmbedding());
  const preview = (await service.previewErasure(scope)).affected;
  const result = await service.executeErasure({ scope, requestId: `req-jx4b-${randomUUID()}`, identity: identity(scope.tenant_id), expectedCounts: preview });
  expect(result.error, scope.tenant_id).toBeUndefined();
  expect(result.status, scope.tenant_id).toBe("completed");
  expect(result.record_counts, scope.tenant_id).toEqual(preview);
  return preview;
}

beforeAll(async () => {
  db = await startMergeDb("erasure");
  for (const tenant of [ERASED, KEPT]) {
    await seedTenant(db.admin, tenant);
    await merged(tenant);
  }
}, 420_000);

afterAll(async () => { await db?.stop(); }, 120_000);

describe("sletting og sammenslåingsloggen", () => {
  it("person-omfanget rører verken CRM eller sammenslåingsloggen", async () => {
    const before = await counts(KEPT);
    await erase({ type: "person", tenant_id: KEPT, person_id: OWNER });
    const after = await counts(KEPT);
    expect(after["business_merge_ledger"]).toBe(2);
    expect(after).toEqual({ ...before });
  });

  it("sletting av området tar loggen sammen med selskapene, kontaktene og samtykket; den andre tenanten er urørt", async () => {
    expect((await counts(ERASED))["business_merge_ledger"]).toBe(2);
    const kept = await counts(KEPT);
    const erased = await erase({ type: "memory_space", tenant_id: ERASED, memory_space_id: "business" });
    expect(erased["business_merge_ledger"]).toBe(2);
    expect(await counts(ERASED)).toEqual({ business_merge_ledger: 0, business_companies: 0, business_contacts: 0, consent_decisions: 0, business_change_log: 0 });
    expect(await counts(KEPT)).toEqual(kept);
  });

  it("tenant-omfanget tar den også", async () => {
    await erase({ type: "tenant", tenant_id: KEPT });
    expect(await counts(KEPT)).toEqual({ business_merge_ledger: 0, business_companies: 0, business_contacts: 0, consent_decisions: 0, business_change_log: 0 });
  });
});
