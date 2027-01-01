import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionRegistry, PgApprovalStore, withTenantTransaction } from "@jarvis/core";
import {
  FLOOR_REASON_CODES, applyOwnerTierChange, createEntityStateSource, listOrganizationTenants, readBusinessTierView, readTierView, reconcileTier,
  type TierActor
} from "../src/index.ts";
import { TEST_CATALOG, addMember, registerConnection, seedBusiness, setLifecycle, startTierDb, type TierDb } from "./support/db.ts";

/**
 * WP-MCE1: registeret, migrasjon 191 og avstemmingen mot ekte Postgres. Alt av tjenestekode kjører på `appPool` (runtime-rollen), så RLS, GRANT og triggerne gjelder; `adminPool` brukes kun til å så og til å observere.
 */
const ACTOR: TierActor = { person_id: "owner-a", source: "api", session_id: "sess-test" };
let db: TierDb;

beforeAll(async () => {
  db = await startTierDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const reconcile = (tenant: string, actor: TierActor = ACTOR) => reconcileTier(db.appPool, TEST_CATALOG, tenant, actor);
const view = (tenant: string) => readTierView(db.appPool, TEST_CATALOG, tenant);
const row = async (tenant: string) => (await db.adminPool.query("SELECT tier, floor, tier_epoch::int AS tier_epoch, assigned_by_kind, assigned_by, approval_ref, floor_reasons, inventory_digest FROM entity_security_tiers WHERE tenant_id = $1", [tenant])).rows[0];
const events = async (tenant: string) =>
  (await db.adminPool.query("SELECT kind, from_tier, to_tier, tier_epoch::int AS tier_epoch, actor_kind, actor, approval_ref, source FROM entity_security_tier_events WHERE tenant_id = $1 ORDER BY event_id", [tenant])).rows;
const audits = async (tenant: string) => (await db.adminPool.query("SELECT type, decision, action, payload FROM audit_events WHERE tenant_id = $1 AND tool_id = 'empire_tier' ORDER BY audit_id", [tenant])).rows;
const count = async (table: string, tenant: string) => Number((await db.adminPool.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0].n);

/** Kjører SQL som runtime-rollen i tenantens kontekst; returnerer feilteksten (eller null). Transaksjonen rulles ALLTID tilbake. */
async function appAttempt(tenant: string, statements: Array<{ sql: string; params?: unknown[] }>, options: { commit?: boolean } = {}): Promise<string | null> {
  const client = await db.appPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    for (const statement of statements) await client.query(statement.sql, statement.params ?? []);
    await client.query(options.commit === true ? "COMMIT" : "SET CONSTRAINTS ALL IMMEDIATE");
    if (options.commit !== true) await client.query("ROLLBACK");
    return null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    return (err as Error).message;
  } finally {
    client.release();
  }
}

/** En forbrukt klasse D-godkjenning (slik PolicyGateway lagrer den via PgApprovalStore). */
async function consumedApproval(tenant: string, options: { tool?: string; action?: string } = {}): Promise<string> {
  const nonce = `nonce-${randomBytes(12).toString("hex")}`;
  const consumed = await new PgApprovalStore(db.appPool).consume({
    nonce, tenant_id: tenant, tool_id: options.tool ?? "empire_tier", action: options.action ?? "set_tier", parameters: {}, parameters_hash: "0".repeat(64), requester_person_id: "owner-a", approver_person_id: "owner-a",
    approving_device_id: "device-test", issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
  });
  expect(consumed).toBe(true);
  return nonce;
}

describe("MCE1 avstemming: tildeling, tvungen heving, aldri automatisk senking", () => {
  const T = "t-rec";

  it("første avstemming tildeler nivået = gulvet (T1 uten kilder), epoke 1, regler, med hendelse og revisjon", async () => {
    await seedBusiness(db.adminPool, T, "owner-a");
    const result = await reconcile(T);
    expect(result.outcome).toBe("assigned");
    expect(result.view).toMatchObject({ resolved: true, lifecycle: "active", floor: "T1", effective_tier: "T1", raise_pending: false });
    expect(await row(T)).toMatchObject({ tier: "T1", floor: "T1", tier_epoch: 1, assigned_by_kind: "system", approval_ref: null });
    expect(await events(T)).toEqual([{ kind: "assigned", from_tier: null, to_tier: "T1", tier_epoch: 1, actor_kind: "system", actor: "tier_rules", approval_ref: null, source: "api" }]);
    expect((await audits(T)).map((a) => a.type)).toEqual(["empire.tier_assigned"]);
  });

  it("samme kilder igjen gir «unchanged» og ingen ny hendelse, revisjon eller epoke", async () => {
    expect((await reconcile(T)).outcome).toBe("unchanged");
    expect(await count("entity_security_tier_events", T)).toBe(1);
    expect((await audits(T)).length).toBe(1);
  });

  it("en ny tilkobling hever nivået automatisk: epoke +1, hendelse forced_raise og revisjon", async () => {
    await registerConnection(db.adminPool, T, "slack");
    const before = await view(T);
    expect(before.raise_pending).toBe(true);
    expect(before.effective_tier).toBe("T2");
    expect((await row(T)).tier).toBe("T1");
    const result = await reconcile(T);
    expect(result.outcome).toBe("raised");
    expect(await row(T)).toMatchObject({ tier: "T2", floor: "T2", tier_epoch: 2, assigned_by_kind: "system" });
    expect((await events(T)).at(-1)).toMatchObject({ kind: "forced_raise", from_tier: "T1", to_tier: "T2", tier_epoch: 2, actor_kind: "system" });
    const raised = (await audits(T)).at(-1);
    expect(raised).toMatchObject({ type: "empire.tier_raised", decision: "ALLOW" });
    expect(raised.payload).toMatchObject({ from_tier: "T1", to_tier: "T2", tier_epoch: 2 });
  });

  it("en finanskobling hever til T3", async () => {
    await registerConnection(db.adminPool, T, "fiken", { mode: "restricted_finance", dataClass: "SECRET_RESTRICTED" });
    expect((await reconcile(T)).outcome).toBe("raised");
    expect(await row(T)).toMatchObject({ tier: "T3", floor: "T3", tier_epoch: 3 });
  });

  it("når kildene forsvinner faller gulvet, men nivået senkes ALDRI automatisk (hendelse floor_changed, samme epoke)", async () => {
    const registry = new ConnectionRegistry(db.adminPool);
    for (const c of (await db.adminPool.query("SELECT connection_id FROM service_connections WHERE tenant_id = $1", [T])).rows) await registry.revoke(T, c.connection_id as string, "owner_decision", "person:owner-a");
    const result = await reconcile(T);
    expect(result.outcome).toBe("floor_changed");
    expect(await row(T)).toMatchObject({ tier: "T3", floor: "T1", tier_epoch: 3 });
    expect(result.view).toMatchObject({ floor: "T1", effective_tier: "T3", raise_pending: false });
    expect((await events(T)).at(-1)).toMatchObject({ kind: "floor_changed", from_tier: "T3", to_tier: "T3", tier_epoch: 3 });
  });

  it("uten organisasjonsprofil: uavklart, ingen rad, ingen hendelse, ingen revisjon; lesevisningen gjelder ikke personlige tenanter", async () => {
    await seedBusiness(db.adminPool, "t-noprofile", "owner-a", { profile: false });
    await seedBusiness(db.adminPool, "t-personal", "owner-a", { profile: false, kind: "person" });
    for (const tenant of ["t-noprofile", "t-personal"]) {
      const result = await reconcile(tenant);
      expect(result.outcome, tenant).toBe("unresolved");
      expect(result.view, tenant).toMatchObject({ resolved: false, unresolved_reason: "no_organization_profile", effective_tier: null, stored: null });
      expect(await count("entity_security_tiers", tenant)).toBe(0);
      expect(await count("entity_security_tier_events", tenant)).toBe(0);
      expect(await audits(tenant)).toEqual([]);
    }
    expect(await readBusinessTierView(db.appPool, TEST_CATALOG, "t-personal")).toBeNull();
    expect((await readBusinessTierView(db.appPool, TEST_CATALOG, "t-noprofile"))?.resolved).toBe(false);
    expect(await readBusinessTierView(db.appPool, TEST_CATALOG, "t-finnes-ikke")).toBeNull();
  });

  it("ukjent connector i registeret: uavklart, ingenting skrives, den lagrede raden vises uten gjeldende nivå", async () => {
    const T2 = "t-unknown";
    await seedBusiness(db.adminPool, T2, "owner-a");
    await reconcile(T2);
    await registerConnection(db.adminPool, T2, "ukjent_system");
    const result = await reconcile(T2);
    expect(result.outcome).toBe("unresolved");
    expect(result.view).toMatchObject({ resolved: false, unresolved_reason: "unknown_connector", effective_tier: null });
    expect(result.view.stored?.tier).toBe("T1");
    expect(await count("entity_security_tier_events", T2)).toBe(1);
  });

  it("en uleselig kilde gir uavklart (aldri et tomt inventar) og skriver ingenting", async () => {
    const T3 = "t-unreadable";
    await seedBusiness(db.adminPool, T3, "owner-a");
    await db.adminPool.query("REVOKE SELECT ON service_connections FROM jarvis_app");
    try {
      const result = await reconcile(T3);
      expect(result.outcome).toBe("unresolved");
      expect(result.view).toMatchObject({ resolved: false, unresolved_reason: "unreadable_source" });
      expect((await view(T3)).unresolved_reason).toBe("unreadable_source");
      expect(await count("entity_security_tiers", T3)).toBe(0);
    } finally {
      await db.adminPool.query("GRANT SELECT ON service_connections TO jarvis_app");
    }
    expect((await reconcile(T3)).outcome).toBe("assigned");
  });

  it("en fjernet virksomhet uten rad får ingen tildeling; en suspendert får nivå, men er suspended", async () => {
    await seedBusiness(db.adminPool, "t-deleted", "owner-a", { lifecycle: "deleted" });
    expect((await reconcile("t-deleted")).outcome).toBe("removed");
    expect(await count("entity_security_tiers", "t-deleted")).toBe(0);
    await seedBusiness(db.adminPool, "t-susp", "owner-a", { lifecycle: "suspended" });
    const result = await reconcile("t-susp");
    expect(result.outcome).toBe("assigned");
    expect(result.view.lifecycle).toBe("suspended");
  });

  it("avstemming og eierendring venter på radlåsen for virksomheten (ingen to skrivere samtidig)", async () => {
    const T8 = "t-lock";
    await seedBusiness(db.adminPool, T8, "owner-a");
    const holder = await db.adminPool.connect();
    const waiting = async (start: () => Promise<unknown>): Promise<unknown> => {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('jarvis_empire_tier:' || $1, 0))", [T8]);
      let done = false;
      const pending = start().then((value) => { done = true; return value; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const stillWaiting = !done;
      await holder.query("COMMIT");
      const value = await pending;
      expect(stillWaiting, "skrivingen må vente mens låsen holdes").toBe(true);
      return value;
    };
    try {
      expect(await waiting(() => reconcile(T8))).toMatchObject({ outcome: "assigned" });
      const seen = await view(T8);
      const ref = await consumedApproval(T8);
      expect(await waiting(() => applyOwnerTierChange(db.appPool, TEST_CATALOG, { tenant_id: T8, from_tier: "T1", to_tier: "T2", inventory_digest: seen.inventory_digest!, tier_epoch: 1 }, ACTOR, ref))).toMatchObject({ ok: true });
    } finally {
      holder.release();
    }
  });

  it("samtidige avstemminger gir nøyaktig én tildeling (lås)", async () => {
    const T4 = "t-race";
    await seedBusiness(db.adminPool, T4, "owner-a");
    const results = await Promise.all([reconcile(T4), reconcile(T4), reconcile(T4), reconcile(T4)]);
    expect(results.filter((r) => r.outcome === "assigned")).toHaveLength(1);
    expect(await count("entity_security_tier_events", T4)).toBe(1);
  });

  it("andre aktive medlemmer gir ansattdata; suspenderte, utløpte og eieren gjør det ikke", async () => {
    const T5 = "t-members";
    await seedBusiness(db.adminPool, T5, "owner-a");
    await addMember(db.adminPool, T5, "member-susp", { status: "suspended" });
    await addMember(db.adminPool, T5, "member-expired", { validTo: new Date(Date.now() - 60_000) });
    await addMember(db.adminPool, T5, "co-owner", { role: "owner" });
    expect((await view(T5)).inputs?.data_classes, "verken suspendert, utløpt eller en medeier teller").toEqual([]);
    await addMember(db.adminPool, T5, "member-active");
    expect((await view(T5)).inputs?.data_classes).toEqual(["employee_data"]);
    await addMember(db.adminPool, T5, "member-2");
    expect((await view(T5)).floor).toBe("T2");
  });

  it("hver autoritativ kilde leses som runtime-rollen uansett minnerom (ellers ville gulvet blitt for lavt), og avsluttede rader teller ikke", async () => {
    const T6 = "t-sources";
    await seedBusiness(db.adminPool, T6, "owner-a");
    const q = (sql: string, params: unknown[] = [T6]) => db.adminPool.query(sql, params);
    const reasons = async () => (await view(T6)).floor_reasons;
    expect(await reasons()).toEqual([]);

    await q("INSERT INTO bank_consents (consent_id, tenant_id, memory_space_id, bank_id, requested_scope, state, expires_at) VALUES ('c-old', $1, 'project', 'b', 'pis', 'active', now() - interval '1 day')");
    await q("INSERT INTO bank_consents (consent_id, tenant_id, memory_space_id, bank_id, requested_scope, state, revoked_at) VALUES ('c-rev', $1, 'shared', 'b', 'pis', 'active', now())");
    await q("INSERT INTO bank_consents (consent_id, tenant_id, memory_space_id, bank_id, requested_scope, state) VALUES ('c-rej', $1, 'guest', 'b', 'pis', 'rejected')");
    await q("INSERT INTO provider_cards (card_id, tenant_id, memory_space_id, idempotency_key, name, purpose, card_type, state) VALUES ('card-old', $1, 'home', 'k-old', 'n', 'p', 'virtual', 'closed')");
    await q("INSERT INTO bank_accounts (bank_account_id, tenant_id, memory_space_id, provider_account_id, consent_id, bank_id, active) VALUES ('a-old', $1, 'home', 'x-old', 'c-rej', 'b', false)");
    expect(await reasons(), "utløpt, tilbakekalt, avvist, lukket og inaktivt teller ikke").toEqual([]);

    await q("INSERT INTO contracts (contract_id, tenant_id, memory_space_id, title) VALUES ('ct-1', $1, 'business', 'x')");
    expect(await reasons()).toContain("data_class:confidential_ip");
    await q("INSERT INTO business_companies (company_id, tenant_id, memory_space_id, name) VALUES ('co-1', $1, 'shared', 'x')");
    expect(await reasons()).toContain("data_class:customer_data");
    await q("INSERT INTO business_contacts (contact_id, tenant_id, memory_space_id, name) VALUES ('p-1', $1, 'guest', 'x')");
    expect(await reasons()).toContain("data_class:customer_data");
    await q("INSERT INTO bank_consents (consent_id, tenant_id, memory_space_id, bank_id, requested_scope, state) VALUES ('c-live', $1, 'business', 'b', 'ais', 'active')");
    expect(await reasons()).toContain("resource:financial_read");
    expect(await reasons()).not.toContain("resource:payment_write");
    await q("INSERT INTO bank_accounts (bank_account_id, tenant_id, memory_space_id, provider_account_id, consent_id, bank_id) VALUES ('a-1', $1, 'project', 'x-1', 'c-live', 'b')");
    expect((await view(T6)).floor).toBe("T2");
    await q("INSERT INTO payment_intents (payment_intent_id, tenant_id, memory_space_id, idempotency_key, purpose, amount_ore, vendor_name, account_code) VALUES ('pi-1', $1, 'personal', 'k-1', 'p', 1, 'v', '1920')");
    expect(await reasons()).toContain("resource:payment_write");
    expect((await view(T6)).floor).toBe("T3");
    // Hele kildesettet, også for tidligere rom: ingenting faller bort fordi et annet rom åpnes.
    expect((await reconcile(T6)).view.floor_reasons).toEqual(expect.arrayContaining(["data_class:confidential_ip", "data_class:customer_data", "resource:financial_read", "resource:payment_write"]));
  });

  it("bankkonto, kort og betalingsutkast teller hver for seg", async () => {
    for (const [suffix, sql, expected] of [
      ["acct", "INSERT INTO bank_accounts (bank_account_id, tenant_id, provider_account_id, consent_id, bank_id) VALUES ('a-' || $1, $1, 'x', 'c-' || $1, 'b')", "resource:financial_read"],
      ["card", "INSERT INTO provider_cards (card_id, tenant_id, idempotency_key, name, purpose, card_type) VALUES ('card-' || $1, $1, 'k', 'n', 'p', 'virtual')", "resource:payment_write"],
      ["intent", "INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, purpose, amount_ore, vendor_name, account_code) VALUES ('pi-' || $1, $1, 'k', 'p', 1, 'v', '1920')", "resource:payment_write"]
    ] as const) {
      const T7 = `t-src-${suffix}`;
      await seedBusiness(db.adminPool, T7, "owner-a");
      // Bankkontoen trenger et samtykke (FK); det er avvist, så kun kontoen teller.
      if (suffix === "acct") await db.adminPool.query("INSERT INTO bank_consents (consent_id, tenant_id, bank_id, state) VALUES ('c-' || $1, $1, 'b', 'rejected')", [T7]);
      await db.adminPool.query(sql, [T7]);
      expect((await view(T7)).floor_reasons, suffix).toContain(expected);
    }
  });

  it("listOrganizationTenants gir kun tenanter med profil", async () => {
    const tenants = await listOrganizationTenants(db.adminPool);
    expect(tenants).toContain("t-rec");
    expect(tenants).not.toContain("t-noprofile");
    expect(tenants).not.toContain("t-personal");
  });
});

describe("MCE1 org A/B: nivå, hendelser og inventar lekker aldri mellom virksomheter", () => {
  it("B ser ikke A sine rader, og A sine koblinger teller ikke for B", async () => {
    await seedBusiness(db.adminPool, "t-a", "owner-a");
    await seedBusiness(db.adminPool, "t-b", "owner-b");
    await registerConnection(db.adminPool, "t-a", "github");
    expect((await reconcile("t-a")).view.effective_tier).toBe("T3");
    expect((await reconcile("t-b", { person_id: "owner-b", source: "api" })).view.effective_tier).toBe("T1");
    const seenByB = await withTenantTransaction(db.appPool, "t-b", async (client) => ({
      tiers: (await client.query("SELECT tenant_id FROM entity_security_tiers")).rows.map((r) => r.tenant_id),
      events: (await client.query("SELECT DISTINCT tenant_id FROM entity_security_tier_events")).rows.map((r) => r.tenant_id)
    }));
    expect(seenByB).toEqual({ tiers: ["t-b"], events: ["t-b"] });
    const noContext = await db.appPool.query("SELECT count(*)::int AS n FROM entity_security_tiers");
    expect(noContext.rows[0].n).toBe(0);
  });

  it("runtime-rollen kan ikke skrive en annen tenants rad (WITH CHECK)", async () => {
    const message = await appAttempt("t-b", [{
      sql: "UPDATE entity_security_tiers SET floor = floor WHERE tenant_id = 't-a' RETURNING tenant_id"
    }]);
    expect(message).toBeNull();
    const insert = await appAttempt("t-b", [{
      sql: `INSERT INTO entity_security_tiers (tenant_id, tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, assigned_by_kind, assigned_by, source)
            VALUES ('t-rec', 'T1', 'T1', '{}', $1, $1, 1, 'system', 'x', 'api')`, params: ["a".repeat(64)]
    }]);
    expect(insert).toMatch(/row-level security|duplicate key/);
    expect((await row("t-a")).floor).toBe("T3");
  });
});

describe("MCE1 migrasjon 191: databasen håndhever reglene uansett hva tjenesten gjør", () => {
  const T = "t-guard";
  const INSERT = `INSERT INTO entity_security_tiers (tenant_id, tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, assigned_by_kind, assigned_by, approval_ref, source)
    VALUES ($1, $2, $3, $4, $5, $5, $6, $7, 'x', $8, 'api')`;
  const digest = "b".repeat(64);
  const seeded = (params: Partial<{ tenant: string; tier: string; floor: string; reasons: string[]; epoch: number; kind: string; ref: string | null }> = {}) => ({
    sql: INSERT,
    params: [params.tenant ?? "t-guard-new", params.tier ?? "T1", params.floor ?? "T1", params.reasons ?? [], digest, params.epoch ?? 1, params.kind ?? "system", params.ref ?? null]
  });
  const EVENT = `INSERT INTO entity_security_tier_events (tenant_id, kind, from_tier, to_tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, actor_kind, actor, source)
    VALUES ($1, 'assigned', NULL, $2, $2, '{}', $3, $3, $4, 'system', 'x', 'api')`;

  beforeAll(async () => {
    await seedBusiness(db.adminPool, T, "owner-a");
    await seedBusiness(db.adminPool, "t-guard-new", "owner-a");
    await registerConnection(db.adminPool, T, "slack");
    await reconcile(T);
    expect((await row(T)).tier).toBe("T2");
  });

  it("automatisk senking, manglende epoke-økning, epoke-senking og nivå under gulvet avvises", async () => {
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET tier = 'T1', floor = 'T1', tier_epoch = tier_epoch + 1 WHERE tenant_id = $1", params: [T] }])).toMatch(/empire_tier_automatic_downgrade/);
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET tier = 'T3' WHERE tenant_id = $1", params: [T] }])).toMatch(/empire_tier_epoch_not_bumped/);
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET tier = 'T3', tier_epoch = tier_epoch + 2 WHERE tenant_id = $1", params: [T] }])).toMatch(/empire_tier_epoch_not_bumped/);
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET tier_epoch = tier_epoch - 1 WHERE tenant_id = $1", params: [T] }])).toMatch(/empire_tier_epoch_decrease/);
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET floor = 'T3' WHERE tenant_id = $1", params: [T] }])).toMatch(/entity_security_tiers_not_below_floor/);
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET tenant_id = 't-guard-new' WHERE tenant_id = $1", params: [T] }])).toMatch(/empire_tier_tenant_immutable|row-level security/);
    expect(await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET assigned_by = 'annen' WHERE tenant_id = $1", params: [T] }])).toMatch(/empire_tier_provenance_immutable/);
  });

  it("en personendring krever en forbrukt godkjenning for empire_tier.set_tier i SAMME tenant", async () => {
    const update = (ref: string) => ({ sql: "UPDATE entity_security_tiers SET tier = 'T3', tier_epoch = tier_epoch + 1, assigned_by_kind = 'person', assigned_by = 'owner-a', approval_ref = $2 WHERE tenant_id = $1", params: [T, ref] });
    expect(await appAttempt(T, [update("nonce-finnes-ikke-0000")])).toMatch(/empire_tier_approval_missing/);
    expect(await appAttempt(T, [update(await consumedApproval(T, { tool: "annet_verktoy" }))])).toMatch(/empire_tier_approval_missing/);
    expect(await appAttempt(T, [update(await consumedApproval(T, { action: "get_state" }))])).toMatch(/empire_tier_approval_missing/);
    expect(await appAttempt(T, [update(await consumedApproval("t-a"))])).toMatch(/empire_tier_approval_missing/);
    // Med riktig godkjenning går vakten, men hendelsen mangler: endringen kan ikke committes uten.
    expect(await appAttempt(T, [update(await consumedApproval(T))], { commit: true })).toMatch(/empire_tier_change_without_event/);
    expect((await row(T)).tier).toBe("T2");
  });

  it("en personendring må bæres av en owner_change-hendelse med SAMME godkjenning; en brukt godkjenning kan ikke brukes igjen", async () => {
    const R = "t-guard-replay";
    await seedBusiness(db.adminPool, R, "owner-a");
    await reconcile(R);
    const update = (tier: string, ref: string) => ({
      sql: "UPDATE entity_security_tiers SET tier = $2, tier_epoch = tier_epoch + 1, assigned_by_kind = 'person', assigned_by = 'owner-a', approval_ref = $3 WHERE tenant_id = $1", params: [R, tier, ref]
    });
    const event = (kind: string, fromTier: string, actorKind: string, approval: string | null) => ({
      sql: `INSERT INTO entity_security_tier_events (tenant_id, kind, from_tier, to_tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, actor_kind, actor, approval_ref, source)
            SELECT tenant_id, $2, $3, tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, $4, 'x', $5, 'api' FROM entity_security_tiers WHERE tenant_id = $1`,
      params: [R, kind, fromTier, actorKind, approval]
    });
    const ref = await consumedApproval(R);
    const other = await consumedApproval(R);
    // Riktig godkjenning i raden, men hendelsen beskriver en systemheving (uten godkjenning), eller bærer en annen godkjenning: nektet.
    expect(await appAttempt(R, [update("T2", ref), event("forced_raise", "T1", "system", null)], { commit: true })).toMatch(/empire_tier_change_without_event/);
    expect(await appAttempt(R, [update("T2", ref), event("owner_change", "T1", "person", other)], { commit: true })).toMatch(/empire_tier_event_state_mismatch/);
    expect((await row(R)).tier).toBe("T1");
    // Den lovlige veien committer; den samme godkjenningen kan aldri bære en endring til.
    expect(await appAttempt(R, [update("T2", ref), event("owner_change", "T1", "person", ref)], { commit: true })).toBeNull();
    expect((await row(R)).tier).toBe("T2");
    expect(await appAttempt(R, [update("T3", ref), event("owner_change", "T2", "person", ref)], { commit: true })).toMatch(/entity_security_tier_events_approval_once/);
    expect((await row(R)).tier).toBe("T2");
    expect((await events(R)).map((e) => e.kind)).toEqual(["assigned", "owner_change"]);
  });

  it("første tildeling av runtime-rollen må være epoke 1, reglene og nivå = gulv, og må ha en hendelse", async () => {
    expect(await appAttempt("t-guard-new", [seeded({ epoch: 2 })])).toMatch(/empire_tier_first_assignment_invalid/);
    expect(await appAttempt("t-guard-new", [seeded({ kind: "person", ref: "nonce-abcdefghijklmnop" })])).toMatch(/empire_tier_first_assignment_invalid/);
    expect(await appAttempt("t-guard-new", [seeded({ tier: "T3", floor: "T1" })])).toMatch(/empire_tier_first_assignment_invalid/);
    expect(await appAttempt("t-guard-new", [seeded()])).toMatch(/empire_tier_change_without_event/);
    expect(await appAttempt("t-guard-new", [seeded(), { sql: EVENT, params: ["t-guard-new", "T1", digest, 1] }])).toBeNull();
    expect(await appAttempt("t-guard-new", [seeded(), { sql: EVENT, params: ["t-guard-new", "T2", digest, 1] }])).toMatch(/empire_tier_event_state_mismatch/);
    expect(await appAttempt("t-guard-new", [seeded(), { sql: EVENT, params: ["t-guard-new", "T1", digest, 2] }])).toMatch(/empire_tier_event_state_mismatch/);
  });

  it("en hendelse fra en annen transaksjon teller ikke (txid settes av databasen)", async () => {
    const message = await appAttempt(T, [{ sql: "UPDATE entity_security_tiers SET tier = 'T3', floor = 'T3', tier_epoch = tier_epoch + 1 WHERE tenant_id = $1", params: [T] }], { commit: true });
    expect(message).toMatch(/empire_tier_change_without_event/);
    const forged = await appAttempt(T, [{
      sql: `INSERT INTO entity_security_tier_events (tenant_id, kind, from_tier, to_tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, actor_kind, actor, source, txid, occurred_at)
            VALUES ($1, 'floor_changed', 'T2', 'T2', 'T2', '{}', $2, $2, 1, 'system', 'x', 'api', 1, '2000-01-01')`, params: [T, digest]
    }], { commit: true });
    expect(forged).toBeNull();
    const last = (await db.adminPool.query("SELECT txid, occurred_at FROM entity_security_tier_events WHERE tenant_id = $1 ORDER BY event_id DESC LIMIT 1", [T])).rows[0];
    expect(Number(last.txid)).toBeGreaterThan(1);
    expect((last.occurred_at as Date).getUTCFullYear()).toBeGreaterThan(2000);
  });

  it("ingen sletting eller tømming, og hendelsene er append-only (også for admin)", async () => {
    await expect(db.adminPool.query("DELETE FROM entity_security_tiers WHERE tenant_id = $1", [T])).rejects.toThrow(/empire_tier_delete_forbidden/);
    await expect(db.adminPool.query("TRUNCATE entity_security_tiers")).rejects.toThrow(/empire_tier_delete_forbidden/);
    await expect(db.adminPool.query("UPDATE entity_security_tier_events SET actor = 'x' WHERE tenant_id = $1", [T])).rejects.toThrow(/append_only_table/);
    await expect(db.adminPool.query("DELETE FROM entity_security_tier_events WHERE tenant_id = $1", [T])).rejects.toThrow(/append_only_table/);
    await expect(db.adminPool.query("TRUNCATE entity_security_tier_events")).rejects.toThrow(/append_only_table/);
    expect(await appAttempt(T, [{ sql: "DELETE FROM entity_security_tiers WHERE tenant_id = $1", params: [T] }])).toMatch(/permission denied/);
    expect(await appAttempt(T, [{ sql: "DELETE FROM entity_security_tier_events WHERE tenant_id = $1", params: [T] }])).toMatch(/permission denied/);
  });

  it("jarvis_definer har ingen rettigheter på tabellene", async () => {
    const grants = await db.adminPool.query("SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_name IN ('entity_security_tiers', 'entity_security_tier_events') AND grantee IN ('jarvis_app', 'jarvis_definer', 'PUBLIC') ORDER BY table_name, grantee, privilege_type");
    expect(grants.rows.map((g) => `${g.grantee}:${g.table_name}:${g.privilege_type}`)).toEqual([
      "jarvis_app:entity_security_tier_events:INSERT", "jarvis_app:entity_security_tier_events:SELECT",
      "jarvis_app:entity_security_tiers:INSERT", "jarvis_app:entity_security_tiers:SELECT", "jarvis_app:entity_security_tiers:UPDATE"
    ]);
  });

  it("SQL-listen over gulvårsaker er NØYAKTIG TypeScript-mengden (og avviser ukjente, NULL og for mange)", async () => {
    const ok = async (codes: unknown): Promise<boolean> => (await db.adminPool.query("SELECT jarvis_empire_reasons_ok($1::text[]) AS ok", [codes])).rows[0].ok as boolean;
    expect(await ok([...FLOOR_REASON_CODES])).toBe(true);
    for (const code of FLOOR_REASON_CODES) expect(await ok([code]), code).toBe(true);
    expect(await ok(["resource:business_app", "resource:noe_annet"])).toBe(false);
    expect(await ok(["authority:none"])).toBe(false);
    expect(await ok([null])).toBe(false);
    expect(await ok(null)).toBe(false);
    expect(await ok([...FLOOR_REASON_CODES, FLOOR_REASON_CODES[0]])).toBe(false);
    const definition = (await db.adminPool.query("SELECT prosrc FROM pg_proc WHERE proname = 'jarvis_empire_reasons_ok'")).rows[0].prosrc as string;
    const inSql = [...definition.matchAll(/'((?:resource|data_class|authority|regulatory):[a-z_A-D]+)'/g)].map((m) => m[1]).sort();
    expect(inSql).toEqual([...FLOOR_REASON_CODES].sort());
  });
});

describe("MCE1 eierendringen (applyOwnerTierChange): godkjenning, tilstand og gulv kontrolleres på nytt under lås", () => {
  const T = "t-change";
  const change = async (patch: Partial<{ from_tier: "T1" | "T2" | "T3" | "T4"; to_tier: "T1" | "T2" | "T3" | "T4"; inventory_digest: string; tier_epoch: number }> = {}) => {
    const current = await view(T);
    return { tenant_id: T, from_tier: current.stored!.tier, to_tier: "T4" as const, inventory_digest: current.inventory_digest!, tier_epoch: current.stored!.tier_epoch, ...patch };
  };

  beforeAll(async () => {
    await seedBusiness(db.adminPool, T, "owner-a");
    await registerConnection(db.adminPool, T, "slack");
    await reconcile(T);
  });

  it("heving med forbrukt godkjenning: person, epoke +1, hendelse owner_change og revisjon", async () => {
    const ref = await consumedApproval(T);
    const result = await applyOwnerTierChange(db.appPool, TEST_CATALOG, await change({ to_tier: "T3" }), ACTOR, ref);
    expect(result.ok).toBe(true);
    expect(await row(T)).toMatchObject({ tier: "T3", floor: "T2", tier_epoch: 2, assigned_by_kind: "person", assigned_by: "owner-a", approval_ref: ref });
    expect((await events(T)).at(-1)).toMatchObject({ kind: "owner_change", from_tier: "T2", to_tier: "T3", actor_kind: "person", actor: "owner-a", approval_ref: ref });
    const audit = (await audits(T)).at(-1);
    expect(audit).toMatchObject({ type: "empire.tier_changed", decision: "ALLOW", action: "set_tier" });
    // Samme godkjenning kan ikke gjenbrukes til en ny endring (unik per tenant).
    await expect(applyOwnerTierChange(db.appPool, TEST_CATALOG, await change({ to_tier: "T4" }), ACTOR, ref)).rejects.toThrow(/entity_security_tier_events_approval_once/);
    expect((await row(T)).tier).toBe("T3");
  });

  it("senking ned til gulvet er lovlig med godkjenning; under gulvet avvises", async () => {
    expect(await applyOwnerTierChange(db.appPool, TEST_CATALOG, await change({ to_tier: "T1" }), ACTOR, await consumedApproval(T))).toEqual({ ok: false, rejection: "below_floor" });
    expect((await row(T)).tier).toBe("T3");
    const lowered = await applyOwnerTierChange(db.appPool, TEST_CATALOG, await change({ to_tier: "T2" }), ACTOR, await consumedApproval(T));
    expect(lowered.ok).toBe(true);
    expect(await row(T)).toMatchObject({ tier: "T2", floor: "T2", tier_epoch: 3, assigned_by_kind: "person" });
  });

  it("foreldet nivå eller inventaravtrykk, ingen endring og ikke aktiv avvises uten å skrive", async () => {
    const ref = await consumedApproval(T);
    const apply = async (patch: Parameters<typeof change>[0]) => applyOwnerTierChange(db.appPool, TEST_CATALOG, await change(patch), ACTOR, ref);
    expect(await apply({ from_tier: "T3" })).toEqual({ ok: false, rejection: "stale_tier" });
    // Samme nivå og inventar, men en annen epoke: en gammel godkjenning kan ikke tas igjen.
    expect(await apply({ tier_epoch: 2 })).toEqual({ ok: false, rejection: "stale_tier" });
    expect(await apply({ inventory_digest: "c".repeat(64) })).toEqual({ ok: false, rejection: "stale_inventory" });
    expect(await apply({ to_tier: "T2" })).toEqual({ ok: false, rejection: "no_change" });
    const seen = await change({ to_tier: "T4" });
    await registerConnection(db.adminPool, T, "openai", { mode: "ai_provider" });
    expect(await applyOwnerTierChange(db.appPool, TEST_CATALOG, seen, ACTOR, ref)).toEqual({ ok: false, rejection: "stale_inventory" });
    await setLifecycle(db.adminPool, T, "active", "suspended");
    expect((await view(T)).lifecycle).toBe("suspended");
    expect(await apply({ to_tier: "T4" })).toEqual({ ok: false, rejection: "not_active" });
    expect(await count("entity_security_tier_events", T)).toBe(3);
  });

  it("uten lagret nivå (ikke tildelt) avvises endringen; uavklart avvises", async () => {
    await seedBusiness(db.adminPool, "t-nostored", "owner-a");
    const pending = await view("t-nostored");
    expect(await applyOwnerTierChange(db.appPool, TEST_CATALOG, { tenant_id: "t-nostored", from_tier: "T1", to_tier: "T2", inventory_digest: pending.inventory_digest!, tier_epoch: 1 }, ACTOR, await consumedApproval("t-nostored"))).toEqual({ ok: false, rejection: "not_assigned" });
    expect(await applyOwnerTierChange(db.appPool, TEST_CATALOG, { tenant_id: "t-noprofile", from_tier: "T1", to_tier: "T2", inventory_digest: "d".repeat(64), tier_epoch: 1 }, ACTOR, await consumedApproval("t-noprofile"))).toEqual({ ok: false, rejection: "unresolved" });
  });
});

describe("MCE1 EntityStateSource: kun avklarte virksomheter med lagret nivå", () => {
  it("gir livssyklus, levende innganger og lagret nivå; uavklarte utelates; verifikasjonen avstemmer (tildeler og hever)", async () => {
    await seedBusiness(db.adminPool, "t-src-a", "owner-a");
    await seedBusiness(db.adminPool, "t-src-b", "owner-a", { lifecycle: "suspended" });
    const source = createEntityStateSource({ pool: db.appPool, catalog: TEST_CATALOG });
    const first = await source.statesOf(["t-src-a", "t-src-b", "t-noprofile", "t-unknown", "t-finnes-ikke", "t-src-a"]);
    expect([...first.keys()].sort()).toEqual(["t-src-a", "t-src-b"]);
    expect(first.get("t-src-a")).toMatchObject({ lifecycle: "active", held_tier: "T1", tier_inputs: { authority_class: "none" } });
    expect(first.get("t-src-b")).toMatchObject({ lifecycle: "suspended", held_tier: "T1" });
    expect((await row("t-src-a")).tier_epoch).toBe(1);
    await registerConnection(db.adminPool, "t-src-a", "github");
    const second = await source.statesOf(["t-src-a"]);
    expect(second.get("t-src-a")).toMatchObject({ held_tier: "T3", tier_inputs: { authority_class: "D" } });
    expect((await row("t-src-a")).tier_epoch).toBe(2);
    expect((await events("t-src-a")).at(-1)).toMatchObject({ kind: "forced_raise", source: "api" });
  });

  it("en pool uten databasetilgang kaster (verifikatoren svarer «kilden utilgjengelig»), den gir aldri en tom, «ren» entitet", async () => {
    const broken = { connect: async () => { throw new Error("ingen forbindelse"); }, query: async () => { throw new Error("ingen forbindelse"); } } as unknown as pg.Pool;
    await expect(createEntityStateSource({ pool: broken, catalog: TEST_CATALOG }).statesOf(["t-src-a"])).rejects.toThrow();
  });
});
