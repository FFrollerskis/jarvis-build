import { deviceKeyDigestFromPem, signDeviceProof } from "@jarvis/contracts";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, type ApiHandle, type ManagedProcess, type Row, type TenantSeed } from "../../../src/index.ts";

/**
 * MC-03: device trust, observe til enforce. To ekte api-prosesser (`observe` og `enforce`) mot SAMME database, worker med `enforce`, enheter innrullert med billett fra den ekte CLI-en.
 * Nedgradering og gjenoppretting skjer med eier-CLI-en (`device-trust-main.ts`, admin-database, ingen sesjon), tilbakekalling og «logg ut alle» med eierens egne verktøy gjennom
 * `/executive/mutate`. Eierens gjenopprettingsvei (billett + CLI) skal virke selv når ingen eksisterende enhet kommer inn.
 */
const flow = defineFlow("MC-03");

const PHONE = "dev-mc03-phone";
const LAPTOP = "dev-mc03-laptop";
const FOREIGN = "dev-mc03-b";
const TABLET = "dev-mc03-tablet";
const RECOVERY = "dev-mc03-recovery";

describe(`${flow.id} device trust observe til enforce: nedgradering, tilbakekall, «logg ut alle» og gjenoppretting`, () => {
  let system: System;
  let observe: ApiHandle;
  let enforce: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let phone: OwnerDevice;
  let laptop: OwnerDevice;
  let foreign: OwnerDevice;
  /** Laptopens grant utstedt i observe før nedgraderingen (brukes mot enforce etterpå). */
  let laptopGrant = "";
  /** Enheter en allerede innrullert enhet har vitnet inn (i observe og i enforce): også disse hører til «alle enheter». */
  let vouchedObserve: OwnerDevice;
  let vouchedPhone: OwnerDevice;

  const enroll = (deviceId: string, tenant: TenantSeed = owner): Promise<OwnerDevice> => OwnerDevice.enroll({ baseUrl: enforce.baseUrl, db: system.db, tenant, deviceId });
  const trustCli = (args: readonly string[]): Promise<string> => system.db.runAdminCli({ entry: "device-trust-main.ts", args });
  const setTrust = (deviceId: string, to: "limited" | "trusted", tenant: TenantSeed = owner): Promise<string> =>
    trustCli(["set-state", "--tenant", tenant.tenantId, "--device", deviceId, "--to", to, "--confirm", tenant.tenantId]);
  const deviceRow = async (deviceId: string, tenant: TenantSeed = owner): Promise<Row> => (await system.rows.of("devices", tenant.tenantId, { column: "device_id", value: deviceId }))[0] as Row;
  const auditRows = async (type: string, deviceId?: string, tenant: TenantSeed = owner): Promise<Row[]> =>
    (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === type && (deviceId === undefined || r["device_id"] === deviceId));
  const grantCount = async (deviceId: string): Promise<number> => (await system.rows.of("session_grants", owner.tenantId, { column: "device_id", value: deviceId })).length;
  /** CLI-en skal avvise handlingen (kode 3): dødsfallet er ventet og tillates for akkurat den CLI-prosessen, aldri for en annen. */
  const expectCliRefused = async (run: () => Promise<string>): Promise<void> => {
    const before = new Set(system.procs.list().map((p) => p.spec.name));
    await expect(run()).rejects.toThrow(/cli_failed:device-trust-main\.ts:exit=3/);
    const added = system.procs.list().filter((p) => !before.has(p.spec.name));
    expect(added).toHaveLength(1);
    system.allowRefusedCli((added[0] as ManagedProcess).spec.name, "eier-CLI-en avviste handlingen med vilje (avslutningskode 3)");
  };
  const chat = (device: OwnerDevice, grant: string) => device.chat("status", { grant });
  const expectDenied = async (device: OwnerDevice, grant: string, reason: string): Promise<void> => {
    const res = await chat(device, grant);
    expect(res.status, res.text).toBe(403);
    expect(res.body).toMatchObject({ error: "identity_denied", reason });
  };
  /** `/session/authorize` avslår med NØYAKTIG denne koden (en 429 eller en annen feil skal aldri telle som avslag). */
  const expectAuthorizeRefused = async (device: OwnerDevice, reason: string): Promise<void> => {
    const res = await device.tryAuthorize();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status, res.text).toBe(403);
      expect(JSON.parse(res.text)).toEqual({ ok: false, reason });
    }
  };
  const surfaces = (rows: readonly Row[]): Set<unknown> => new Set(rows.map((r) => (r["payload"] as { surface?: unknown }).surface));
  /** Eierens enheter med levende nøkkel. */
  const liveDevices = async (): Promise<Row[]> => (await system.rows.of("devices", owner.tenantId)).filter((r) => r["public_key_pem"] !== null && r["revoked_at"] === null);
  /** En enhet uten billett, klar til å bli vitnet for av en allerede innrullert enhet. */
  const newcomer = (deviceId: string): OwnerDevice => OwnerDevice.candidate({ baseUrl: enforce.baseUrl, db: system.db, tenant: owner, deviceId });
  const keyed = async (deviceId: string): Promise<number> => (await system.rows.of("devices", owner.tenantId, { column: "device_id", value: deviceId })).filter((r) => r["public_key_pem"] !== null).length;
  /** `by` vitner for `candidate` (`device_proof`-innrulling): utfordring for formålet `enroll`, og signaturen er bundet til den NYE nøkkelen. */
  const vouch = async (by: OwnerDevice, candidate: OwnerDevice) => {
    const issued = await by.post("/devices/challenge", { device_id: by.deviceId, purpose: "enroll" });
    const challenge = (issued.body as { challenge?: unknown } | undefined)?.challenge;
    if (typeof challenge !== "string") return issued;
    const signature = signDeviceProof(by.key.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(candidate.key.publicKeyPem) });
    return by.post("/devices/register", {
      tenant_id: owner.tenantId,
      person_id: owner.personId,
      device: { device_id: candidate.deviceId, public_key_pem: candidate.key.publicKeyPem },
      enrollment: { kind: "device_proof", authorizing_device_id: by.deviceId, challenge, signature }
    });
  };
  const mutate = (device: OwnerDevice, action: string, parameters: Record<string, unknown>) =>
    device.post("/executive/mutate", { grant_token: device.grantToken, action, parameters });

  beforeAll(async () => {
    system = await System.create({ label: "mc03" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    observe = await system.startApi({ name: "api-observe", flags: { JARVIS_MC_DEVICE_TRUST: "observe" } });
    enforce = await system.startApi({ name: "api-enforce", flags: { JARVIS_MC_DEVICE_TRUST: "enforce" } });
    worker = await system.startWorker({ flags: { JARVIS_MC_DEVICE_TRUST: "enforce" } });
    phone = await enroll(PHONE);
    laptop = await enroll(LAPTOP);
    foreign = await enroll(FOREIGN, tenantB);
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("begge modusene kjører med hver sin api-prosess, og en betrodd, innrullert enhet får samme utfall i begge", async () => {
    for (const proc of [observe.proc, enforce.proc]) expect(proc.output()).toContain("mc_device_trust_enabled");
    expect(worker.output()).not.toContain("refusing_to_start");
    for (const id of [PHONE, LAPTOP]) {
      expect(await deviceRow(id)).toMatchObject({ trust_state: "trusted", trust_state_source: "default", trust_reason_code: "initial_enrollment", device_kind_source: "enrollment_ticket" });
    }
    const phoneGrant = await phone.authorize();
    expect((await chat(phone, phoneGrant)).status).toBe(200);
    const laptopObserve = laptop.via(observe.baseUrl);
    laptopGrant = await laptopObserve.authorize();
    expect((await chat(laptopObserve, laptopGrant)).status).toBe(200);
  });

  flow.step("observe: en nedgradert enhet virker nøyaktig som før, og kun «ville nektet» revideres", async () => {
    await setTrust(LAPTOP, "limited");
    expect(await deviceRow(LAPTOP)).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded" });
    const changed = await auditRows("device.trust_changed", LAPTOP);
    expect(changed.at(-1)?.["payload"]).toMatchObject({ from: "trusted", to: "limited" });

    const laptopObserve = laptop.via(observe.baseUrl);
    expect((await chat(laptopObserve, laptopGrant)).status).toBe(200);
    const fresh = await laptopObserve.authorize();
    expect((await chat(laptopObserve, fresh)).status).toBe(200);
    const wouldDeny = await auditRows("device.trust_would_deny", LAPTOP);
    expect(wouldDeny.length).toBeGreaterThan(0);
    expect(wouldDeny.every((r) => r["decision"] === "ALLOW")).toBe(true);
    // Begge flatene måler: det gamle grantet (verify) og det nye enhetsbeviset (issue).
    expect(surfaces(wouldDeny)).toEqual(new Set(["verify", "issue"]));
    // Også «legg til enhet fra denne» virker som før, og måles som sin egen flate (enroll).
    vouchedObserve = newcomer("dev-mc03-vouched-observe");
    const vouched = await vouch(laptopObserve, vouchedObserve);
    expect(vouched.status, vouched.text).toBe(200);
    expect(await keyed("dev-mc03-vouched-observe")).toBe(1);
    const afterVouch = await auditRows("device.trust_would_deny", LAPTOP);
    expect(surfaces(afterVouch)).toEqual(new Set(["verify", "issue", "enroll"]));
    expect(afterVouch.every((r) => r["decision"] === "ALLOW")).toBe(true);
    expect(await auditRows("device.trust_denied", LAPTOP)).toEqual([]);
  });

  flow.negative("enforce: det utstedte grantet, et nytt enhetsbevis og å vitne for en ny enhet nektes uten å røpe hvorfor, andre enheter er urørte", async () => {
    const laptopEnforce = laptop.via(enforce.baseUrl);
    await expectDenied(laptopEnforce, laptopGrant, "reauthorization_required");
    const before = await grantCount(LAPTOP);
    const refused = await laptopEnforce.tryAuthorize();
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.status).toBe(403);
      expect(refused.text).toContain("reauthorization_required");
      expect(refused.text).not.toMatch(/limited|posture|trust/);
    }
    expect(await grantCount(LAPTOP)).toBe(before);
    const denied = await auditRows("device.trust_denied", LAPTOP);
    expect(denied.length).toBeGreaterThan(0);
    expect(denied.at(-1)).toMatchObject({ decision: "DENY", reason: "device_trust_limited" });
    const vouched = await vouch(laptopEnforce, newcomer("dev-mc03-vouched-enforce"));
    expect(vouched.status, vouched.text).toBe(403);
    expect(vouched.body).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect(vouched.text).not.toMatch(/limited|posture|trust/);
    expect(await keyed("dev-mc03-vouched-enforce")).toBe(0);
    expect(surfaces(await auditRows("device.trust_denied", LAPTOP))).toContain("enroll");
    // Den andre eier-enheten er ikke rammet: den kan fortsatt chatte og vitne for en ny enhet.
    expect((await chat(phone, phone.grantToken as string)).status).toBe(200);
    vouchedPhone = newcomer("dev-mc03-vouched-phone");
    const fromPhone = await vouch(phone, vouchedPhone);
    expect(fromPhone.status, fromPhone.text).toBe(200);
    expect(await keyed("dev-mc03-vouched-phone")).toBe(1);
  });

  flow.step("enforce stenger ikke eieren ute: med ALLE enheter nedgradert virker fortsatt CLI-gjenopprettingen og en ny billett-innrulling", async () => {
    // ALLE eierens enheter nedgraderes, også de vitnede: ingen betrodd enhet er igjen å komme inn med.
    for (const row of await liveDevices()) if (row["trust_state"] !== "limited") await setTrust(String(row["device_id"]), "limited");
    expect((await liveDevices()).map((r) => [r["device_id"], r["trust_state"]]).sort()).toEqual(
      [LAPTOP, PHONE, "dev-mc03-vouched-observe", "dev-mc03-vouched-phone"].map((id) => [id, "limited"])
    );
    for (const device of [phone, laptop.via(enforce.baseUrl), vouchedObserve, vouchedPhone]) await expectAuthorizeRefused(device, "reauthorization_required");

    // Vei 1: en ny enhet med billett fra CLI-en (ingen sesjon nødvendig) får full (signed) sesjon i enforce og kan styre.
    const recovery = await enroll(RECOVERY);
    const recoveryGrant = await recovery.authorize();
    expect((await chat(recovery, recoveryGrant)).status).toBe(200);
    // Vei 2: gjenoppretting av den gamle enheten med NAS-CLI-en (admin-database, ingen sesjon).
    await setTrust(PHONE, "trusted");
    await setTrust(LAPTOP, "trusted");
    expect(await deviceRow(LAPTOP)).toMatchObject({ trust_state: "trusted", trust_reason_code: "owner_restored" });
    const laptopEnforce = laptop.via(enforce.baseUrl);
    const laptopAgain = await laptopEnforce.authorize();
    expect((await chat(laptopEnforce, laptopAgain)).status).toBe(200);
    // Grantet fra før nedgraderingen ble aldri tilbakekalt; `verify` vurderer tilstanden slik den er nå.
    expect((await chat(laptopEnforce, laptopGrant)).status).toBe(200);
    expect((await chat(phone, await phone.authorize())).status).toBe(200);
  });

  flow.negative("tilbakekall av en enhet dreper grantet i begge moduser og er endelig: ingen gjenoppretting, ingen ny sesjon", async () => {
    const laptopEnforce = laptop.via(enforce.baseUrl);
    const grant = await laptopEnforce.authorize();
    expect((await chat(laptopEnforce, grant)).status).toBe(200);
    const revoke = await mutate(phone, "revoke_device", { device_id: LAPTOP, reason: "sys flyt" });
    expect(revoke.status, revoke.text).toBe(200);
    await expectDenied(laptopEnforce, grant, "grant_revoked");
    await expectDenied(laptop.via(observe.baseUrl), grant, "grant_revoked");
    const row = await deviceRow(LAPTOP);
    expect(row).toMatchObject({ public_key_pem: null, trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
    expect(row["revoked_at"]).not.toBeNull();
    await expectCliRefused(() => setTrust(LAPTOP, "trusted"));
    expect(await deviceRow(LAPTOP)).toMatchObject({ trust_state: "revoked" });
    await expectAuthorizeRefused(laptopEnforce, "device_proof_invalid");
    await expectAuthorizeRefused(laptop.via(observe.baseUrl), "device_proof_invalid");
  });

  flow.negative("«logg ut alle» krever bekreftelsen, og tar alle eierens enheter, grants og ubrukte billetter, men ingen annen tenant", async () => {
    const tablet = await enroll(TABLET);
    const tabletObserve = tablet.via(observe.baseUrl);
    const tabletGrant = await tabletObserve.authorize();
    const pendingTicket = await system.db.issueEnrollmentTicket({ tenantId: owner.tenantId, personId: owner.personId, deviceId: "dev-mc03-pending", kind: "api_client" });
    const phoneGrant = await phone.authorize();
    const parameters = { scope: "person", person_id: owner.personId, reason: "sys flyt" };

    const unconfirmed = await mutate(phone, "revoke_all_devices", { ...parameters, confirm: "ja" });
    expect(unconfirmed.status, unconfirmed.text).toBe(403);
    expect(unconfirmed.body).toEqual({ error: "tool_denied", reason: "invalid_parameters" });
    expect((await chat(tabletObserve, tabletGrant)).status).toBe(200);
    expect(await deviceRow(TABLET)).toMatchObject({ revoked_at: null });

    const done = await mutate(phone, "revoke_all_devices", { ...parameters, confirm: "REVOKE_ALL_DEVICES" });
    expect(done.status, done.text).toBe(200);
    await expectDenied(phone, phoneGrant, "grant_revoked");
    await expectDenied(tabletObserve, tabletGrant, "grant_revoked");
    const live = (await system.rows.of("devices", owner.tenantId)).filter((r) => r["public_key_pem"] !== null);
    expect(live).toEqual([]);
    expect(await deviceRow(TABLET)).toMatchObject({ trust_state: "revoked", trust_reason_code: "revoke_all" });
    expect((await auditRows("owner_controls.devices_revoked_all")).length).toBeGreaterThan(0);
    // En billett utstedt FØR knappen kan ikke brukes etterpå.
    const pending = OwnerDevice.candidate({ baseUrl: enforce.baseUrl, db: system.db, tenant: owner, deviceId: "dev-mc03-pending" });
    const registered = await pending.registerWithTicket(pendingTicket);
    expect(registered.status, registered.text).toBe(403);
    expect(registered.body).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
    expect((await system.rows.of("devices", owner.tenantId, { column: "device_id", value: "dev-mc03-pending" })).filter((r) => r["public_key_pem"] !== null)).toEqual([]);
    expect((await chat(foreign, await foreign.authorize())).status).toBe(200);
    expect(await deviceRow(FOREIGN, tenantB)).toMatchObject({ trust_state: "trusted", revoked_at: null });
  });

  flow.step("gjenopprettingsveien etter «logg ut alle»: ny billett fra CLI-en gir en ny enhet full kontroll i enforce", async () => {
    const fresh = await enroll("dev-mc03-after-revoke");
    const grant = await fresh.authorize();
    expect((await chat(fresh, grant)).status).toBe(200);
    const other = await enroll("dev-mc03-after-revoke-2");
    const revoke = await mutate(fresh, "revoke_device", { device_id: "dev-mc03-after-revoke-2", reason: "sys flyt" });
    expect(revoke.status, revoke.text).toBe(200);
    await expectAuthorizeRefused(other, "device_proof_invalid");
  });

  flow.tenantProbe("en annen tenants enheter, tillit og historikk påvirkes aldri, og CLI-en kan ikke nå dem via eierens tenant", async () => {
    // CLI-en ser kun enheter i tenanten den får: B sin enhet finnes ikke i eierens.
    await expectCliRefused(() => setTrust(FOREIGN, "limited", owner));
    expect(await deviceRow(FOREIGN, tenantB)).toMatchObject({ trust_state: "trusted", trust_reason_code: "initial_enrollment" });
    expect(await auditRows("device.trust_changed", FOREIGN, tenantB)).toEqual([]);
    expect(await auditRows("device.trust_changed", FOREIGN, owner)).toEqual([]);
    expect(await auditRows("owner_controls.devices_revoked_all", undefined, tenantB)).toEqual([]);
    expect(await system.rows.visibleTo(tenantB.tenantId, "device_trust_events")).toEqual([]);
    // B får en egen historikk (CLI mot B sin egen tenant), så begge tenants har rader å isolere.
    await setTrust(FOREIGN, "limited", tenantB);
    await setTrust(FOREIGN, "trusted", tenantB);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "devices", "session_grants", "device_trust_events"]) expect(report.proven, table).toContain(table);
  });

  flow.step("ingen feil, lekkasje eller utgående trafikk i noen av prosessene", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
