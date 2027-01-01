import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionRegistry, PgApprovalStore, SecretRefRegistry } from "@jarvis/core";
import { applyOwnerTierChange, createEntityStateSource, readTierView, reconcileTier, type TierActor } from "../src/index.ts";
import { TEST_CATALOG, addMember, registerConnection, seedBusiness, startTierDb, type TierDb } from "./support/db.ts";

/**
 * WP-MCE1: hver autoritativ kilde mot ekte Postgres (lesingen skjer på runtime-rollen, så RLS, GRANT og romregler gjelder), grensene for hva som teller, og at en admin-lesing (CLI-ene) aldri blander virksomheter.
 * Én fersk virksomhet per sak, så ingen kilde skjules av en annen. Alle verdier er syntetiske.
 */
const ACTOR: TierActor = { person_id: "owner-a", source: "api" };
let db: TierDb;

beforeAll(async () => {
  db = await startTierDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let seq = 0;
const fresh = async (label: string): Promise<string> => {
  seq += 1;
  const tenant = `t-${label}-${seq}`;
  await seedBusiness(db.adminPool, tenant, "owner-a");
  return tenant;
};
const view = (tenant: string) => readTierView(db.appPool, TEST_CATALOG, tenant);
const reasons = async (tenant: string) => (await view(tenant)).floor_reasons;
const q = (sql: string, params: unknown[]) => db.adminPool.query(sql, params);

const specialSecret = async (tenant: string, risk: "special" | "D"): Promise<{ registry: SecretRefRegistry; id: string }> => {
  const registry = new SecretRefRegistry(db.adminPool);
  const row = await registry.register(
    { tenant_id: tenant, environment: "prod", purpose: "recovery", connector_id: null, credential_ref: null, vault_locator: `orgs/${tenant}/prod/KEY_${risk}_${seq}`, risk_class: risk, allowed_job_classes: ["interactive"] },
    "person:owner-a"
  );
  return { registry, id: row.secret_ref_id };
};

const consumedApproval = async (tenant: string): Promise<string> => {
  const nonce = `nonce-${randomBytes(12).toString("hex")}`;
  expect(await new PgApprovalStore(db.appPool).consume({
    nonce, tenant_id: tenant, tool_id: "empire_tier", action: "set_tier", parameters: {}, parameters_hash: "0".repeat(64), requester_person_id: "owner-a", approver_person_id: "owner-a",
    approving_device_id: "device-test", issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
  })).toBe(true);
  return nonce;
};

describe("MCE1 kilder: kunde-, sende-, betalings- og rotsignalene", () => {
  it("en sak uten kontakt eller selskap og en produktbrukskonto uten selskap gir hver for seg kundedata", async () => {
    const ticket = await fresh("ticket");
    expect(await reasons(ticket)).toEqual([]);
    await q("INSERT INTO support_tickets (ticket_id, tenant_id, memory_space_id, subject) VALUES ($1 || '-tk', $1, 'health', 'x')", [ticket]);
    expect(await reasons(ticket)).toEqual(["data_class:customer_data"]);

    const usage = await fresh("usage");
    await q("INSERT INTO product_usage_accounts (tenant_id, memory_space_id, account_ref) VALUES ($1, 'home', 'acct_synthetic_1')", [usage]);
    expect(await reasons(usage)).toEqual(["data_class:customer_data"]);
  });

  it("en aktiv sendekonto gir business_app og autoritet D (T3); en tilbakekalt teller ikke", async () => {
    const t = await fresh("outbound");
    await q("INSERT INTO comms_authorized_accounts (tenant_id, account_id, memory_space_id, channel, account_ref, provider, status, source, revoked_at) VALUES ($1, 'acc-old-0001', 'shared', 'slack', 'T-old', 'slack', 'revoked', 'tool', now())", [t]);
    expect(await reasons(t)).toEqual([]);
    await q("INSERT INTO comms_authorized_accounts (tenant_id, account_id, memory_space_id, channel, account_ref, provider, source) VALUES ($1, 'acc-live-0001', 'project', 'messenger', 'page-1', 'meta_messenger', 'tool')", [t]);
    const live = await view(t);
    expect(live.floor_reasons).toEqual(["authority:D", "resource:business_app"]);
    expect(live.floor).toBe("T3");
  });

  it("en aktiv leverandørbinding gir betalingsevne (T3); en tilbakekalt teller ikke", async () => {
    const t = await fresh("binding");
    await q("INSERT INTO finance_vendors (vendor_id, tenant_id, memory_space_id, name) VALUES ($1 || '-v', $1, 'shared', 'x')", [t]);
    await q("INSERT INTO finance_vendor_provider_bindings (binding_id, tenant_id, vendor_id, provider, provider_vendor_ref, status, revoked_at) VALUES ($1 || '-b0', $1, $1 || '-v', 'stripe', 'ref-old', 'revoked', now())", [t]);
    expect(await reasons(t)).toEqual([]);
    await q("INSERT INTO finance_vendor_provider_bindings (binding_id, tenant_id, vendor_id, provider, provider_vendor_ref) VALUES ($1 || '-b1', $1, $1 || '-v', 'vipps', 'ref-live')", [t]);
    expect(await reasons(t)).toEqual(["resource:payment_write"]);
    expect((await view(t)).floor).toBe("T3");
  });

  it("levende root-/recovery-hemmeligheter gir T4; tilbakekalte, pensjonerte og vanlige klasser gjør det ikke", async () => {
    const t = await fresh("recovery");
    await specialSecret(t, "D");
    expect(await reasons(t), "en klasse D-hemmelighet er ikke en rothemmelighet").toEqual([]);
    const special = await specialSecret(t, "special");
    const live = await view(t);
    expect(live.floor).toBe("T4");
    expect(live.floor_reasons).toEqual(["resource:recovery_root"]);
    expect((await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR)).view.stored?.tier).toBe("T4");
    await special.registry.revoke(t, special.id, "owner_decision", "person:owner-a");
    const revoked = await view(t);
    expect(revoked.floor).toBe("T1");
    expect(revoked.effective_tier, "nivået senkes aldri automatisk").toBe("T4");
    await special.registry.retire(t, special.id, "owner_decision", "person:owner-a");
    expect((await view(t)).floor).toBe("T1");
  });

  it("en root-hemmelighet under rotasjon (rotating, rotation_required) teller fortsatt", async () => {
    const t = await fresh("rotation");
    const special = await specialSecret(t, "special");
    const status = async (): Promise<string> => (await q("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [special.id])).rows[0].status as string;
    await special.registry.startRotation(t, special.id, "person:owner-a");
    expect(await status()).toBe("rotating");
    expect(await reasons(t)).toEqual(["resource:recovery_root"]);
    await special.registry.failRotation(t, special.id, "person:owner-a");
    expect(await status()).toBe("rotation_required");
    expect(await reasons(t)).toEqual(["resource:recovery_root"]);
    expect((await view(t)).floor).toBe("T4");
  });

  it("betalingsutkast: avlyste og feilede teller ikke, levende gjør", async () => {
    const t = await fresh("intent");
    for (const [i, state] of ["cancelled", "failed"].entries()) {
      await q("INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, purpose, amount_ore, vendor_name, account_code, state) VALUES ($1 || $2, $1, $2, 'p', 1, 'v', '1920', $3)", [t, `-k${i}`, state]);
    }
    expect(await reasons(t)).toEqual([]);
    await q("INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, purpose, amount_ore, vendor_name, account_code, state) VALUES ($1 || '-live', $1, 'k-live', 'p', 1, 'v', '1920', 'draft')", [t]);
    expect(await reasons(t)).toEqual(["resource:payment_write"]);
  });

  it("bank-samtykker under opprettelse og autorisasjon teller allerede", async () => {
    for (const state of ["created", "authorization_required", "active"]) {
      const t = await fresh("consent");
      await q("INSERT INTO bank_consents (consent_id, tenant_id, bank_id, requested_scope, state) VALUES ($1 || '-c', $1, 'b', 'pis', $2)", [t, state]);
      expect(await reasons(t), state).toContain("resource:payment_write");
    }
  });

  it("en suspendert tilkobling teller fortsatt (den kan gjenåpnes)", async () => {
    const t = await fresh("suspended");
    const connection = await registerConnection(db.adminPool, t, "github");
    await new ConnectionRegistry(db.adminPool).suspend(t, connection, "owner_decision", "person:owner-a");
    expect((await db.adminPool.query("SELECT status FROM service_connections WHERE connection_id = $1", [connection])).rows[0].status).toBe("suspended");
    expect(await reasons(t)).toContain("authority:D");
  });
});

describe("MCE1 kilder: medlemmer og eiere", () => {
  it("en fremtidig gyldighet teller ikke ennå", async () => {
    const t = await fresh("future");
    await addMember(db.adminPool, t, "member-future", { validFrom: new Date(Date.now() + 3_600_000) });
    expect(await reasons(t)).toEqual([]);
    await addMember(db.adminPool, t, "member-now", { validFrom: new Date(Date.now() - 60_000) });
    expect(await reasons(t)).toEqual(["data_class:employee_data"]);
  });

  it("typede roller avgjør hvem som er eier: en «owner»-etikett med bare en leserolle er et medlem, og en eierrolle med «member»-etikett er en eier", async () => {
    const viewer = await fresh("viewer");
    await addMember(db.adminPool, viewer, "member-viewer", { role: "owner", orgRoles: ["viewer_auditor"] });
    expect(await reasons(viewer)).toEqual(["data_class:employee_data"]);

    const coOwner = await fresh("coowner");
    await addMember(db.adminPool, coOwner, "member-co", { role: "member", orgRoles: ["owner", "finance"] });
    expect(await reasons(coOwner)).toEqual([]);
  });

  it("uten registrert eierperson på organisasjonen telles de andre medlemmene fortsatt", async () => {
    seq += 1;
    const t = `t-noownerperson-${seq}`;
    await q("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
    await q("INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-' || $1, $1, $1)", [t]);
    await addMember(db.adminPool, t, "member-of-unowned");
    expect(await reasons(t)).toEqual(["data_class:employee_data"]);
  });
});

describe("MCE1 kilder: en admin-lesing (CLI-ene) filtrerer på virksomheten", () => {
  it("A uten kilder får T1 selv om B har alle (superbrukeren omgår RLS, så bare WHERE-leddet skiller)", async () => {
    const empty = await fresh("filter-a");
    const full = await fresh("filter-b");
    await registerConnection(db.adminPool, full, "github");
    await addMember(db.adminPool, full, "member-full");
    await specialSecret(full, "special");
    await q("INSERT INTO contracts (contract_id, tenant_id, title) VALUES ($1 || '-ct', $1, 'x')", [full]);
    await q("INSERT INTO business_contacts (contact_id, tenant_id, name) VALUES ($1 || '-p', $1, 'x')", [full]);
    await q("INSERT INTO business_companies (company_id, tenant_id, name) VALUES ($1 || '-co', $1, 'x')", [full]);
    await q("INSERT INTO support_tickets (ticket_id, tenant_id, subject) VALUES ($1 || '-tk', $1, 'x')", [full]);
    await q("INSERT INTO product_usage_accounts (tenant_id, account_ref) VALUES ($1, 'acct_synthetic_2')", [full]);
    await q("INSERT INTO comms_authorized_accounts (tenant_id, account_id, channel, account_ref, provider, source) VALUES ($1, 'acc-full-0001', 'slack', 'T1', 'slack', 'tool')", [full]);
    await q("INSERT INTO finance_vendors (vendor_id, tenant_id, name) VALUES ($1 || '-v', $1, 'x')", [full]);
    await q("INSERT INTO finance_vendor_provider_bindings (binding_id, tenant_id, vendor_id, provider, provider_vendor_ref) VALUES ($1 || '-b', $1, $1 || '-v', 'fiken', 'ref-1')", [full]);
    await q("INSERT INTO bank_consents (consent_id, tenant_id, bank_id, requested_scope, state) VALUES ($1 || '-c', $1, 'b', 'pis', 'active')", [full]);
    await q("INSERT INTO bank_accounts (bank_account_id, tenant_id, provider_account_id, consent_id, bank_id) VALUES ($1 || '-a', $1, 'x', $1 || '-c', 'b')", [full]);
    await q("INSERT INTO provider_cards (card_id, tenant_id, idempotency_key, name, purpose, card_type) VALUES ($1 || '-card', $1, 'k', 'n', 'p', 'virtual')", [full]);
    await q("INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, purpose, amount_ore, vendor_name, account_code) VALUES ($1 || '-pi', $1, 'k', 'p', 1, 'v', '1920')", [full]);

    const admin = await readTierView(db.adminPool, TEST_CATALOG, empty);
    expect(admin).toMatchObject({ resolved: true, floor: "T1", floor_reasons: [] });
    expect(admin.inputs).toEqual({ resources: [], data_classes: [], authority_class: "none", regulatory_flags: [] });
    expect((await readTierView(db.adminPool, TEST_CATALOG, full)).floor).toBe("T4");
  });
});

describe("MCE1 verifikasjonskilden og policyavtrykket", () => {
  it("et nivå eieren har hevet over gulvet er `held_tier` (ikke gulvet)", async () => {
    const t = await fresh("held");
    const seen = (await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR)).view;
    const applied = await applyOwnerTierChange(db.appPool, TEST_CATALOG, { tenant_id: t, from_tier: "T1", to_tier: "T4", inventory_digest: seen.inventory_digest as string, tier_epoch: 1 }, ACTOR, await consumedApproval(t));
    expect(applied.ok).toBe(true);
    const state = (await createEntityStateSource({ pool: db.appPool, catalog: TEST_CATALOG }).statesOf([t])).get(t);
    expect(state).toMatchObject({ held_tier: "T4", tier_inputs: { resources: [], authority_class: "none" } });
  });

  it("et foreldet policyavtrykk oppfriskes ved avstemming uten ny hendelse eller epoke", async () => {
    const t = await fresh("policy");
    const current = (await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR)).view.stored!.tier_policy_digest;
    await q("UPDATE entity_security_tiers SET tier_policy_digest = $2 WHERE tenant_id = $1", [t, "a".repeat(64)]);
    const result = await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR);
    expect(result.outcome).toBe("refreshed");
    expect(result.view.stored).toMatchObject({ tier_policy_digest: current, tier_epoch: 1 });
    expect((await q("SELECT count(*)::int AS n FROM entity_security_tier_events WHERE tenant_id = $1", [t])).rows[0].n).toBe(1);
  });
});

describe("MCE1 migrasjon 191: epoken og eierhendelsene kan ikke diktes opp", () => {
  const ZERO = "0".repeat(64);
  const EVENT = "INSERT INTO entity_security_tier_events (tenant_id, kind, from_tier, to_tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, actor_kind, actor, approval_ref, source) VALUES ($1, $2, $3, $4, $5, '{}', $6, $6, $7, $8, $9, $10, 'api')";

  /** Kjører som runtime-rollen i tenantens kontekst og returnerer feilteksten (eller null); alt rulles tilbake. */
  const attempt = async (tenant: string, statements: Array<[string, unknown[]]>): Promise<string | null> => {
    const client = await db.appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      for (const [sql, params] of statements) await client.query(sql, params);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("ROLLBACK");
      return null;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      return (err as Error).message;
    } finally {
      client.release();
    }
  };

  it("epoken kan ikke endres uten en nivåendring, verken opp til taket eller med en hendelse", async () => {
    const t = await fresh("epoch");
    await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR);
    for (const epoch of ["2", "9223372036854775807"]) {
      expect(await attempt(t, [["UPDATE entity_security_tiers SET tier_epoch = $2 WHERE tenant_id = $1", [t, epoch]]]), epoch).toContain("empire_tier_epoch_without_change");
    }
    expect(await attempt(t, [["UPDATE entity_security_tiers SET floor_reasons = '{}' WHERE tenant_id = $1", [t]]]), "en oppdatering uten nivå- eller epokeendring går").toBeNull();
    await registerConnection(db.adminPool, t, "github");
    expect((await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR)).outcome, "en tvungen heving virker fortsatt").toBe("raised");
  });

  it("en eierhendelse uten radens godkjenning avvises, også med en ubrukt og ekte godkjennings-ID", async () => {
    const t = await fresh("forged");
    await reconcileTier(db.appPool, TEST_CATALOG, t, ACTOR);
    const real = await consumedApproval(t);
    for (const ref of ["made-up-approval-ref-123", real]) {
      expect(await attempt(t, [[EVENT, [t, "owner_change", "T4", "T1", "T1", ZERO, 1, "person", "someone-else", ref]]]), ref).toContain("empire_tier_event_state_mismatch");
    }
    // Positiv kontroll: en systemhendelse som beskriver raden går.
    expect(await attempt(t, [[EVENT, [t, "floor_changed", "T1", "T1", "T1", ZERO, 1, "system", "tier_rules", null]]])).toBeNull();
  });
});
