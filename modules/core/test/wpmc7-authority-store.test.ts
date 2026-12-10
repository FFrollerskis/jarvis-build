import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHORITY_AUDIT_TYPES, EXTERNAL_TENANT_POLICY_TEMPLATE, OWNER_DEFAULT_POLICY, authorityPolicyDigest, type AuthorityPolicy } from "@jarvis/contracts";
import { AuthorityPolicyService, PgApproverRegistryV2, PgAuthorityAuditWriter, PgAuthorityFacts, PgPolicyVersionSource, withTenantTransaction } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { buildMc7World, externalPolicyWithFinance, type Mc7Actor, type Mc7World } from "./support/wpmc7-db.ts";

/**
 * WP-MC7 K4/K5/K7 (database): godkjennerregisteret, policyfakta, revisjonsskriveren, policytjenesten og policy_version-kilden mot en ekte Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS, som i drift). TO tenants og flere personer pr tenant
 * (eier, økonomi, revisor, system; en person som er medlem av begge tenants med ulike enheter) i ALLE tester.
 */
let db: Mc3Db;
let w: Mc7World;
let seq = 0;
const broken = { connect: async () => { throw new Error("db_down"); }, query: async () => { throw new Error("db_down"); } } as unknown as pg.Pool;
const actorsOf = (world: Mc7World): Mc7Actor[] => Object.values(world.actors);

/** En fersk tenant (uten policy, uten organisasjon) til tester som ikke skal forurense verdenen. */
async function freshTenant(name: string): Promise<string> {
  seq += 1;
  const tenant = `t-mc7s-${name}-${seq}`;
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  return tenant;
}

async function freshPerson(name: string): Promise<string> {
  seq += 1;
  const person = `p-mc7s-${name}-${seq}`;
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  return person;
}

/** En fersk tenant med en eier som er MEDLEM (runtime-rollen ser kun personer i gjeldende tenant: `people` har RLS via medlemskap). */
async function freshTenantWithOwner(name: string): Promise<{ tenant: string; owner: string }> {
  const tenant = await freshTenant(name);
  const owner = await freshPerson(`${name}-owner`);
  await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, 'owner', 'active')", [owner, tenant]);
  await db.admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner']::text[] WHERE person_id = $1 AND tenant_id = $2", [owner, tenant]);
  return { tenant, owner };
}

beforeAll(async () => {
  db = await startMc3Db("mc7s");
  w = await buildMc7World(db, "mc7s");
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A. Godkjennerregisteret
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("A. PgApproverRegistryV2", () => {
  const registry = (): PgApproverRegistryV2 => new PgApproverRegistryV2(db.app);

  it("hver av de ni aktørene (to tenants, flere personer pr tenant) gir sine EGNE fakta: person, tenant, nøkkelavtrykk, roller, grenser, epoke, tillit og livssyklus", async () => {
    for (const actor of actorsOf(w)) {
      const facts = await registry().approverFactsFor(actor.device, actor.tenant);
      expect(facts, actor.key).toBeDefined();
      expect(facts?.device_id).toBe(actor.device);
      expect(facts?.device_tenant_id).toBe(actor.tenant);
      expect(facts?.device_person_id).toBe(actor.person);
      expect(facts?.key_fingerprint).toBe(actor.fingerprint);
      expect(facts?.key).not.toBeNull();
      expect(facts?.membership.exists).toBe(true);
      expect(facts?.membership.status).toBe("active");
      expect(facts?.membership.started).toBe(true);
      expect(facts?.membership.not_expired).toBe(true);
      expect([...(facts?.membership.roles ?? [])].sort()).toEqual([...actor.roles].sort());
      expect(facts?.membership.limits).toEqual(actor.limits);
      expect(facts?.membership.epoch).toBe(await w.epochOf(actor));
      expect(facts?.membership.lifecycle_state).toBe("active");
      expect(facts?.trust).toMatchObject({ state: "trusted", device_kind_source: "trusted_provisioning" });
      expect(Array.isArray(facts?.trust?.evidence)).toBe(true);
    }
  });

  it("tenant-skoping: en enhet finnes aldri i en ANNEN tenant, og samme person i to tenants har to ulike enheter, nøkler og roller", async () => {
    const { aOwner, bOwner, multiA, multiB } = w.actors;
    expect(await registry().approverFactsFor(aOwner.device, w.tenantB)).toBeUndefined();
    expect(await registry().approverFactsFor(bOwner.device, w.tenantA)).toBeUndefined();
    const a = await registry().approverFactsFor(multiA.device, w.tenantA);
    const b = await registry().approverFactsFor(multiB.device, w.tenantB);
    expect(a?.device_person_id).toBe(b?.device_person_id);
    expect(a?.device_id).not.toBe(b?.device_id);
    expect(a?.key_fingerprint).not.toBe(b?.key_fingerprint);
    expect([...(a?.membership.roles ?? [])]).toEqual(["finance"]);
    expect([...(b?.membership.roles ?? [])]).toEqual(["viewer_auditor"]);
    expect(await registry().approverFactsFor(multiA.device, w.tenantB)).toBeUndefined();
    expect(await registry().approverFactsFor("d-finnes-ikke", w.tenantA)).toBeUndefined();
  });

  it("oppslaget er tenant-skopet av SQL-en selv, ikke bare av RLS (admin-pool omgår RLS): samme person med ulike roller i to tenants gir alltid rollene til DEN tenanten oppslaget gjelder", async () => {
    const { multiA, multiB } = w.actors;
    const bypass = new PgApproverRegistryV2(db.admin);
    const inB = await bypass.approverFactsFor(multiB.device, w.tenantB);
    expect(inB?.device_tenant_id).toBe(w.tenantB);
    expect([...(inB?.membership.roles ?? [])]).toEqual(["viewer_auditor"]);
    expect(inB?.membership.limits).toEqual({});
    const inA = await bypass.approverFactsFor(multiA.device, w.tenantA);
    expect([...(inA?.membership.roles ?? [])]).toEqual(["finance"]);
    expect(inA?.membership.limits).toEqual({ approval_limit_minor: 50_000, approval_currency: "NOK" });
    expect(await bypass.approverFactsFor(multiB.device, w.tenantA)).toBeUndefined();
  });

  it("en medlemskapsendring gjelder UMIDDELBART (ingen cache) og øker epoken: status, roller, grenser og vindu", async () => {
    const actor = w.actors.aOps;
    const before = await registry().approverFactsFor(actor.device, actor.tenant);
    await w.setMembership(actor, { roles: ["system", "owner"] });
    const afterRoles = await registry().approverFactsFor(actor.device, actor.tenant);
    expect([...(afterRoles?.membership.roles ?? [])].sort()).toEqual(["owner", "system"]);
    expect(afterRoles?.membership.epoch).toBe((before?.membership.epoch ?? 0) + 1);
    await w.setMembership(actor, { roles: ["system"] });
    await w.setMembership(actor, { status: "suspended" });
    const suspended = await registry().approverFactsFor(actor.device, actor.tenant);
    expect(suspended?.membership.status).toBe("suspended");
    await w.setMembership(actor, { status: "active" });
    await w.setMembership(actor, { validFrom: "2999-01-01T00:00:00Z" });
    expect((await registry().approverFactsFor(actor.device, actor.tenant))?.membership.started).toBe(false);
    await w.setMembership(actor, { validFrom: null, validTo: "2000-01-01T00:00:00Z" });
    // valid_to i fortiden mot valid_from null: utløpt
    expect((await registry().approverFactsFor(actor.device, actor.tenant))?.membership.not_expired).toBe(false);
    await w.setMembership(actor, { validTo: null });
    const restored = await registry().approverFactsFor(actor.device, actor.tenant);
    expect(restored?.membership.started).toBe(true);
    expect(restored?.membership.not_expired).toBe(true);
    expect(restored?.membership.epoch).toBe(await w.epochOf(actor));
  });

  it("tillitstilstanden og tilbakekalling gjelder umiddelbart: limited vises som limited, en tilbakekalt enhet finnes ikke lenger", async () => {
    const actor = w.actors.aAud;
    await w.setTrust(actor, "limited");
    expect((await registry().approverFactsFor(actor.device, actor.tenant))?.trust?.state).toBe("limited");
    await w.setTrust(actor, "trusted");
    expect((await registry().approverFactsFor(actor.device, actor.tenant))?.trust?.state).toBe("trusted");
    const doomed = w.actors.bAud;
    await w.setTrust(doomed, "revoked");
    expect(await registry().approverFactsFor(doomed.device, doomed.tenant)).toBeUndefined();
  });

  it("nøkkelrotasjon gir et nytt avtrykk; en organisasjon i en annen livssyklus og en tenant uten profil vises riktig", async () => {
    const actor = w.actors.bOwner;
    const before = await registry().approverFactsFor(actor.device, actor.tenant);
    const rotated = await w.rotateKey(actor);
    const after = await registry().approverFactsFor(actor.device, actor.tenant);
    expect(after?.key_fingerprint).not.toBe(before?.key_fingerprint);
    expect(after?.key).not.toBeNull();
    expect(rotated.pem.length).toBeGreaterThan(0);
    // tilbake til samme nøkkel (resten av testene signerer med actor.privateKey)
    await db.admin.query("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [actor.device, actor.pem]);
    await w.setLifecycle(w.tenantB, "archived");
    expect((await registry().approverFactsFor(actor.device, actor.tenant))?.membership.lifecycle_state).toBe("archived");
    await w.setLifecycle(w.tenantB, null);
    expect((await registry().approverFactsFor(actor.device, actor.tenant))?.membership.lifecycle_state).toBeNull();
    await w.setLifecycle(w.tenantB, "active");
  });

  it("en databasefeil kastes (gaten gjør den til DENY), aldri et stille «fant ingen»", async () => {
    await expect(new PgApproverRegistryV2(broken).approverFactsFor(w.actors.aOwner.device, w.tenantA)).rejects.toThrow("db_down");
  });

  it("fiks-runde 2 (L-4, S20/S21): en enhet hvis person IKKE har medlemsrad (admin slettet raden; `devices` har ingen FK mot `person_tenants`) gir fakta med `membership.exists = false` og null status/epoke og tomme roller, ALDRI `undefined` (= `unknown_device`); verifikatoren avviser da som `approver_membership_missing`", async () => {
    const member = await w.addMember(w.tenantA, "nomem", "member", ["finance"]);
    const before = await registry().approverFactsFor(member.device, member.tenant);
    expect(before?.membership.exists).toBe(true);
    expect(before?.membership.status).toBe("active");
    await db.admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [member.person, member.tenant]);
    const after = await registry().approverFactsFor(member.device, member.tenant);
    expect(after, "enheten finnes fortsatt (ingen FK): fakta skal returneres").toBeDefined();
    expect(after?.device_person_id).toBe(member.person);
    expect(after?.membership).toMatchObject({ exists: false, status: null, epoch: null, roles: [] });
    // en enhet som ikke finnes i det hele tatt er fortsatt `undefined` (kontroll: de to tilfellene er forskjellige)
    expect(await registry().approverFactsFor(`${member.device}-finnes-ikke`, member.tenant)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// B. Policyfakta og roller
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("B. PgAuthorityFacts", () => {
  const facts = (): PgAuthorityFacts => new PgAuthorityFacts(db.app);

  it("tenant A uten policyrad: ingen policy, ikke uleselig; rollene følger personen (eier, økonomi, revisor, system)", async () => {
    for (const actor of [w.actors.aOwner, w.actors.aFin, w.actors.aAud, w.actors.aOps]) {
      const loaded = await facts().load(w.tenantA, actor.person);
      expect(loaded.policy, actor.key).toBeNull();
      expect(loaded.policy_unreadable, actor.key).toBe(false);
      expect([...loaded.requester_roles].sort(), actor.key).toEqual([...actor.roles].sort());
    }
  });

  it("tenant B: policy v1 med verifisert kontrollsum, og rollene gjelder KUN i riktig tenant (samme person, to tenants)", async () => {
    const loaded = await facts().load(w.tenantB, w.actors.bOwner.person);
    expect(loaded.policy?.version).toBe(1);
    expect(loaded.policy?.tenant_id).toBe(w.tenantB);
    expect(loaded.policy?.policy_digest).toBe(authorityPolicyDigest(externalPolicyWithFinance()));
    expect(loaded.policy?.policy).toEqual(externalPolicyWithFinance());
    expect([...loaded.requester_roles]).toEqual(["owner"]);
    const multiInB = await facts().load(w.tenantB, w.actors.multiB.person);
    const multiInA = await facts().load(w.tenantA, w.actors.multiA.person);
    expect([...multiInB.requester_roles]).toEqual(["viewer_auditor"]);
    expect([...multiInA.requester_roles]).toEqual(["finance"]);
    // en person fra tenant A har ingen roller i tenant B
    expect([...(await facts().load(w.tenantB, w.actors.aOwner.person)).requester_roles]).toEqual([]);
  });

  it("kun et BRUKBART medlemskap gir roller: suspendert, ikke startet, utløpt, organisasjon som ikke tar imot sesjoner, og en fremmed person gir tom liste", async () => {
    const tenant = await freshTenant("roles");
    const person = await freshPerson("roles");
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, 'member', 'active')", [person, tenant]);
    await db.admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner']::text[] WHERE person_id = $1 AND tenant_id = $2", [person, tenant]);
    const roles = async (): Promise<string[]> => [...(await facts().load(tenant, person)).requester_roles];
    expect(await roles()).toEqual(["owner"]);
    await db.admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [person, tenant]);
    expect(await roles()).toEqual([]);
    await db.admin.query("UPDATE person_tenants SET status = 'active', status_reason = NULL WHERE person_id = $1 AND tenant_id = $2", [person, tenant]);
    await db.admin.query("UPDATE person_tenants SET valid_from = now() + interval '1 day' WHERE person_id = $1 AND tenant_id = $2", [person, tenant]);
    expect(await roles()).toEqual([]);
    await db.admin.query("UPDATE person_tenants SET valid_from = NULL, valid_to = now() - interval '1 day' WHERE person_id = $1 AND tenant_id = $2", [person, tenant]);
    expect(await roles()).toEqual([]);
    await db.admin.query("UPDATE person_tenants SET valid_to = NULL WHERE person_id = $1 AND tenant_id = $2", [person, tenant]);
    expect(await roles()).toEqual(["owner"]);
    await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, 'archived')", [`org-${tenant}`, tenant]);
    expect(await roles()).toEqual([]);
    expect([...(await facts().load(tenant, "p-finnes-ikke")).requester_roles]).toEqual([]);
  });

  it("eldre medlemskap uten typede roller: kun den eldre eier-etiketten gir `owner`; alt annet gir ingen rolle (minste privilegium)", async () => {
    const tenant = await freshTenant("legacy");
    const owner = await freshPerson("legacy-owner");
    const member = await freshPerson("legacy-member");
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $3, 'owner', 'active'), ($2, $3, 'member', 'active')", [owner, member, tenant]);
    await db.admin.query("UPDATE person_tenants SET org_roles = '{}'::text[] WHERE tenant_id = $1", [tenant]);
    expect([...(await facts().load(tenant, owner)).requester_roles]).toEqual(["owner"]);
    expect([...(await facts().load(tenant, member)).requester_roles]).toEqual([]);
  });

  it("en uleselig policyrad (feil kontrollsum) gir `policy_unreadable` og ingen policy; en rad for en annen tenant vises aldri", async () => {
    const tenant = await freshTenant("corrupt");
    await db.admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'korrupt', NULL)",
      [tenant, JSON.stringify(OWNER_DEFAULT_POLICY), "0".repeat(64)]
    );
    const loaded = await facts().load(tenant, "p-hvem-som-helst");
    expect(loaded.policy).toBeNull();
    expect(loaded.policy_unreadable).toBe(true);
    // en annen tenants policy påvirkes ikke
    expect((await facts().load(w.tenantB, w.actors.bOwner.person)).policy_unreadable).toBe(false);
  });

  it("den HØYESTE versjonen gjelder, og en databasefeil kastes", async () => {
    const tenant = await freshTenant("latest");
    await w.publishPolicy(tenant, OWNER_DEFAULT_POLICY);
    await w.publishPolicy(tenant, EXTERNAL_TENANT_POLICY_TEMPLATE);
    const loaded = await facts().load(tenant, "p-x");
    expect(loaded.policy?.version).toBe(2);
    expect(loaded.policy?.policy).toEqual(EXTERNAL_TENANT_POLICY_TEMPLATE);
    await expect(new PgAuthorityFacts(broken).load(tenant, "p-x")).rejects.toThrow("db_down");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C. Revisjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("C. PgAuthorityAuditWriter", () => {
  it("skriver én `authority.*`-rad med faste felt i riktig tenant (med korrelasjon), og tenant B ser aldri A sin rad", async () => {
    const writer = new PgAuthorityAuditWriter(db.app);
    const actor = w.actors.bOwner;
    await writer.write({
      type: AUTHORITY_AUDIT_TYPES.denied, decision: "DENY", reason: "authority_v2_viewer_auditor_read_only", tenant_id: actor.tenant, person_id: actor.person, session_id: "sess-x", device_id: actor.device,
      tool_id: "notes", action: "create", capability_class: "B",
      payload: { mode: "enforce", stage: "resolve", class: "B", policy_version: 1, contract: "none", pc1: false, reasons: ["viewer_auditor_read_only"] }, task_id: "task-mc7s", trace_id: "trace-mc7s"
    });
    const rows = await w.audits(actor.tenant, AUTHORITY_AUDIT_TYPES.denied);
    const row = rows.find((r) => r.task_id === "task-mc7s");
    expect(row).toMatchObject({ decision: "DENY", reason: "authority_v2_viewer_auditor_read_only", person_id: actor.person, device_id: actor.device, tool_id: "notes", action: "create", capability_class: "B", trace_id: "trace-mc7s" });
    expect(row?.payload).toEqual({ mode: "enforce", stage: "resolve", class: "B", policy_version: 1, contract: "none", pc1: false, reasons: ["viewer_auditor_read_only"] });
    expect((await w.audits(w.tenantA, AUTHORITY_AUDIT_TYPES.denied)).some((r) => r.task_id === "task-mc7s")).toBe(false);
  });

  it("en databasefeil kastes (gaten teller den og endrer ingen avgjørelse)", async () => {
    await expect(new PgAuthorityAuditWriter(broken).write({
      type: AUTHORITY_AUDIT_TYPES.denied, decision: "DENY", reason: "x", tenant_id: w.tenantA, person_id: w.actors.aOwner.person, session_id: "s", device_id: "d", tool_id: "t", action: "a", capability_class: "B", payload: {}
    })).rejects.toThrow("db_down");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D. Policytjenesten
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("D. AuthorityPolicyService", () => {
  const runtime = (): AuthorityPolicyService => new AuthorityPolicyService(db.app);
  const admin = (): AuthorityPolicyService => new AuthorityPolicyService(db.admin);

  it("runtime kan LESE (status, historikk) men IKKE skrive: publish over runtime-poolen er `insufficient_privilege` (hverken seeding eller en senere versjon, og ingen revisjonsrad); admin seeder versjon 1 og publiserer neste versjon", async () => {
    const { tenant, owner } = await freshTenantWithOwner("publish");
    expect(await runtime().current(tenant)).toEqual({ state: "none" });
    for (const kind of ["owner", "external"] as const) {
      expect(await runtime().publish({ tenant_id: tenant, policy: AuthorityPolicyService.defaultPolicyFor(kind), reason: "forsøk fra runtime", actor_person_id: owner })).toEqual({ ok: false, code: "insufficient_privilege" });
    }
    expect(await runtime().current(tenant)).toEqual({ state: "none" });
    expect(await w.audits(tenant, AUTHORITY_AUDIT_TYPES.policy_published)).toEqual([]);
    const seeded = await admin().publish({ tenant_id: tenant, policy: AuthorityPolicyService.defaultPolicyFor("owner"), reason: "seed ved opprettelse", actor_person_id: owner });
    expect(seeded).toMatchObject({ ok: true, version: 1, supersedes: null });
    // også med en eksisterende versjon 1 kan runtime ikke publisere versjon 2
    expect(await runtime().publish({ tenant_id: tenant, policy: AuthorityPolicyService.defaultPolicyFor("external"), reason: "forsøk", actor_person_id: owner })).toEqual({ ok: false, code: "insufficient_privilege" });
    const published = await admin().publish({ tenant_id: tenant, policy: AuthorityPolicyService.defaultPolicyFor("external"), reason: "stram inn", actor_person_id: owner });
    expect(published).toMatchObject({ ok: true, version: 2, supersedes: 1 });
    const current = await runtime().current(tenant);
    expect(current.state).toBe("ok");
    expect(current.state === "ok" ? current.record.version : 0).toBe(2);
    const history = await runtime().history(tenant);
    expect(history.map((h) => [h.version, h.supersedes, h.readable, h.created_by])).toEqual([[2, 1, true, `person:${owner}`], [1, null, true, `person:${owner}`]]);
  });

  it("versjonstaket: ved 2147483647 nektes en ny versjon som `version_limit` (aldri en rå overflyt-feil), og ingenting skrives", async () => {
    const { tenant, owner } = await freshTenantWithOwner("vlimit");
    const policy = AuthorityPolicyService.defaultPolicyFor("owner");
    // tellerens øvre ende nås kun ved å slå av innsettingsvakten ett øyeblikk (admin, test); kjeden ellers er hullfri
    await db.admin.query("ALTER TABLE authority_policies DISABLE TRIGGER authority_policies_insert_guard");
    try {
      await db.admin.query(
        "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 2147483647, $2::jsonb, $3, 'system:test_seed', 'test', 2147483646)",
        [tenant, JSON.stringify(policy), authorityPolicyDigest(policy)]
      );
    } finally {
      await db.admin.query("ALTER TABLE authority_policies ENABLE TRIGGER authority_policies_insert_guard");
    }
    expect(await admin().publish({ tenant_id: tenant, policy, reason: "forsøk over taket", actor_person_id: owner })).toEqual({ ok: false, code: "version_limit" });
    expect(Number((await db.admin.query("SELECT count(*) AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n)).toBe(1);
    // vakten er på igjen: også databasen avviser en ny versjon over taket (overflyt i `siste + 1`), og ingenting ble skrevet
    await expect(db.admin.query("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 5, $2::jsonb, $3, 'system:test_seed', 'test', 4)", [tenant, JSON.stringify(policy), authorityPolicyDigest(policy)])).rejects.toThrow();
    expect(Number((await db.admin.query("SELECT count(*) AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n)).toBe(1);
  });

  it("ugyldig policy, begrunnelse, aktør og tenant avvises FØR noe skrives (lukkede koder)", async () => {
    const { tenant, owner } = await freshTenantWithOwner("invalid");
    const base = { tenant_id: tenant, policy: OWNER_DEFAULT_POLICY, reason: "ok", actor_person_id: owner };
    expect(await runtime().publish({ ...base, policy: {} })).toEqual({ ok: false, code: "policy_invalid" });
    expect(await runtime().publish({ ...base, policy: { ...OWNER_DEFAULT_POLICY, extra: 1 } })).toEqual({ ok: false, code: "policy_invalid" });
    const withAuditor = JSON.parse(JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE)) as AuthorityPolicy;
    withAuditor.approval.approver_roles = ["viewer_auditor"];
    expect(await runtime().publish({ ...base, policy: withAuditor })).toEqual({ ok: false, code: "policy_invalid" });
    expect(await runtime().publish({ ...base, reason: "" })).toEqual({ ok: false, code: "reason_invalid" });
    expect(await runtime().publish({ ...base, reason: "   " })).toEqual({ ok: false, code: "reason_invalid" });
    expect(await runtime().publish({ ...base, reason: 5 })).toEqual({ ok: false, code: "reason_invalid" });
    expect(await runtime().publish({ ...base, actor_person_id: "p-finnes-ikke" })).toEqual({ ok: false, code: "actor_invalid" });
    expect(await runtime().publish({ ...base, actor_person_id: "has space" })).toEqual({ ok: false, code: "actor_invalid" });
    // en person fra en ANNEN tenant er usynlig for runtime-rollen (people har RLS via medlemskap): aldri en gyldig aktør her
    expect(await runtime().publish({ ...base, actor_person_id: w.ownerPersonId })).toEqual({ ok: false, code: "actor_invalid" });
    // admin-banen (RLS omgås) kjenner personen, men tenanten finnes ikke (fremmednøkkel)
    expect(await admin().publish({ ...base, tenant_id: "t-finnes-ikke", actor_person_id: w.ownerPersonId })).toEqual({ ok: false, code: "tenant_not_found" });
    expect(await runtime().current(tenant)).toEqual({ state: "none" });
  });

  it("samtidige publiseringer: telleren er monoton og HULLFRI (hver vellykket publisering får neste ledige versjon, en tapt kappløpsinnsetting er `version_conflict`, aldri et hull eller en duplikat)", async () => {
    const tenant = await freshTenant("race");
    expect((await admin().publish({ tenant_id: tenant, policy: OWNER_DEFAULT_POLICY, reason: "v1", actor_person_id: w.ownerPersonId })).ok).toBe(true);
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => admin().publish({ tenant_id: tenant, policy: EXTERNAL_TENANT_POLICY_TEMPLATE, reason: `forsøk ${n}`, actor_person_id: w.ownerPersonId })));
    const wins = results.filter((r) => r.ok);
    expect(wins.length).toBeGreaterThanOrEqual(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === "version_conflict")).toBe(true);
    const versions = (await admin().history(tenant, 50)).map((h) => h.version).sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: 1 + wins.length }, (_unused, index) => index + 1));
    const chain = (await admin().history(tenant, 50)).map((h) => [h.version, h.supersedes]).sort((a, b) => (a[0] as number) - (b[0] as number));
    expect(chain.every(([version, supersedes]) => supersedes === (version === 1 ? null : (version as number) - 1))).toBe(true);
  });

  it("fiks-runde 1 (A-F8, S31): en utdatert «siste versjon»-lesing (en annen publisering rakk å committe mellom lesingen og innsettingen) gir `version_conflict`, aldri en rå databasefeil, og ingenting skrives eller revideres av den tapende", async () => {
    const { tenant, owner } = await freshTenantWithOwner("stale");
    expect((await admin().publish({ tenant_id: tenant, policy: OWNER_DEFAULT_POLICY, reason: "v1", actor_person_id: owner })).ok).toBe(true);
    let interleaved = 0;
    // Poolen gir den tapende publiseringen en klient som, rett ETTER lesingen av «siste versjon», lar en ANNEN publisering committe versjon 2 (en ekte kappløpssituasjon uten timing).
    const racing = {
      connect: async () => {
        const client = await db.admin.connect();
        return new Proxy(client, {
          get(target, property) {
            if (property === "query") {
              return async (...args: unknown[]) => {
                const result = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
                if (typeof args[0] === "string" && args[0].includes("COALESCE(max(version), 0)::int AS latest") && interleaved === 0) {
                  interleaved += 1;
                  expect((await admin().publish({ tenant_id: tenant, policy: EXTERNAL_TENANT_POLICY_TEMPLATE, reason: "den vinnende publiseringen", actor_person_id: owner })).ok).toBe(true);
                }
                return result;
              };
            }
            const value = Reflect.get(target, property) as unknown;
            return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          }
        });
      }
    } as unknown as pg.Pool;
    const loser = await new AuthorityPolicyService(racing).publish({ tenant_id: tenant, policy: OWNER_DEFAULT_POLICY, reason: "den tapende publiseringen", actor_person_id: owner });
    expect(interleaved).toBe(1);
    expect(loser).toEqual({ ok: false, code: "version_conflict" });
    const history = await admin().history(tenant, 10);
    expect(history.map((h) => [h.version, h.supersedes, h.readable])).toEqual([[2, 1, true], [1, null, true]]);
    expect(history.find((h) => h.version === 2)?.reason).toBe("den vinnende publiseringen");
    // den tapendes revisjonsrad ble rullet tilbake sammen med innsettingen: kun seeding og vinneren er revidert
    expect((await w.audits(tenant, AUTHORITY_AUDIT_TYPES.policy_published)).map((row) => row.payload["version"])).toEqual([1, 2]);
  });

  it("fiks-runde 1 (A-F8, S34): historikkgrensen er høyst 200 rader uansett ønsket grense, minst 1, heltall (desimaler kuttes) og 20 som standard", async () => {
    const { tenant, owner } = await freshTenantWithOwner("histcap");
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      const digest = authorityPolicyDigest(OWNER_DEFAULT_POLICY);
      for (let version = 1; version <= 205; version += 1) {
        await client.query(
          "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)",
          [tenant, version, JSON.stringify(OWNER_DEFAULT_POLICY), digest, `person:${owner}`, `versjon ${version}`, version === 1 ? null : version - 1]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    const versions = async (limit?: number): Promise<number[]> => (await (limit === undefined ? runtime().history(tenant) : runtime().history(tenant, limit))).map((row) => row.version);
    const big = await versions(100_000);
    expect(big).toHaveLength(200);
    expect(big[0]).toBe(205);
    expect(big[199]).toBe(6);
    expect(await versions(Number.POSITIVE_INFINITY)).toHaveLength(200);
    expect(await versions(201)).toHaveLength(200);
    expect(await versions(200)).toHaveLength(200);
    expect(await versions(199)).toHaveLength(199);
    expect(await versions(7.9)).toEqual([205, 204, 203, 202, 201, 200, 199]);
    expect(await versions(1)).toEqual([205]);
    expect(await versions(0)).toEqual([205]);
    expect(await versions(-5)).toEqual([205]);
    expect(await versions()).toHaveLength(20);
  });

  it("begrunnelsen skannes for hemmeligheter FØR den kuttes og lagres; policyinnholdet havner aldri i revisjonen", async () => {
    const { tenant, owner } = await freshTenantWithOwner("secret");
    const token = `ghp_${"Ab1".repeat(14)}`;
    const outcome = await admin().publish({ tenant_id: tenant, policy: OWNER_DEFAULT_POLICY, reason: `rotasjon ${token} gjennomført`, actor_person_id: owner, session_id: "sess-pub" });
    expect(outcome.ok).toBe(true);
    const stored = (await db.admin.query("SELECT reason FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].reason as string;
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("Ab1Ab1Ab1");
    const audit = await w.audits(tenant, AUTHORITY_AUDIT_TYPES.policy_published);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ decision: "ALLOW", reason: "policy_seeded", person_id: owner, session_id: "sess-pub" });
    expect(Object.keys(audit[0]?.payload ?? {}).sort()).toEqual(["contract_min", "policy_digest", "supersedes", "version"]);
    expect(JSON.stringify(audit[0]?.payload)).not.toContain("approver_roles");
  });

  it("en uleselig rad (kontrollsum) vises som uleselig i status og historikk", async () => {
    const tenant = await freshTenant("unreadable");
    await db.admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'korrupt', NULL)",
      [tenant, JSON.stringify(OWNER_DEFAULT_POLICY), "f".repeat(64)]
    );
    expect(await runtime().current(tenant)).toEqual({ state: "unreadable", version: 1 });
    expect((await runtime().history(tenant)).map((h) => h.readable)).toEqual([false]);
  });

  it("publisering i én tenant berører aldri en annen tenant (to tenants)", async () => {
    const before = (await runtime().history(w.tenantB)).map((h) => h.version);
    const tenant = await freshTenant("isolation");
    await admin().publish({ tenant_id: tenant, policy: OWNER_DEFAULT_POLICY, reason: "x", actor_person_id: w.ownerPersonId });
    expect((await runtime().history(w.tenantB)).map((h) => h.version)).toEqual(before);
    expect((await runtime().history(w.tenantA)).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// E. policy_version-kilden for MC-3
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("E. PgPolicyVersionSource og MC-3-grants", () => {
  it("none = null; versjonen følger den høyeste raden; en uleselig rad KASTER (ingen grants mens policyen er ødelagt); tenant-skopet", async () => {
    const source = new PgPolicyVersionSource(db.app);
    const tenant = await freshTenant("source");
    expect(await source.current(tenant)).toBeNull();
    await w.publishPolicy(tenant, OWNER_DEFAULT_POLICY);
    expect(await source.current(tenant)).toBe(1);
    await w.publishPolicy(tenant, EXTERNAL_TENANT_POLICY_TEMPLATE);
    expect(await source.current(tenant)).toBe(2);
    expect(await source.current(w.tenantB)).toBe(1);
    expect(await source.current(w.tenantA)).toBeNull();
    const corrupt = await freshTenant("source-corrupt");
    await db.admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'korrupt', NULL)",
      [corrupt, JSON.stringify(OWNER_DEFAULT_POLICY), "e".repeat(64)]
    );
    await expect(source.current(corrupt)).rejects.toThrow("authority_policy_unreadable");
    await expect(new PgPolicyVersionSource(broken).current(tenant)).rejects.toThrow("db_down");
  });

  it("MC-3 K4/K7: et grant bindes til policyversjonen ved utstedelse, og en policyendring gjør det ugyldig (`grant_policy_version_changed`); et grant uten policy forblir gyldig", async () => {
    const fx = mc3Fixtures(db, "mc7k7");
    const svc = fx.services({ policy: new PgPolicyVersionSource(db.app) });
    const cast = await fx.newCast();
    const orgNoPolicy = await fx.addOrg(cast, { profile: { relation: "external" } });
    const orgWithPolicy = await fx.addOrg(cast, { profile: { relation: "external" } });
    // tenant uten policy: grantet er IKKE bundet (som i dag)
    const unbound = await fx.sourceGrant(svc, cast, orgNoPolicy, "active");
    expect(unbound.grant.policy_version).toBeUndefined();
    // med policy v1: bundet til 1
    await w.publishPolicy(orgWithPolicy.tenant, EXTERNAL_TENANT_POLICY_TEMPLATE);
    const bound = await fx.sourceGrant(svc, cast, orgWithPolicy, "active");
    expect(bound.grant.policy_version).toBe(1);
    expect((await svc.grants.verify(bound.token, Date.now())).ok).toBe(true);
    // policyen byttes: det bundne grantet er ugyldig, grantet uten versjon er upåvirket
    await w.publishPolicy(orgWithPolicy.tenant, OWNER_DEFAULT_POLICY);
    const stale = await svc.grants.verify(bound.token, Date.now());
    expect(stale.ok).toBe(false);
    expect(stale.ok ? "" : stale.reason).toBe("grant_policy_version_changed");
    expect((await svc.grants.verify(unbound.token, Date.now())).ok).toBe(true);
    // et NYTT grant bindes til v2
    const fresh = await fx.sourceGrant(svc, cast, orgWithPolicy, "active");
    expect(fresh.grant.policy_version).toBe(2);
    expect((await svc.grants.verify(fresh.token, Date.now())).ok).toBe(true);
  });

  it("uten kilde (flagget AV) lagres aldri en policyversjon og policyendringer påvirker ingen grants (AV = NULL som i dag)", async () => {
    const fx = mc3Fixtures(db, "mc7k7off");
    const svc = fx.services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast, { profile: { relation: "external" } });
    await w.publishPolicy(org.tenant, EXTERNAL_TENANT_POLICY_TEMPLATE);
    const grant = await fx.sourceGrant(svc, cast, org, "active");
    expect(grant.grant.policy_version).toBeUndefined();
    await w.publishPolicy(org.tenant, OWNER_DEFAULT_POLICY);
    expect((await svc.grants.verify(grant.token, Date.now())).ok).toBe(true);
    const stored = await db.admin.query("SELECT policy_version FROM session_grants WHERE tenant_id = $1", [org.tenant]);
    expect(stored.rows.every((row: { policy_version: number | null }) => row.policy_version === null)).toBe(true);
  });

  it("en kilde som kaster eller henger gjør utstedelsen/verifiseringen NEKTET (fail closed), ikke åpen", async () => {
    const fx = mc3Fixtures(db, "mc7k7fail");
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast, { profile: { relation: "external" } });
    await w.publishPolicy(org.tenant, EXTERNAL_TENANT_POLICY_TEMPLATE);
    const ok = fx.services({ policy: new PgPolicyVersionSource(db.app) });
    const issued = await fx.sourceGrant(ok, cast, org, "active");
    const failing = fx.services({ policy: new PgPolicyVersionSource(broken) });
    const verdict = await failing.grants.verify(issued.token, Date.now());
    expect(verdict.ok).toBe(false);
    await expect(withTenantTransaction(db.app, org.tenant, (client) => failing.grants.issueOn(client, {
      tenant_id: org.tenant, person_id: cast.person, device_id: org.device, session_id: org.session, memory_space: "business", channel: "web", auth_strength: "active", device_key_fingerprint: cast.fingerprint
    }, Date.now()))).rejects.toThrow();
  });
});
