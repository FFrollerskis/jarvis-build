import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEVICE_TRUST_POLICY, DEFAULT_ORG_LOCK_POLICY, EXTERNAL_TENANT_POLICY_TEMPLATE, IdentityContextSchema, authorityPolicyDigest, orgLockPolicyDigest } from "@jarvis/contracts";
import { CompanyLockAdminService, DeviceTrustService, PgApprovalStore, SecretRefRegistry, SessionGrantService, fingerprintPem, type DeviceTrustGate } from "@jarvis/core";
import { empireGrantSigningBytes } from "@jarvis/empire";
import { createEmpireService, applyOwnerTierChange, readTierView, reconcileTier, type EmpireGrant, type EmpireService, type NavigateOutcome } from "../src/index.ts";
import { TEST_CATALOG, addMember, registerConnection, seedBusiness, setLifecycle, startTierDb, type TierDb } from "./support/db.ts";
import { newDeviceKeys, seedSession } from "./support/empire-fixtures.ts";
import { auditRows, authorityFor, createWorld, grantRow, hookedPool, limitDevice, type World } from "./support/empire-world.ts";

/**
 * WP-MCE2: eierens empire og EmpireGrant mot ekte Postgres (alle migrasjoner, runtime-rollen): sammensetning, utstedelse, navigasjon, hendelsesmatrisen (NESTE navigasjon nektes straks), adversarielle saker
 * og at grantet aldri er en autorisasjon. Flaten er DORMANT (ingen ruter): tjenesten kalles direkte, slik del c vil gjøre det.
 */
let db: TierDb;

beforeAll(async () => {
  db = await startTierDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let seq = 0;
const world = (label: string, options?: Parameters<typeof createWorld>[2]): Promise<World> => {
  seq += 1;
  return createWorld(db, `${label}${seq}`, options);
};
const q = (sql: string, params: unknown[] = []) => db.adminPool.query(sql, params);
const reasonOf = (outcome: { ok: boolean; reason?: string }): string => (outcome.ok ? "ok" : (outcome as { reason: string }).reason);

/** Eierforholdet er uforanderlig uten en eksplisitt overdragelse (databasevakten); testen gjør den overdragelsen. */
const makeExternal = async (tenant: string): Promise<void> => {
  const client = await db.adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.org_relation_change', 'on', true)");
    await client.query("UPDATE organizations SET ownership_relation = 'external' WHERE tenant_id = $1", [tenant]);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
};

/** En engangsgodkjenning slik eierendringen av et nivå krever den (forbrukt i `approvals`). */
const consumedApproval = async (tenant: string, person: string): Promise<string> => {
  const nonce = `nonce-${randomBytes(12).toString("hex")}`;
  const consumed = await new PgApprovalStore(db.appPool).consume({
    nonce, tenant_id: tenant, tool_id: "empire_tier", action: "set_tier", parameters: {}, parameters_hash: "0".repeat(64), requester_person_id: person, approver_person_id: person,
    approving_device_id: "device-test", issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
  });
  expect(consumed).toBe(true);
  return nonce;
};

const denied = async (w: World, grant: EmpireGrant, reason: string, options: Parameters<World["navigate"]>[1] = {}): Promise<NavigateOutcome> => {
  const outcome = await w.navigate(grant, options);
  expect(reasonOf(outcome)).toBe(reason);
  return outcome;
};

describe("MCE2 grunnflyten", () => {
  it("innmelding, liste, utstedelse og navigasjon gir en oversikt uten kildedata og et rotert grant", async () => {
    const w = await world("basis", { join: false });
    const [one, two] = w.entities as [string, string];
    const first = await w.service.addEntity(w.caller, { entity_id: one });
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(await w.service.addEntity(w.caller, { entity_id: one })).toMatchObject({ ok: true, changed: false });
    await w.service.addEntity(w.caller, { entity_id: two });

    const listed = await w.service.list(w.caller);
    expect(listed).toMatchObject({
      ok: true,
      composition_epoch: 2,
      entities: [
        { entity_id: one, eligible: true, blocked_by: null, lifecycle: "active", tier: "T1", restricted_finance: false },
        { entity_id: two, eligible: true, blocked_by: null, lifecycle: "active", tier: "T1" }
      ]
    });

    const grant = await w.issue([two, one]);
    expect(grant).toMatchObject({
      user_id: w.owner,
      session_id: w.session.session_grant_id,
      device_key_id: w.session.keys.fingerprint,
      tier: "T1",
      auth_strength: "signed",
      entities: [{ entity_id: one, role: "owner" }, { entity_id: two, role: "owner" }]
    });
    expect(Date.parse(grant.expires_at) - Date.parse(grant.issued_at)).toBeLessThanOrEqual(5 * 60_000);
    const stored = (await q("SELECT tenant_id, person_id, session_grant_id, device_id, tier, entity_set_hash, consumed_at FROM empire_sessions WHERE jti = $1", [grant.jti])).rows[0];
    expect(stored).toMatchObject({ tenant_id: w.home, person_id: w.owner, session_grant_id: w.session.session_grant_id, device_id: w.device, tier: "T1", entity_set_hash: grant.entity_set_hash, consumed_at: null });

    const navigated = await w.navigate(grant);
    if (!navigated.ok) throw new Error(navigated.reason);
    expect(Object.keys(navigated.overview).sort()).toEqual(["empire_id", "entities", "tier"]);
    expect(navigated.overview.tier).toBe("T1");
    expect(navigated.overview.entities.map((e) => [e.entity_id, Object.keys(e).sort()])).toEqual([
      [one, ["entity_id", "restricted_finance", "role", "tier"]],
      [two, ["entity_id", "restricted_finance", "role", "tier"]]
    ]);
    expect(navigated.grant.jti).not.toBe(grant.jti);
    expect(navigated.grant.signature).not.toBe(grant.signature);
    expect((await grantRow(db, grant.jti))?.consumed_at).not.toBeNull();
    expect((await grantRow(db, navigated.grant.jti))?.consumed_at).toBeNull();
    // Det roterte grantet virker også (kjede), og hver utstedelse og navigasjon er revidert i hjemtenanten.
    expect((await w.navigate(navigated.grant)).ok).toBe(true);
    expect(await auditRows(db, w.home, "empire.grant_issued")).toHaveLength(3);
    expect((await auditRows(db, w.home, "empire.navigated")).map((r) => r.payload["jti"])).toEqual([grant.jti, navigated.grant.jti]);
    expect((await auditRows(db, w.home, "empire.composition_changed")).map((r) => r.reason)).toEqual(["entity_added", "entity_added"]);
    // Revisjonen bærer aldri nøkler, signaturer, tokens eller avtrykk av nøkler.
    const dump = JSON.stringify((await q("SELECT payload, reason FROM audit_events WHERE tenant_id = $1", [w.home])).rows);
    for (const secret of [grant.signature, navigated.grant.signature, w.session.token, w.session.session_grant_id, w.session.keys.fingerprint]) expect(dump).not.toContain(secret);
  });

  it("grantet lever aldri lenger enn sesjonsgrantet det utstedes fra", async () => {
    const w = await world("kort", { join: false });
    const short = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-kort`, ttlMs: 60_000 });
    const caller = w.callerFor(short);
    await w.service.addEntity(caller, { entity_id: w.entities[0] });
    const grant = await w.issue([w.entities[0] as string], caller);
    const expiry = (await q("SELECT expires_at FROM session_grants WHERE grant_id = $1", [short.session_grant_id])).rows[0].expires_at as Date;
    expect(Date.parse(grant.expires_at)).toBeLessThanOrEqual(expiry.getTime());
    expect(Date.parse(grant.expires_at) - Date.parse(grant.issued_at)).toBeLessThan(65_000);
  });

  it("restricted finans merkes i oversikten; grantet gir aldri finanstilgang", async () => {
    const w = await world("finans");
    const [one] = w.entities as [string];
    await registerConnection(db.adminPool, one, "neonomics");
    const issued = await w.service.issueGrant(w.caller, { entity_ids: [one] });
    if (!issued.ok) throw new Error(issued.reason);
    expect(issued.grant.tier).toBe("T2");
    const navigated = await w.navigate(issued.grant);
    if (!navigated.ok) throw new Error(navigated.reason);
    expect(navigated.overview.entities).toEqual([{ entity_id: one, role: "owner", tier: "T2", restricted_finance: true }]);
    expect((await w.service.list(w.caller))).toMatchObject({ ok: true, entities: [{ entity_id: one, restricted_finance: true }, { restricted_finance: false }] });
  });
});

describe("MCE2 hvem som får", () => {
  it("kun eieren fra et signert sesjonsgrant på eierkanal og en betrodd enhet; klientens identitet er aldri kilden", async () => {
    const w = await world("hvem");
    const [one] = w.entities as [string];
    const attempts = async (caller = w.caller): Promise<string[]> => [
      reasonOf(await w.service.issueGrant(caller, { entity_ids: [one] })),
      reasonOf(await w.service.addEntity(caller, { entity_id: one })),
      reasonOf(await w.service.removeEntity(caller, { entity_id: one }))
    ];
    const voice = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-v`, channel: "voice" });
    expect(await attempts(w.callerFor(voice))).toEqual(["step_up_required", "step_up_required", "step_up_required"]);
    const active = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-a`, auth: "active" });
    // Klienten påstår `signed`, men det er sesjonsgrantet som teller.
    expect(await attempts(w.callerFor(active, { auth_strength: "signed" }))).toEqual(["step_up_required", "step_up_required", "step_up_required"]);
    expect(await attempts(w.callerFor(w.session, { person_id: "p-annen" }))).toEqual(["session_mismatch", "session_mismatch", "session_mismatch"]);
    expect(await attempts(w.callerFor(w.session, { device_id: "d-annen" }))).toEqual(["session_mismatch", "session_mismatch", "session_mismatch"]);
    expect(await attempts(w.callerFor(w.session, { session_id: "conv-annen" }))).toEqual(["session_mismatch", "session_mismatch", "session_mismatch"]);
    expect(await attempts(w.callerFor(w.session, { tenant_id: "t-annen" }))).toEqual(["not_home_tenant", "not_home_tenant", "not_home_tenant"]);
    expect(await attempts(w.callerFor(w.session, { delegation_id: "deleg-1" }))).toEqual(["not_owner", "not_owner", "not_owner"]);
    expect(await attempts({ identity: w.session.identity, session_grant_id: "0".repeat(64) })).toEqual(["session_invalid", "session_invalid", "session_invalid"]);
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(0);
    expect((await auditRows(db, w.home, "empire.grant_denied")).length).toBeGreaterThan(0);
    // Enhetens tillit og tilbakekall.
    await limitDevice(db, w.device, w.owner);
    expect(await attempts()).toEqual(["device_not_trusted", "device_not_trusted", "device_not_trusted"]);
    await q("UPDATE devices SET trust_state = 'revoked', revoked_at = now() WHERE device_id = $1", [w.device]);
    expect(await attempts()).toEqual(["device_revoked", "device_revoked", "device_revoked"]);
  });

  it("en port som kaster, eller sier nei, nekter: autoritet og nødbrems feiler lukket", async () => {
    const w = await world("port");
    const [one] = w.entities as [string];
    const run = async (overrides: Partial<ReturnType<typeof authorityFor>>): Promise<string> => {
      const service = w.newService({ authority: { ...w.authority, ...overrides } });
      return reasonOf(await service.issueGrant(w.caller, { entity_ids: [one] }));
    };
    const boom = (): never => {
      throw new Error("boom");
    };
    expect(await run({ isOwner: boom })).toBe("not_owner");
    expect(await run({ isOwner: () => false })).toBe("not_owner");
    expect(await run({ stepUpDenial: () => "step_up_required:ekstra" })).toBe("step_up_required");
    expect(await run({ stepUpDenial: boom })).toBe("step_up_required");
    expect(await run({ killSwitchActive: () => true })).toBe("kill_switch_active");
    expect(await run({ killSwitchActive: boom })).toBe("kill_switch_active");
    expect(await run({ killSwitchActive: () => Promise.resolve(undefined as unknown as boolean) })).toBe("kill_switch_active");
    // Porten kan kun STRAMME: sier den «ingen step-up nødvendig», gjelder kravet fra sesjonsgrantet uansett (kanal OG styrke).
    const voice = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-v2`, channel: "voice" });
    const active = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-a2`, auth: "active" });
    const lax = w.newService({ authority: { ...w.authority, stepUpDenial: () => undefined } });
    expect(reasonOf(await lax.issueGrant(w.callerFor(voice), { entity_ids: [one] }))).toBe("step_up_required");
    expect(reasonOf(await lax.issueGrant(w.callerFor(active), { entity_ids: [one] }))).toBe("step_up_required");
  });

  it("eierporten får sesjonsradens kanal og styrke, aldri klientens påstand", async () => {
    const w = await world("rad");
    const seen: Array<{ channel: string; auth_strength: string; tenant_id: string }> = [];
    const service = w.newService({
      authority: {
        ...w.authority,
        isOwner: (identity) => {
          seen.push({ channel: identity.channel, auth_strength: identity.auth_strength, tenant_id: identity.tenant_id });
          return w.authority.isOwner(identity);
        }
      }
    });
    expect((await service.list(w.callerFor(w.session, { channel: "voice", auth_strength: "passive" }))).ok).toBe(true);
    expect(seen).toEqual([{ channel: "web", auth_strength: "signed", tenant_id: w.home }]);
  });

  it("et tilbakekalt sesjonsgrant stopper alt: liste, innmelding, fjerning, utstedelse og tilbakekall", async () => {
    const w = await world("tilbake");
    const [one] = w.entities as [string];
    await q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id]);
    const results = [
      await w.service.list(w.caller),
      await w.service.addEntity(w.caller, { entity_id: one }),
      await w.service.removeEntity(w.caller, { entity_id: one }),
      await w.service.issueGrant(w.caller, { entity_ids: [one] }),
      await w.service.revokeGrants(w.caller)
    ];
    expect(results.map(reasonOf)).toEqual(Array.from({ length: 5 }, () => "session_revoked"));
  });

  it("en enhet med redusert tillit kan ikke liste, men kan trekke tilbake", async () => {
    const w = await world("redusert");
    await limitDevice(db, w.device, w.owner);
    expect(reasonOf(await w.service.list(w.caller))).toBe("device_not_trusted");
    expect(await w.service.revokeGrants(w.caller)).toEqual({ ok: true, revoked: 0 });
  });

  it("uten hjemmedlemskap nektes eieren, også å liste; en annen eiers sesjon virker aldri i denne tjenesten (A/B)", async () => {
    const a = await world("ab-a");
    const b = await world("ab-b");
    const [bOne] = b.entities as [string];
    // A er ikke medlem av B sin virksomhet: kan verken legge den inn eller få et grant for den.
    expect(reasonOf(await a.service.addEntity(a.caller, { entity_id: bOne }))).toBe("membership_inactive");
    expect(reasonOf(await a.service.issueGrant(a.caller, { entity_ids: [bOne] }))).toBe("not_in_empire");
    // B sin sesjon i A sin tjeneste: feil hjemtenant, ingenting leses.
    expect(reasonOf(await a.service.issueGrant(b.caller, { entity_ids: [bOne] }))).toBe("not_home_tenant");
    expect(reasonOf(await a.service.list(b.caller))).toBe("not_home_tenant");
    const listed = await b.service.list(b.caller);
    expect(listed.ok && listed.entities.map((e) => e.entity_id)).toEqual(b.entities);
    await q("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [a.owner, a.home]);
    expect(reasonOf(await a.service.list(a.caller))).toBe("home_membership_inactive");
    expect(reasonOf(await a.service.issueGrant(a.caller, { entity_ids: [a.entities[0]] }))).toBe("home_membership_inactive");
  });

  it("task_id merkes på rader og revisjon; fritekst avvises før noe gjøres", async () => {
    const w = await world("oppgave", { join: false });
    const [one] = w.entities as [string];
    const named = { ...w.caller, task_id: "task-123" };
    expect((await w.service.addEntity(named, { entity_id: one })).ok).toBe(true);
    const grant = await w.issue([one], named);
    const row = (await q("SELECT task_id, source FROM empire_sessions WHERE jti = $1", [grant.jti])).rows[0];
    expect(row).toEqual({ task_id: "task-123", source: "api" });
    expect((await q("SELECT task_id, source, session_id FROM empire_entities WHERE tenant_id = $1", [w.home])).rows).toEqual([{ task_id: "task-123", source: "api", session_id: w.session.identity.session_id }]);
    expect((await q("SELECT DISTINCT task_id FROM audit_events WHERE tenant_id = $1 AND type LIKE 'empire.%' AND type <> 'empire.tier_assigned'", [w.home])).rows.map((r) => r.task_id)).toContain("task-123");
    const free = { ...w.caller, task_id: "fri tekst med mellomrom" };
    expect(reasonOf(await w.service.addEntity(free, { entity_id: one }))).toBe("invalid_request");
    expect(reasonOf(await w.service.issueGrant(free, { entity_ids: [one] }))).toBe("invalid_request");
    expect(JSON.stringify((await q("SELECT * FROM audit_events WHERE tenant_id = $1", [w.home])).rows)).not.toContain("fri tekst");
  });

  it("konfigurerte ekstra-tenanter er aldri en kilde til medlemskap", async () => {
    const w = await world("ekstra");
    await seedBusiness(db.adminPool, "t-ekstra-uten-medlemskap", "p-annen-eier");
    const service = w.newService({ authority: authorityFor(w.owner, w.home, w.killSwitch, ["t-ekstra-uten-medlemskap"]) });
    expect(reasonOf(await service.addEntity(w.caller, { entity_id: "t-ekstra-uten-medlemskap" }))).toBe("membership_inactive");
    expect(reasonOf(await service.issueGrant(w.caller, { entity_ids: ["t-ekstra-uten-medlemskap"] }))).toBe("not_in_empire");
  });
});

describe("MCE2 hva som kan inngå", () => {
  it("medlemskap (status og vindu), organisasjonsprofil, eierforhold og livssyklus avgjør; historikken avslører ingen data", async () => {
    const w = await world("inn", { join: false });
    const add = async (entity: string): Promise<string> => reasonOf(await w.service.addEntity(w.caller, { entity_id: entity }));
    const business = async (name: string, member: Parameters<typeof addMember>[3] | undefined): Promise<string> => {
      const tenant = `${w.home}-${name}`;
      await seedBusiness(db.adminPool, tenant, "p-annen-eier");
      if (member !== undefined) await addMember(db.adminPool, tenant, w.owner, member);
      return tenant;
    };
    const day = 24 * 60 * 60 * 1000;
    expect(await add(await business("ingen", undefined))).toBe("membership_inactive");
    expect(await add(await business("invitert", { status: "invited" }))).toBe("membership_inactive");
    expect(await add(await business("suspendert", { status: "suspended" }))).toBe("membership_inactive");
    expect(await add(await business("tilbakekalt", { status: "revoked" }))).toBe("membership_inactive");
    expect(await add(await business("utlopt", { validTo: new Date(Date.now() - day) }))).toBe("membership_inactive");
    expect(await add(await business("fremtidig", { validFrom: new Date(Date.now() + day) }))).toBe("membership_inactive");
    expect(await add(await business("medlem", { role: "member" }))).toBe("ok");
    const external = await business("ekstern", { role: "member" });
    await makeExternal(external);
    expect(await add(external)).toBe("external_entity");
    const suspended = await business("stoppet", { role: "member" });
    await setLifecycle(db.adminPool, suspended, "active", "suspended");
    expect(await add(suspended)).toBe("entity_not_active");
    const person = `${w.home}-person`;
    await seedBusiness(db.adminPool, person, w.owner, { profile: false, kind: "person" });
    expect(await add(person)).toBe("not_a_business");
    const listed = await w.service.list(w.caller);
    expect(listed.ok && listed.entities.map((e) => e.entity_id)).toEqual([`${w.home}-medlem`]);
    expect((await auditRows(db, w.home, "empire.composition_denied")).map((r) => r.reason)).toContain("external_entity");
  });

  it("en organisasjonsprofil på en tenant som ikke er en virksomhet kan verken meldes inn, vises som egnet eller inngå i et grant", async () => {
    const w = await world("annen-type", { join: false });
    const [one] = w.entities as [string];
    const personal = `${w.home}-privat`;
    await seedBusiness(db.adminPool, personal, w.owner, { kind: "person" });
    expect(reasonOf(await w.service.addEntity(w.caller, { entity_id: personal }))).toBe("not_a_business");
    // Står den likevel i sammensetningen (skrevet utenom tjenesten), vurderes den på nytt ved hver lesing og utstedelse.
    await w.service.addEntity(w.caller, { entity_id: one });
    const empire = (await q("SELECT empire_id FROM empires WHERE tenant_id = $1", [w.home])).rows[0].empire_id as string;
    await q("INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, source) VALUES ($1, $2, $3, $4, $5, 'api')", [`ent_privat_${w.home}`, w.home, empire, personal, w.owner]);
    const listed = await w.service.list(w.caller);
    expect(listed.ok && listed.entities.find((e) => e.entity_id === personal)).toMatchObject({ eligible: false, blocked_by: "not_a_business", tier: null, lifecycle: null });
    expect(reasonOf(await w.service.issueGrant(w.caller, { entity_ids: [one, personal] }))).toBe("not_a_business");
  });

  it("uten et brukbart medlemskap leses ingenting annet fra virksomheten", async () => {
    const w = await world("lesing", { join: false });
    const closed = `${w.home}-lukket`;
    await seedBusiness(db.adminPool, closed, "p-annen-eier");
    await addMember(db.adminPool, closed, w.owner, { status: "suspended" });
    const statements: Array<{ tenant: string; sql: string }> = [];
    let tenant = "";
    const spy = new Proxy(db.appPool, {
      get(target, prop) {
        if (prop !== "connect") {
          const value = (target as unknown as Record<string | symbol, unknown>)[prop];
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        }
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, name) {
              if (name === "query") {
                return (...args: unknown[]) => {
                  const sql = String(args[0]);
                  if (sql.includes("set_config('jarvis.tenant_id'")) tenant = String((args[1] as unknown[] | undefined)?.[0]);
                  else statements.push({ tenant, sql });
                  return (inner as unknown as { query: (...a: unknown[]) => unknown }).query(...args);
                };
              }
              const value = (inner as unknown as Record<string | symbol, unknown>)[name];
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(inner) : value;
            }
          });
        };
      }
    });
    const service = createEmpireService({ pool: spy, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home });
    expect(reasonOf(await service.addEntity(w.caller, { entity_id: closed }))).toBe("membership_inactive");
    const inClosed = statements.filter((s) => s.tenant === closed && !/^(BEGIN|COMMIT|ROLLBACK|SET )/i.test(s.sql.trim()));
    expect(inClosed).toHaveLength(1);
    expect(inClosed[0]?.sql).toContain("FROM person_tenants");
    expect(inClosed[0]?.sql).not.toContain("organizations");
  });

  it("list() viser hver virksomhets egnethet, livssyklus, nivå og sperregrunn, og leser ikke nivå eller inventar uten medlemskap og eierskap", async () => {
    const w = await world("liste", { entities: 8 });
    const [fine, suspended, external, lapsed, root, unknown, raised, pending] = w.entities as [string, string, string, string, string, string, string, string];
    const actor = { person_id: w.owner, source: "api" as const };
    // Eieren har hevet nivået over gulvet: det lagrede nivået vises, ikke gulvet.
    const before = (await reconcileTier(db.appPool, TEST_CATALOG, raised, actor)).view;
    const change = { tenant_id: raised, from_tier: "T1" as const, to_tier: "T3" as const, inventory_digest: before.inventory_digest as string, tier_epoch: 1 };
    expect((await applyOwnerTierChange(db.appPool, TEST_CATALOG, change, actor, await consumedApproval(raised, w.owner))).ok).toBe(true);
    // Gulvet har steget siden tildelingen: det vises straks, merket som ventende heving.
    await reconcileTier(db.appPool, TEST_CATALOG, pending, actor);
    await registerConnection(db.adminPool, pending, "github");
    await setLifecycle(db.adminPool, suspended, "active", "suspended");
    await registerConnection(db.adminPool, external, "neonomics");
    await makeExternal(external);
    await registerConnection(db.adminPool, lapsed, "neonomics");
    await q("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.owner, lapsed]);
    await new SecretRefRegistry(db.adminPool).register(
      { tenant_id: root, environment: "prod", purpose: "recovery", connector_id: null, credential_ref: null, vault_locator: `orgs/${root}/prod/KEY_T4`, risk_class: "special", allowed_job_classes: ["interactive"] },
      `person:${w.owner}`
    );
    await registerConnection(db.adminPool, unknown, "ukjent_system");

    const listed = await w.service.list(w.caller);
    if (!listed.ok) throw new Error(listed.reason);
    const rows = listed.entities.map((e) => [e.entity_id, e.eligible, e.blocked_by, e.lifecycle, e.tier, e.raise_pending, e.restricted_finance]);
    expect(rows).toEqual([
      [fine, true, null, "active", "T1", false, false],
      [suspended, false, "entity_not_active", "suspended", "T1", false, false],
      [external, false, "external_entity", null, null, false, false],
      [lapsed, false, "membership_inactive", null, null, false, false],
      [root, false, "tier_not_grantable", "active", "T4", false, false],
      [unknown, false, "tier_unresolved", null, null, false, false],
      [raised, true, null, "active", "T3", false, false],
      [pending, true, null, "active", "T3", true, false]
    ]);
    // Lesevisningen tildeler aldri et nivå.
    expect((await q("SELECT count(*)::int AS n FROM entity_security_tiers WHERE tenant_id = ANY($1)", [[fine, suspended, external, lapsed, root, unknown]])).rows[0].n).toBe(0);
  });

  it("T4 aldri, ulike nivåer aldri, og ingen stille filtrering", async () => {
    const w = await world("niva", { entities: 3 });
    const [one, two, three] = w.entities as [string, string, string];
    const issue = async (ids: string[]): Promise<string> => reasonOf(await w.service.issueGrant(w.caller, { entity_ids: ids }));
    await registerConnection(db.adminPool, two, "github");
    // En rot-/gjenopprettingshemmelighet gir T4 (`recovery_root`).
    await new SecretRefRegistry(db.adminPool).register(
      { tenant_id: three, environment: "prod", purpose: "recovery", connector_id: null, credential_ref: null, vault_locator: `orgs/${three}/prod/KEY_T4`, risk_class: "special", allowed_job_classes: ["interactive"] },
      `person:${w.owner}`
    );
    expect(await issue([one, two])).toBe("tier_mixed");
    expect(await issue([three])).toBe("tier_not_grantable");
    expect(await issue([one, three])).toBe("tier_not_grantable");
    expect(await issue([two])).toBe("ok");
    const listed = await w.service.list(w.caller);
    expect(listed.ok && listed.entities.map((e) => [e.entity_id, e.tier, e.blocked_by])).toEqual([
      [one, "T1", null],
      [two, "T3", null],
      [three, "T4", "tier_not_grantable"]
    ]);
    await w.service.removeEntity(w.caller, { entity_id: two });
    expect(await issue([one, two])).toBe("not_in_empire");
    expect(await issue([])).toBe("invalid_request");
    expect(await issue([one, one])).toBe("invalid_request");
    expect(await issue(Array.from({ length: 65 }, (_, i) => `t-x${i}`))).toBe("invalid_request");
    expect(reasonOf(await w.service.issueGrant(w.caller, { entity_ids: "t-x" }))).toBe("invalid_request");
    expect(reasonOf(await w.service.addEntity(w.caller, { entity_id: "a b" }))).toBe("invalid_request");
    const empty = await world("tom", { join: false });
    expect(reasonOf(await empty.service.issueGrant(empty.caller, { entity_ids: [empty.entities[0]] }))).toBe("empire_missing");
    expect(reasonOf(await empty.service.removeEntity(empty.caller, { entity_id: empty.entities[0] }))).toBe("empire_missing");
    expect(reasonOf(await w.service.removeEntity(w.caller, { entity_id: two }))).toBe("not_in_empire");
  });

  it("nedgradering under gulvet med godkjenning er umulig, og gir aldri et lavere grant", async () => {
    const w = await world("gulv");
    const [one, two] = w.entities as [string, string];
    await registerConnection(db.adminPool, one, "github");
    await w.issue([one]);
    const view = await readTierView(db.appPool, TEST_CATALOG, one);
    const change = { tenant_id: one, from_tier: "T3" as const, to_tier: "T1" as const, inventory_digest: view.inventory_digest as string, tier_epoch: view.stored?.tier_epoch as number };
    const outcome = await applyOwnerTierChange(db.appPool, TEST_CATALOG, change, { person_id: w.owner, source: "api" }, "appr-gulv-1");
    expect(outcome).toMatchObject({ ok: false, rejection: "below_floor" });
    expect(reasonOf(await w.service.issueGrant(w.caller, { entity_ids: [one, two] }))).toBe("tier_mixed");
  });
});

describe("MCE2 hendelsesmatrisen: NESTE navigasjon nektes straks", () => {
  const events: Array<{ name: string; reason: string; apply: (w: World) => Promise<unknown> }> = [
    { name: "medlemskapet i en virksomhet suspenderes", reason: "membership_inactive", apply: (w) => q("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.entities[0]]) },
    { name: "medlemskapet utløper", reason: "membership_inactive", apply: (w) => q("UPDATE person_tenants SET valid_to = now() - interval '1 second' WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.entities[0]]) },
    { name: "rolle/grenser endres", reason: "stale_membership_epoch", apply: (w) => q("UPDATE person_tenants SET limits = '{\"approval_limit_minor\": 1}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.entities[1]]) },
    { name: "en ny kapabilitet hever nivået", reason: "stale_tier_epoch", apply: (w) => registerConnection(db.adminPool, w.entities[0] as string, "slack") },
    {
      name: "virksomhetens lås-policy endres",
      reason: "stale_policy_epoch",
      apply: (w) =>
        q("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'test', NULL)", [
          w.entities[0],
          JSON.stringify(DEFAULT_ORG_LOCK_POLICY),
          orgLockPolicyDigest(DEFAULT_ORG_LOCK_POLICY)
        ])
    },
    {
      name: "virksomhetens authority-policy endres",
      reason: "stale_policy_epoch",
      apply: (w) =>
        q("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'test', NULL)", [
          w.entities[1],
          JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE),
          authorityPolicyDigest(EXTERNAL_TENANT_POLICY_TEMPLATE)
        ])
    },
    {
      name: "virksomhetens Company Lock-nivå endres",
      reason: "stale_policy_epoch",
      apply: (w) => new CompanyLockAdminService({ adminPool: db.adminPool }).setTier({ tenant_id: w.entities[0] as string, tier: "high" })
    },
    { name: "virksomheten suspenderes", reason: "stale_empire_epoch", apply: (w) => setLifecycle(db.adminPool, w.entities[0] as string, "active", "suspended") },
    { name: "virksomheten fjernes fra empiren", reason: "stale_empire_epoch", apply: (w) => w.service.removeEntity(w.caller, { entity_id: w.entities[0] }) },
    { name: "enheten tilbakekalles", reason: "device_revoked", apply: (w) => q("UPDATE devices SET trust_state = 'revoked', revoked_at = now() WHERE device_id = $1", [w.device]) },
    { name: "enhetens tillit reduseres", reason: "device_not_trusted", apply: (w) => limitDevice(db, w.device, w.owner) },
    { name: "enhetsnøkkelen byttes", reason: "device_key_rotated", apply: (w) => q("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [w.device, newDeviceKeys().publicKeyPem]) },
    { name: "sesjonsgrantet tilbakekalles", reason: "session_revoked", apply: (w) => q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id]) },
    { name: "hjemmedlemskapet suspenderes", reason: "home_membership_inactive", apply: (w) => q("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.home]) }
  ];

  it.each(events)("$name -> $reason (og grantet brennes aldri)", async ({ reason, apply }) => {
    const w = await world("hendelse");
    const grant = await w.issue();
    await apply(w);
    await denied(w, grant, reason);
    expect((await grantRow(db, grant.jti))?.consumed_at).toBeNull();
    expect((await auditRows(db, w.home, "empire.navigation_denied")).map((r) => r.reason)).toContain(reason);
  });

  it("nødbremsen stopper utstedelse og navigasjon mens den er aktiv, og et nektet grant er ikke brent", async () => {
    const w = await world("brems");
    const grant = await w.issue();
    await w.killSwitch.activateDurable("test", w.owner);
    try {
      await denied(w, grant, "kill_switch_active");
      expect(reasonOf(await w.service.issueGrant(w.caller, { entity_ids: w.entities }))).toBe("kill_switch_active");
      expect(reasonOf(await w.service.addEntity(w.caller, { entity_id: w.entities[0] }))).toBe("kill_switch_active");
      // Lesing og tilbakekall er fortsatt mulig (innstramming).
      expect((await w.service.list(w.caller)).ok).toBe(true);
    } finally {
      await w.killSwitch.deactivateDurable(w.owner);
    }
    expect((await w.navigate(grant)).ok).toBe(true);
  });

  it("et Company Lock-nivå som endres og settes tilbake gjør fortsatt grantet foreldet; samme verdi én gang til gjør det ikke", async () => {
    const w = await world("laasniva");
    const [one] = w.entities as [string];
    const lock = new CompanyLockAdminService({ adminPool: db.adminPool });
    const setTier = async (tier: "standard" | "high"): Promise<unknown> => lock.setTier({ tenant_id: one, tier });
    expect(await setTier("high")).toMatchObject({ ok: true, changed: true });
    const grant = await w.issue();
    expect(await setTier("standard")).toMatchObject({ ok: true, changed: true });
    expect(await setTier("high")).toMatchObject({ ok: true, changed: true });
    await denied(w, grant, "stale_policy_epoch");
    const fresh = await w.issue();
    expect(await setTier("high")).toMatchObject({ ok: true, changed: false });
    expect((await w.navigate(fresh)).ok).toBe(true);
  });

  it("en virksomhet som ikke er en del av grantet påvirker bare empire-epoken (sammensetningen) og ingenting annet", async () => {
    const w = await world("utenfor", { entities: 3 });
    const [one, two, three] = w.entities as [string, string, string];
    const grant = await w.issue([one, two]);
    await registerConnection(db.adminPool, three, "slack");
    expect((await w.navigate(grant)).ok).toBe(true);
    const second = await w.issue([one, two]);
    await w.service.removeEntity(w.caller, { entity_id: three });
    await denied(w, second, "stale_empire_epoch");
  });
});

describe("MCE2 adversarielt", () => {
  it("samme jti to ganger: andre gang er replay med sikkerhetshendelse og revisjon", async () => {
    const w = await world("replay");
    const grant = await w.issue();
    expect((await w.navigate(grant)).ok).toBe(true);
    const again = await denied(w, grant, "grant_replayed");
    expect(again.ok === false && again.security_event).toMatchObject({ kind: "grant_replayed", claims_verified: true, jti: grant.jti });
    expect((await auditRows(db, w.home, "empire.security_event")).map((r) => [r.action, r.payload["jti"]])).toEqual([["grant_replayed", grant.jti]]);
  });

  it("samme jti PARALLELT: nøyaktig én vinner (flere runder)", async () => {
    const w = await world("parallell");
    for (let round = 0; round < 5; round += 1) {
      const grant = await w.issue();
      const [left, right] = await Promise.all([w.navigate(grant), w.navigate(grant)]);
      expect([left.ok, right.ok].filter(Boolean), `runde ${round}`).toHaveLength(1);
      const loser = left.ok ? right : left;
      expect(reasonOf(loser), `runde ${round}`).toBe("grant_replayed");
    }
  });

  it("feil enhetsnøkkel, gammelt bevis og en annen sesjon nektes; tyveri gir hendelse; grantet brennes ikke", async () => {
    const w = await world("tyveri");
    const grant = await w.issue();
    const wrong = await denied(w, grant, "pop_invalid", { keys: newDeviceKeys() });
    expect(wrong.ok === false && wrong.security_event?.kind).toBe("grant_theft_suspected");
    await denied(w, grant, "pop_not_fresh", { presentedAt: Date.now() - 120_000 });
    const other = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-annen` });
    const stolen = await w.service.navigate(w.callerFor(other), { grant, proof: w.proofFor(grant, { keys: other.keys }) });
    expect(reasonOf(stolen)).toBe("session_mismatch");
    expect(stolen.ok === false && stolen.security_event?.kind).toBe("grant_theft_suspected");
    expect((await grantRow(db, grant.jti))?.consumed_at).toBeNull();
    expect((await w.navigate(grant)).ok).toBe(true);
  });

  it("en enhet hvis lagrede nøkkel ikke er Ed25519 kan ikke navigere, selv med gyldig signatur med den nøkkelen", async () => {
    const w = await world("annen-noekkel");
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 512 });
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const keys = { publicKeyPem, privateKey, fingerprint: fingerprintPem(publicKeyPem) };
    const session = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: `${w.device}-rsa`, keys });
    const caller = w.callerFor(session);
    const grant = await w.issue(w.entities, caller);
    const outcome = await denied(w, grant, "pop_invalid", { caller, keys });
    expect(outcome.ok === false && outcome.security_event?.kind).toBe("grant_theft_suspected");
    expect((await grantRow(db, grant.jti))?.consumed_at).toBeNull();
  });

  it("en tilbakekalt sesjon eller enhet som viser et grant gir sikkerhetshendelse; påstander tilskrives kun et ekte grant", async () => {
    const revocations: Array<[string, (w: World) => Promise<unknown>]> = [
      ["session_revoked", (w) => q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id])],
      ["device_revoked", (w) => q("UPDATE devices SET trust_state = 'revoked', revoked_at = now() WHERE device_id = $1", [w.device])]
    ];
    for (const [reason, revoke] of revocations) {
      const w = await world("vist-etter-tilbakekall");
      const grant = await w.issue();
      await revoke(w);
      const outcome = await denied(w, grant, reason);
      expect(outcome.ok === false && outcome.security_event, reason).toEqual({ kind: "revoked_credential_used", reason, claims_verified: true, jti: grant.jti, user_id: w.owner, empire_id: grant.empire_id });
      const forged = await denied(w, { ...grant, tier: "T3" }, reason);
      expect(forged.ok === false && forged.security_event, reason).toEqual({ kind: "revoked_credential_used", reason, claims_verified: false });
      // Søppel er ikke «å vise et grant»: avslaget står, uten hendelse.
      const garbage = await w.service.navigate(w.caller, { grant: { noe: "annet" }, proof: w.proofFor(grant) });
      expect(garbage, reason).toEqual({ ok: false, reason });
      const events = await auditRows(db, w.home, "empire.security_event");
      expect(events.map((row) => [row.action, row.reason, row.payload["jti"]]), reason).toEqual([
        ["revoked_credential_used", reason, grant.jti],
        ["revoked_credential_used", reason, undefined]
      ]);
      expect((await grantRow(db, grant.jti))?.consumed_at).toBeNull();
    }
  });

  it("utløpt og fremtidig nektes med forskjøvet klokke; en gammel tjenesteinstans sine grants avvises", async () => {
    const w = await world("tid");
    const grant = await w.issue();
    w.shiftClock(5 * 60_000 + 1_000);
    await denied(w, grant, "expired");
    w.shiftClock(-(5 * 60_000 + 1_000) - 60_000);
    await denied(w, grant, "issued_in_future");
    w.shiftClock(60_000);
    expect((await grantRow(db, grant.jti))?.consumed_at).toBeNull();
    // «Omstart»: en ny instans har en ny utstedernøkkel og godtar aldri den gamle; ingenting brennes.
    const restarted = w.newService();
    const outcome = await denied(w, grant, "invalid_signature", { service: restarted });
    expect(outcome.ok === false && outcome.security_event).toMatchObject({ kind: "grant_forged_suspected", claims_verified: false });
    expect((await w.navigate(grant)).ok).toBe(true);
  });

  it("forfalskede grants avvises uten at noen påstand tilskrives, og ingenting forbrukes", async () => {
    const w = await world("forfalsk");
    const grant = await w.issue();
    const attacker = generateKeyPairSync("ed25519");
    const payload = Object.fromEntries(Object.entries(grant).filter(([key]) => key !== "signature")) as Omit<EmpireGrant, "signature">;
    const forged: EmpireGrant[] = [
      { ...grant, tier: "T3" },
      { ...grant, entities: [{ entity_id: w.entities[0] as string, role: "owner" }] },
      { ...grant, expires_at: new Date(Date.parse(grant.expires_at) + 60_000).toISOString() },
      { ...payload, signature: sign(null, empireGrantSigningBytes(payload), attacker.privateKey).toString("base64") }
    ];
    for (const candidate of forged) {
      const outcome = await denied(w, candidate, "invalid_signature");
      expect(outcome.ok === false && outcome.security_event).toEqual({ kind: "grant_forged_suspected", reason: "invalid_signature", claims_verified: false });
    }
    expect((await grantRow(db, grant.jti))?.consumed_at).toBeNull();
    const events = await auditRows(db, w.home, "empire.security_event");
    expect(events).toHaveLength(forged.length);
    expect(events.every((row) => row.payload["jti"] === undefined)).toBe(true);
    // Søppel avvises uten å kaste.
    expect(reasonOf(await w.service.navigate(w.caller, { grant: null, proof: null }))).toBe("invalid_context");
    expect(reasonOf(await w.service.navigate(w.caller, { grant: { ...grant, extra: 1 }, proof: w.proofFor(grant) }))).toBe("malformed_grant");
  });

  it("tilbakekall: ett jti, alle, også under nødbremsen, og aldri en annen persons", async () => {
    const w = await world("tilbake");
    const other = await world("tilbake-annen");
    const first = await w.issue();
    const second = await w.issue();
    const foreign = await other.issue();
    const epochNow = async (): Promise<number> => {
      const listed = await w.service.list(w.caller);
      if (!listed.ok) throw new Error(listed.reason);
      return listed.composition_epoch;
    };
    const start = await epochNow();
    await w.killSwitch.activateDurable("test", w.owner);
    try {
      expect(await w.service.revokeGrants(w.caller, { jti: first.jti })).toEqual({ ok: true, revoked: 1 });
    } finally {
      await w.killSwitch.deactivateDurable(w.owner);
    }
    // Ethvert tilbakekall øker epoken, også av ett jti: eierens andre bevis blir foreldet med, mens kvitteringen bare teller radene som ble merket.
    expect(await epochNow()).toBe(start + 1);
    await denied(w, first, "stale_empire_epoch");
    await denied(w, second, "stale_empire_epoch");
    expect((await grantRow(db, first.jti))?.revoked_at).not.toBeNull();
    expect((await grantRow(db, second.jti))?.revoked_at).toBeNull();
    // En annen persons jti merkes ikke, og den personens empire røres ikke.
    expect(await w.service.revokeGrants(w.caller, { jti: foreign.jti })).toEqual({ ok: true, revoked: 0 });
    expect((await grantRow(db, foreign.jti))?.revoked_at).toBeNull();
    expect((await other.navigate(foreign)).ok).toBe(true);
    const third = await w.issue();
    expect(await w.service.revokeGrants(w.caller)).toEqual({ ok: true, revoked: 2 });
    await denied(w, third, "stale_empire_epoch");
    expect(reasonOf(await w.service.revokeGrants(w.caller, { jti: "x" }))).toBe("invalid_request");
    expect((await auditRows(db, w.home, "empire.grants_revoked")).map((r) => r.payload["count"])).toEqual([1, 0, 2]);
    // Et brukt grant kan ikke merkes (posten er endelig), men tilbakekallet gjør etterfølgeren ubrukelig.
    const used = await w.issue();
    const rotated = await w.navigate(used);
    if (!rotated.ok) throw new Error(rotated.reason);
    expect(await w.service.revokeGrants(w.caller, { jti: used.jti })).toEqual({ ok: true, revoked: 0 });
    await denied(w, rotated.grant, "stale_empire_epoch");
  });

  it("revoke-transaksjonen er atomisk: feiler merkingen eller revisjonen, rulles også epokeøkningen tilbake", async () => {
    const w = await world("atomisk");
    const grant = await w.issue();
    const epochNow = async (): Promise<number> => Number((await q("SELECT composition_epoch FROM empires WHERE tenant_id = $1 AND person_id = $2", [w.home, w.owner])).rows[0].composition_epoch);
    const before = await epochNow();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const needle of ["UPDATE empire_sessions SET revoked_at", "INSERT INTO audit_events"]) {
        let armed = false;
        const hook = hookedPool(db.appPool, (sql) => armed && sql.includes(needle), async () => {
          throw new Error("injisert");
        });
        const service = createEmpireService({ pool: hook.pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now });
        armed = true;
        expect(await service.revokeGrants(w.caller), needle).toEqual({ ok: false, reason: "unavailable" });
        expect(hook.fired(), needle).toBe(true);
        expect(await epochNow(), needle).toBe(before);
        expect((await grantRow(db, grant.jti))?.revoked_at, needle).toBeNull();
      }
    } finally {
      logged.mockRestore();
    }
    expect((await w.navigate(grant)).ok).toBe(true);
  });
});

describe("MCE2 kontroller som holder alene", () => {
  it("empiren tar høyst 64 aktive virksomheter", async () => {
    const w = await world("full", { join: false });
    const [one, two] = w.entities as [string, string];
    expect((await w.service.addEntity(w.caller, { entity_id: one })).ok).toBe(true);
    const empire = (await q("SELECT empire_id FROM empires WHERE tenant_id = $1", [w.home])).rows[0].empire_id as string;
    for (let i = 0; i < 63; i += 1) {
      await q("INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, source) VALUES ($1, $2, $3, $4, $5, 'api')", [`ent_fyll_${w.home}_${i}`, w.home, empire, `t-fyll-${i}`, w.owner]);
    }
    expect(reasonOf(await w.service.addEntity(w.caller, { entity_id: two }))).toBe("empire_full");
    // Allerede innmeldt er fortsatt et ufarlig «ingen endring», også når empiren er full.
    expect(await w.service.addEntity(w.caller, { entity_id: one })).toMatchObject({ ok: true, changed: false });
    expect((await w.service.removeEntity(w.caller, { entity_id: one })).ok).toBe(true);
    expect((await w.service.addEntity(w.caller, { entity_id: two })).ok).toBe(true);
  });

  it("samtidig innmelding av samme virksomhet gir nøyaktig én rad, og ingen av kallene feiler", async () => {
    const w = await world("samtidig", { join: false });
    const [one, two] = w.entities as [string, string];
    await w.service.addEntity(w.caller, { entity_id: two });
    for (let round = 0; round < 3; round += 1) {
      const results = await Promise.all(Array.from({ length: 8 }, () => w.service.addEntity(w.caller, { entity_id: one })));
      expect(results.map(reasonOf)).toEqual(Array.from({ length: 8 }, () => "ok"));
      expect(results.filter((r) => r.ok && r.changed)).toHaveLength(1);
      expect((await q("SELECT count(*)::int AS n FROM empire_entities WHERE tenant_id = $1 AND entity_tenant_id = $2 AND removed_at IS NULL", [w.home, one])).rows[0].n).toBe(1);
      await w.service.removeEntity(w.caller, { entity_id: one });
    }
  });

  it("rotasjonen kontrollerer kalleren på nytt: en nødbrems som slås på mellom forbruk og rotasjon gir verken oversikt eller grant", async () => {
    const w = await world("rotasjon");
    const hook = hookedPool(db.appPool, (sql) => sql.includes("SET consumed_at"), () => w.killSwitch.activateDurable("test", w.owner));
    const service = createEmpireService({ pool: hook.pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now });
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    try {
      const outcome = await w.navigate(issued.grant, { service });
      expect(hook.fired()).toBe(true);
      expect(reasonOf(outcome)).toBe("kill_switch_active");
      expect((await grantRow(db, issued.grant.jti))?.consumed_at).not.toBeNull();
      expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(1);
    } finally {
      await w.killSwitch.deactivateDurable(w.owner);
    }
  });

  /** En tjeneste der `action` kjører én gang rett før den `nth`-te spørringen som inneholder `needle` etter `arm()`: for å prøve vinduet mellom to steg. */
  const hookedService = (w: World, needle: string, nth: number, action: () => Promise<unknown>) => {
    let armed = false;
    let seen = 0;
    const hook = hookedPool(db.appPool, (sql) => armed && sql.includes(needle) && ++seen === nth, async () => {
      await action();
    });
    const service = createEmpireService({ pool: hook.pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now });
    return { hook, service, arm: (): void => void (armed = true) };
  };
  const COMPOSITION_READ = "composition_epoch::bigint AS composition_epoch FROM empires";

  it("«tilbakekall alle» etter forbruket, før rotasjonen leser epokene: ingen oversikt og ikke noe nytt grant", async () => {
    const w = await world("rev-rotasjon");
    // Lesinger av sammensetningen i en navigasjon: epokekilden (1), entitetskilden (2), så rotasjonen (3 og utover).
    const { hook, service, arm } = hookedService(w, COMPOSITION_READ, 3, () => w.service.revokeGrants(w.caller));
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    arm();
    const outcome = await w.navigate(issued.grant, { service });
    expect(hook.fired()).toBe(true);
    expect(reasonOf(outcome)).toBe("stale_empire_epoch");
    expect((await grantRow(db, issued.grant.jti))?.consumed_at).not.toBeNull();
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(1);
  });

  it("«tilbakekall alle» rett før rotasjonens nye grant skrives: det nye grantet virker aldri", async () => {
    const w = await world("rev-rotert");
    const { hook, service, arm } = hookedService(w, "INSERT INTO empire_sessions", 1, () => w.service.revokeGrants(w.caller));
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    arm();
    const outcome = await w.navigate(issued.grant, { service });
    expect(hook.fired()).toBe(true);
    if (!outcome.ok) throw new Error(outcome.reason);
    await denied(w, outcome.grant, "stale_empire_epoch", { service });
  });

  it("«tilbakekall alle» rett før en vanlig utstedelse skrives: grantet virker aldri", async () => {
    const w = await world("rev-utsted");
    const { hook, service, arm } = hookedService(w, "INSERT INTO empire_sessions", 1, () => w.service.revokeGrants(w.caller));
    arm();
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    expect(hook.fired()).toBe(true);
    await denied(w, issued.grant, "stale_empire_epoch", { service });
    // Et grant utstedt etter tilbakekallet virker.
    const fresh = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!fresh.ok) throw new Error(fresh.reason);
    expect((await w.navigate(fresh.grant, { service })).ok).toBe(true);
  });

  it("tilbakekall av det forbrukte beviset før rotasjonen leser epokene: ingen oversikt og ikke noe nytt grant", async () => {
    const w = await world("ett-rotasjon");
    let jti = "";
    let receipt: unknown;
    const { hook, service, arm } = hookedService(w, COMPOSITION_READ, 3, async () => (receipt = await w.service.revokeGrants(w.caller, { jti })));
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    jti = issued.grant.jti;
    arm();
    const outcome = await w.navigate(issued.grant, { service });
    expect(hook.fired()).toBe(true);
    // Posten er alt forbrukt (ingenting å merke), men rotasjonen stoppes likevel.
    expect(receipt).toEqual({ ok: true, revoked: 0 });
    expect(reasonOf(outcome)).toBe("stale_empire_epoch");
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(1);
  });

  it("tilbakekall av det forbrukte beviset rett før det roterte grantet skrives: etterfølgeren virker aldri", async () => {
    const w = await world("ett-rotert");
    let jti = "";
    const { hook, service, arm } = hookedService(w, "INSERT INTO empire_sessions", 1, () => w.service.revokeGrants(w.caller, { jti }));
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    jti = issued.grant.jti;
    arm();
    const outcome = await w.navigate(issued.grant, { service });
    expect(hook.fired()).toBe(true);
    if (!outcome.ok) throw new Error(outcome.reason);
    await denied(w, outcome.grant, "stale_empire_epoch", { service });
  });

  it("epokene leses FØR virksomhetene vurderes: en endring etter epokelesingen gjør det utstedte grantet foreldet", async () => {
    const w = await world("rekkefolge");
    // Medlemskapsoppslag i en utstedelse med to virksomheter: epokekilden (1-2), så vurderingen (3-4). Endringen kommer rett før vurderingens første oppslag; leste epokene etter vurderingen, ville de inneholdt den.
    const { hook, service, arm } = hookedService(w, "FROM person_tenants WHERE person_id", 3, () => q("UPDATE person_tenants SET limits = '{\"approval_limit_minor\": 1}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [w.owner, w.entities[0]]));
    arm();
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    expect(hook.fired()).toBe(true);
    await denied(w, issued.grant, "stale_membership_epoch", { service });
  });

  it("et sesjonsgrant som tilbakekalles etter presentatørsjekken, gir ingen grant", async () => {
    const w = await world("sesjon-utsted");
    const { hook, service, arm } = hookedService(w, COMPOSITION_READ, 1, () => q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id]));
    arm();
    const outcome = await service.issueGrant(w.caller, { entity_ids: w.entities });
    expect(hook.fired()).toBe(true);
    expect(reasonOf(outcome)).toBe("session_revoked");
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(0);
  });

  it("et sesjonsgrant som tilbakekalles midt i en navigasjon, gir sikkerhetshendelse og brenner ikke grantet", async () => {
    const w = await world("sesjon-naviger");
    const { hook, service, arm } = hookedService(w, COMPOSITION_READ, 1, () => q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id]));
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    arm();
    const outcome = await w.navigate(issued.grant, { service });
    expect(hook.fired()).toBe(true);
    expect(reasonOf(outcome)).toBe("session_revoked");
    expect(outcome.ok === false && outcome.security_event).toMatchObject({ kind: "revoked_credential_used", claims_verified: true, jti: issued.grant.jti });
    expect((await grantRow(db, issued.grant.jti))?.consumed_at).toBeNull();
    expect((await auditRows(db, w.home, "empire.security_event")).map((r) => r.action)).toEqual(["revoked_credential_used"]);
  });

  it("et sesjonsgrant som tilbakekalles idet grantet forbrukes: rotasjonen gir verken oversikt eller grant, og hendelsen føres", async () => {
    const w = await world("sesjon-forbruk");
    const { hook, service, arm } = hookedService(w, "SET consumed_at", 1, () => q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id]));
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    arm();
    const outcome = await w.navigate(issued.grant, { service });
    expect(hook.fired()).toBe(true);
    expect(reasonOf(outcome)).toBe("session_revoked");
    expect(outcome.ok === false && outcome.security_event).toMatchObject({ kind: "revoked_credential_used", claims_verified: true, jti: issued.grant.jti });
    expect((await grantRow(db, issued.grant.jti))?.consumed_at).not.toBeNull();
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(1);
  });

  it("en uventet databasefeil er et avslag uten detaljer: ingen kast, ingenting utstedt, og feilteksten logges ikke", async () => {
    const w = await world("feil");
    const grant = await w.issue();
    const failing = (needle: string) => {
      let armed = false;
      const hook = hookedPool(db.appPool, (sql) => armed && sql.includes(needle), async () => {
        throw new Error("intern-detalj-som-aldri-skal-logges");
      });
      return { hook, service: createEmpireService({ pool: hook.pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now }), arm: (): void => void (armed = true) };
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const count = async (): Promise<number> => (await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n as number;
      const issuing = failing("INSERT INTO empire_sessions");
      issuing.arm();
      expect(await issuing.service.issueGrant(w.caller, { entity_ids: w.entities })).toEqual({ ok: false, reason: "unavailable" });
      expect(issuing.hook.fired()).toBe(true);
      expect(await count()).toBe(1);
      // Feil under rotasjonen: det brukte grantet forblir brukt, men verken oversikt eller nytt grant gis.
      const rotating = failing("INSERT INTO empire_sessions");
      const own = await rotating.service.issueGrant(w.caller, { entity_ids: w.entities });
      if (!own.ok) throw new Error(own.reason);
      rotating.arm();
      expect(await w.navigate(own.grant, { service: rotating.service })).toEqual({ ok: false, reason: "unavailable" });
      expect((await grantRow(db, own.grant.jti))?.consumed_at).not.toBeNull();
      expect(await count()).toBe(2);
      // Feil i engangsporten: porten svarer «utilgjengelig», og grantet er ikke forbrukt.
      const consuming = failing("SET consumed_at");
      const other = await consuming.service.issueGrant(w.caller, { entity_ids: w.entities });
      if (!other.ok) throw new Error(other.reason);
      consuming.arm();
      expect(reasonOf(await w.navigate(other.grant, { service: consuming.service }))).toBe("replay_guard_unavailable");
      expect((await grantRow(db, other.grant.jti))?.consumed_at).toBeNull();
      expect(logged.mock.calls.map((call) => call.join(" "))).toEqual([
        JSON.stringify({ msg: "empire_unavailable", action: "issue" }),
        JSON.stringify({ msg: "empire_unavailable", action: "navigate" })
      ]);
    } finally {
      logged.mockRestore();
    }
    expect((await w.navigate(grant)).ok).toBe(true);
    expect((await auditRows(db, w.home, "empire.grant_denied")).map((r) => r.reason)).toEqual(["unavailable"]);
  });

  it("en virksomhet som fjernes mellom medlemskapskontrollen i empiren og epokelesingen gir ingen grant", async () => {
    const w = await world("fjernet");
    const [one] = w.entities as [string, string];
    let reads = 0;
    // Den andre lesingen av sammensetningen i en utstedelse er epokelesingens: fjerningen skjer rett før den, så epoken inneholder den allerede.
    const hook = hookedPool(
      db.appPool,
      (sql) => sql.includes("composition_epoch::bigint AS composition_epoch FROM empires") && ++reads === 2,
      async () => {
        await w.service.removeEntity(w.caller, { entity_id: one });
      }
    );
    const service = createEmpireService({ pool: hook.pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now });
    const outcome = await service.issueGrant(w.caller, { entity_ids: w.entities });
    expect(hook.fired()).toBe(true);
    expect(reasonOf(outcome)).toBe("not_in_empire");
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(0);
  });

  it("en enhet som nedgraderes mellom presentatørsjekken og epokelesingen gir ingen grant", async () => {
    const w = await world("vindu");
    const hook = hookedPool(db.appPool, (sql) => sql.includes("FROM org_lifecycle_events"), () => limitDevice(db, w.device, w.owner));
    const service = createEmpireService({ pool: hook.pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now });
    const outcome = await service.issueGrant(w.caller, { entity_ids: w.entities });
    expect(hook.fired()).toBe(true);
    expect(reasonOf(outcome)).toBe("device_revoked");
    expect((await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(0);
  });
});

describe("MCE2 enhetstillit (WP-MC4a): samme gate som sesjonsgrantet, hver gang enhetsnøkkelen brukes", () => {
  const gateOf = (mode: "observe" | "enforce"): DeviceTrustGate => new DeviceTrustService(db.appPool, { mode });
  const gatedService = (w: World, gate: DeviceTrustGate, pool: pg.Pool = db.appPool): EmpireService =>
    createEmpireService({ pool, catalog: TEST_CATALOG, authority: w.authority, home_tenant_id: w.home, now: w.now, deviceTrust: gate });
  const grantCount = async (w: World): Promise<number> => (await q("SELECT count(*)::int AS n FROM empire_sessions WHERE tenant_id = $1", [w.home])).rows[0].n as number;

  /** Enhetens type og typekilde slik en innrulling ville satt dem (databasevakten krever tillatelsen i samme transaksjon). `enrollment_ticket` gir server-observert evidens, `legacy_label` gjør ikke det. */
  const setKindSource = async (device: string, source: "enrollment_ticket" | "legacy_label"): Promise<void> => {
    const client = await db.adminPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.device_kind_change', 'on', true)");
      await client.query("UPDATE devices SET device_kind = 'web_browser', device_kind_source = $2 WHERE device_id = $1", [device, source]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  };

  it("enforce: en enhet uten innrullingsevidens får verken innmelding, liste eller grant; avslaget revideres og tilbakekall virker fortsatt", async () => {
    const w = await world("mc4a-nekt", { join: false });
    const service = gatedService(w, gateOf("enforce"));
    const [one] = w.entities as [string];
    expect(await service.addEntity(w.caller, { entity_id: one })).toEqual({ ok: false, reason: "device_not_trusted" });
    expect(await service.list(w.caller)).toEqual({ ok: false, reason: "device_not_trusted" });
    expect(await service.issueGrant(w.caller, { entity_ids: w.entities })).toEqual({ ok: false, reason: "device_not_trusted" });
    expect((await q("SELECT count(*)::int AS n FROM empire_entities WHERE tenant_id = $1", [w.home])).rows[0].n).toBe(0);
    expect(await grantCount(w)).toBe(0);
    const audit = await auditRows(db, w.home, "device.trust_denied");
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({ decision: "DENY", reason: "device_posture_missing", person_id: w.owner, payload: { mode: "enforce", surface: "verify", class: "D", state: "trusted" } });
    expect(await service.revokeGrants(w.caller)).toEqual({ ok: true, revoked: 0 });
    // Klassen følger sesjonsgrantets styrke: en passiv sesjon (klasse A, ingen posture-krav) får fortsatt liste.
    const passive = await seedSession(db.adminPool, { home: w.home, person: w.owner, device: w.device, auth: "passive", keys: w.session.keys });
    expect((await service.list(w.callerFor(passive))).ok).toBe(true);
    // En gate som ikke finner enheten (`null`) behandles som tilbakekalt.
    const blind: DeviceTrustGate = { mode: "enforce", policy: DEFAULT_DEVICE_TRUST_POLICY, readFactsOn: async () => null };
    expect(await gatedService(w, blind).list(w.caller)).toEqual({ ok: false, reason: "device_not_trusted" });
  });

  it("enforce: med evidens går alt gjennom; forsvinner evidensen etter utstedelsen, nektes neste navigasjon uten at grantet brennes", async () => {
    const w = await world("mc4a-posture", { join: false });
    await setKindSource(w.device, "enrollment_ticket");
    const service = gatedService(w, gateOf("enforce"));
    for (const entity of w.entities) expect((await service.addEntity(w.caller, { entity_id: entity })).ok).toBe(true);
    expect((await service.list(w.caller)).ok).toBe(true);
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    const first = await w.navigate(issued.grant, { service });
    if (!first.ok) throw new Error(first.reason);
    expect(await auditRows(db, w.home, "device.trust_denied")).toEqual([]);

    await setKindSource(w.device, "legacy_label");
    await denied(w, first.grant, "device_not_trusted", { service });
    expect((await grantRow(db, first.grant.jti))?.consumed_at).toBeNull();
    expect(await service.issueGrant(w.caller, { entity_ids: w.entities })).toEqual({ ok: false, reason: "device_not_trusted" });
    expect((await service.removeEntity(w.caller, { entity_id: w.entities[0] })).ok).toBe(false);
  });

  it("enforce: evidensen forsvinner mellom presentatørsjekken og epokelesingen: verken utstedelse eller navigasjon", async () => {
    const w = await world("mc4a-vindu");
    const changes = (arm: { on: boolean }) =>
      hookedPool(db.appPool, (sql) => arm.on && sql.includes("FROM org_lifecycle_events"), () => setKindSource(w.device, "legacy_label"));

    await setKindSource(w.device, "enrollment_ticket");
    const issuing = changes({ on: true });
    expect(await gatedService(w, gateOf("enforce"), issuing.pool).issueGrant(w.caller, { entity_ids: w.entities })).toEqual({ ok: false, reason: "device_not_trusted" });
    expect(issuing.fired()).toBe(true);
    expect(await grantCount(w)).toBe(0);

    await setKindSource(w.device, "enrollment_ticket");
    const arm = { on: false };
    const navigating = changes(arm);
    const service = gatedService(w, gateOf("enforce"), navigating.pool);
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    arm.on = true;
    const outcome = await w.navigate(issued.grant, { service });
    expect(navigating.fired()).toBe(true);
    // Ikke en tilbakekalt legitimasjon: ingen sikkerhetshendelse, og grantet er ikke forbrukt.
    expect(outcome).toEqual({ ok: false, reason: "device_not_trusted" });
    expect((await grantRow(db, issued.grant.jti))?.consumed_at).toBeNull();
    expect(await auditRows(db, w.home, "empire.security_event")).toEqual([]);
  });

  it("enforce: tilbakekalles enheten eller sesjonen midt i en navigasjon, beholdes grunnen og sikkerhetshendelsen", async () => {
    const revocations: Array<[string, (w: World) => Promise<unknown>]> = [
      ["device_revoked", (w) => q("UPDATE devices SET trust_state = 'revoked', revoked_at = now() WHERE device_id = $1", [w.device])],
      ["session_revoked", (w) => q("UPDATE session_grants SET revoked_at = now() WHERE grant_id = $1", [w.session.session_grant_id])]
    ];
    for (const [reason, revoke] of revocations) {
      const w = await world("mc4a-rev");
      await setKindSource(w.device, "enrollment_ticket");
      let armed = false;
      const hook = hookedPool(db.appPool, (sql) => armed && sql.includes("FROM org_lifecycle_events"), async () => {
        await revoke(w);
      });
      const service = gatedService(w, gateOf("enforce"), hook.pool);
      const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
      if (!issued.ok) throw new Error(issued.reason);
      armed = true;
      const outcome = await w.navigate(issued.grant, { service });
      expect(hook.fired(), reason).toBe(true);
      expect(reasonOf(outcome), reason).toBe(reason);
      expect(outcome.ok === false && outcome.security_event, reason).toMatchObject({ kind: "revoked_credential_used", reason, claims_verified: true, jti: issued.grant.jti });
    }
  });

  it("observe: nekter aldri, men noterer; en noteringsfeil endrer ikke svaret", async () => {
    const w = await world("mc4a-observe");
    const service = gatedService(w, gateOf("observe"));
    expect((await service.list(w.caller)).ok).toBe(true);
    const issued = await service.issueGrant(w.caller, { entity_ids: w.entities });
    if (!issued.ok) throw new Error(issued.reason);
    expect((await w.navigate(issued.grant, { service })).ok).toBe(true);
    const observed = await auditRows(db, w.home, "device.trust_would_deny");
    expect(observed.length).toBeGreaterThanOrEqual(3);
    expect(observed[0]).toMatchObject({ decision: "ALLOW", reason: "device_posture_missing", person_id: w.owner, payload: { mode: "observe", surface: "verify", class: "D" } });
    expect(await auditRows(db, w.home, "device.trust_denied")).toEqual([]);

    let armed = false;
    const failing = hookedPool(
      db.appPool,
      (sql) => {
        if (sql.includes("SAVEPOINT jarvis_trust_observation")) armed = true;
        return armed && sql === "COMMIT";
      },
      async () => {
        throw new Error("noteringen kan ikke lagres");
      }
    );
    expect((await gatedService(w, gateOf("observe"), failing.pool).list(w.caller)).ok).toBe(true);
    expect(failing.fired()).toBe(true);
  });

  it("en gate som ikke kan lese faktaene nekter uten detaljer (også i observe)", async () => {
    const w = await world("mc4a-feil");
    const broken: DeviceTrustGate = {
      mode: "observe",
      policy: DEFAULT_DEVICE_TRUST_POLICY,
      readFactsOn: async () => {
        throw new Error("gaten-er-nede");
      }
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await gatedService(w, broken).list(w.caller)).toEqual({ ok: false, reason: "unavailable" });
      expect(logged.mock.calls.map((call) => call.join(" "))).toEqual([JSON.stringify({ msg: "empire_unavailable", action: "list" })]);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("MCE2 grantet er aldri en autorisasjon", () => {
  it("verken grantet eller jti virker som sesjonsgrant, identitet eller kallerens sesjonsgrant-ID", async () => {
    const w = await world("aldri");
    const grant = await w.issue();
    const sessions = new SessionGrantService(db.appPool);
    for (const token of [grant.jti, grant.signature, JSON.stringify(grant), Buffer.from(JSON.stringify(grant)).toString("base64url")]) {
      expect((await sessions.verify(token)).ok, token.slice(0, 12)).toBe(false);
    }
    expect(IdentityContextSchema.safeParse(grant).success).toBe(false);
    expect(IdentityContextSchema.safeParse({ ...w.session.identity, empire_grant: grant }).success).toBe(false);
    expect(reasonOf(await w.service.issueGrant({ identity: w.session.identity, session_grant_id: grant.jti }, { entity_ids: w.entities }))).toBe("session_invalid");
    // Navigasjonen gir ingen sesjon, token eller annen nøkkel til virksomheten.
    const navigated = await w.navigate(grant);
    if (!navigated.ok) throw new Error(navigated.reason);
    const returned = JSON.stringify(navigated.overview);
    expect(returned).not.toContain(w.session.token);
    expect(returned).not.toContain(w.session.session_grant_id);
    expect((await q("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = ANY($1)", [w.entities])).rows[0].n).toBe(0);
  });
});
