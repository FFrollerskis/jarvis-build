import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import { OwnerDevice, System, defineFlow, type ApiHandle, type Row, type TenantSeed } from "../../../src/index.ts";

/**
 * MC-01: enroll-billett (ekte CLI) -> /devices/register -> /devices/challenge -> /session/authorize -> grant -> /chat. Utløpt billett, tilbakekalt og rotert nøkkel
 * nektes, og et grant er knyttet til enheten det ble utstedt for. Ekte api-prosess (main.ts, baseline) mot embedded Postgres, ingen flagg.
 * Tid simuleres der den må (utløpt billett og utløpt grant): raden eldes med admin-SQL, det ventes aldri ut.
 */
const flow = defineFlow("MC-01");

const MAIN = "dev-mc01-main";
const CONTROL = "dev-mc01-control";
const VICTIM = "dev-mc01-victim";
const DEVICE_B = "dev-mc01-b";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

describe(`${flow.id} enroll-billett, challenge, authorize, grant, /chat og nektelsene`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let main: OwnerDevice;
  let control: OwnerDevice;

  beforeAll(async () => {
    system = await System.create({ label: "mc01" });
    api = await system.startApi();
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  const candidate = (deviceId: string, tenant: TenantSeed = owner): OwnerDevice => OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId });
  const enroll = (deviceId: string, tenant: TenantSeed = owner): Promise<OwnerDevice> => OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId });
  const issueTicket = (device: OwnerDevice): Promise<string> =>
    system.db.issueEnrollmentTicket({ tenantId: device.tenant.tenantId, personId: device.tenant.personId, deviceId: device.deviceId, kind: "api_client" });
  const ticketRows = (deviceId: string, tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of("device_enrollment_tickets", tenant.tenantId, { column: "device_id", value: deviceId });
  const deviceRows = (deviceId: string, tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of("devices", tenant.tenantId, { column: "device_id", value: deviceId });
  const grantRows = (deviceId: string, tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of("session_grants", tenant.tenantId, { column: "device_id", value: deviceId });
  const auditRows = async (type: string, deviceId: string, tenant: TenantSeed = owner): Promise<Row[]> =>
    (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === type && r["device_id"] === deviceId);
  const grantRowOf = async (token: string, deviceId: string): Promise<Row> => {
    const rows = await grantRows(deviceId);
    const row = rows.find((r) => r["grant_id"] === sha256(token));
    if (row === undefined) throw new Error(`grant_row_missing:${deviceId}`);
    return row;
  };
  const minutes = (from: unknown, to: unknown): number => ((to as Date).getTime() - (from as Date).getTime()) / 60_000;

  flow.step("billett fra CLI-en, /devices/register, challenge og /session/authorize gir et grant, og /chat svarer for akkurat den enheten", async () => {
    const device = candidate(MAIN);
    const ticket = await issueTicket(device);
    // Billetten lagres kun som hash, bundet til person, enhet og type, med levetiden CLI-en fikk (15 minutter).
    const pending = await ticketRows(MAIN);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ ticket_id: sha256(ticket), tenant_id: owner.tenantId, person_id: owner.personId, device_kind: "api_client", consumed_at: null, consumed_device_id: null });
    expect(minutes(pending[0]?.["created_at"], pending[0]?.["expires_at"])).toBeCloseTo(15, 0);
    expect(JSON.stringify(pending)).not.toContain(ticket);

    const registered = await device.registerWithTicket(ticket);
    expect(registered.status).toBe(200);
    expect(registered.body).toEqual({ ok: true, registered: MAIN, rotated: false, revoked_grants: 0 });
    main = device;
    const consumed = await ticketRows(MAIN);
    expect(consumed[0]?.["consumed_at"]).not.toBeNull();
    expect(consumed[0]?.["consumed_device_id"]).toBe(MAIN);
    const rows = await deviceRows(MAIN);
    expect(rows[0]).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, device_kind: "api_client", revoked_at: null });
    expect(String(rows[0]?.["public_key_pem"]).trim()).toBe(main.key.publicKeyPem.trim());
    const enrolled = await auditRows("device.enrolled", MAIN);
    expect(enrolled).toHaveLength(1);
    expect(enrolled[0]).toMatchObject({ decision: "ALLOW", person_id: owner.personId });
    expect(enrolled[0]?.["payload"]).toMatchObject({ enrollment_method: "enrollment_ticket", rotated: false, revoked_grants: 0 });
    // Registrering alene gir ingen sesjon eller grant.
    expect(await grantRows(MAIN)).toEqual([]);

    const grant = await main.authorize();
    const issued = await grantRowOf(grant, MAIN);
    expect(issued).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, device_id: MAIN, auth_strength: "signed", channel: "api", revoked_at: null });
    expect(String(issued["session_id"])).toMatch(/^sess-/);
    expect(minutes(issued["issued_at"], issued["expires_at"])).toBeCloseTo(15, 0);
    expect(JSON.stringify(await grantRows(MAIN))).not.toContain(grant);

    const chat = await main.chat("status");
    expect(chat.status).toBe(200);
    expect(chat.body).toMatchObject({ routed: "fast", session_id: issued["session_id"] });
    const audit = (await system.rows.audit(owner.tenantId)).filter((r) => r["session_id"] === issued["session_id"]);
    expect(audit.find((r) => r["type"] === "tool.executed")).toMatchObject({ tool_id: "executive", action: "get_self_diagnosis", decision: "ALLOW", device_id: MAIN });
    for (const row of audit) expect(row["device_id"] === null || row["device_id"] === MAIN).toBe(true);
    expect((await system.rows.messages(owner.tenantId)).map((m) => m["role"])).toEqual(["user", "assistant"]);
  });

  flow.negative("utløpt billett avvises: billetten fra CLI-en eldes forbi levetiden, registreringen nektes og ingen enhet oppstår; en fersk billett virker", async () => {
    const device = candidate("dev-mc01-expired");
    const ticket = await issueTicket(device);
    const aged = await system.db.adminPool.query(
      "UPDATE device_enrollment_tickets SET created_at = created_at - interval '20 minutes', expires_at = expires_at - interval '20 minutes' WHERE tenant_id = $1 AND device_id = $2",
      [owner.tenantId, device.deviceId]
    );
    expect(aged.rowCount).toBe(1);
    const denied = await device.registerWithTicket(ticket);
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
    expect((await ticketRows(device.deviceId))[0]?.["consumed_at"]).toBeNull();
    expect(await deviceRows(device.deviceId)).toEqual([]);
    expect(await auditRows("device.enrolled", device.deviceId)).toEqual([]);
    const refused = await auditRows("device.enrollment_denied", device.deviceId);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ decision: "DENY", reason: "enrollment_ticket_invalid" });
    // Positiv kontroll: samme enhet og nøkkel med en ubrukt, gyldig billett.
    const fresh = await device.registerWithTicket(await issueTicket(device));
    expect(fresh.status).toBe(200);
    await device.authorize();
    expect((await device.chat("status")).status).toBe(200);
  });

  flow.negative("billetten er engangs og bundet til én enhets-id: gjenbruk og bruk av en annen enhets billett avvises uten at noe endres", async () => {
    const once = candidate("dev-mc01-once");
    const ticket = await issueTicket(once);
    expect((await once.registerWithTicket(ticket)).status).toBe(200);
    const stored = (await deviceRows(once.deviceId))[0]?.["public_key_pem"];
    // Samme billett, samme enhet, ny nøkkel: avvist, og nøkkelen står urørt.
    const again = once.rekeyed();
    const replay = await again.registerWithTicket(ticket);
    expect(replay.status).toBe(403);
    expect(replay.body).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
    expect((await deviceRows(once.deviceId))[0]?.["public_key_pem"]).toBe(stored);
    expect(await auditRows("device.enrolled", once.deviceId)).toHaveLength(1);

    // En billett innsnevret til én enhets-id kan ikke brukes av en annen, og forblir ubrukt for eieren av den.
    const intended = candidate("dev-mc01-intended");
    const wrong = candidate("dev-mc01-wrong");
    const bound = await issueTicket(intended);
    const misused = await wrong.registerWithTicket(bound);
    expect(misused.status).toBe(403);
    expect(misused.body).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
    expect(await deviceRows(wrong.deviceId)).toEqual([]);
    expect((await ticketRows(intended.deviceId))[0]?.["consumed_at"]).toBeNull();
    expect((await intended.registerWithTicket(bound)).status).toBe(200);
  });

  flow.negative("tilbakekalt enhet: grantet dør, nøkkelen kan verken autorisere, rulles inn igjen under samme id eller flyttes til en ny id", async () => {
    control = await enroll(CONTROL);
    await control.authorize();
    const victim = await enroll(VICTIM);
    const grant = await victim.authorize();
    expect((await victim.chat("status")).status).toBe(200);

    const revoke = await control.post("/executive/mutate", { grant_token: control.grantToken, action: "revoke_device", parameters: { device_id: VICTIM, reason: "enheten er mistet" } });
    expect(revoke.status).toBe(200);
    expect(revoke.body).toMatchObject({ ok: true });

    const after = await victim.chat("status");
    expect(after.status).toBe(403);
    expect(after.body).toMatchObject({ error: "identity_denied", reason: "grant_revoked" });
    const row = (await deviceRows(VICTIM))[0];
    expect(row?.["public_key_pem"]).toBeNull();
    expect(row?.["revoked_at"]).not.toBeNull();
    expect((await grantRowOf(grant, VICTIM))["revoked_at"]).not.toBeNull();
    const revoked = await auditRows("owner_controls.device_revoked", VICTIM);
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({ decision: "ALLOW", person_id: owner.personId });
    expect(revoked[0]?.["payload"]).toMatchObject({ revoked_grants: 1 });

    const retry = await victim.tryAuthorize();
    expect(retry).toMatchObject({ ok: false, status: 403 });
    expect(retry.ok === false ? retry.text : "").toContain("device_proof_invalid");
    expect(await grantRows(VICTIM)).toHaveLength(1);

    // Ny nøkkel under SAMME id: enheten er permanent tilbakekalt.
    const sameId = victim.rekeyed();
    const sameIdAttempt = await sameId.registerWithTicket(await issueTicket(sameId));
    expect(sameIdAttempt.status).toBe(403);
    expect(sameIdAttempt.body).toEqual({ ok: false, reason: "device_revoked" });
    expect((await deviceRows(VICTIM))[0]?.["public_key_pem"]).toBeNull();
    // Den tilbakekalte nøkkelen under en NY id: nøkkelen er tilbakekalt, ikke bare raden.
    const moved = OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-mc01-victim-moved", key: victim.key });
    const movedAttempt = await moved.registerWithTicket(await issueTicket(moved));
    expect(movedAttempt.status).toBe(403);
    expect(movedAttempt.body).toEqual({ ok: false, reason: "key_revoked" });
    expect(await deviceRows(moved.deviceId)).toEqual([]);
    // Styringsenheten er upåvirket.
    expect((await control.chat("status")).status).toBe(200);
  });

  flow.negative("rotert nøkkel: ny billett og ny nøkkel dreper gamle grants og den gamle nøkkelen, den nye virker", async () => {
    const oldGrant = main.grantToken ?? "";
    expect((await main.chat("status")).status).toBe(200);
    const next = main.rekeyed();
    const rotation = await next.registerWithTicket(await issueTicket(next));
    expect(rotation.status).toBe(200);
    expect(rotation.body).toEqual({ ok: true, registered: MAIN, rotated: true, revoked_grants: 1 });

    const stale = await main.chat("status");
    expect(stale.status).toBe(403);
    expect(stale.body).toMatchObject({ error: "identity_denied", reason: "grant_revoked" });
    expect((await grantRowOf(oldGrant, MAIN))["revoked_at"]).not.toBeNull();
    const oldKey = await main.tryAuthorize();
    expect(oldKey).toMatchObject({ ok: false, status: 403 });
    expect(oldKey.ok === false ? oldKey.text : "").toContain("device_proof_invalid");

    await next.authorize();
    expect((await next.chat("status")).status).toBe(200);
    expect((await grantRowOf(next.grantToken ?? "", MAIN))["revoked_at"]).toBeNull();
    expect(String((await deviceRows(MAIN))[0]?.["public_key_pem"]).trim()).toBe(next.key.publicKeyPem.trim());
    const enrolled = await auditRows("device.enrolled", MAIN);
    expect(enrolled).toHaveLength(2);
    const payload = enrolled[1]?.["payload"] as Record<string, unknown>;
    expect(payload).toMatchObject({ rotated: true, revoked_grants: 1 });
    expect(payload["previous_key_fingerprint"]).toEqual(expect.any(String));
    expect(payload["new_key_fingerprint"]).not.toBe(payload["previous_key_fingerprint"]);
    main = next;
  });

  flow.negative("grantet er bundet til utløp og til nøkkelen det ble utstedt med: et eldet grant avvises, og byttes nøkkelen på raden uten tilbakekall dør det likevel", async () => {
    const device = await enroll("dev-mc01-bound");
    const first = await device.authorize();
    expect((await device.chat("status")).status).toBe(200);
    const aged = await system.db.adminPool.query("UPDATE session_grants SET expires_at = now() - interval '1 second' WHERE tenant_id = $1 AND grant_id = $2", [owner.tenantId, sha256(first)]);
    expect(aged.rowCount).toBe(1);
    const expired = await device.chat("status");
    expect(expired.status).toBe(403);
    expect(expired.body).toMatchObject({ error: "identity_denied", reason: "grant_expired" });

    const second = await device.authorize();
    expect((await device.chat("status")).status).toBe(200);
    // Utenom-båndet nøkkelbytte (admin-SQL, ingen tilbakekalling av grants): grantet er knyttet til nøkkelen som ble bevist, ikke bare til enhets-id-en.
    const swapped = await system.db.adminPool.query("UPDATE devices SET public_key_pem = $3 WHERE tenant_id = $1 AND device_id = $2", [owner.tenantId, device.deviceId, device.rekeyed().key.publicKeyPem]);
    expect(swapped.rowCount).toBe(1);
    expect((await grantRowOf(second, device.deviceId))["revoked_at"]).toBeNull();
    const foreignKey = await device.chat("status");
    expect(foreignKey.status).toBe(403);
    expect(foreignKey.body).toMatchObject({ error: "identity_denied", reason: "device_authority_revoked" });
    expect((await auditRows("session_grant.denied", device.deviceId)).map((r) => r["reason"])).toEqual(["grant_expired", "device_authority_revoked"]);
  });

  flow.negative("enhetsbinding: en annen enhet kan verken løse enhetens utfordring, få et grant i dens navn eller flytte grantet til seg selv", async () => {
    const alpha = await enroll("dev-mc01-alpha");
    const beta = await enroll("dev-mc01-beta");
    const challengeFor = async (deviceId: string): Promise<string> => {
      const res = await beta.post("/devices/challenge", { device_id: deviceId, purpose: "session" });
      expect(res.status).toBe(200);
      return (res.body as { challenge: string }).challenge;
    };
    const attempt = (by: OwnerDevice, claimedDeviceId: string, challenge: string) =>
      by.post("/session/authorize", {
        channel: "api",
        person_id: owner.personId,
        tenant_id: owner.tenantId,
        device_id: claimedDeviceId,
        memory_space: "personal",
        device_proof: { challenge, signature: signDeviceProof(by.key.privateKey, { purpose: "session", challenge }) }
      });

    // alfas utfordring, betas nøkkel og betas id: utfordringen er bundet til alfa og brennes ikke av en fremmed enhet.
    const alphaChallenge = await challengeFor(alpha.deviceId);
    const asSelf = await attempt(beta, beta.deviceId, alphaChallenge);
    expect(asSelf.status).toBe(403);
    expect(asSelf.body).toMatchObject({ ok: false, reason: "device_proof_invalid" });
    expect((await attempt(alpha, alpha.deviceId, alphaChallenge)).status).toBe(200);
    // alfas utfordring, betas nøkkel, men alfa sin id: signaturen passer ikke alfa sin nøkkel.
    const asAlpha = await attempt(beta, alpha.deviceId, await challengeFor(alpha.deviceId));
    expect(asAlpha.status).toBe(403);
    expect(asAlpha.body).toMatchObject({ ok: false, reason: "device_proof_invalid" });
    const impostor = await OwnerDevice.impostorOf(alpha).tryAuthorize();
    expect(impostor).toMatchObject({ ok: false, status: 403 });
    expect(await grantRows(alpha.deviceId)).toHaveLength(1);
    expect(await grantRows(beta.deviceId)).toEqual([]);

    // Alfas grant kan ikke flyttes til beta i kroppen; alt det gjør spores til alfa.
    await alpha.authorize();
    const moved = await alpha.post("/chat", { message: "status", grant_token: alpha.grantToken, device_id: beta.deviceId });
    expect(moved.status).toBe(400);
    expect(moved.body).toMatchObject({ error: "identity_field_forbidden" });
    expect((await alpha.chat("status")).status).toBe(200);
    expect(await auditRows("tool.executed", alpha.deviceId)).toHaveLength(1);
    expect(await auditRows("tool.executed", beta.deviceId)).toEqual([]);
  });

  flow.tenantProbe("tenant B med egen enhet: eier A kan verken tilbakekalle den, bruke B sin billett eller få grant som B, og B ser aldri A sine rader", async () => {
    const deviceB = await enroll(DEVICE_B, tenantB);
    await deviceB.authorize();
    expect((await deviceB.chat("status")).status).toBe(200);

    const revoke = await control.post("/executive/mutate", { grant_token: control.grantToken, action: "revoke_device", parameters: { device_id: DEVICE_B, reason: "fremmed tenant" } });
    expect(revoke.status).toBe(403);
    expect(revoke.body).toMatchObject({ error: "tool_denied" });
    expect((await deviceRows(DEVICE_B, tenantB))[0]).toMatchObject({ revoked_at: null });
    expect(await auditRows("owner_controls.device_revoked", DEVICE_B, tenantB)).toEqual([]);
    expect(await auditRows("owner_controls.device_revoked", DEVICE_B, owner)).toEqual([]);
    expect((await deviceB.chat("status")).status).toBe(200);

    // Billetten tilhører sin tenant: B sine identifikatorer med A sin billett, og omvendt, avvises og billettene forblir ubrukte.
    const forA = candidate("dev-mc01-ticket-a");
    const forB = candidate("dev-mc01-ticket-b", tenantB);
    const ticketA = await issueTicket(forA);
    const ticketB = await issueTicket(forB);
    const crossAB = await OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: forA.deviceId }).registerWithTicket(ticketA);
    expect(crossAB.status).toBe(403);
    expect(crossAB.body).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
    const crossBA = await OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: forB.deviceId }).registerWithTicket(ticketB);
    expect(crossBA.status).toBe(403);
    expect(crossBA.body).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
    expect((await ticketRows(forA.deviceId))[0]?.["consumed_at"]).toBeNull();
    expect((await ticketRows(forB.deviceId, tenantB))[0]?.["consumed_at"]).toBeNull();
    expect(await deviceRows(forA.deviceId, tenantB)).toEqual([]);
    expect(await deviceRows(forB.deviceId, owner)).toEqual([]);

    const aAsB = await control.tryAuthorizeAs(tenantB);
    expect(aAsB).toMatchObject({ ok: false, status: 403 });
    expect((await system.rows.audit(tenantB.tenantId)).filter((r) => r["person_id"] === owner.personId)).toEqual([]);

    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "devices", "session_grants", "device_enrollment_tickets", "messages"]) expect(report.proven, `${table} er bevist i begge retninger`).toContain(table);
  });

  flow.step("ingen modellkall, ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen *_failed", async () => {
    expect(system.vendors.model.callCount).toBe(0);
    expect(system.world.requests()).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`MC-01 timings ${JSON.stringify(system.timings)}`);
  });
});
