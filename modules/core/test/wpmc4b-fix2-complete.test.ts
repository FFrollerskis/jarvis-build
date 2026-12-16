import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recoveryContactSecretKey, type IdentityRecoveryPort, type IdentityRecoveryRequest, type IdentityRecoveryResult } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, RECOVERY_IDP_TIMEOUT_MS, RecoveryAdminService, RecoveryContactService, RecoveryNotifier } from "@jarvis/core";
import { FakeRecoverySecretReader, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { shiftContactTimes, shiftRecovery } from "./support/wpmc4b-db.ts";
import { recheckStoredApproval, type StoredApproval } from "../src/services/recovery-approver-facts.ts";
import {
  CONTACT_PATH, OWNER_CHAT, SUBJECT_CHAT, channelEnv, custodianApproval, ownerApproval, recoveryWorldFactory, successionToAwaitingApproval, successionWorldFactory, toAwaitingApproval, type RecoveryWorld, type RecoveryWorldOptions, type SuccessionWorld
} from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b FIKS-RUNDE 2 (delta-review B): godkjenneren, levetiden, IdP-fristen og kontaktplassene, mot EKTE Postgres som runtime-/admin-rolle.
 *  A. (B-M2, reviewer B ZB-C6 snudd) godkjennerens rolle krever en BRUKBAR medlemsrad (aktiv, startet, ikke utløpt) for begge rollekildene og custodian-grenen, og org-eier-varslene går kun til brukbare eiere; custodianens rad låses `FOR SHARE` (K04)
 *  B. (B-L1, ZB-C2 snudd) en recovery hvis levetid er passert kan verken godkjennes eller fullføres (tjenesten gir `expired`; databasetriggeren er siste vern)
 *  C. (B-L3, ZB-C1 snudd) IdP-porten har en frist: en hengende port gir `idp_unavailable` og slipper radlåsen
 *  D. (B-L2, ZB-K6 snudd) en ny kontakt kan ikke bruke SAMME plass som forgjengeren (aktiv, eller fjernet siste 24 timer).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let world: (opts?: RecoveryWorldOptions) => Promise<RecoveryWorld>;
let successionWorld: ReturnType<typeof successionWorldFactory>;

beforeAll(async () => {
  db = await startMc3Db("mc4bfx2c");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bfx2c");
  h = mc4aHelpers(db, "mc4bfx2c");
  world = recoveryWorldFactory(db, fx, h, admin, app);
  successionWorld = successionWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const stateOf = async (tenant: string, id: string): Promise<{ state: string; last_reason_code: string | null }> =>
  (await admin.query("SELECT state, last_reason_code FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0] as { state: string; last_reason_code: string | null };
const tickets = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [tenant])).rows[0].n as number;
const errorOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return "OK";
  } catch (err) {
    return String((err as { message?: string }).message ?? err);
  }
};
const memberUpdate = (tenant: string, person: string, set: string): Promise<unknown> => admin.query(`UPDATE person_tenants SET ${set} WHERE tenant_id = $1 AND person_id = $2`, [tenant, person]);
const suspend = (tenant: string, person: string): Promise<unknown> => memberUpdate(tenant, person, "status = 'suspended', status_reason = 'zz'");

/** En recovery i `approved` (eierens signerte godkjenning er registrert) i en ny verden. */
async function approvedWorld(kind: "lost_device" | "new_passkey" | "account_recovery" = "lost_device"): Promise<{ w: RecoveryWorld; id: string }> {
  const w = await world();
  const id = await toAwaitingApproval(db, w, kind);
  const rec = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id, { kind }) });
  if (!rec.ok || rec.state !== "approved") throw new Error(`forventet approved: ${JSON.stringify(rec)}`);
  return { w, id };
}

describe("A: godkjennerens rolle krever en BRUKBAR medlemsrad (B-M2; reviewer B ZB-C6 snudd)", () => {
  it("(ZB-C6 i) eierpeker beholdt, men medlemsraden er SUSPENDERT (typede roller tømt): `complete()` gir `approver_role_lost`, ingen billett, recoveryen står `approved`", async () => {
    const { w, id } = await approvedWorld();
    await memberUpdate(w.org.tenant, w.owner.person, "org_roles = '{}'::text[], role = 'member'");
    await suspend(w.org.tenant, w.owner.person);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect((await stateOf(w.org.tenant, id)).state).toBe("approved");
  });

  it("også med `org_roles` i behold: en SUSPENDERT eier (pekeren og rollen står) teller ikke ved fullføring", async () => {
    const { w, id } = await approvedWorld();
    await suspend(w.org.tenant, w.owner.person);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
    expect(await tickets(w.org.tenant)).toBe(0);
  });

  it("(ZB-C6 ii) `org_roles` = owner og status aktiv, men medlemskapets `valid_to` er passert: `approver_role_lost`; det samme for et medlemskap som ikke er startet (`valid_from` frem i tid)", async () => {
    const expired = await approvedWorld();
    await admin.query("UPDATE organizations SET owner_person_id = NULL WHERE tenant_id = $1", [expired.w.org.tenant]);
    await memberUpdate(expired.w.org.tenant, expired.w.owner.person, "valid_from = now() - interval '10 days', valid_to = now() - interval '1 day'");
    expect(await expired.w.admin.complete({ tenant_id: expired.w.org.tenant, recovery_id: expired.id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
    const notStarted = await approvedWorld();
    await memberUpdate(notStarted.w.org.tenant, notStarted.w.owner.person, "valid_from = now() + interval '1 day', valid_to = now() + interval '30 days'");
    expect(await notStarted.w.admin.complete({ tenant_id: notStarted.w.org.tenant, recovery_id: notStarted.id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
    expect(await tickets(expired.w.org.tenant)).toBe(0);
    expect(await tickets(notStarted.w.org.tenant)).toBe(0);
  });

  it("kontroll: eierpekeren ALENE (typede roller tomme) på en brukbar medlemsrad gjør fortsatt godkjenneren til eier (pekeren er joinet mot raden, ikke avskaffet): fullføringen går", async () => {
    const { w, id } = await approvedWorld();
    await memberUpdate(w.org.tenant, w.owner.person, "org_roles = '{}'::text[], role = 'member'");
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" });
    expect(out).toMatchObject({ ok: true, action: "issue_enrollment_ticket" });
    expect(await tickets(w.org.tenant)).toBe(1);
  });

  it("(ZB-C6 iv/v) `recordApproval` fra en suspendert eier gir `approver_role_invalid` MED eierpeker, UTEN peker og for et medlemskap som ikke er startet; en brukbar eier er fortsatt `approved`", async () => {
    const withPointer = await world();
    const id1 = await toAwaitingApproval(db, withPointer, "lost_device");
    await suspend(withPointer.org.tenant, withPointer.owner.person);
    expect(await withPointer.admin.recordApproval({ tenant_id: withPointer.org.tenant, recovery_id: id1, approval: ownerApproval(withPointer, id1) })).toEqual({ ok: false, code: "approver_role_invalid" });
    const noPointer = await world();
    const id2 = await toAwaitingApproval(db, noPointer, "lost_device");
    await suspend(noPointer.org.tenant, noPointer.owner.person);
    await admin.query("UPDATE organizations SET owner_person_id = NULL WHERE tenant_id = $1", [noPointer.org.tenant]);
    expect(await noPointer.admin.recordApproval({ tenant_id: noPointer.org.tenant, recovery_id: id2, approval: ownerApproval(noPointer, id2) })).toEqual({ ok: false, code: "approver_role_invalid" });
    const notStarted = await world();
    const id3 = await toAwaitingApproval(db, notStarted, "lost_device");
    await memberUpdate(notStarted.org.tenant, notStarted.owner.person, "valid_from = now() + interval '1 day', valid_to = now() + interval '30 days'");
    expect(await notStarted.admin.recordApproval({ tenant_id: notStarted.org.tenant, recovery_id: id3, approval: ownerApproval(notStarted, id3) })).toEqual({ ok: false, code: "approver_role_invalid" });
    const usable = await world();
    const id4 = await toAwaitingApproval(db, usable, "lost_device");
    expect(await usable.admin.recordApproval({ tenant_id: usable.org.tenant, recovery_id: id4, approval: ownerApproval(usable, id4) })).toMatchObject({ ok: true, state: "approved" });
  });

  it("custodian-grenen: en custodian hvis medlemskap er suspendert kan ikke godkjenne en succession (`approver_role_invalid`), og en godkjenning gitt FØR suspenderingen teller ikke ved fullføringen (`quorum_lost`)", async () => {
    const before: SuccessionWorld = await successionWorld();
    const id1 = await successionToAwaitingApproval(db, before);
    const [first, second] = before.custodians;
    if (first === undefined || second === undefined) throw new Error("to custodians forventet");
    await suspend(before.org.tenant, first.cast.person);
    expect(await before.admin.recordApproval({ tenant_id: before.org.tenant, recovery_id: id1, approval: custodianApproval(before, first, id1) })).toEqual({ ok: false, code: "approver_role_invalid" });
    expect(await before.admin.recordApproval({ tenant_id: before.org.tenant, recovery_id: id1, approval: custodianApproval(before, second, id1) })).toMatchObject({ ok: true });

    const after: SuccessionWorld = await successionWorld();
    const id2 = await successionToAwaitingApproval(db, after);
    for (const custodian of after.custodians) expect((await after.admin.recordApproval({ tenant_id: after.org.tenant, recovery_id: id2, approval: custodianApproval(after, custodian, id2) })).ok).toBe(true);
    expect((await stateOf(after.org.tenant, id2)).state).toBe("approved");
    await suspend(after.org.tenant, (after.custodians[0] as { cast: { person: string } }).cast.person);
    expect(await after.succession.complete({ tenant_id: after.org.tenant, recovery_id: id2, capabilities: ["audit_read"] })).toMatchObject({ ok: false, code: "quorum_lost" });
  });

  it("org-eier-varslene (mottakerne som varsles om en recovery) går kun til BRUKBARE eiere: en suspendert, utløpt eller ikke-startet eier får ikke varselet, og eierpekeren alene på en brukbar rad teller", async () => {
    const owners = async (w: RecoveryWorld): Promise<string[]> => (await w.service.plan(w.org.tenant, w.cast.person)).owners.map((o) => o.status);
    const w = await world();
    expect(await owners(w)).toEqual(["found"]);
    // pekeren alene (typede roller tomme) på en brukbar rad: fortsatt eier
    await memberUpdate(w.org.tenant, w.owner.person, "org_roles = '{}'::text[], role = 'member'");
    expect(await owners(w)).toEqual(["found"]);
    await suspend(w.org.tenant, w.owner.person);
    expect(await owners(w)).toEqual([]);
    const expired = await world();
    await memberUpdate(expired.org.tenant, expired.owner.person, "valid_from = now() - interval '10 days', valid_to = now() - interval '1 day'");
    expect(await owners(expired)).toEqual([]);
    const notStarted = await world();
    await memberUpdate(notStarted.org.tenant, notStarted.owner.person, "valid_from = now() + interval '1 day', valid_to = now() + interval '30 days'");
    expect(await owners(notStarted)).toEqual([]);
  });

  it("(K04) `recheckStoredApproval` låser også custodianens rad `FOR SHARE` (succession): en samtidig fjerning/endring av custodianen VENTER til transaksjonen er ferdig", async () => {
    const w: SuccessionWorld = await successionWorld();
    const id = await successionToAwaitingApproval(db, w);
    const custodian = w.custodians[0];
    if (custodian === undefined) throw new Error("en custodian forventet");
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: custodianApproval(w, custodian, id) })).toMatchObject({ ok: true });
    const stored = (await admin.query("SELECT approver_ref, approver_key_fingerprint, approving_device_id FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0] as StoredApproval;
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      expect(await recheckStoredApproval(client, { tenant_id: w.org.tenant, kind: "succession", approval: stored, now_ms: Date.now() })).toMatchObject({ ok: true });
      let finished = false;
      const writer = admin.query("UPDATE succession_custodians SET status = status WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, custodian.cast.person]).then(() => { finished = true; }, () => { finished = true; });
      await sleep(400);
      expect(finished).toBe(false);
      await client.query("COMMIT");
      await writer;
      expect(finished).toBe(true);
    } finally {
      client.release();
    }
  });
});

describe("B: levetiden (B-L1; reviewer B ZB-C2 snudd): en utløpt recovery kan verken godkjennes eller fullføres", () => {
  it("en `approved` recovery hvis levetid er passert (sveipet har ikke feid den): `complete()` gir `expired`, ingen billett, raden står `approved`; databasetriggeren nekter fullføringen selv om tjenesten omgås", async () => {
    const { w, id } = await approvedWorld();
    await shiftRecovery(db, w.org.tenant, id, 90 * 86_400);
    expect((await admin.query("SELECT (expires_at <= clock_timestamp()) AS lapsed FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0].lapsed).toBe(true);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "expired" });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect((await stateOf(w.org.tenant, id)).state).toBe("approved");
    // en NY godkjenning mot en `approved` rad hvis levetid er passert er også `expired` (ikke en vanlig tilstandsfeil), og ingen rad skrives
    const approvalsBefore = (await admin.query("SELECT count(*)::int AS n FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0].n as number;
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) })).toEqual({ ok: false, code: "expired" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0].n).toBe(approvalsBefore);
    // siste vern: databasen (som superuser; triggeren gjelder alltid) nekter `approved -> completed` etter utløpet
    const direct = await errorOf(() => admin.query("UPDATE recovery_requests SET state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ok' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id]));
    expect(direct).toContain("recovery_expired_cannot_advance");
    // ...men en utløpt rad kan fortsatt avsluttes (utløp, avbrudd): triggeren stenger kun veien FREM
    expect(await errorOf(() => admin.query("UPDATE recovery_requests SET state = 'expired', last_reason_code = 'expired' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id]))).toBe("OK");
  });

  it("en `awaiting_approval`-rad hvis levetid er passert: `recordApproval` gir `expired` (ingen godkjenningsrad), databasetriggeren nekter `awaiting_approval -> approved`, og en operatørgodkjenning er `not_open` (en operatørs AVSLAG virker fortsatt)", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "lost_device");
    await shiftRecovery(db, w.org.tenant, id, 90 * 86_400);
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) })).toEqual({ ok: false, code: "expired" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0].n).toBe(0);
    expect(await errorOf(() => admin.query("UPDATE recovery_requests SET state = 'approved' WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id]))).toContain("recovery_expired_cannot_advance");
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).toEqual({ ok: false, code: "not_open" });
    expect((await stateOf(w.org.tenant, id)).state).toBe("awaiting_approval");
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "deny" })).toMatchObject({ ok: true, state: "denied" });
  });

  it("kontroll: en recovery innenfor levetiden godkjennes og fullføres som før (og en `requested`-rad hvis levetid er passert får fortsatt `recovery_not_awaiting`, ikke `expired`)", async () => {
    const { w, id } = await approvedWorld();
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toMatchObject({ ok: true });
    const early = await world();
    const out = await early.service.requestAndAdvance({ tenant_id: early.org.tenant, person_id: early.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-early" });
    if (!out.ok) throw new Error("forventet ok");
    await shiftRecovery(db, early.org.tenant, out.recovery_id, 90 * 86_400);
    expect(await early.admin.recordApproval({ tenant_id: early.org.tenant, recovery_id: out.recovery_id, approval: ownerApproval(early, out.recovery_id) })).toEqual({ ok: false, code: "recovery_not_awaiting" });
  });

  it("grensen går ved `expires_at` på databasens klokke: ti minutter ETTER er recoveryen `expired` (tjenesten og triggeren), ti minutter FØR er den fortsatt åpen og kan fullføres", async () => {
    const remaining = async (w: RecoveryWorld, id: string): Promise<number> =>
      Number((await admin.query("SELECT EXTRACT(EPOCH FROM (expires_at - clock_timestamp()))::double precision AS s FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0].s);
    const after = await approvedWorld();
    await shiftRecovery(db, after.w.org.tenant, after.id, Math.ceil(await remaining(after.w, after.id)) + 600);
    expect(await after.w.admin.complete({ tenant_id: after.w.org.tenant, recovery_id: after.id, device_kind: "iphone" })).toEqual({ ok: false, code: "expired" });
    expect(await errorOf(() => admin.query("UPDATE recovery_requests SET state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ok' WHERE tenant_id = $1 AND recovery_id = $2", [after.w.org.tenant, after.id]))).toContain("recovery_expired_cannot_advance");
    const before = await approvedWorld();
    await shiftRecovery(db, before.w.org.tenant, before.id, Math.floor(await remaining(before.w, before.id)) - 600);
    expect(await remaining(before.w, before.id)).toBeGreaterThan(300);
    expect(await before.w.admin.complete({ tenant_id: before.w.org.tenant, recovery_id: before.id, device_kind: "iphone" })).toMatchObject({ ok: true });
  });
});

describe("C: IdP-porten har en frist (B-L3; reviewer B ZB-C1 snudd)", () => {
  /** En IdP som holdes tilbake til `open()` (en ekstern tjeneste som henger). */
  class HangingIdp implements IdentityRecoveryPort {
    calls = 0;
    private release: () => void = () => undefined;
    private readonly gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
    open(): void {
      this.release();
    }
    async resetPasskey(_request: IdentityRecoveryRequest): Promise<IdentityRecoveryResult> {
      this.calls += 1;
      await this.gate;
      return { ok: true };
    }
  }

  it("standardfristen er 10 s", () => {
    expect(RECOVERY_IDP_TIMEOUT_MS).toBe(10_000);
  });

  it("en hengende IdP gir `idp_unavailable` ved fristen og SLIPPER radlåsen (en samtidig avbryt venter bare til fristen); raden er uendret, ingen billett, og et sent IdP-svar ignoreres", async () => {
    const { w, id } = await approvedWorld("new_passkey");
    const idp = new HangingIdp();
    const slow = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: idp, signals: w.adminSink, idpTimeoutMs: 600 });
    const started = Date.now();
    const completing = slow.complete({ tenant_id: w.org.tenant, recovery_id: id });
    for (let i = 0; i < 100 && idp.calls === 0; i += 1) await sleep(25);
    expect(idp.calls).toBe(1);
    let cancelDone = false;
    const cancelling = w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id }).then((r) => {
      cancelDone = true;
      return r;
    });
    await sleep(200);
    // mens IdP-kallet henger holder fullføringen radlåsen: avbruddet venter
    expect(cancelDone).toBe(false);
    expect(await completing).toEqual({ ok: false, code: "idp_unavailable" });
    expect(Date.now() - started).toBeLessThan(8_000);
    // fristen slapp låsen: avbruddet går gjennom rett etterpå (raden var uendret: `approved`)
    expect(await cancelling).toEqual({ ok: true });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect((await stateOf(w.org.tenant, id)).state).toBe("cancelled");
    idp.open();
    await sleep(50);
    expect(w.adminSink.signals.some((s) => s.code === "idp_unavailable")).toBe(true);
  });

  it("(AD14/AD15/AD19) mens fullføringen venter på IdP-porten holder den `FOR SHARE` på godkjennerens enhet, medlemsrad og organisasjonsrad: en samtidig tilbakekalling, rolleendring og eierendring VENTER til fullføringen er ferdig (de skjedde da ETTER)", async () => {
    const { w, id } = await approvedWorld("new_passkey");
    const idp = new HangingIdp();
    const slow = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: idp, signals: w.adminSink, idpTimeoutMs: 1_200 });
    const completing = slow.complete({ tenant_id: w.org.tenant, recovery_id: id });
    for (let i = 0; i < 100 && idp.calls === 0; i += 1) await sleep(25);
    expect(idp.calls).toBe(1);
    /** En samtidig skriving på en egen forbindelse; `done()` er sann når den er ferdig. */
    const concurrent = async (sql: string, params: unknown[]): Promise<{ done: () => boolean; promise: Promise<unknown> }> => {
      let finished = false;
      const client = await admin.connect();
      const promise = client.query(sql, params).then(() => {
        finished = true;
      }).finally(() => client.release());
      return { done: () => finished, promise };
    };
    const revoke = await concurrent("UPDATE devices SET revoked_at = now(), revoked_reason = 'zz' WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, w.ownerDevice]);
    const roles = await concurrent("UPDATE person_tenants SET org_roles = '{}'::text[] WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.owner.person]);
    const owner = await concurrent("UPDATE organizations SET owner_person_id = NULL WHERE tenant_id = $1", [w.org.tenant]);
    await sleep(400);
    expect({ revoke: revoke.done(), roles: roles.done(), owner: owner.done() }).toEqual({ revoke: false, roles: false, owner: false });
    expect(await completing).toEqual({ ok: false, code: "idp_unavailable" });
    await Promise.all([revoke.promise, roles.promise, owner.promise]);
    expect({ revoke: revoke.done(), roles: roles.done(), owner: owner.done() }).toEqual({ revoke: true, roles: true, owner: true });
    idp.open();
  });

  it("en IdP som svarer innen fristen virker som før (`ok`), og en IdP som kaster er `idp_failed` (raden uendret: kan prøves igjen)", async () => {
    const fast = await approvedWorld("new_passkey");
    const quick = new RecoveryAdminService({ adminPool: admin, runtime: fast.w.service, identity: { resetPasskey: async () => { await sleep(100); return { ok: true }; } }, idpTimeoutMs: 5_000 });
    expect(await quick.complete({ tenant_id: fast.w.org.tenant, recovery_id: fast.id })).toMatchObject({ ok: true, action: "reset_passkey" });
    const broken = await approvedWorld("new_passkey");
    const throwing = new RecoveryAdminService({ adminPool: admin, runtime: broken.w.service, identity: { resetPasskey: () => Promise.reject(new Error("idp-detalj")) }, idpTimeoutMs: 5_000 });
    expect(await throwing.complete({ tenant_id: broken.w.org.tenant, recovery_id: broken.id })).toEqual({ ok: false, code: "idp_failed" });
    expect((await stateOf(broken.w.org.tenant, broken.id)).state).toBe("approved");
  });
});

describe("D: en ny kontakt kan ikke bruke SAMME plass som forgjengeren (B-L2; reviewer B ZB-K6 snudd)", () => {
  const NEW_CHAT = "971000222";

  /** Kontakttjenesten mot SAMME verden (subjektets aktive kontakt ligger under plass 0 og har verdien `SUBJECT_CHAT`; plass 1 har en annen adresse). */
  async function scene(): Promise<{ w: RecoveryWorld; service: RecoveryContactService; key: (slot: number) => string; oldContact: string }> {
    const w = await world();
    const key = (slot: number): string => recoveryContactSecretKey(w.org.tenant, w.cast.person, slot);
    w.secrets.set(CONTACT_PATH, key(1), NEW_CHAT);
    const channel = new EnvAlertChannelConfigSource(channelEnv());
    const service = new RecoveryContactService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: w.transport } }), secrets: w.secrets as FakeRecoverySecretReader, channel, signals: new RecordingRecoverySignalSink() });
    const oldContact = (await admin.query("SELECT contact_id FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active'", [w.org.tenant, w.cast.person])).rows[0].contact_id as string;
    return { w, service, key, oldContact };
  }
  const register = (s: { w: RecoveryWorld; service: RecoveryContactService; key: (slot: number) => string }, slot: number) =>
    s.service.register({ tenant_id: s.w.org.tenant, person_id: s.w.cast.person, kind: "telegram", secret_path: CONTACT_PATH, secret_key: s.key(slot), actor_ref: `person:${s.w.cast.person}` });
  const contactRows = async (tenant: string, person: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2", [tenant, person])).rows[0].n as number;

  it("samme plass som den AKTIVE kontakten: `same_slot` (ingen rad, ingen melding); en annen plass er et bytte der den GAMLE kontakten varsles og den nye adressen ikke får noe", async () => {
    const s = await scene();
    const before = await contactRows(s.w.org.tenant, s.w.cast.person);
    s.w.transport.sent.length = 0;
    expect(await register(s, 0)).toEqual({ ok: false, code: "same_slot" });
    expect(await contactRows(s.w.org.tenant, s.w.cast.person)).toBe(before);
    expect(s.w.transport.sent).toEqual([]);
    const change = await register(s, 1);
    expect(change).toMatchObject({ ok: true, state: "pending_change" });
    expect(s.w.transport.textsTo(SUBJECT_CHAT)).toHaveLength(1);
    expect(s.w.transport.textsTo(NEW_CHAT)).toEqual([]);
    expect(s.w.transport.textsTo(OWNER_CHAT)).toEqual([]);
  });

  it("(ZB-K6) etter `remove` er plassen fortsatt forgjengerens i 24 timer: samme plass gir `same_slot` (verdien under navnet ville overskrevet den gamle adressen), en annen plass er et bytte som varsler den fjernede kontaktens adresse; etter 24 timer er plassen fri igjen", async () => {
    const s = await scene();
    expect(await s.service.remove(s.w.org.tenant, s.oldContact)).toEqual({ ok: true });
    s.w.transport.sent.length = 0;
    expect(await register(s, 0)).toEqual({ ok: false, code: "same_slot" });
    expect(s.w.transport.sent).toEqual([]);
    const change = await register(s, 1);
    expect(change).toMatchObject({ ok: true, state: "pending_change" });
    expect(s.w.transport.textsTo(SUBJECT_CHAT)).toHaveLength(1);
    expect(s.w.transport.textsTo(NEW_CHAT)).toEqual([]);
    // en frisk scene: 25 timer etter fjerningen er det ingen forgjenger lenger, og plassen kan brukes på nytt som en vanlig (første) registrering
    const later = await scene();
    expect(await later.service.remove(later.w.org.tenant, later.oldContact)).toEqual({ ok: true });
    await shiftContactTimes(db, later.w.org.tenant, later.oldContact, { removedSecondsAgo: 25 * 3600 });
    expect(await register(later, 0)).toMatchObject({ ok: true, state: "pending_test" });
  });

  it("(B-INFO a) en person-id med skilletegnet (0x1f) har ingen nøkkel: `register` gir `input_invalid` selv med navnet som ville kollidert (nøkkelen til (tenant, `A`, plass 1)), og databasens CHECK avviser raden", async () => {
    const s = await scene();
    const us = String.fromCharCode(31);
    const collidingKey = recoveryContactSecretKey(s.w.org.tenant, "A", 1);
    expect(await s.service.register({ tenant_id: s.w.org.tenant, person_id: `A${us}1`, kind: "telegram", secret_path: CONTACT_PATH, secret_key: collidingKey, actor_ref: "system:test" })).toEqual({ ok: false, code: "input_invalid" });
    expect(await errorOf(() => admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')",
      [s.w.org.tenant, `rcn-${randomUUID()}`, `A${us}1`, CONTACT_PATH, collidingKey]
    ))).toContain("recovery_contacts_key_ck");
    // kontroll: en vanlig person med samme plass 1 godtas av databasen
    expect(await errorOf(() => admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')",
      [s.w.org.tenant, `rcn-${randomUUID()}`, "A", CONTACT_PATH, collidingKey]
    ))).toBe("OK");
  });
});
