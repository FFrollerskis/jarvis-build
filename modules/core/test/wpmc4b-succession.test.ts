import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, SUCCESSION_AUDIT_TYPES, SUCCESSION_CAPABILITIES, successionCapabilityActive } from "@jarvis/contracts";
import { DeviceTrustService, EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryNotifier, RecoveryService, SuccessionService } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { inRolledBackTenantTx, mc4aHelpers, newSigningCast, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { auditOf, shiftRecovery } from "./support/wpmc4b-db.ts";
import {
  CO_OWNER_CHAT, OWNER_CHAT, PLATFORM_CHAT, SUCCESSION_PROOF_REF, addCoOwner, addCustodianPerson, custodianApproval, successionToAwaitingApproval, successionWorldFactory, ownerApproval, type SuccessionWorld
} from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b K7: SUCCESSION mot EKTE Postgres. Aktivering per tenant og custodians (admin-banen), startkontroll (flagg, aktivering, trigger, bevis, eier, custodians, ALLE eiere varslet), kvorum på to distinkte custodians (personer OG nøkler), fullføring som gir en LUKKET mengde tidsbegrensede capabilities, tilbakekall,
 * tørrkjøring uten sideeffekter og databasevaktene (`jarvis_succession_capabilities_guard`, handling følger kind). Runtime-rollen kan ingenting av dette.
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let world: (opts?: Parameters<ReturnType<typeof successionWorldFactory>>[0]) => Promise<SuccessionWorld>;

beforeAll(async () => {
  db = await startMc3Db("mc4bsu");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bsu");
  h = mc4aHelpers(db, "mc4bsu");
  world = successionWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const startArgs = (w: SuccessionWorld, over: Record<string, unknown> = {}) => ({
  tenant_id: w.org.tenant, subject_person_id: w.owner.person, trigger: "owner_unreachable", proof_kind: "custodian_attestation", proof_ref: SUCCESSION_PROOF_REF, ...over
});
const rowOf = async (tenant: string, id: string) => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0] as Record<string, unknown>;
const count = async (table: string, tenant: string): Promise<number> => (await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0].n as number;
const capsOf = async (tenant: string, id: string) =>
  (await admin.query("SELECT person_id, capability, granted_at, capability_expires_at, revoked_at, EXTRACT(EPOCH FROM (capability_expires_at - granted_at))::float8 AS secs FROM succession_capabilities WHERE tenant_id = $1 AND recovery_id = $2 ORDER BY person_id, capability", [tenant, id])).rows as Array<{ person_id: string; capability: string; granted_at: Date; capability_expires_at: Date; revoked_at: Date | null; secs: number }>;

/** Begge custodians godkjenner; returnerer recovery-id (state `approved`). */
async function approvedSuccession(w: SuccessionWorld): Promise<string> {
  const id = await successionToAwaitingApproval(db, w);
  // kvorumet er to: de to første custodianene godkjenner (en tredje ville møte `approved`)
  for (const custodian of w.custodians.slice(0, 2)) {
    const out = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, custodian, id) });
    if (!out.ok) throw new Error(`godkjenning feilet: ${JSON.stringify(out)}`);
  }
  expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
  return id;
}

describe("A: aktivering per tenant og custodians (admin-banen)", () => {
  it("enableTenant er idempotent og revidert; en ugyldig aktør, ukjent og ugyldig tenant avvises", async () => {
    const w = await world({ enabled: false, custodians: 0 });
    expect(await w.succession.enableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: true });
    expect(await w.succession.enableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: false });
    const row = (await admin.query("SELECT enabled, enabled_at, enabled_by FROM succession_tenants WHERE tenant_id = $1", [w.org.tenant])).rows[0];
    expect(row).toMatchObject({ enabled: true, enabled_by: "system:operator_cli" });
    expect(row.enabled_at).toBeInstanceOf(Date);
    expect(await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.tenant_enabled)).toEqual([expect.objectContaining({ decision: "ALLOW", reason: "tenant_enabled", person_id: "system", payload: { kind: "succession", by_kind: "operator" } })]);
    // en person kan aktivere (etter en deaktivering) og settes som aktør
    expect(await w.succession.disableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: true });
    expect(await w.succession.enableTenant({ tenant_id: w.org.tenant, by: "person:p-eier-1" })).toEqual({ ok: true, changed: true });
    expect((await admin.query("SELECT enabled_by FROM succession_tenants WHERE tenant_id = $1", [w.org.tenant])).rows[0].enabled_by).toBe("person:p-eier-1");
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.tenant_enabled)).at(-1)?.payload).toEqual({ kind: "succession", by_kind: "person" });
    for (const by of ["p-eier", "person: x", "person:", "system:annet", "", "person:" + "x".repeat(129)]) expect(await w.succession.enableTenant({ tenant_id: w.org.tenant, by }), by).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.enableTenant({ tenant_id: "t-finnes-ikke" })).toEqual({ ok: false, code: "not_found" });
    expect(await w.succession.enableTenant({ tenant_id: "T ugyldig" })).toEqual({ ok: false, code: "input_invalid" });
  });

  it("addCustodian krever et aktivt medlem og et gyldig id; er idempotent; en fjernet custodian kan settes aktiv igjen; alt revideres (aktør: system)", async () => {
    const w = await world({ custodians: 0 });
    const member = await addCustodianPerson(db, h, w, null, { register: false });
    const stranger = await newSigningCast(db, "mc4bst");
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: stranger.person })).toEqual({ ok: false, code: "member_required" });
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [member.cast.person, w.org.tenant]);
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person })).toEqual({ ok: false, code: "member_required" });
    await admin.query("UPDATE person_tenants SET status = 'active', status_reason = NULL WHERE person_id = $1 AND tenant_id = $2", [member.cast.person, w.org.tenant]);
    for (const bad of ["", "a b", "person:x y", "x".repeat(129), "æøå"]) expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: bad }), bad).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: null as unknown as string })).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person, by: "bogus" })).toEqual({ ok: false, code: "input_invalid" });

    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person })).toEqual({ ok: true, changed: true });
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person })).toEqual({ ok: true, changed: false });
    expect((await admin.query("SELECT status, removed_at, added_by FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, member.cast.person])).rows[0]).toEqual({ status: "active", removed_at: null, added_by: "system:operator_cli" });

    expect(await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person })).toEqual({ ok: true, changed: true });
    expect(await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person })).toEqual({ ok: true, changed: false });
    expect((await admin.query("SELECT status, removed_at FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, member.cast.person])).rows[0]).toMatchObject({ status: "removed" });
    expect((await admin.query("SELECT removed_at FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, member.cast.person])).rows[0].removed_at).toBeInstanceOf(Date);
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: member.cast.person, by: "person:p-eier-1" })).toEqual({ ok: true, changed: true });
    expect((await admin.query("SELECT status, removed_at, added_by FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, member.cast.person])).rows[0]).toEqual({ status: "active", removed_at: null, added_by: "person:p-eier-1" });
    expect(await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: "p-ukjent" })).toEqual({ ok: false, code: "not_found" });
    expect(await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: "" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.removeCustodian({ tenant_id: "T ugyldig", person_id: member.cast.person })).toEqual({ ok: false, code: "input_invalid" });

    const added = await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.custodian_added);
    expect(added.map((a) => a.payload)).toEqual([{ kind: "succession", custodian: member.cast.person }, { kind: "succession", custodian: member.cast.person }]);
    expect(added.every((a) => a.person_id === "system" && a.decision === "ALLOW")).toBe(true);
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.custodian_removed)).map((a) => a.payload)).toEqual([{ kind: "succession", custodian: member.cast.person }]);
  });

  it("runtime-rollen kan LESE (kun egen tenant), men ikke skrive aktivering, custodians, capabilities eller godkjenninger: kun admin-banen kan", async () => {
    const a = await world();
    const b = await world();
    const tx = (tenant: string, sql: string, params: unknown[] = []) => inRolledBackTenantTx(app, tenant, (c) => c.query(sql, params));
    expect((await tx(a.org.tenant, "SELECT count(*)::int AS n FROM succession_custodians")).rows[0].n).toBe(2);
    expect((await tx(a.org.tenant, "SELECT count(*)::int AS n FROM succession_tenants")).rows[0].n).toBe(1);
    // RLS: tenant B ser kun sine egne
    expect((await tx(b.org.tenant, "SELECT count(*)::int AS n FROM succession_custodians WHERE tenant_id = $1", [a.org.tenant])).rows[0].n).toBe(0);
    const denied = [
      "INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ('t-x', true, now(), 'system:x')",
      "UPDATE succession_tenants SET enabled = false",
      "DELETE FROM succession_tenants",
      "INSERT INTO succession_custodians (tenant_id, person_id, added_by) VALUES ('t-x', 'p-x', 'system:x')",
      "UPDATE succession_custodians SET status = 'removed', removed_at = now()",
      "DELETE FROM succession_custodians",
      "INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ('t-x', 'rec-x', 'p-x', 'audit_read', now() + interval '1 day')",
      "UPDATE succession_capabilities SET revoked_at = now()",
      "DELETE FROM succession_capabilities",
      "INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ('t-x', 'rec-x', 'apr-x', 'operator', 'system:operator_cli', 'approve')",
      "UPDATE recovery_approvals SET decision = 'deny'"
    ];
    for (const sql of denied) await expect(tx(a.org.tenant, sql), sql).rejects.toMatchObject({ code: "42501" });
  });
});

describe("B: start (alle forutsetninger FØR noe opprettes)", () => {
  it("en gyldig start: recoveryen er kind succession med trigger og bevis, standard nedkjøling 72 t og levetid nedkjøling + 14 døgn, via operator_cli; plattformen og subjektet varslet; KUN subjektet får koden; subjektets enheter er nedgradert; revisjon og signal", async () => {
    const w = await world();
    const before = w.transport.sent.length;
    const out = await w.succession.start(startArgs(w));
    expect(out).toEqual({ ok: true, recovery_id: expect.stringMatching(/^rec-/), state: "cooling_off" });
    if (!out.ok) throw new Error("forventet ok");
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row).toMatchObject({ kind: "succession", person_id: w.owner.person, state: "cooling_off", initiated_via: "operator_cli", succession_trigger: "owner_unreachable", proof_kind: "custodian_attestation", proof_ref: SUCCESSION_PROOF_REF, cooling_off_s: 259_200 });
    expect(String(row["cancel_token_hash"])).toMatch(/^[0-9a-f]{64}$/);
    expect(row["verification_steps"] as string[]).toEqual(expect.arrayContaining(["platform_notified", "subject_contact_notified"]));
    const timing = (await admin.query("SELECT EXTRACT(EPOCH FROM (expires_at - requested_at))::float8 AS life, EXTRACT(EPOCH FROM (cooling_off_until - requested_at))::float8 AS cool FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, out.recovery_id])).rows[0];
    expect(Math.abs(timing.life - (259_200 + 14 * 86_400))).toBeLessThan(5);
    expect(Math.abs(timing.cool - 259_200)).toBeLessThan(5);
    const sent = w.transport.sent.slice(before);
    expect(sent.map((s) => s.recipient).sort()).toEqual([OWNER_CHAT, PLATFORM_CHAT].sort());
    expect(w.transport.textsTo(OWNER_CHAT).at(-1)).toMatch(/rct_[0-9a-f]{48}/);
    expect(sent.filter((s) => /rct_/.test(s.text)).map((s) => s.recipient)).toEqual([OWNER_CHAT]);
    expect(await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.started)).toEqual([
      expect.objectContaining({ decision: "ALLOW", reason: "started", person_id: w.owner.person, payload: expect.objectContaining({ kind: "succession", state: "requested", via: "operator_cli", recovery_id: out.recovery_id, trigger: "owner_unreachable", proof_kind: "custodian_attestation", cooling_off_s: 259_200 }) })
    ]);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.requested)).at(-1)).toMatchObject({ payload: { kind: "succession", via: "operator_cli" } });
    expect(w.sink.kinds()).toContain("succession_started");
    expect(await h.state(w.ownerDevice)).toBe("limited");
    // ingen hemmeligheter i revisjonen
    const audit = JSON.stringify((await admin.query("SELECT payload, reason FROM audit_events WHERE tenant_id = $1", [w.org.tenant])).rows);
    expect(audit).not.toMatch(/rct_/);
    expect(audit).not.toContain(OWNER_CHAT);
    expect(audit).not.toContain(PLATFORM_CHAT);
  });

  it("ALLE org-eiere varsles (også en medeier): plattform, subjekt og medeier; kun subjektet får koden for å avbryte; org_owner_notified er et steg", async () => {
    const w = await world();
    await addCoOwner(db, h, w);
    const before = w.transport.sent.length;
    const out = await w.succession.start(startArgs(w));
    if (!out.ok) throw new Error(`forventet ok: ${JSON.stringify(out)}`);
    expect(out.state).toBe("cooling_off");
    const sent = w.transport.sent.slice(before);
    expect(sent.map((s) => s.recipient).sort()).toEqual([CO_OWNER_CHAT, OWNER_CHAT, PLATFORM_CHAT].sort());
    expect(sent.filter((s) => /rct_/.test(s.text)).map((s) => s.recipient)).toEqual([OWNER_CHAT]);
    expect((await rowOf(w.org.tenant, out.recovery_id))["verification_steps"] as string[]).toEqual(expect.arrayContaining(["platform_notified", "org_owner_notified", "subject_contact_notified"]));
    expect((await admin.query("SELECT target_role, purpose, state FROM recovery_notifications WHERE tenant_id = $1 AND recovery_id = $2 ORDER BY seq", [w.org.tenant, out.recovery_id])).rows).toEqual([
      { target_role: "platform", purpose: "succession_requested", state: "sent" }, { target_role: "subject", purpose: "succession_requested", state: "sent" }, { target_role: "org_owner", purpose: "succession_requested", state: "sent" }
    ]);
  });

  it("hver forutsetning har sin kode og er nåbar: INGEN recovery, ingen varsling, ingen nedgradering og en revisjonsrad (recovery.blocked, DENY)", async () => {
    type Case = { code: string; build: () => Promise<{ w: SuccessionWorld; over?: Record<string, unknown> }> };
    const cases: Case[] = [
      { code: "recovery_flag_off", build: async () => ({ w: await world({ recoveryEnabled: false }) }) },
      { code: "tenant_not_enabled", build: async () => ({ w: await world({ enabled: false }) }) },
      { code: "trigger_invalid", build: async () => ({ w: await world(), over: { trigger: "on_vacation" } }) },
      { code: "proof_kind_invalid", build: async () => ({ w: await world(), over: { proof_kind: "vibes" } }) },
      { code: "proof_ref_invalid", build: async () => ({ w: await world(), over: { proof_ref: "x".repeat(30) } }) },
      { code: "subject_not_owner", build: async () => { const w = await world(); return { w, over: { subject_person_id: w.cast.person } }; } },
      { code: "custodians_insufficient", build: async () => ({ w: await world({ custodians: 1 }) }) },
      { code: "owner_not_notifiable", build: async () => { const w = await world(); await addCoOwner(db, h, w, { contact: false }); return { w }; } },
      { code: "owner_not_notifiable", build: async () => ({ w: await world({ ownerContact: false }) }) },
      { code: "cooling_off_invalid", build: async () => ({ w: await world(), over: { cooling_off_s: 3_600 } }) }
    ];
    for (const { code, build } of cases) {
      const { w, over } = await build();
      const sentBefore = w.transport.sent.length;
      const out = await w.succession.start(startArgs(w, over));
      expect(out, code).toEqual({ ok: false, code });
      expect(await count("recovery_requests", w.org.tenant), code).toBe(0);
      expect(await count("recovery_notifications", w.org.tenant), code).toBe(0);
      expect(w.transport.sent.length, code).toBe(sentBefore);
      expect(await h.state(w.ownerDevice), code).not.toBe("limited");
      const subject = typeof over?.["subject_person_id"] === "string" ? over["subject_person_id"] : w.owner.person;
      expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1), code).toMatchObject({ decision: "DENY", reason: code, person_id: subject, payload: { kind: "succession", state: "unknown", via: "operator_cli", code } });
    }
  });

  it("custodians telles uten subjektet (en eier som også er custodian teller ikke mot kravet om to)", async () => {
    const w = await world({ custodians: 1 });
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: w.owner.person })).toEqual({ ok: true, changed: true });
    expect(await w.succession.start(startArgs(w))).toEqual({ ok: false, code: "custodians_insufficient" });
    const second = await addCustodianPerson(db, h, w, w.succession);
    expect(second.cast.person).not.toBe(w.owner.person);
    expect((await w.succession.start(startArgs(w))).ok).toBe(true);
  });

  it("ugyldige id-er avvises før noe leses (input_invalid)", async () => {
    const w = await world();
    expect(await w.succession.start(startArgs(w, { tenant_id: "T ugyldig" }))).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.start(startArgs(w, { subject_person_id: "" }))).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.start(startArgs(w, { subject_person_id: 5 }))).toEqual({ ok: false, code: "input_invalid" });
    expect(await count("recovery_requests", w.org.tenant)).toBe(0);
  });

  it("nedkjølingen velges per start (standard 72 t, gulv 24 t, tak 30 døgn) og påvirkes IKKE av den konfigurerte nedkjølingen for vanlig recovery", async () => {
    const w = await world({ coolingOffS: 3_600 });
    const ordinary = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    expect(ordinary.ok).toBe(true);
    if (!ordinary.ok) throw new Error("forventet ok");
    expect((await rowOf(w.org.tenant, ordinary.recovery_id))["cooling_off_s"]).toBe(3_600);
    const ok = await w.succession.start(startArgs(w));
    if (!ok.ok) throw new Error(`forventet ok: ${JSON.stringify(ok)}`);
    expect((await rowOf(w.org.tenant, ok.recovery_id))["cooling_off_s"]).toBe(259_200);
    for (const [seconds, expected] of [[86_400, 86_400], [2_592_000, 2_592_000], [null, 259_200]] as Array<[number | null, number]>) {
      const fresh = await world();
      const out = await fresh.succession.start(startArgs(fresh, { cooling_off_s: seconds }));
      if (!out.ok) throw new Error(`forventet ok for ${String(seconds)}: ${JSON.stringify(out)}`);
      expect((await rowOf(fresh.org.tenant, out.recovery_id))["cooling_off_s"]).toBe(expected);
    }
    for (const bad of [86_399, 0, -1, 2_592_001, 1.5]) {
      const fresh = await world();
      expect(await fresh.succession.start(startArgs(fresh, { cooling_off_s: bad })), String(bad)).toEqual({ ok: false, code: "cooling_off_invalid" });
    }
  });

  it("én åpen per subjekt: en andre start gir already_open (revisjon), og to samtidige starter gir nøyaktig én recovery", async () => {
    const w = await world();
    const first = await w.succession.start(startArgs(w));
    expect(first.ok).toBe(true);
    w.clock.ms = Date.now() + 700_000;
    expect(await w.succession.start(startArgs(w))).toEqual({ ok: false, code: "already_open" });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ reason: "already_open" });
    expect(await count("recovery_requests", w.org.tenant)).toBe(1);

    const racing = await world();
    const results = await Promise.all([racing.succession.start(startArgs(racing)), racing.succession.start(startArgs(racing))]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? "" : r.code))[0]).toMatch(/^(already_open|recovery_pause)$/);
    expect(await count("recovery_requests", racing.org.tenant)).toBe(1);
  });

  it("feiler varslingen til plattformen, blir recoveryen blocked_notification (aldri stille) og kan aldri godkjennes eller fullføres", async () => {
    const w = await world();
    w.transport.failures.set(PLATFORM_CHAT, "transport_unreachable");
    const out = await w.succession.start(startArgs(w));
    expect(out).toEqual({ ok: true, recovery_id: expect.stringMatching(/^rec-/), state: "blocked_notification" });
    if (!out.ok) throw new Error("forventet ok");
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "blocked_notification", last_reason_code: "notification_failed" });
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "not_approved" });
    expect(await count("succession_capabilities", w.org.tenant)).toBe(0);
  });

  it("subjektet kan avbryte med koden fra varselet (token, kun hash lagret); en avbrutt succession kan ikke fullføres", async () => {
    const w = await world();
    const out = await w.succession.start(startArgs(w));
    if (!out.ok) throw new Error("forventet ok");
    const token = /rct_[0-9a-f]{48}/.exec(w.transport.textsTo(OWNER_CHAT).at(-1) ?? "")?.[0];
    expect(token).toBeDefined();
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token })).toEqual({ ok: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_token" });
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token })).toEqual({ ok: false });
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "not_approved" });
  });
});

describe("C: godkjenning (to distinkte custodians) og fullføring (capabilities som alltid utløper)", () => {
  it("hele veien: nedkjøling -> awaiting_approval -> custodian 1 (1 av 2) -> custodian 2 -> approved -> complete gir LUKKEDE capabilities til de to godkjennerne, completed med handling grant_succession_capabilities", async () => {
    const w = await world();
    const id = await successionToAwaitingApproval(db, w);
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("awaiting_approval");
    const [a, b] = w.custodians as [SuccessionWorld["custodians"][number], SuccessionWorld["custodians"][number]];
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, a, id) })).toEqual({ ok: true, decision: "approve", state: "awaiting_approval", approvals: 1 });
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "not_approved" });
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, b, id) })).toEqual({ ok: true, decision: "approve", state: "approved", approvals: 2 });
    expect((await rowOf(w.org.tenant, id))["verification_steps"] as string[]).toEqual(expect.arrayContaining(["approval_recorded", "custodian_quorum"]));
    const sentBefore = w.transport.sent.length;

    const out = await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read", "backup_verify"], days: 14 });
    expect(out).toEqual({ ok: true, capabilities: ["audit_read", "backup_verify"], beneficiaries: 2, days: 14 });
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "completed", completion_action: "grant_succession_capabilities", completion_result: "ok", last_reason_code: "completed" });
    expect((await rowOf(w.org.tenant, id))["verification_steps"] as string[]).toEqual(expect.arrayContaining(["platform_notified", "subject_contact_notified", "cooling_off_elapsed", "approval_recorded", "custodian_quorum", "identity_proof_recorded", "completion_executed"]));
    const caps = await capsOf(w.org.tenant, id);
    expect(caps).toHaveLength(4);
    expect(new Set(caps.map((c) => c.person_id))).toEqual(new Set(w.custodians.map((c) => c.cast.person)));
    expect(caps.map((c) => c.capability).sort()).toEqual(["audit_read", "audit_read", "backup_verify", "backup_verify"]);
    for (const cap of caps) {
      expect(Math.abs(cap.secs - 14 * 86_400), cap.capability).toBeLessThan(5);
      expect(cap.revoked_at).toBeNull();
      expect(Date.now() - cap.granted_at.getTime()).toBeLessThan(60_000);
    }
    // subjektet (og andre) får INGENTING
    expect(caps.some((c) => c.person_id === w.owner.person || c.person_id === w.cast.person)).toBe(false);
    expect(await w.succession.activeCapabilities(w.org.tenant, w.owner.person)).toEqual([]);
    const active = await w.succession.activeCapabilities(w.org.tenant, a.cast.person);
    expect(active.map((c) => c.capability)).toEqual(["audit_read", "backup_verify"]);
    // revisjon (både generisk og domene) og signal, og varsel om fullføringen uten token
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.completed)).at(-1)).toMatchObject({ decision: "ALLOW", reason: "completed", payload: { kind: "succession", state: "completed", action: "grant_succession_capabilities" } });
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.completed)).at(-1)).toMatchObject({ decision: "ALLOW", reason: "completed", person_id: w.owner.person, payload: { kind: "succession", capabilities: ["audit_read", "backup_verify"], days: 14, beneficiaries: 2 } });
    expect(w.sink.signals.filter((s) => s.kind === "succession_completed")).toEqual([expect.objectContaining({ code: "completed", recovery_id: id, person_id: w.owner.person, count: 2 })]);
    const after = w.transport.sent.slice(sentBefore);
    expect(after.some((s) => s.recipient === PLATFORM_CHAT && s.text.includes("FULLFORT"))).toBe(true);
    expect(after.some((s) => /rct_/.test(s.text))).toBe(false);
    // en andre fullføring er avvist
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "not_approved" });
    expect(await capsOf(w.org.tenant, id)).toHaveLength(4);
  });

  it("operatøren kan aldri godkjenne en succession (kun custodians); operatøren kan avslå; en org-eier som ikke er custodian kan ikke godkjenne; en custodian kan ikke gi seg ut for en eier", async () => {
    const w = await world();
    const co = await addCoOwner(db, h, w);
    const id = await successionToAwaitingApproval(db, w);
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).toEqual({ ok: false, code: "operator_not_allowed" });
    // medeieren er ikke custodian
    const coAsCustodian = custodianApproval(w, { cast: co.cast, device: co.device }, id);
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: coAsCustodian })).toEqual({ ok: false, code: "approver_role_invalid" });
    // en custodian som kaller seg org_owner
    const custodianAsOwner = custodianApproval(w, w.custodians[0] as SuccessionWorld["custodians"][number], id, { approver_kind: "org_owner" });
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianAsOwner })).toEqual({ ok: false, code: "approver_role_invalid" });
    // en vanlig eier-godkjenning (kind lost_device) mot en succession
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) })).ok).toBe(false);
    expect(await count("recovery_approvals", w.org.tenant)).toBe(0);
    // direkte i databasen (admin): operator og eier-godkjenning avvises også av vakten
    await expect(admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ($1, $2, 'apr-00000000-0000-0000-0000-000000000001', 'operator', 'system:operator_cli', 'approve')", [w.org.tenant, id])).rejects.toMatchObject({ message: expect.stringContaining("recovery_succession_custodian_required") });
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "deny" })).toEqual({ ok: true, state: "denied" });
  });

  it("kvorumet krever to DISTINKTE nøkler: to custodians som deler én enhetsnøkkel kan ikke begge godkjenne (databasen: unik per nøkkel), og kvorumet nås aldri", async () => {
    const w = await world({ custodians: 1 });
    const first = w.custodians[0] as SuccessionWorld["custodians"][number];
    const sharing = await addCustodianPerson(db, h, w, w.succession, { pem: first.cast.pem });
    const id = await successionToAwaitingApproval(db, w);
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, first, id) })).ok).toBe(true);
    // den andre custodianen signerer med den DELTE nøkkelen fra sin egen enhet
    const shared = custodianApproval(w, sharing, id, {}, first.cast.privateKey);
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: shared })).toEqual({ ok: false, code: "already_recorded" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("awaiting_approval");
    expect(await count("recovery_approvals", w.org.tenant)).toBe(1);
  });

  it("samme person to ganger: en andre godkjenning fra samme custodian (annen enhet) er already_recorded; kvorumet er to PERSONER", async () => {
    const w = await world({ custodians: 2 });
    const first = w.custodians[0] as SuccessionWorld["custodians"][number];
    const id = await successionToAwaitingApproval(db, w);
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, first, id) })).ok).toBe(true);
    const again = custodianApproval(w, first, id, { nonce: "nonce-igjen-0123456789" });
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: again })).toEqual({ ok: false, code: "already_recorded" });
    expect(await count("recovery_approvals", w.org.tenant)).toBe(1);
  });

  it("forutsetningene for complete har hver sin kode og etterlater INGEN capabilities: ukjent, feil kind, ikke godkjent, flagg av, ugyldig id", async () => {
    const w = await world();
    const ordinary = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!ordinary.ok) throw new Error("forventet ok");
    const base = { tenant_id: w.org.tenant, capabilities: ["audit_read"] };
    expect(await w.succession.complete({ ...base, recovery_id: "rec-00000000-0000-0000-0000-000000000000" })).toEqual({ ok: false, code: "not_found" });
    expect(await w.succession.complete({ ...base, recovery_id: ordinary.recovery_id })).toEqual({ ok: false, code: "wrong_kind" });
    expect(await w.succession.complete({ ...base, recovery_id: "rec-ugyldig" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.complete({ ...base, tenant_id: "T ugyldig", recovery_id: ordinary.recovery_id })).toEqual({ ok: false, code: "input_invalid" });
    // ikke godkjent ennå (venter på godkjenning)
    const waiting = await world();
    const waitingId = await successionToAwaitingApproval(db, waiting);
    expect(await waiting.succession.complete({ tenant_id: waiting.org.tenant, recovery_id: waitingId, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "not_approved" });
    // flagget av: selv en godkjent succession kan ikke fullføres
    const approved = await world();
    const approvedId = await approvedSuccession(approved);
    const off = new SuccessionService({ adminPool: admin, runtime: approved.service, recoveryEnabled: false });
    expect(await off.complete({ tenant_id: approved.org.tenant, recovery_id: approvedId, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "recovery_flag_off" });
    expect((await rowOf(approved.org.tenant, approvedId))["state"]).toBe("approved");
    expect(await count("succession_capabilities", approved.org.tenant)).toBe(0);
    expect(await count("succession_capabilities", waiting.org.tenant)).toBe(0);
  });

  it("en ugyldig capability-liste eller levetid avvises med fast kode og etterlater recoveryen approved uten rader", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    const cases: Array<[unknown, unknown, string]> = [
      [[], 14, "capabilities_empty"], ["audit_read", 14, "capabilities_empty"], [["owner"], 14, "capability_unknown"], [["audit_read", "audit_admin"], 14, "capability_unknown"], [["audit_read", "audit_read"], 14, "capability_duplicate"],
      [["audit_read"], 0, "days_invalid"], [["audit_read"], -3, "days_invalid"], [["audit_read"], 1.5, "days_invalid"], [["audit_read"], "14", "days_invalid"], [["audit_read"], null, "days_invalid"], [["audit_read"], 31, "days_above_max"], [["audit_read"], 365, "days_above_max"]
    ];
    for (const [capabilities, days, code] of cases) {
      expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities, days }), `${JSON.stringify(capabilities)} ${String(days)}`).toEqual({ ok: false, code });
    }
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect(await count("succession_capabilities", w.org.tenant)).toBe(0);
    // standard levetid 14 døgn når `days` utelates
    const out = await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] });
    expect(out).toEqual({ ok: true, capabilities: ["audit_read"], beneficiaries: 2, days: 14 });
    expect(Math.abs(((await capsOf(w.org.tenant, id))[0]?.secs ?? 0) - 14 * 86_400)).toBeLessThan(5);
  });

  it("levetiden er 1 til 30 døgn og aldri varig: grenseverdiene 1 og 30 lagres, utløpet er satt av databasen og er ikke over 30 døgn", async () => {
    for (const days of [1, 30]) {
      const w = await world();
      const id = await approvedSuccession(w);
      expect((await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: [...SUCCESSION_CAPABILITIES], days })).ok).toBe(true);
      const caps = await capsOf(w.org.tenant, id);
      expect(caps).toHaveLength(2 * SUCCESSION_CAPABILITIES.length);
      for (const cap of caps) {
        expect(cap.capability_expires_at.getTime()).toBeGreaterThan(cap.granted_at.getTime());
        expect(Math.abs(cap.secs - days * 86_400), `${days} ${cap.capability}`).toBeLessThan(5);
      }
    }
  });

  it("kvorumet kontrolleres på nytt ved fullføring: en custodian som fjernes etter godkjenning gir quorum_lost, og recoveryen forblir approved (kan avbrytes)", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    expect(await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person })).toEqual({ ok: true, changed: true });
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "quorum_lost" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect(await count("succession_capabilities", w.org.tenant)).toBe(0);
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true });
  });

  it("tidsløpet mot tilbakekalling: en custodians enhet tilbakekalles etter godkjenningen: den godkjenningen teller ikke lenger, kvorumet er tapt (quorum_lost) og ingen capability gis", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    const first = w.custodians[0] as SuccessionWorld["custodians"][number];
    await admin.query("UPDATE devices SET revoked_at = now(), revoked_reason = 'test', public_key_pem = NULL WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, first.device]);
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "quorum_lost" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect(await count("succession_capabilities", w.org.tenant)).toBe(0);
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true });
  });

  it("aktiveringen kontrolleres på nytt ved fullføring (tenant_not_enabled), og en utløpt godkjenning kan ikke fullføres (expired)", async () => {
    const off = await world();
    const offId = await approvedSuccession(off);
    await admin.query("UPDATE succession_tenants SET enabled = false, enabled_at = NULL WHERE tenant_id = $1", [off.org.tenant]);
    expect(await off.succession.complete({ tenant_id: off.org.tenant, recovery_id: offId, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "tenant_not_enabled" });
    expect(await count("succession_capabilities", off.org.tenant)).toBe(0);

    const late = await world();
    const lateId = await approvedSuccession(late);
    await shiftRecovery(db, late.org.tenant, lateId, 14 * 86_400 + 259_200 + 60);
    expect(await late.succession.complete({ tenant_id: late.org.tenant, recovery_id: lateId, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "expired" });
    expect(await count("succession_capabilities", late.org.tenant)).toBe(0);
    await late.service.tick();
    expect((await rowOf(late.org.tenant, lateId))["state"]).toBe("expired");
  });

  it("beviset (trigger, beviskind, referanse) kontrolleres på nytt ved fullføring: en rad som bryter mønsteret (satt som admin uten CHECK) gir proof_invalid", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    const checks = ["recovery_requests_trigger_ck", "recovery_requests_succession_ck"];
    const defs: string[] = [];
    for (const name of checks) defs.push((await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = 'recovery_requests'::regclass", [name])).rows[0].def as string);
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
      for (const name of checks) await client.query(`ALTER TABLE recovery_requests DROP CONSTRAINT ${name}`);
      await client.query("UPDATE recovery_requests SET succession_trigger = 'ukjent_trigger' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    try {
      expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "proof_invalid" });
      expect(await count("succession_capabilities", w.org.tenant)).toBe(0);
    } finally {
      const restore = await admin.connect();
      try {
        await restore.query("BEGIN");
        await restore.query("UPDATE recovery_requests SET succession_trigger = 'owner_unreachable' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id]);
        for (const [index, name] of checks.entries()) await restore.query(`ALTER TABLE recovery_requests ADD CONSTRAINT ${name} ${defs[index] as string}`);
        await restore.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
        await restore.query("COMMIT");
      } finally {
        restore.release();
      }
    }
  });

  it("fullføringen er atomisk: feiler en rad i tildelingen (her: en eksisterende rad), rulles ALT tilbake og recoveryen er fortsatt approved", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    const a = w.custodians[0] as SuccessionWorld["custodians"][number];
    await admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'backup_verify', now() + interval '2 days')", [w.org.tenant, id, a.cast.person]);
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read", "backup_verify"] })).toEqual({ ok: false, code: "rejected_by_database" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect(await capsOf(w.org.tenant, id)).toHaveLength(1);
    expect(await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.completed)).toEqual([]);
  });

  it("to samtidige fullføringer gir nøyaktig én tildeling (radlås): den andre ser completed", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    const results = await Promise.all([
      w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] }),
      w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? "" : r.code))).toEqual(["not_approved"]);
    expect(await capsOf(w.org.tenant, id)).toHaveLength(2);
    expect(await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.completed)).toHaveLength(1);
  });

  it("en succession kan ikke fullføres av den ordinære fullføringen (wrong_kind), og en ordinær recovery ikke av succession-tjenesten", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "wrong_kind" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect(await count("device_enrollment_tickets", w.org.tenant)).toBe(0);
  });
});

describe("D: capabilities (lesing, utløp, tilbakekall)", () => {
  const completed = async (days = 14) => {
    const w = await world();
    const id = await approvedSuccession(w);
    const out = await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read", "backup_verify"], days });
    if (!out.ok) throw new Error(`forventet ok: ${JSON.stringify(out)}`);
    return { w, id };
  };

  it("aktiv = ikke tilbakekalt og strengt FØR utløpet (ekskluderende), likt den rene funksjonen; en ugyldig person eller tenant gir tom liste", async () => {
    const { w } = await completed();
    const person = (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person;
    const now = await w.succession.activeCapabilities(w.org.tenant, person);
    expect(now.map((c) => c.capability)).toEqual(["audit_read", "backup_verify"]);
    const expires = now[0]?.expires_at_ms ?? 0;
    expect(expires).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    for (const [offset, active] of [[-1, true], [1, false], [-86_400_000, true], [86_400_000, false]] as Array<[number, boolean]>) {
      const asOf = expires + offset;
      const db_ = (await w.succession.activeCapabilities(w.org.tenant, person, asOf)).length === 2;
      expect(db_, `offset ${offset}`).toBe(active);
      expect(successionCapabilityActive({ revoked_at_ms: null, expires_at_ms: expires }, asOf), `ren ${offset}`).toBe(active);
    }
    expect(await w.succession.activeCapabilities(w.org.tenant, "p-ukjent")).toEqual([]);
    expect(await w.succession.activeCapabilities("T ugyldig", person)).toEqual([]);
    expect(await w.succession.activeCapabilities(w.org.tenant, "")).toEqual([]);
    expect(await w.succession.activeCapabilities(w.org.tenant, person, Number.NaN)).toHaveLength(2);
  });

  it("tilbakekall: alle (eller én person) settes revoked av databasens klokke, idempotent, revidert med antall; en utløpt tildeling røres ikke; ukjent recovery og ugyldig input", async () => {
    const { w, id } = await completed();
    const [a, b] = w.custodians as [SuccessionWorld["custodians"][number], SuccessionWorld["custodians"][number]];
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: id, person_id: a.cast.person })).toEqual({ ok: true, revoked: 2 });
    expect(await w.succession.activeCapabilities(w.org.tenant, a.cast.person)).toEqual([]);
    expect((await w.succession.activeCapabilities(w.org.tenant, b.cast.person)).length).toBe(2);
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: id, person_id: a.cast.person })).toEqual({ ok: true, revoked: 0 });
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true, revoked: 2 });
    expect(await w.succession.activeCapabilities(w.org.tenant, b.cast.person)).toEqual([]);
    const rows = await capsOf(w.org.tenant, id);
    expect(rows.every((r) => r.revoked_at instanceof Date)).toBe(true);
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.capabilities_revoked)).map((x) => x.payload)).toEqual([
      { kind: "succession", recovery_id: id, revoked: 2 }, { kind: "succession", recovery_id: id, revoked: 0 }, { kind: "succession", recovery_id: id, revoked: 2 }
    ]);
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: "rec-00000000-0000-0000-0000-000000000000" })).toEqual({ ok: false, code: "not_found" });
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: "rec-x" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: id, person_id: "" })).toEqual({ ok: false, code: "input_invalid" });
    // en ordinær recovery har ingen capabilities å tilbakekalle
    const ordinary = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!ordinary.ok) throw new Error("forventet ok");
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: ordinary.recovery_id })).toEqual({ ok: false, code: "not_found" });
  });

  it("en utløpt tildeling røres ikke av tilbakekall og er ikke aktiv (utløpet flyttet bakover som admin)", async () => {
    const { w, id } = await completed(1);
    const person = (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person;
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE succession_capabilities DISABLE TRIGGER succession_capabilities_guard");
      await client.query("UPDATE succession_capabilities SET granted_at = granted_at - interval '3 days', capability_expires_at = capability_expires_at - interval '3 days' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id]);
      await client.query("ALTER TABLE succession_capabilities ENABLE TRIGGER succession_capabilities_guard");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await w.succession.activeCapabilities(w.org.tenant, person)).toEqual([]);
    expect(await w.succession.revokeCapabilities({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true, revoked: 0 });
    expect((await capsOf(w.org.tenant, id)).every((r) => r.revoked_at === null)).toBe(true);
  });
});

describe("E: databasevaktene (gjelder også admin)", () => {
  it("en tildeling kan kun opprettes mot en GODKJENT succession til en custodian som GODKJENTE og fortsatt er aktiv; tildelingstidspunktet er databasens", async () => {
    const w = await world({ custodians: 2 });
    const extra = await addCustodianPerson(db, h, w, w.succession);
    const awaiting = await successionToAwaitingApproval(db, w);
    const insert = (id: string, person: string) =>
      admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'audit_read', now() + interval '1 day')", [w.org.tenant, id, person]);
    // ikke godkjent ennå
    await expect(insert(awaiting, (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("succession_capability_state_invalid") });
    for (const custodian of w.custodians) expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: awaiting, approval: custodianApproval(w, custodian, awaiting) })).ok).toBe(true);
    // en custodian som IKKE godkjente, subjektet og en fremmed
    for (const person of [extra.cast.person, w.owner.person, w.cast.person, "p-fremmed"]) {
      await expect(insert(awaiting, person), person).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("succession_capability_beneficiary_invalid") });
    }
    // en godkjenner som er fjernet
    await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: (w.custodians[1] as SuccessionWorld["custodians"][number]).cast.person });
    await expect(insert(awaiting, (w.custodians[1] as SuccessionWorld["custodians"][number]).cast.person)).rejects.toMatchObject({ message: expect.stringContaining("succession_capability_beneficiary_invalid") });
    // en ordinær recovery
    const ordinary = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!ordinary.ok) throw new Error("forventet ok");
    await expect(insert(ordinary.recovery_id, (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person)).rejects.toMatchObject({ message: expect.stringContaining("succession_capability_state_invalid") });
    // en ukjent recovery
    await expect(insert("rec-00000000-0000-0000-0000-000000000000", "p-x")).rejects.toBeDefined();
    // en godkjenner kan få en rad, og tildelingstidspunktet er databasens selv om kalleren oppgir et annet
    await admin.query(
      "INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at, granted_at) VALUES ($1, $2, $3, 'audit_read', now() + interval '1 day', now() - interval '10 days')",
      [w.org.tenant, awaiting, (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person]
    );
    const row = (await capsOf(w.org.tenant, awaiting))[0];
    expect(Date.now() - (row?.granted_at.getTime() ?? 0)).toBeLessThan(60_000);
    // en rad som allerede er tilbakekalt kan ikke settes inn
    await expect(admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at, revoked_at) VALUES ($1, $2, $3, 'backup_verify', now() + interval '1 day', now())", [w.org.tenant, awaiting, (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person])).rejects.toMatchObject({ message: expect.stringContaining("succession_capability_insert_revoked") });
  });

  it("en tildeling er uforanderlig bortsett fra tilbakekall (én gang, satt av databasen); ingen sletting og ingen tømming; utløpet er alltid satt og høyst 30 døgn", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    expect((await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"], days: 14 })).ok).toBe(true);
    const where = "WHERE tenant_id = $1 AND recovery_id = $2";
    const params = [w.org.tenant, id];
    for (const set of ["capability_expires_at = capability_expires_at + interval '1 day'", "capability_expires_at = capability_expires_at - interval '1 hour'", "granted_at = granted_at - interval '1 day'", "capability = 'backup_restore'", "person_id = 'p-annen'", "recovery_id = 'rec-00000000-0000-0000-0000-000000000000'"]) {
      await expect(admin.query(`UPDATE succession_capabilities SET ${set} ${where}`, params), set).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|23503)$/) });
    }
    await expect(admin.query(`UPDATE succession_capabilities SET revoked_at = NULL ${where}`, params)).rejects.toMatchObject({ message: expect.stringContaining("succession_capability_update_invalid") });
    expect((await admin.query(`UPDATE succession_capabilities SET revoked_at = now() - interval '5 days' ${where}`, params)).rowCount).toBe(2);
    const revoked = await capsOf(w.org.tenant, id);
    expect(revoked.every((r) => r.revoked_at !== null && Date.now() - r.revoked_at.getTime() < 60_000)).toBe(true);
    await expect(admin.query(`UPDATE succession_capabilities SET revoked_at = now() ${where}`, params)).rejects.toMatchObject({ message: expect.stringContaining("succession_capability_update_invalid") });
    await expect(admin.query(`DELETE FROM succession_capabilities ${where}`, params)).rejects.toMatchObject({ message: expect.stringContaining("recovery_evidence_append_only") });
    await expect(admin.query("TRUNCATE succession_capabilities")).rejects.toMatchObject({ message: expect.stringContaining("recovery_evidence_append_only") });
    // utløpet: aldri over 30 døgn, aldri før tildelingen (CHECK)
    const w2 = await world();
    const id2 = await approvedSuccession(w2);
    const person = (w2.custodians[0] as SuccessionWorld["custodians"][number]).cast.person;
    await expect(admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'audit_read', now() + interval '31 days')", [w2.org.tenant, id2, person])).rejects.toMatchObject({ code: "23514" });
    // grensen er NØYAKTIG 30 døgn (tildelingstidspunktet er databasens og senere enn `now()`): 30 døgn og ett sekund er avvist, 30 døgn er lov
    await expect(admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'device_enrollment', now() + interval '30 days 1 second')", [w2.org.tenant, id2, person])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("succession_capabilities_expiry_ck") });
    await admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'device_enrollment', now() + interval '30 days')", [w2.org.tenant, id2, person]);
    expect((await capsOf(w2.org.tenant, id2)).map((r) => r.capability)).toEqual(["device_enrollment"]);
    await expect(admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'audit_read', now() - interval '1 minute')", [w2.org.tenant, id2, person])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'owner', now() + interval '1 day')", [w2.org.tenant, id2, person])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability) VALUES ($1, $2, $3, 'audit_read')", [w2.org.tenant, id2, person])).rejects.toMatchObject({ code: "23502" });
  });

  it("handlingen følger kind: en succession fullføres kun med grant_succession_capabilities og minst én tildeling; en vanlig recovery kan aldri fullføres med den", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    const complete = (recoveryId: string, action: string) => admin.query("UPDATE recovery_requests SET state = 'completed', completion_action = $3, completion_result = 'ok' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, recoveryId, action]);
    await expect(complete(id, "grant_succession_capabilities")).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_succession_without_capabilities") });
    for (const action of ["issue_enrollment_ticket", "reset_passkey", "issue_ticket_and_reset_passkey"]) {
      await expect(complete(id, action), action).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_completion_action_kind_mismatch") });
    }
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");

    const ordinary = await world();
    const ordinaryId = await ordinaryApproved(ordinary);
    await expect(admin.query("UPDATE recovery_requests SET state = 'completed', completion_action = 'grant_succession_capabilities', completion_result = 'ok' WHERE tenant_id = $1 AND recovery_id = $2", [ordinary.org.tenant, ordinaryId])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_completion_action_kind_mismatch") });
  });

  it("godkjenningsvakten: en godkjenning krever en AKTIV custodian og en aktivert tenant, og subjektet kan aldri godkjenne sin egen succession", async () => {
    const w = await world();
    const stranger = await addCustodianPerson(db, h, w, null, { register: false });
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: w.owner.person })).toEqual({ ok: true, changed: true });
    const id = await successionToAwaitingApproval(db, w);
    const insert = (kind: string, ref: string) => admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, $3, $4, $5, $6, 'approve')", [w.org.tenant, id, `apr-${"0".repeat(8)}-0000-0000-0000-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`, kind, ref, "a".repeat(64)]);
    await expect(insert("custodian", `person:${stranger.cast.person}`)).rejects.toMatchObject({ message: expect.stringContaining("recovery_succession_custodian_required") });
    await expect(insert("custodian", `person:${w.owner.person}`)).rejects.toMatchObject({ message: expect.stringContaining("recovery_self_approval") });
    await expect(insert("org_owner", `person:${(w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person}`)).rejects.toMatchObject({ message: expect.stringContaining("recovery_succession_custodian_required") });
    await admin.query("UPDATE succession_tenants SET enabled = false, enabled_at = NULL WHERE tenant_id = $1", [w.org.tenant]);
    await expect(insert("custodian", `person:${(w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person}`)).rejects.toMatchObject({ message: expect.stringContaining("recovery_succession_not_enabled") });
    // en custodian-godkjenning mot en VANLIG recovery avvises
    const ordinary = await world();
    const ordinaryId = await ordinaryAwaiting(ordinary);
    await expect(admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, 'apr-00000000-0000-0000-0000-0000000000aa', 'custodian', $3, $4, 'approve')", [ordinary.org.tenant, ordinaryId, `person:${(ordinary.custodians[0] as SuccessionWorld["custodians"][number]).cast.person}`, "b".repeat(64)])).rejects.toMatchObject({ message: expect.stringContaining("recovery_custodian_only_for_succession") });
  });

  it("(fiks-runde 1, A25/A24) en FJERNET custodian kan ikke godkjenne (databasen leser statusen selv, uavhengig av tjenestens rollesjekk); en aktiv gjør det; uten aktivert tenant nektes også en aktiv", async () => {
    const w = await world();
    const id = await successionToAwaitingApproval(db, w);
    const [first, second] = w.custodians as [SuccessionWorld["custodians"][number], SuccessionWorld["custodians"][number]];
    let n = 0;
    const insert = (ref: string) =>
      admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, $3, 'custodian', $4, $5, 'approve')", [
        w.org.tenant, id, `apr-00000000-0000-0000-0000-${String((n += 1)).padStart(12, "0")}`, ref, n.toString(16).padStart(64, "0")
      ]);
    expect(await w.succession.removeCustodian({ tenant_id: w.org.tenant, person_id: second.cast.person })).toEqual({ ok: true, changed: true });
    expect((await admin.query("SELECT status FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, second.cast.person])).rows[0].status).toBe("removed");
    await expect(insert(`person:${second.cast.person}`)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_succession_custodian_required") });
    expect(await count("recovery_approvals", w.org.tenant)).toBe(0);
    // kontroll: en aktiv custodian slipper gjennom samme vakt
    await insert(`person:${first.cast.person}`);
    expect(await count("recovery_approvals", w.org.tenant)).toBe(1);
    // aktiveres den fjernede igjen, godtas den (statusen er det som teller, ikke at raden finnes)
    expect(await w.succession.addCustodian({ tenant_id: w.org.tenant, person_id: second.cast.person })).toEqual({ ok: true, changed: true });
    await insert(`person:${second.cast.person}`);
    expect(await count("recovery_approvals", w.org.tenant)).toBe(2);
    // tenanten deaktivert direkte (admin): en aktiv custodian nektes med den egne koden, og ingenting settes inn
    const w2 = await world();
    const id2 = await successionToAwaitingApproval(db, w2);
    await admin.query("UPDATE succession_tenants SET enabled = false, enabled_at = NULL WHERE tenant_id = $1", [w2.org.tenant]);
    await expect(
      admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, 'apr-00000000-0000-0000-0000-0000000000f1', 'custodian', $3, $4, 'approve')", [
        w2.org.tenant, id2, `person:${(w2.custodians[0] as SuccessionWorld["custodians"][number]).cast.person}`, "a".repeat(64)
      ])
    ).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_succession_not_enabled") });
    expect(await count("recovery_approvals", w2.org.tenant)).toBe(0);
  });

  it("(fiks-runde 1, AC11) tjenesten avviser en custodian-godkjenning når succession ikke er aktivert i tenanten (rolleavgjørelsen leser aktiveringen selv), FØR databasevakten får se den", async () => {
    const w = await world();
    const id = await successionToAwaitingApproval(db, w);
    await admin.query("UPDATE succession_tenants SET enabled = false, enabled_at = NULL WHERE tenant_id = $1", [w.org.tenant]);
    const custodian = w.custodians[0] as SuccessionWorld["custodians"][number];
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, custodian, id) })).toMatchObject({ ok: false, code: "approver_role_invalid" });
    expect(await count("recovery_approvals", w.org.tenant)).toBe(0);
    // aktiveres tenanten igjen, godtas den samme godkjenningen (rollen er et faktum om tenanten NÅ)
    await admin.query("UPDATE succession_tenants SET enabled = true, enabled_at = now() WHERE tenant_id = $1", [w.org.tenant]);
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, custodian, id) })).ok).toBe(true);
  });

  it("approved kreves to custodian-godkjenninger og ingen avslag: ÉN godkjenning eller en blanding med en annen type er ikke nok (databasen)", async () => {
    const w = await world();
    const id = await successionToAwaitingApproval(db, w);
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, w.custodians[0] as SuccessionWorld["custodians"][number], id) })).ok).toBe(true);
    await expect(admin.query("UPDATE recovery_requests SET state = 'approved' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rejects.toMatchObject({ message: expect.stringContaining("recovery_approvals_insufficient") });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("awaiting_approval");
    // en BLANDING: en operatør-godkjenning gir to `approve`, men en succession godtar kun custodians (innsettingsvakten er midlertidig AV, ellers kunne raden aldri settes inn)
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE recovery_approvals DISABLE TRIGGER recovery_approvals_insert_guard");
      await client.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ($1, $2, $3, 'operator', 'system:operator_cli', 'approve')", [w.org.tenant, id, `apr-${crypto.randomUUID()}`]);
      await client.query("ALTER TABLE recovery_approvals ENABLE TRIGGER recovery_approvals_insert_guard");
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    await expect(admin.query("UPDATE recovery_requests SET state = 'approved' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rejects.toMatchObject({ message: expect.stringContaining("recovery_approvals_insufficient") });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("awaiting_approval");
  });
});

describe("F: nødstopp (disableTenant)", () => {
  it("deaktivering avbryter en åpen succession (cancelled_by_owner, revisjon, signal og varsel), er idempotent, gir ingen start etterpå, og rører ikke gitte capabilities", async () => {
    const w = await world();
    const out = await w.succession.start(startArgs(w));
    if (!out.ok) throw new Error("forventet ok");
    const sentBefore = w.transport.sent.length;
    expect(await w.succession.disableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_owner" });
    expect((await admin.query("SELECT enabled, enabled_at FROM succession_tenants WHERE tenant_id = $1", [w.org.tenant])).rows[0]).toEqual({ enabled: false, enabled_at: null });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).at(-1)).toMatchObject({ decision: "ALLOW", reason: "cancelled_by_owner", person_id: w.owner.person, payload: { kind: "succession", state: "cancelled", via: "operator_cli" } });
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.tenant_disabled)).at(-1)).toMatchObject({ decision: "ALLOW", person_id: "system", payload: { kind: "succession", cancelled: 1 } });
    expect(w.sink.kinds()).toContain("recovery_cancelled");
    expect(w.transport.sent.length).toBeGreaterThan(sentBefore);
    expect(await w.succession.disableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: false });
    w.clock.ms = Date.now() + 700_000;
    expect(await w.succession.start(startArgs(w))).toEqual({ ok: false, code: "tenant_not_enabled" });
    expect(await w.succession.disableTenant({ tenant_id: "T ugyldig" })).toEqual({ ok: false, code: "input_invalid" });
  });

  it("(fiks-runde 1, F05) deaktivering avbryter KUN en succession: en vanlig åpen recovery i samme tenant står uberørt (både i gjenstående tilstand, revisjon og signal)", async () => {
    const w = await world();
    const out = await w.succession.start(startArgs(w));
    if (!out.ok) throw new Error("forventet ok");
    const ordinaryId = await ordinaryAwaiting(w);
    expect((await rowOf(w.org.tenant, ordinaryId))["state"]).toBe("awaiting_approval");
    const cancelledBefore = (await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).length;
    expect(await w.succession.disableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_owner" });
    expect(await rowOf(w.org.tenant, ordinaryId)).toMatchObject({ state: "awaiting_approval", last_reason_code: expect.not.stringMatching(/cancelled_by_owner/) });
    // nøyaktig ÉN avbrudds-revisjon (succession) og tenant_disabled teller kun den
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).length - cancelledBefore).toBe(1);
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.tenant_disabled)).at(-1)).toMatchObject({ payload: { kind: "succession", cancelled: 1 } });
    // en vanlig recovery kan fortsatt avgjøres av operatøren etter nødstoppen for succession
    expect((await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: ordinaryId, decision: "approve" })).ok).toBe(true);
    expect((await rowOf(w.org.tenant, ordinaryId))["state"]).toBe("approved");
  });

  it("allerede gitte capabilities er uberørt av deaktivering (tilbakekall er en egen handling)", async () => {
    const w = await world();
    const id = await approvedSuccession(w);
    expect((await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).ok).toBe(true);
    expect(await w.succession.disableTenant({ tenant_id: w.org.tenant })).toEqual({ ok: true, changed: true });
    expect((await w.succession.activeCapabilities(w.org.tenant, (w.custodians[0] as SuccessionWorld["custodians"][number]).cast.person)).map((c) => c.capability)).toEqual(["audit_read"]);
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("completed");
  });
});

describe("G: simulate (tørrkjøring uten sideeffekter)", () => {
  const NOW = Date.parse("2026-12-03T06:00:00.000Z");
  const snapshot = async (w: SuccessionWorld) => ({
    requests: await count("recovery_requests", w.org.tenant), notifications: await count("recovery_notifications", w.org.tenant), approvals: await count("recovery_approvals", w.org.tenant), capabilities: await count("succession_capabilities", w.org.tenant),
    sent: w.transport.sent.length, ownerDevice: await h.state(w.ownerDevice)
  });
  const failedOf = (out: Awaited<ReturnType<SuccessionWorld["succession"]["simulate"]>>): string[] => {
    if (!out.ok) throw new Error("forventet ok");
    return out.simulation.checks.filter((c) => !c.ok).map((c) => c.code);
  };

  it("en klar tenant: ready, tidslinje og utløp fra den injiserte klokken, tellerne stemmer, og INGENTING er opprettet eller sendt; kun en revisjonsrad og et signal", async () => {
    const w = await world();
    const before = await snapshot(w);
    const out = await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: NOW, capabilities: ["audit_read"], capability_days: 14 });
    if (!out.ok) throw new Error("forventet ok");
    expect(out.simulation.ready).toBe(true);
    expect(failedOf(out)).toEqual([]);
    expect(out.simulation.facts).toEqual({ tenant_enabled: true, subject_is_owner: true, custodians_active: 2, custodian_keys_distinct: 2, owners_total: 1, owners_notifiable: 1, platform_channel_ready: true });
    expect(out.simulation.timeline.map((t) => t.state)).toEqual(["requested", "notifying", "cooling_off", "awaiting_approval", "approved", "completed"]);
    expect(out.simulation.earliest_completion_ms).toBe(NOW + 259_200_000 + 3_600_000);
    expect(out.simulation.capabilities_expire_at_ms).toBe(NOW + 259_200_000 + 3_600_000 + 14 * 86_400_000);
    expect(out.simulation.expires_at_ms).toBe(NOW + (259_200 + 14 * 86_400) * 1000);
    expect(await snapshot(w)).toEqual(before);
    expect(await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.simulated)).toEqual([expect.objectContaining({ decision: "ALLOW", reason: "ready", person_id: "system", payload: { kind: "succession", ready: true, failed: [] } })]);
    expect(w.sink.signals.filter((s) => s.kind === "succession_simulated")).toEqual([expect.objectContaining({ code: "ready", count: 0 })]);
    expect(w.transport.sent.length).toBe(before.sent);
  });

  it("den injiserte klokken i tjenesten brukes når now_ms utelates, og øvelsens standardbevis er datert fra klokken", async () => {
    const w = await world();
    const clocked = new SuccessionService({ adminPool: admin, runtime: w.service, recoveryEnabled: true, clock: () => NOW });
    const out = await clocked.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person });
    if (!out.ok) throw new Error("forventet ok");
    expect(out.simulation.ready).toBe(true);
    expect(out.simulation.timeline[0]).toEqual({ state: "requested", at_ms: NOW });
    // en egen trigger/bevis fra kalleren brukes og valideres
    const bad = await clocked.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, trigger: "on_vacation" });
    expect(failedOf(bad)).toEqual(["trigger_valid"]);
    const badProof = await clocked.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, proof_ref: "x".repeat(30) });
    expect(failedOf(badProof)).toEqual(["proof_valid"]);
    expect(await clocked.simulate({ tenant_id: "T ugyldig", subject_person_id: w.owner.person })).toEqual({ ok: false, code: "input_invalid" });
    expect(await clocked.simulate({ tenant_id: w.org.tenant, subject_person_id: "" })).toEqual({ ok: false, code: "input_invalid" });
  });

  it("hver mangel gir ready=false med NØYAKTIG riktig kontroll, ingen tidslinje og ingen sideeffekter", async () => {
    type Case = { name: string; failed: string[]; build: () => Promise<{ w: SuccessionWorld; subject?: string }> };
    const cases: Case[] = [
      { name: "tenant ikke aktivert", failed: ["tenant_enabled"], build: async () => ({ w: await world({ enabled: false }) }) },
      { name: "flagget av", failed: ["recovery_flag_on"], build: async () => ({ w: await world({ recoveryEnabled: false }) }) },
      { name: "én custodian", failed: ["custodians_min_two", "custodian_keys_distinct"], build: async () => ({ w: await world({ custodians: 1 }) }) },
      { name: "ingen custodians", failed: ["custodians_min_two", "custodian_keys_distinct"], build: async () => ({ w: await world({ custodians: 0 }) }) },
      { name: "subjektet er ikke eier", failed: ["subject_is_owner"], build: async () => { const w = await world(); return { w, subject: w.cast.person }; } },
      { name: "en eier uten kontakt", failed: ["all_owners_notifiable"], build: async () => { const w = await world(); await addCoOwner(db, h, w, { contact: false }); return { w }; } },
      { name: "subjektet uten kontakt", failed: ["all_owners_notifiable"], build: async () => ({ w: await world({ ownerContact: false }) }) }
    ];
    for (const { name, failed, build } of cases) {
      const { w, subject } = await build();
      const before = await snapshot(w);
      const out = await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: subject ?? w.owner.person, now_ms: NOW });
      expect(failedOf(out), name).toEqual(failed);
      if (!out.ok) throw new Error("forventet ok");
      expect(out.simulation.ready, name).toBe(false);
      expect(out.simulation.timeline, name).toEqual([]);
      expect(out.simulation.earliest_completion_ms, name).toBeNull();
      expect(await snapshot(w), name).toEqual(before);
    }
  });

  it("plattformkanalen mangler: platform_channel_ready svikter (uten kanal finnes ingen uavhengig varsling)", async () => {
    const w = await world();
    const channel = new EnvAlertChannelConfigSource({});
    const service = new RecoveryService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: {} }), contacts: new PgRecoveryContactSource({ pool: app, channel, secrets: w.secrets }), trustSignals: new DeviceTrustService(app, { mode: "enforce" }) });
    const succession = new SuccessionService({ adminPool: admin, runtime: service, recoveryEnabled: true });
    const out = await succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: NOW });
    expect(failedOf(out)).toEqual(["platform_channel_ready"]);
    expect(await succession.start(startArgs(w))).toEqual({ ok: true, recovery_id: expect.stringMatching(/^rec-/), state: "blocked_notification" });
  });

  it("distinkte nøkler: custodians som deler én nøkkel, har revokert/begrenset enhet eller en enhetstype som ikke kan signere, teller ikke", async () => {
    // delt nøkkel
    const shared = await world({ custodians: 1 });
    await addCustodianPerson(db, h, shared, shared.succession, { pem: (shared.custodians[0] as SuccessionWorld["custodians"][number]).cast.pem });
    expect(failedOf(await shared.succession.simulate({ tenant_id: shared.org.tenant, subject_person_id: shared.owner.person, now_ms: NOW }))).toEqual(["custodian_keys_distinct"]);
    // revokert enhet
    const revoked = await world();
    await h.revokeLegacy((revoked.custodians[0] as SuccessionWorld["custodians"][number]).device);
    expect(failedOf(await revoked.succession.simulate({ tenant_id: revoked.org.tenant, subject_person_id: revoked.owner.person, now_ms: NOW }))).toEqual(["custodian_keys_distinct"]);
    // begrenset enhet
    const limited = await world();
    await h.forceState((limited.custodians[1] as SuccessionWorld["custodians"][number]).device, "limited", "owner", "owner_downgraded", "person:p-eier");
    expect(failedOf(await limited.succession.simulate({ tenant_id: limited.org.tenant, subject_person_id: limited.owner.person, now_ms: NOW }))).toEqual(["custodian_keys_distinct"]);
    // en enhetstype som ikke kan signere (api_client)
    const wrongKind = await world({ custodians: 1 });
    await addCustodianPerson(db, h, wrongKind, wrongKind.succession, { deviceKind: "api_client" });
    expect(failedOf(await wrongKind.succession.simulate({ tenant_id: wrongKind.org.tenant, subject_person_id: wrongKind.owner.person, now_ms: NOW }))).toEqual(["custodian_keys_distinct"]);
    // en custodian med to enheter teller som én person: to custodians trengs fortsatt
    const twoDevices = await world({ custodians: 1 });
    await h.addDevice((twoDevices.custodians[0] as SuccessionWorld["custodians"][number]).cast, twoDevices.org, { deviceKind: "mac" });
    const out = await twoDevices.succession.simulate({ tenant_id: twoDevices.org.tenant, subject_person_id: twoDevices.owner.person, now_ms: NOW });
    expect(failedOf(out)).toEqual(["custodians_min_two", "custodian_keys_distinct"]);
  });

  it("en øvelse med utilgjengelig godkjenningstid og ugyldige capabilities: completion_feasible og capabilities_valid svikter", async () => {
    const w = await world();
    const infeasible = await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: NOW, approvals_after_cooling_s: 14 * 86_400 });
    expect(failedOf(infeasible)).toEqual(["completion_feasible"]);
    if (!infeasible.ok) throw new Error("forventet ok");
    expect(infeasible.simulation.timeline.at(-1)?.state).toBe("expired");
    expect(failedOf(await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: NOW, capabilities: ["owner"] }))).toEqual(["capabilities_valid"]);
    expect(failedOf(await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: NOW, capabilities: ["audit_read"], capability_days: 31 }))).toEqual(["capabilities_valid"]);
    expect(failedOf(await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: Number.NaN }))).toEqual([]);
    const nan = await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: Number.NaN });
    if (!nan.ok) throw new Error("forventet ok");
    expect(nan.simulation.ready).toBe(false);
    expect(nan.simulation.timeline).toEqual([]);
  });

  it("revisjonen av en mislykket øvelse lister kun kontrollkodene som sviktet (DENY), og signalet er not_ready med antallet", async () => {
    const w = await world({ custodians: 1 });
    await w.succession.simulate({ tenant_id: w.org.tenant, subject_person_id: w.owner.person, now_ms: NOW });
    expect((await auditOf(db, w.org.tenant, SUCCESSION_AUDIT_TYPES.simulated)).at(-1)).toMatchObject({ decision: "DENY", reason: "not_ready", payload: { kind: "succession", ready: false, failed: ["custodians_min_two", "custodian_keys_distinct"] } });
    expect(w.sink.signals.filter((s) => s.kind === "succession_simulated").at(-1)).toMatchObject({ code: "not_ready", count: 2 });
  });
});

describe("H: tenant-isolasjon", () => {
  it("en custodian i tenant A kan ikke godkjenne i tenant B, har ingen capabilities i B, og tellerne i B teller kun B", async () => {
    const a = await world({ custodians: 3 });
    const b = await world();
    const idB = await successionToAwaitingApproval(db, b);
    const foreign = a.custodians[0] as SuccessionWorld["custodians"][number];
    const attempt = custodianApproval(b, foreign, idB);
    const out = await b.admin.recordApproval({ tenant_id: b.org.tenant, recovery_id: idB, approval: attempt });
    expect(out.ok).toBe(false);
    expect(await count("recovery_approvals", b.org.tenant)).toBe(0);
    // en custodian fra A kan ikke registreres i B uten medlemskap der
    expect(await b.succession.addCustodian({ tenant_id: b.org.tenant, person_id: foreign.cast.person })).toEqual({ ok: false, code: "member_required" });
    // tellerne
    const simulated = await b.succession.simulate({ tenant_id: b.org.tenant, subject_person_id: b.owner.person, now_ms: Date.now() });
    if (!simulated.ok) throw new Error("forventet ok");
    expect(simulated.simulation.facts.custodians_active).toBe(2);
    // capabilities er tenant-bundet
    const idA = await approvedSuccession(a);
    expect((await a.succession.complete({ tenant_id: a.org.tenant, recovery_id: idA, capabilities: ["audit_read"] })).ok).toBe(true);
    expect(await a.succession.activeCapabilities(a.org.tenant, foreign.cast.person)).toHaveLength(1);
    expect(await b.succession.activeCapabilities(b.org.tenant, foreign.cast.person)).toEqual([]);
    // fullføring og tilbakekall krysser aldri tenanten
    expect(await b.succession.complete({ tenant_id: b.org.tenant, recovery_id: idA, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "not_found" });
    expect(await b.succession.revokeCapabilities({ tenant_id: b.org.tenant, recovery_id: idA })).toEqual({ ok: false, code: "not_found" });
    expect(await a.succession.activeCapabilities(a.org.tenant, foreign.cast.person)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// hjelpere for vanlige recoveries i succession-verdenen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

async function ordinaryAwaiting(w: SuccessionWorld): Promise<string> {
  const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: `sess-${w.org.session}` });
  if (!out.ok || out.state !== "cooling_off") throw new Error(`forventet cooling_off: ${JSON.stringify(out)}`);
  await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_401);
  await w.service.tick();
  return out.recovery_id;
}

async function ordinaryApproved(w: SuccessionWorld): Promise<string> {
  const id = await ordinaryAwaiting(w);
  expect((await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).ok).toBe(true);
  return id;
}
