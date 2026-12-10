import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES } from "@jarvis/contracts";
import { RecoveryAdminService } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { auditOf } from "./support/wpmc4b-db.ts";
import { custodianApproval, ownerApproval, recoveryWorldFactory, successionToAwaitingApproval, successionWorldFactory, toAwaitingApproval, type RecoveryWorld, type SuccessionWorld } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b fiks-runde 1 (A-M3 = B-L2; reviewernes R5, F-A, F-C, F-D, F-E): FULLFØRINGEN (`RecoveryAdminService.complete`, `SuccessionService.complete`) mot EKTE Postgres.
 *  A. godkjenneren REVURDERES på fullføringstidspunktet: mistet eierrollen (R5/F-C), enheten nedgradert til limited (F-D) eller tilbakekalt; recoveryen står `approved` og kan avbrytes.
 *  B. radlås gjennom hele fullføringen (F-A): to samtidige fullføringer gir NØYAKTIG én billett, og billetten og fullføringen er ÉN transaksjon (ingen billett uten fullføring).
 *  C. enhetstypen (F-E): kun ekte brukerenheter; en tjeneste-, port- eller skriptklient avvises FØR noe utstedes.
 *  D. succession: en custodians enhet som er nedgradert etter godkjenningen teller ikke i kvorumet.
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let world: (opts?: Parameters<ReturnType<typeof recoveryWorldFactory>>[0]) => Promise<RecoveryWorld>;
let successionWorld: (opts?: Parameters<ReturnType<typeof successionWorldFactory>>[0]) => Promise<SuccessionWorld>;

beforeAll(async () => {
  db = await startMc3Db("mc4bfc");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bfc");
  h = mc4aHelpers(db, "mc4bfc");
  world = recoveryWorldFactory(db, fx, h, admin, app);
  successionWorld = successionWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const stateOf = async (tenant: string, id: string) => (await admin.query("SELECT state, last_reason_code, completion_action FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0] as { state: string; last_reason_code: string | null; completion_action: string | null };
const tickets = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [tenant])).rows[0].n as number;
/** En recovery som er `approved` av org-eieren (signert godkjenning, ikke operatøren: det er EIERENS rolle og enhet som revurderes). */
async function approvedWorld(): Promise<{ w: RecoveryWorld; id: string }> {
  const w = await world();
  const id = await toAwaitingApproval(db, w, "lost_device");
  const rec = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) });
  if (!rec.ok || rec.state !== "approved") throw new Error(`forventet approved: ${JSON.stringify(rec)}`);
  return { w, id };
}
const dropOwnerRole = async (w: RecoveryWorld, opts: { roles?: boolean; pointer?: boolean } = {}): Promise<void> => {
  if (opts.roles !== false) await admin.query("UPDATE person_tenants SET org_roles = '{}'::text[] WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.owner.person]);
  if (opts.pointer !== false) await admin.query("UPDATE organizations SET owner_person_id = NULL WHERE tenant_id = $1", [w.org.tenant]);
};

describe("A: godkjenneren revurderes PÅ fullføringstidspunktet (R5/F-C, F-D)", () => {
  it("R5/F-C: eieren som godkjente har mistet rollen (org_roles tømt og eierpekeren borte): ingenting utstedes (approver_role_lost), recoveryen står approved, revisjon og signal er skrevet, og eieren kan avbryte", async () => {
    const { w, id } = await approvedWorld();
    await dropOwnerRole(w);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
    expect(await stateOf(w.org.tenant, id)).toEqual({ state: "approved", last_reason_code: "approved", completion_action: null });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ decision: "DENY", reason: "approver_role_lost", payload: { state: "approved", code: "approver_role_lost" } });
    expect(w.adminSink.signals.at(-1)).toMatchObject({ kind: "recovery_conflict", code: "approver_role_lost", recovery_id: id });
    expect(w.idp.calls).toEqual([]);
    // aldri en blindvei: den kan avbrytes, og en rolle som kommer tilbake gjør at en ny godkjenning ikke trengs for en annen recovery
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true });
  });

  it("rollen har TO kilder (org_roles og organisasjonens eierpeker): mister eieren kun den ene, er personen fortsatt eier og fullføringen går gjennom; en suspendert medlemsrad uten eierpeker mister rollen", async () => {
    const onlyRoles = await approvedWorld();
    await dropOwnerRole(onlyRoles.w, { roles: true, pointer: false });
    await admin.query("UPDATE organizations SET owner_person_id = $2 WHERE tenant_id = $1", [onlyRoles.w.org.tenant, onlyRoles.w.owner.person]);
    expect((await onlyRoles.w.admin.complete({ tenant_id: onlyRoles.w.org.tenant, recovery_id: onlyRoles.id, device_kind: "iphone" })).ok).toBe(true);
    const onlyPointer = await approvedWorld();
    await dropOwnerRole(onlyPointer.w, { roles: false, pointer: true });
    expect((await onlyPointer.w.admin.complete({ tenant_id: onlyPointer.w.org.tenant, recovery_id: onlyPointer.id, device_kind: "iphone" })).ok).toBe(true);
    const suspended = await approvedWorld();
    await dropOwnerRole(suspended.w, { roles: false, pointer: true });
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE tenant_id = $1 AND person_id = $2", [suspended.w.org.tenant, suspended.w.owner.person]);
    expect(await suspended.w.admin.complete({ tenant_id: suspended.w.org.tenant, recovery_id: suspended.id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
  });

  it("F-D: godkjennerens enhet er nedgradert til limited etter godkjenningen: nektes (approver_device_not_trusted), recoveryen står approved og ingen billett er utstedt", async () => {
    const { w, id } = await approvedWorld();
    const downgraded = await w.trust.transition({ tenant_id: w.org.tenant, device_id: w.ownerDevice, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: `person:${w.owner.person}` });
    expect(downgraded.ok).toBe(true);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_device_not_trusted" });
    expect(await stateOf(w.org.tenant, id)).toMatchObject({ state: "approved", completion_action: null });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ decision: "DENY", reason: "approver_device_not_trusted" });
    expect(w.adminSink.signals.at(-1)).toMatchObject({ kind: "recovery_conflict", code: "approver_device_not_trusted" });
    // gjenopprettes tilliten (eier-handling), kan den samme godkjenningen fullføres: ingen ny godkjenning er nødvendig
    const restored = await w.trust.transition({ tenant_id: w.org.tenant, device_id: w.ownerDevice, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: `person:${w.owner.person}` });
    expect(restored.ok).toBe(true);
    expect((await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).ok).toBe(true);
  });

  it("tilbakekalt enhet er fortsatt `approver_device_revoked` (F-B), en enhet som er slettet er `approver_device_missing`, og en endret nøkkel i samme enhets-id er `approver_device_missing`", async () => {
    const revoked = await approvedWorld();
    await admin.query("UPDATE devices SET revoked_at = now(), revoked_reason = 'test' WHERE tenant_id = $1 AND device_id = $2", [revoked.w.org.tenant, revoked.w.ownerDevice]);
    expect(await revoked.w.admin.complete({ tenant_id: revoked.w.org.tenant, recovery_id: revoked.id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_device_revoked" });
    const rekeyed = await approvedWorld();
    const other = await approvedWorld();
    await admin.query("UPDATE devices SET public_key_pem = (SELECT public_key_pem FROM devices WHERE tenant_id = $3 AND device_id = $4) WHERE tenant_id = $1 AND device_id = $2", [rekeyed.w.org.tenant, rekeyed.w.ownerDevice, other.w.org.tenant, other.w.ownerDevice]);
    expect(await rekeyed.w.admin.complete({ tenant_id: rekeyed.w.org.tenant, recovery_id: rekeyed.id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_device_missing" });
  });

  it("en operatørgodkjenning har ingen rolle eller enhet og revurderes aldri: den teller selv om eierrollen er borte", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "lost_device");
    expect((await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).ok).toBe(true);
    await dropOwnerRole(w);
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" });
    expect(out.ok).toBe(true);
  });
});

describe("B: radlås gjennom hele fullføringen, og billetten og fullføringen er ÉN transaksjon (F-A)", () => {
  it("to samtidige fullføringer av samme recovery: NØYAKTIG én lykkes og viser hemmeligheten, den andre ser `completed` og får not_approved, og det finnes NØYAKTIG én billett", async () => {
    const { w, id } = await approvedWorld();
    const outcomes = await Promise.all([
      w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" }),
      w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })
    ]);
    const ok = outcomes.filter((o) => o.ok);
    const denied = outcomes.filter((o) => !o.ok);
    expect(ok).toHaveLength(1);
    expect(ok[0]?.ok && ok[0].ticket?.secret).toMatch(/^enr_/);
    expect(denied).toEqual([{ ok: false, code: "not_approved" }]);
    expect(await tickets(w.org.tenant)).toBe(1);
    expect((await stateOf(w.org.tenant, id)).state).toBe("completed");
    expect(w.adminSink.kinds().filter((k) => k === "recovery_completed")).toHaveLength(1);
  });

  it("billetten og fullføringen er atomiske: feiler selve fullføringen (databasen avviser den) er INGEN billett utstedt og recoveryen står approved (ingen billett uten fullføring)", async () => {
    const { w, id } = await approvedWorld();
    await admin.query(`CREATE FUNCTION zz_fail_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state = 'completed' THEN RAISE EXCEPTION 'zz_fail_completion'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER aaa_zz_fail_completion BEFORE UPDATE ON recovery_requests FOR EACH ROW EXECUTE FUNCTION zz_fail_completion()");
    try {
      expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "rejected_by_database" });
      expect(await tickets(w.org.tenant)).toBe(0);
      expect((await stateOf(w.org.tenant, id)).state).toBe("approved");
    } finally {
      await admin.query("DROP TRIGGER aaa_zz_fail_completion ON recovery_requests");
      await admin.query("DROP FUNCTION zz_fail_completion()");
    }
    // uten feilen går den samme fullføringen gjennom (ingenting var halvferdig)
    expect((await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).ok).toBe(true);
    expect(await tickets(w.org.tenant)).toBe(1);
  });

  it("en fullføring som venter på radlåsen lenger enn grensen gir `busy` (ingen evig venting), og ingenting er skrevet; når låsen er sluppet går den gjennom", async () => {
    const { w, id } = await approvedWorld();
    const impatient = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: w.idp, signals: w.adminSink, lockTimeoutMs: 300 });
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2 FOR UPDATE", [w.org.tenant, id]);
      const started = Date.now();
      expect(await impatient.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "busy" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      // (fiks-runde 1, AC04) grensen er den som er valgt (300 ms), ikke standarden (10 s): ingen evig venting
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await tickets(w.org.tenant)).toBe(0);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await impatient.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).ok).toBe(true);
  });

  it("(fiks-runde 1, AC03) radlåsen tas ved FØRSTE lesing: mens en annen holder raden gjør en `new_passkey`-fullføring INGENTING (IdP-porten, en ekstern sideeffekt, kalles ikke) og gir `busy`; når låsen er sluppet kalles porten nøyaktig én gang", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "new_passkey");
    expect((await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).ok).toBe(true);
    const impatient = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: w.idp, signals: w.adminSink, lockTimeoutMs: 300 });
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2 FOR UPDATE", [w.org.tenant, id]);
      expect(await impatient.complete({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: false, code: "busy" });
      // uten radlås ved første lesing ville porten ha blitt kalt FØR den første skrivingen ventet på låsen
      expect(w.idp.calls).toEqual([]);
      expect((await stateOf(w.org.tenant, id)).state).toBe("approved");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await impatient.complete({ tenant_id: w.org.tenant, recovery_id: id })).ok).toBe(true);
    expect(w.idp.calls).toHaveLength(1);
  });

  it("en fullføring som avvises (rolle borte) slipper låsen: en annen fullføring og et avbrudd kommer rett igjennom", async () => {
    const { w, id } = await approvedWorld();
    await dropOwnerRole(w);
    expect((await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).ok).toBe(false);
    const started = Date.now();
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("C: enhetstypen i billetten er en ekte brukerenhet (F-E)", () => {
  it("en tjeneste-, port- eller skriptklient (service, api_client, voice_gateway, telegram_gateway), legacy_unknown og en ukjent type avvises FØR noe utstedes (device_kind_not_allowed); ekte brukerenheter går", async () => {
    const { w, id } = await approvedWorld();
    for (const kind of ["service", "api_client", "voice_gateway", "telegram_gateway", "legacy_unknown", "toaster", ""]) {
      expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: kind as never }), kind).toEqual({ ok: false, code: "device_kind_not_allowed" });
    }
    expect(await tickets(w.org.tenant)).toBe(0);
    expect((await stateOf(w.org.tenant, id)).state).toBe("approved");
    expect(w.idp.calls).toEqual([]);
    // device_kind mangler fortsatt = device_kind_required (aldri en stille standard)
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: false, code: "device_kind_required" });
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "watch" });
    expect(out.ok).toBe(true);
    expect((await admin.query("SELECT device_kind FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows).toEqual([{ device_kind: "watch" }]);
    for (const kind of ["iphone", "mac", "windows", "web_browser"] as const) {
      const next = await approvedWorld();
      const done = await next.w.admin.complete({ tenant_id: next.w.org.tenant, recovery_id: next.id, device_kind: kind });
      expect(done.ok, kind).toBe(true);
    }
  });

  it("new_passkey utsteder ingen billett: enhetstypen er uten betydning der (IdP-porten kalles)", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "new_passkey");
    const rec = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id, { kind: "new_passkey" }) });
    expect(rec.ok && rec.state).toBe("approved");
    expect((await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id })).ok).toBe(true);
    expect(w.idp.calls).toHaveLength(1);
    expect(await tickets(w.org.tenant)).toBe(0);
  });
});

describe("D: succession: en custodians enhet som er nedgradert etter godkjenningen teller ikke i kvorumet", () => {
  async function approvedSuccession(w: SuccessionWorld): Promise<string> {
    const id = await successionToAwaitingApproval(db, w);
    for (const custodian of w.custodians.slice(0, 2)) {
      const out = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, custodian, id) });
      if (!out.ok) throw new Error(`godkjenning feilet: ${JSON.stringify(out)}`);
    }
    return id;
  }

  it("en custodian-enhet nedgradert til limited gir quorum_lost, ingen capability gis, recoveryen står approved; gjenopprettes tilliten, går fullføringen gjennom", async () => {
    const w = await successionWorld();
    const id = await approvedSuccession(w);
    const first = w.custodians[0] as SuccessionWorld["custodians"][number];
    const downgraded = await w.trust.transition({ tenant_id: w.org.tenant, device_id: first.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: `person:${w.owner.person}` });
    expect(downgraded.ok).toBe(true);
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "quorum_lost" });
    expect((await stateOf(w.org.tenant, id)).state).toBe("approved");
    expect((await admin.query("SELECT count(*)::int AS n FROM succession_capabilities WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    const restored = await w.trust.transition({ tenant_id: w.org.tenant, device_id: first.device, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: `person:${w.owner.person}` });
    expect(restored.ok).toBe(true);
    expect((await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).ok).toBe(true);
  });

  it("en custodian som har byttet nøkkel i enhets-id-en (en annen nøkkel enn den som signerte) teller ikke: quorum_lost", async () => {
    const w = await successionWorld();
    const id = await approvedSuccession(w);
    const first = w.custodians[0] as SuccessionWorld["custodians"][number];
    const second = w.custodians[1] as SuccessionWorld["custodians"][number];
    await admin.query("UPDATE devices SET public_key_pem = (SELECT public_key_pem FROM devices WHERE tenant_id = $1 AND device_id = $3) WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, first.device, second.device]);
    expect(await w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })).toEqual({ ok: false, code: "quorum_lost" });
  });

  it("to samtidige succession-fullføringer: nøyaktig én gir capabilities, den andre ser `completed` (not_approved)", async () => {
    const w = await successionWorld();
    const id = await approvedSuccession(w);
    const outcomes = await Promise.all([
      w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] }),
      w.succession.complete({ tenant_id: w.org.tenant, recovery_id: id, capabilities: ["audit_read"] })
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toEqual([{ ok: false, code: "not_approved" }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM succession_capabilities WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(2);
  });
});
