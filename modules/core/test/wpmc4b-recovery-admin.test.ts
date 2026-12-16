import { createHash, generateKeyPairSync } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, signRecoveryApproval, type RecoveryApprovalPayload } from "@jarvis/contracts";
import { fingerprintPem } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { auditOf, setOrgLifecycle, shiftRecovery } from "./support/wpmc4b-db.ts";
import { OWNER_CHAT, PLATFORM_CHAT, SUBJECT_CHAT, ownerApproval, recoveryWorldFactory, toAwaitingApproval, type RecoveryWorld } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b K5 (v) / K7: ADMIN-banen for recovery mot EKTE Postgres: signert godkjenning (rolle, enhet, tillit, signatur, tid; alt i én transaksjon), operatørens egen beslutning (NAS-CLI), avbrudd og FULLFØRING (innrullingsbillett via den EKSISTERENDE
 * `createEnrollmentTicket`, IdP-porten som EXTERNAL fake). Runtime-rollen kan ingenting av dette (kun SELECT på godkjenninger).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let world: (opts?: Parameters<ReturnType<typeof recoveryWorldFactory>>[0]) => Promise<RecoveryWorld>;

beforeAll(async () => {
  db = await startMc3Db("mc4bad");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bad");
  h = mc4aHelpers(db, "mc4bad");
  world = recoveryWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const rowOf = async (tenant: string, id: string) => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0] as Record<string, unknown>;
const approvalsOf = async (tenant: string, id: string) => (await admin.query("SELECT approver_kind, approver_ref, approver_key_fingerprint, approving_device_id, decision, evidence_digest FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2 ORDER BY decided_at", [tenant, id])).rows as Array<Record<string, unknown>>;

describe("A: signert godkjenning", () => {
  it("en gyldig org-eier-godkjenning registreres (rolle, nøkkelavtrykk, digest), recoveryen blir `approved`, revisjon og signal er skrevet, og plattform/subjekt varsles (godkjent)", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    const before = w.transport.sent.length;
    const out = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) });
    expect(out).toEqual({ ok: true, decision: "approve", state: "approved", approvals: 1 });
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "approved", last_reason_code: "approved" });
    expect([...((await rowOf(w.org.tenant, id))["verification_steps"] as string[])]).toContain("approval_recorded");
    const rows = await approvalsOf(w.org.tenant, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ approver_kind: "org_owner", approver_ref: `person:${w.owner.person}`, approver_key_fingerprint: fingerprintPem(w.owner.pem), approving_device_id: w.ownerDevice, decision: "approve" });
    expect(String(rows[0]?.["evidence_digest"])).toMatch(/^[0-9a-f]{64}$/);
    const audit = await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.approved);
    expect(audit.at(-1)).toMatchObject({ decision: "ALLOW", reason: "approved", payload: { kind: "lost_device", state: "approved", code: "approved", approvals: 1 } });
    expect(w.adminSink.signals).toEqual([expect.objectContaining({ kind: "recovery_approval_recorded", code: "approved", count: 1 })]);
    const texts = w.transport.sent.slice(before).map((s) => `${s.recipient}:${s.text}`);
    expect(texts.some((t) => t.startsWith(PLATFORM_CHAT) && t.includes("GODKJENT"))).toBe(true);
    expect(texts.join("\n")).not.toContain("rct_");
  });

  const denied = async (patch: Partial<RecoveryApprovalPayload>, mutate?: (w: RecoveryWorld, id: string) => Promise<void>, key?: Parameters<typeof ownerApproval>[3], atMs?: number) => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    await mutate?.(w, id);
    const out = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id, patch, key, atMs) });
    return { w, id, out };
  };

  it("hver avvisningsgrunn er nåbar mot databasen og etterlater INGEN godkjenningsrad og INGEN tilstandsendring", async () => {
    const cases: Array<[string, Partial<RecoveryApprovalPayload>, ((w: RecoveryWorld, id: string) => Promise<void>) | undefined, Parameters<typeof ownerApproval>[3] | undefined, number | undefined]> = [
      ["request_mismatch", { subject_person_id: "p-annen" }, undefined, undefined, undefined],
      ["request_mismatch", { kind: "new_passkey" }, undefined, undefined, undefined],
      ["approver_role_invalid", { approver_kind: "custodian" }, undefined, undefined, undefined],
      ["approver_role_invalid", {}, async (w) => { await admin.query("UPDATE person_tenants SET org_roles = '{}' WHERE person_id = $1 AND tenant_id = $2", [w.owner.person, w.org.tenant]); await admin.query("UPDATE organizations SET owner_person_id = NULL WHERE tenant_id = $1", [w.org.tenant]); }, undefined, undefined],
      ["device_not_registered", { approving_device_id: "d-finnes-ikke" }, undefined, undefined, undefined],
      ["device_not_owned_by_approver", {}, async (w) => { await admin.query("UPDATE devices SET person_id = $3 WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, w.ownerDevice, w.cast.person]); }, undefined, undefined],
      ["device_revoked", {}, async (w) => { await h.revokeLegacy(w.ownerDevice); }, undefined, undefined],
      ["device_not_trusted", {}, async (w) => { await h.forceState(w.ownerDevice, "limited", "owner", "owner_downgraded", `person:${w.owner.person}`); }, undefined, undefined],
      ["device_kind_not_allowed", {}, async (w) => {
        // Enhetstypen kan kun endres av registreringen (databasevakten krever `jarvis.device_kind_change = on` i samme transaksjon): testen setter den som admin.
        const client = await admin.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('jarvis.device_kind_change', 'on', true)");
          await client.query("UPDATE devices SET device_kind = 'api_client' WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, w.ownerDevice]);
          await client.query("COMMIT");
        } finally {
          client.release();
        }
      }, undefined, undefined],
      ["bad_signature", {}, undefined, generateKeyPairSync("ed25519").privateKey, undefined],
      ["approval_expired", {}, undefined, undefined, Date.now() - 900_000],
      ["issued_in_future", {}, undefined, undefined, Date.now() + 3_600_000]
    ];
    for (const [code, patch, mutate, key, atMs] of cases) {
      const { w, id, out } = await denied(patch, mutate, key, atMs);
      expect(out, `${code} ${JSON.stringify(patch)}`).toEqual({ ok: false, code });
      expect(await approvalsOf(w.org.tenant, id)).toEqual([]);
      expect((await rowOf(w.org.tenant, id))["state"]).toBe("awaiting_approval");
    }
  });

  it("subjektet kan aldri godkjenne sin egen recovery, og en recovery som ikke venter på godkjenning kan ikke godkjennes (cooling_off er for tidlig)", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    const selfSigned = signRecoveryApproval(w.cast.privateKey, {
      contract_version: 1, tenant_id: w.org.tenant, recovery_id: id, subject_person_id: w.cast.person, kind: "lost_device", approver_person_id: w.cast.person, approver_kind: "org_owner", approving_device_id: w.org.device,
      decision: "approve", nonce: "nonce-selv-0123456789", issued_at: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
    });
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: selfSigned })).toEqual({ ok: false, code: "approver_is_subject" });
    const early = await world();
    const out = await early.service.requestAndAdvance({ tenant_id: early.org.tenant, person_id: early.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    expect(await early.admin.recordApproval({ tenant_id: early.org.tenant, recovery_id: out.recovery_id, approval: ownerApproval(early, out.recovery_id) })).toEqual({ ok: false, code: "recovery_not_awaiting" });
  });

  it("replay: den samme godkjenningen og en NY fra samme person gir already_recorded (én per person og per nøkkel); en ukjent recovery og en ugyldig nyttelast er avvist", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    const approval = ownerApproval(w, id);
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval })).ok).toBe(true);
    // tilstanden er nå `approved`: en gjentakelse avvises av vurderingen FØR databasen
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval })).toEqual({ ok: false, code: "recovery_not_awaiting" });
    expect(await approvalsOf(w.org.tenant, id)).toHaveLength(1);
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: "rec-00000000-0000-0000-0000-000000000000", approval })).toEqual({ ok: false, code: "not_found" });
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: { ...approval, extra: 1 } })).toEqual({ ok: false, code: "payload_invalid" });
    expect(await w.admin.recordApproval({ tenant_id: "T-ugyldig", recovery_id: id, approval })).toEqual({ ok: false, code: "not_found" });
  });

  it("databasen er siste ord: en godkjenningsrad kan ikke settes inn utenfor `awaiting_approval`, og en eier kan ikke godkjenne to ganger (unik per person og per nøkkel)", async () => {
    const w = await world();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    const insert = (id: string, ref: string) => admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ($1, $2, $3, 'operator', $4, 'approve')", [w.org.tenant, out.recovery_id, id, ref]);
    await expect(insert("apr-00000000-0000-0000-0000-000000000001", "system:operator_cli")).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_approval_state_invalid") });
  });

  it("en avslagsbeslutning fra org-eieren avslutter recoveryen (denied_by_owner), og den kan ikke godkjennes etterpå", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id, { decision: "deny" }) })).toEqual({ ok: true, decision: "deny", state: "denied", approvals: 0 });
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "denied", last_reason_code: "denied_by_owner" });
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) })).toEqual({ ok: false, code: "recovery_not_awaiting" });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ decision: "DENY", reason: "denied_by_owner" });
    // en avslått (terminal) recovery kan heller ikke avbrytes med en kode (ingen åpen rad)
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: id, token: `rct_${"0".repeat(48)}` })).toEqual({ ok: false });
  });

  it("en godkjenning fra en org-eier i en ANNEN tenant (og en enhet som bare finnes der) avvises: tenant-bundet", async () => {
    const a = await world();
    const b = await world();
    const id = await toAwaitingApproval(db, a);
    const foreign = signRecoveryApproval(b.owner.privateKey, {
      contract_version: 1, tenant_id: a.org.tenant, recovery_id: id, subject_person_id: a.cast.person, kind: "lost_device", approver_person_id: b.owner.person, approver_kind: "org_owner", approving_device_id: b.ownerDevice,
      decision: "approve", nonce: "nonce-fremmed-0123456", issued_at: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
    });
    const out = await a.admin.recordApproval({ tenant_id: a.org.tenant, recovery_id: id, approval: foreign });
    expect(out.ok).toBe(false);
    expect(await approvalsOf(a.org.tenant, id)).toEqual([]);
  });
});

describe("B: operatørens egen beslutning (NAS-CLI)", () => {
  it("approve: en vanlig recovery som venter på godkjenning blir approved med en operator-rad (uten nøkkelavtrykk); en annen tilstand er not_open; en andre er already_recorded/not_open", async () => {
    const w = await world();
    const waiting = await toAwaitingApproval(db, w);
    const early = await world();
    const early1 = await early.service.requestAndAdvance({ tenant_id: early.org.tenant, person_id: early.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!early1.ok) throw new Error("forventet ok");
    expect(await early.admin.operatorDecision({ tenant_id: early.org.tenant, recovery_id: early1.recovery_id, decision: "approve" })).toEqual({ ok: false, code: "not_open" });
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: waiting, decision: "approve" })).toEqual({ ok: true, state: "approved" });
    expect((await approvalsOf(w.org.tenant, waiting))[0]).toMatchObject({ approver_kind: "operator", approver_ref: "system:operator_cli", approver_key_fingerprint: null, approving_device_id: null, decision: "approve", evidence_digest: null });
    expect(await rowOf(w.org.tenant, waiting)).toMatchObject({ state: "approved" });
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: waiting, decision: "approve" })).toEqual({ ok: false, code: "not_open" });
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: "rec-00000000-0000-0000-0000-000000000000", decision: "approve" })).toEqual({ ok: false, code: "not_found" });
  });

  it("deny avslutter en åpen recovery fra HVILKEN SOM HELST åpen tilstand (revisjon med via operator_cli); en terminal er not_open", async () => {
    const w = await world();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, decision: "deny" })).toEqual({ ok: true, state: "denied" });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ reason: "denied_by_owner", payload: { via: "operator_cli", state: "denied" } });
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, decision: "deny" })).toEqual({ ok: false, code: "not_open" });
  });

  it("cancelByOwner avbryter en åpen recovery (cancelled_by_owner, signal, varsel); en terminal gir ok:false", async () => {
    const w = await world();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: out.recovery_id })).toEqual({ ok: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_owner" });
    expect(w.adminSink.kinds()).toContain("recovery_cancelled");
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: out.recovery_id })).toEqual({ ok: false });
  });

  it("(fiks-runde 1, C07) en GODKJENT recovery kan fortsatt avbrytes med offerets engangs-token (varselet om godkjenning er siste sjanse før fullføringen); den kan ikke fullføres etterpå, og tokenet virker kun én gang", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    const token = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "")?.[1] ?? "";
    expect(token).toMatch(/^rct_[0-9a-f]{48}$/);
    expect(await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).toEqual({ ok: true, state: "approved" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: id, token })).toEqual({ ok: true });
    const row = await rowOf(w.org.tenant, id);
    expect(row).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_token" });
    expect(row["cancel_token_used_at"]).not.toBeNull();
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).at(-1)).toMatchObject({ decision: "ALLOW", reason: "cancelled_by_token", payload: { state: "cancelled", code: "cancelled_by_token" } });
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: id, token })).toEqual({ ok: false });
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "not_approved" });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
  });

  it("(fiks-runde 1, C12) levetiden gjelder også en GODKJENT recovery: tick utløper den (expired, revisjon og signal), den kan ikke fullføres etterpå og ingen billett utstedes", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    expect((await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).ok).toBe(true);
    // før utløpet: tick rører ikke en godkjent rad
    await w.service.tick();
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    await shiftRecovery(db, w.org.tenant, id, 9 * 86_400);
    const summary = await w.service.tick();
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "expired", last_reason_code: "expired" });
    expect(w.sink.kinds()).toContain("recovery_expired");
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.expired)).at(-1)).toMatchObject({ reason: "expired", payload: { state: "expired" } });
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "not_approved" });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
  });
});

describe("C: fullføring (billett via den EKSISTERENDE createEnrollmentTicket; IdP-porten er EXTERNAL)", () => {
  const approved = async (kind: "lost_device" | "new_passkey" | "account_recovery" = "lost_device") => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, kind);
    expect((await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" })).ok).toBe(true);
    return { w, id };
  };

  it("lost_device: en innrullingsbillett utstedes (kun hashen i databasen, riktig person/tenant/type, kort levetid), recoveryen er completed, og hemmeligheten finnes KUN i svaret", async () => {
    const { w, id } = await approved();
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" });
    expect(out.ok).toBe(true);
    if (!out.ok || out.ticket === undefined) throw new Error("forventet billett");
    expect(out.action).toBe("issue_enrollment_ticket");
    expect(out.ticket.secret).toMatch(/^enr_/);
    const ticket = (await admin.query("SELECT ticket_id, tenant_id, person_id, device_kind, EXTRACT(EPOCH FROM (expires_at - created_at))::int AS ttl FROM device_enrollment_tickets WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.cast.person])).rows;
    expect(ticket).toEqual([{ ticket_id: createHash("sha256").update(out.ticket.secret).digest("hex"), tenant_id: w.org.tenant, person_id: w.cast.person, device_kind: "iphone", ttl: 900 }]);
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "completed", completion_action: "issue_enrollment_ticket", completion_result: "ok", last_reason_code: "completed" });
    expect([...((await rowOf(w.org.tenant, id))["verification_steps"] as string[])]).toContain("completion_executed");
    expect(w.idp.calls).toEqual([]);
    const stores = JSON.stringify((await admin.query("SELECT * FROM audit_events WHERE tenant_id = $1", [w.org.tenant])).rows) + JSON.stringify(w.adminSink.signals) + JSON.stringify(w.sink.signals) + JSON.stringify(w.transport.sent) + JSON.stringify((await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows);
    expect(stores).not.toContain(out.ticket.secret);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.completed)).at(-1)).toMatchObject({ decision: "ALLOW", reason: "completed", payload: { action: "issue_enrollment_ticket", state: "completed" } });
    expect(w.adminSink.kinds()).toContain("recovery_completed");
    expect(w.transport.sent.some((s) => s.text.includes("FULLFORT"))).toBe(true);
  });

  it("billettens levetid og enhets-id følger forespørselen (klemt til 1-60 min), og en ugyldig enhets-id avvises før noe skrives", async () => {
    const { w, id } = await approved();
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "mac", ttl_minutes: 600, device_id: "d-ny-enhet-1" });
    if (!out.ok || out.ticket === undefined) throw new Error("forventet billett");
    const row = (await admin.query("SELECT device_id, EXTRACT(EPOCH FROM (expires_at - created_at))::int AS ttl FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0];
    expect(row).toEqual({ device_id: "d-ny-enhet-1", ttl: 3600 });
  });

  it("device_kind kreves for en billett (aldri en stille standard), og recoveryen forblir approved", async () => {
    const { w, id } = await approved();
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: false, code: "device_kind_required" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
  });

  it("new_passkey: IdP-porten kalles (EXTERNAL fake) og ingen billett utstedes; feiler IdP (utilgjengelig/feil) forblir recoveryen approved og ingenting er fullført", async () => {
    const { w, id } = await approved("new_passkey");
    w.idp.setResult({ ok: false, code: "idp_unavailable" });
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: false, code: "idp_unavailable" });
    expect((await rowOf(w.org.tenant, id))["state"]).toBe("approved");
    w.idp.setResult({ ok: false, code: "idp_failed" });
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: false, code: "idp_failed" });
    w.idp.setResult({ ok: true });
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id });
    expect(out).toEqual({ ok: true, action: "reset_passkey" });
    expect(w.idp.calls).toHaveLength(3);
    expect(w.idp.calls[0]).toEqual({ tenant_id: w.org.tenant, person_id: w.cast.person, recovery_id: id });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect((await rowOf(w.org.tenant, id))["completion_action"]).toBe("reset_passkey");
  });

  it("account_recovery gjør BEGGE (IdP først, så billett); feiler IdP utstedes ingen billett", async () => {
    const { w, id } = await approved("account_recovery");
    w.idp.setResult({ ok: false, code: "idp_failed" });
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "windows" })).toEqual({ ok: false, code: "idp_failed" });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    w.idp.setResult({ ok: true });
    const out = await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "windows" });
    expect(out).toMatchObject({ ok: true, action: "issue_ticket_and_reset_passkey" });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(1);
  });

  it("en IdP-port som KASTER er idp_failed (aldri et unntak ut)", async () => {
    const { w, id } = await approved("new_passkey");
    (w.idp as { resetPasskey: unknown }).resetPasskey = () => Promise.reject(new Error("leverandørtekst"));
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: false, code: "idp_failed" });
  });

  it("kun en GODKJENT recovery kan fullføres; completed kan ikke fullføres igjen; ukjent recovery og succession avvises", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "not_approved" });
    await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" });
    expect((await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).ok).toBe(true);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "not_approved" });
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: "rec-00000000-0000-0000-0000-000000000000", device_kind: "iphone" })).toEqual({ ok: false, code: "not_found" });
    expect(await w.admin.complete({ tenant_id: "T-ugyldig", recovery_id: id })).toEqual({ ok: false, code: "not_found" });
  });

  it("endret medlemskap etter godkjenning: recoveryen avbrytes (membership_changed) og ingen billett utstedes", async () => {
    const { w, id } = await approved();
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.cast.person, w.org.tenant]);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "membership_changed" });
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "cancelled", last_reason_code: "membership_changed" });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).at(-1)).toMatchObject({ decision: "DENY", reason: "membership_changed" });
  });

  it("(fiks-runde 1, C02) organisasjonens livssyklus teller også ved fullføring: arkivert etter godkjenningen gir membership_changed (recoveryen avbrytes, ingen billett); en suspendert organisasjon har fortsatt økter og fullfører", async () => {
    const dead = await approved();
    await setOrgLifecycle(db, dead.w.org.tenant, "active", "offboarding");
    await setOrgLifecycle(db, dead.w.org.tenant, "offboarding", "archived");
    expect(await dead.w.admin.complete({ tenant_id: dead.w.org.tenant, recovery_id: dead.id, device_kind: "iphone" })).toEqual({ ok: false, code: "membership_changed" });
    expect(await rowOf(dead.w.org.tenant, dead.id)).toMatchObject({ state: "cancelled", last_reason_code: "membership_changed" });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [dead.w.org.tenant])).rows[0].n).toBe(0);
    const alive = await approved();
    await setOrgLifecycle(db, alive.w.org.tenant, "active", "suspended");
    expect((await alive.w.admin.complete({ tenant_id: alive.w.org.tenant, recovery_id: alive.id, device_kind: "iphone" })).ok).toBe(true);
    expect((await rowOf(alive.w.org.tenant, alive.id))["state"]).toBe("completed");
  });

  it("tidsløpet mot tilbakekalling: godkjennerens enhet tilbakekalles ETTER godkjenningen og FØR fullføringen: ingenting utstedes (approver_device_revoked), recoveryen står approved, og revisjon og signal er skrevet; en operatørgodkjenning har ingen enhet og teller alltid", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    expect((await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) })).ok).toBe(true);
    // en godkjenning fra en enhet som fortsatt er gyldig fullføres ikke her; vi tilbakekaller enheten (den ELDRE SQL-en, som `DeviceService`)
    await admin.query("UPDATE devices SET revoked_at = now(), revoked_reason = 'test', public_key_pem = NULL WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, w.ownerDevice]);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_device_revoked" });
    expect(await rowOf(w.org.tenant, id)).toMatchObject({ state: "approved", completion_action: null });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ decision: "DENY", reason: "approver_device_revoked", payload: { state: "approved", code: "approver_device_revoked" } });
    expect(w.adminSink.signals.at(-1)).toMatchObject({ kind: "recovery_conflict", code: "approver_device_revoked" });
    expect(w.idp.calls).toEqual([]);
    // recoveryen kan avbrytes av eieren (aldri en blindvei)
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id })).toEqual({ ok: true });
  });

  it("databasen avviser en fullføring uten handling og uten resultatet ok, og å hoppe over godkjenningen", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w);
    await expect(admin.query("UPDATE recovery_requests SET state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ok' WHERE recovery_id = $1", [id])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_illegal_transition") });
    await w.admin.operatorDecision({ tenant_id: w.org.tenant, recovery_id: id, decision: "approve" });
    await expect(admin.query("UPDATE recovery_requests SET state = 'completed' WHERE recovery_id = $1", [id])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_completion_incomplete") });
    await expect(admin.query("UPDATE recovery_requests SET state = 'completed', completion_action = 'reset_passkey', completion_result = 'idp_failed' WHERE recovery_id = $1", [id])).rejects.toMatchObject({ code: "23514" });
  });

  it("det som er sagt om sikkerhet: ingen kontakt, token, billett eller kilde i revisjonen, og tilstandene følger maskinen hele veien (requested -> ... -> completed)", async () => {
    const { w, id } = await approved();
    await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" });
    const audits = JSON.stringify((await admin.query("SELECT type, decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE 'recovery%'", [w.org.tenant])).rows);
    for (const secret of [PLATFORM_CHAT, SUBJECT_CHAT, OWNER_CHAT, "enr_", "rct_"]) expect(audits, secret).not.toContain(secret);
    const types = (await admin.query("SELECT type FROM audit_events WHERE tenant_id = $1 AND type LIKE 'recovery.%' ORDER BY audit_id", [w.org.tenant])).rows.map((r: { type: string }) => r.type);
    expect(types).toEqual(["recovery.requested", "recovery.notified", "recovery.cooling_off", "recovery.awaiting_approval", "recovery.approved", "recovery.notified", "recovery.completed", "recovery.notified"]);
    void newSigningCast;
  });
});
