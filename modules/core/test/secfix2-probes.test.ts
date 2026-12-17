import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type DeviceKind, type DeviceKindSource, type DeviceProofPurpose } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, DeviceEnrollmentService, DeviceService, IdentityService, SessionGrantService, SessionService, VoiceSessionAuthority,
  createEnrollmentTicket, createPool, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SECFIX2, RØDE PROBER (skrevet FØR fiksen, kjørt mot ufikset kode): hvert funn fra revisjonen som en test som krever den SIKRE oppførselen.
 * Mot koden på `main` (rå signatur over challenge-strengen, ingen formålsbinding, én signatur kan re-nøkle en annen rad) er probene røde; etter fiksen er de grønne.
 *   F1-5  et bevis er ikke bundet til formål eller innhold (web-økt, tale-økt og innrullering godtar samme signatur; et bevis kan innrullere en FREMMED nøkkel)
 *   F10-1 én signatur fra en hvilken som helst eier-enhet kan re-nøkle en ANNEN eksisterende rad (også en nøkkelløs seed-rad) i `observe`; fiksrunde 1: heller ikke enhetens EGEN rad (en eksisterende rad krever alltid eierens billett)
 *   F10-4 revisjonen sier ikke hvilken enhet som gikk god, eller gammelt og nytt nøkkel-fingeravtrykk
 * Ekte embedded Postgres, ekte RLS (app-rolle), ekte Ed25519.
 */
const TENANT = "tenant-sf2p";
const PERSON = "person-sf2p";
const SPACE = "personal";

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let devices: DeviceService;
let grants: SessionGrantService;
let observe: DeviceEnrollmentService;
let channelAuthority: ChannelSessionAuthority;
let voiceAuthority: VoiceSessionAuthority;
const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
let counter = 0;

const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const fresh = (prefix: string): string => `${prefix}-${++counter}`;
/** Kanonisk nøkkelavtrykk for innrullering: SHA-256 av SPKI DER (ikke av PEM-teksten). */
const spkiDigest = (k: { publicKey: KeyObject }): string => createHash("sha256").update(createPublicKey(pem(k)).export({ type: "spki", format: "der" })).digest("hex");

/** Legger en enhet rett i databasen (admin) med eksplisitt type og kilde; `keyless` = nøkkelløs rad som seed-radene. */
async function addDevice(deviceId: string, kind: DeviceKind, source: DeviceKindSource = "trusted_provisioning", keyless = false): Promise<void> {
  const k = generateKeyPairSync("ed25519");
  keys.set(deviceId, k);
  await adminPool.query(
    `INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [deviceId, TENANT, PERSON, `label-${kind}`, keyless ? null : pem(k), kind, source]
  );
}

const row = async (deviceId: string): Promise<{ public_key_pem: string | null; device_kind: string; device_kind_source: string } | undefined> =>
  (await adminPool.query("SELECT public_key_pem, device_kind, device_kind_source FROM devices WHERE device_id = $1", [deviceId])).rows[0];
const audits = async (deviceId: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown> }>> =>
  (await adminPool.query("SELECT decision, reason, payload FROM audit_events WHERE device_id = $1 AND type = $2 ORDER BY audit_id", [deviceId, type])).rows;

/** Utsteder en challenge for formålet og signerer den med enhetens nøkkel i det delte, domeneseparerte formatet (`signDeviceProof`: samme funksjon som tjener og klienter bruker). */
function proofFor(deviceId: string, purpose: DeviceProofPurpose, enrolledKeySha256?: string): { challenge: string; signature: string } {
  const challenge = devices.issueChallenge(deviceId, purpose);
  const k = keys.get(deviceId) as ReturnType<typeof generateKeyPairSync>;
  return { challenge, signature: signDeviceProof(k.privateKey, { purpose, challenge, ...(enrolledKeySha256 !== undefined ? { enrolled_key_sha256: enrolledKeySha256 } : {}) }) };
}

const enrollRequest = (deviceId: string, newKey: ReturnType<typeof generateKeyPairSync>, enrollment: unknown): unknown => ({
  tenant_id: TENANT, person_id: PERSON, device: { device_id: deviceId, public_key_pem: pem(newKey) }, enrollment
});
const deviceProofEnrollment = (authorizingId: string, newKey: ReturnType<typeof generateKeyPairSync>): { kind: "device_proof"; authorizing_device_id: string; challenge: string; signature: string } => ({
  kind: "device_proof", authorizing_device_id: authorizingId, ...proofFor(authorizingId, "enroll", spkiDigest(newKey))
});
const evidence = (deviceId: string, proof: { challenge: string; signature: string }): Record<string, unknown> => ({
  person_id: PERSON, tenant_id: TENANT, device_id: deviceId, memory_space: SPACE, device_proof: proof
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf2p-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 8 });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf2p LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf2p");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SF2P', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'SF2P Person');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${PERSON}', '${TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf2p', '${TENANT}', '${SPACE}');`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf2p", password: "pw2" });
  devices = new DeviceService(appPool);
  grants = new SessionGrantService(appPool);
  observe = new DeviceEnrollmentService({ pool: appPool, devices, grants, channelBindingMode: "observe" });
  const deps = { pool: appPool, devices, sessions: new SessionService(appPool), identity: new IdentityService(appPool), grants };
  channelAuthority = new ChannelSessionAuthority(deps);
  voiceAuthority = new VoiceSessionAuthority(deps);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

describe("F1-5 (RØD PROBE): beviset er bundet til FORMÅL", () => {
  it("et bevis utstedt for `voice_session` gir avslag i /session/authorize", async () => {
    const a = fresh("dev-p1");
    await addDevice(a, "iphone");
    const result = await channelAuthority.authorize("mobile", evidence(a, proofFor(a, "voice_session")));
    expect(result).toEqual({ ok: false, reason: "device_proof_invalid" });
  });

  it("et bevis utstedt for `session` gir avslag i /voice/session/authorize", async () => {
    const a = fresh("dev-p2");
    await addDevice(a, "iphone");
    const result = await voiceAuthority.authorize(evidence(a, proofFor(a, "session")));
    expect(result).toEqual({ ok: false, reason: "device_proof_invalid" });
  });

  it("et bevis utstedt for `voice_session` gir avslag som innrulleringsbevis (en fanget tale-signatur kan ikke innrullere en nøkkel)", async () => {
    const a = fresh("dev-p3");
    await addDevice(a, "iphone");
    const attacker = generateKeyPairSync("ed25519");
    const stolen = proofFor(a, "voice_session");
    const result = await observe.enroll(enrollRequest(fresh("dev-p3-new"), attacker, { kind: "device_proof", authorizing_device_id: a, ...stolen }));
    expect(result).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
  });

  it("et bevis utstedt for `session` gir avslag som innrulleringsbevis", async () => {
    const a = fresh("dev-p4");
    await addDevice(a, "iphone");
    const attacker = generateKeyPairSync("ed25519");
    const result = await observe.enroll(enrollRequest(fresh("dev-p4-new"), attacker, { kind: "device_proof", authorizing_device_id: a, ...proofFor(a, "session") }));
    expect(result).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
  });
});

describe("F1-5 (RØD PROBE): beviset er bundet til INNHOLD (nøkkelen som innrulleres)", () => {
  it("et `enroll`-bevis signert for eierens nøkkel K1 kan ikke innrullere en FREMMED nøkkel K2", async () => {
    const a = fresh("dev-p5");
    await addDevice(a, "iphone");
    const ownersKey = generateKeyPairSync("ed25519");
    const attackerKey = generateKeyPairSync("ed25519");
    const proof = proofFor(a, "enroll", spkiDigest(ownersKey)); // eieren signerte for sin egen nøkkel
    const newId = fresh("dev-p5-new");
    const result = await observe.enroll(enrollRequest(newId, attackerKey, { kind: "device_proof", authorizing_device_id: a, ...proof }));
    expect(result).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect(await row(newId)).toBeUndefined(); // ingenting skrevet
  });

  it("KONTROLL: det samme beviset innrullerer nøkkelen det ble signert for (ny enhet)", async () => {
    const a = fresh("dev-p6");
    await addDevice(a, "iphone");
    const newKey = generateKeyPairSync("ed25519");
    const newId = fresh("dev-p6-new");
    const result = await observe.enroll(enrollRequest(newId, newKey, deviceProofEnrollment(a, newKey)));
    expect(result).toMatchObject({ ok: true, device_id: newId, rotated: false });
    expect((await row(newId))?.public_key_pem).toBe(pem(newKey));
  });
});

describe("F10-1 (RØD PROBE, standardmodus `observe`): én signatur kan ikke re-nøkle en eksisterende enhetsrad (verken en annen enhets eller enhetens egen)", () => {
  it("en lavtillits-enhet (Watch) kan ikke re-nøkle eierens iPhone (rad B beholder nøkkelen)", async () => {
    const watch = fresh("dev-p7-watch");
    const phone = fresh("dev-p7-phone");
    await addDevice(watch, "watch");
    await addDevice(phone, "iphone");
    const before = (await row(phone))?.public_key_pem;
    const attacker = generateKeyPairSync("ed25519");
    const result = await observe.enroll(enrollRequest(phone, attacker, deviceProofEnrollment(watch, attacker)));
    expect(result.ok).toBe(false);
    expect((await row(phone))?.public_key_pem).toBe(before);
  });

  it("selv en høytillits-enhet (verifisert iPhone) kan ikke re-nøkle en annen eksisterende rad med bare en signatur (krever eier-billett)", async () => {
    const a = fresh("dev-p8-a");
    const b = fresh("dev-p8-b");
    await addDevice(a, "iphone");
    await addDevice(b, "web_browser");
    const before = (await row(b))?.public_key_pem;
    const attacker = generateKeyPairSync("ed25519");
    const result = await observe.enroll(enrollRequest(b, attacker, deviceProofEnrollment(a, attacker)));
    expect(result.ok).toBe(false);
    expect((await row(b))?.public_key_pem).toBe(before);
  });

  it("en nøkkelløs seed-rad (som `dev-web`) kan ikke tas i bruk med en signatur fra en annen enhet", async () => {
    const watch = fresh("dev-p9-watch");
    const seed = fresh("dev-p9-seed");
    await addDevice(watch, "watch");
    await addDevice(seed, "web_browser", "trusted_provisioning", true);
    const attacker = generateKeyPairSync("ed25519");
    const result = await observe.enroll(enrollRequest(seed, attacker, deviceProofEnrollment(watch, attacker)));
    expect(result.ok).toBe(false);
    expect((await row(seed))?.public_key_pem).toBeNull();
  });

  it("en enhet kan IKKE bytte sin EGEN nøkkel med et bevis alene: en eksisterende rad krever eierens billett, og raden står uendret (nøkkel, type og kilde)", async () => {
    const a = fresh("dev-p10");
    await addDevice(a, "iphone");
    const before = await row(a);
    const newKey = generateKeyPairSync("ed25519");
    const result = await observe.enroll(enrollRequest(a, newKey, deviceProofEnrollment(a, newKey)));
    expect(result).toEqual({ ok: false, reason: "enrollment_ticket_required" });
    expect(await row(a)).toEqual(before);
    expect(await audits(a, "device.enrolled")).toHaveLength(0);
  });

  it("KONTROLL: eierens billett for raden bytter enhetens nøkkel (og beholder type og kilde når billetten ikke bærer type)", async () => {
    const a = fresh("dev-p10-ticket");
    await addDevice(a, "iphone");
    const newKey = generateKeyPairSync("ed25519");
    const t = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: a });
    const result = await observe.enroll(enrollRequest(a, newKey, { kind: "enrollment_ticket", ticket: t.ticket }));
    expect(result).toMatchObject({ ok: true, device_id: a, rotated: true });
    expect(await row(a)).toMatchObject({ public_key_pem: pem(newKey), device_kind: "iphone", device_kind_source: "trusted_provisioning" });
  });

  it("KONTROLL: en ny enhet kan fortsatt legges til av en eksisterende (blir `legacy_unknown`)", async () => {
    const a = fresh("dev-p11");
    await addDevice(a, "iphone");
    const newKey = generateKeyPairSync("ed25519");
    const newId = fresh("dev-p11-new");
    const result = await observe.enroll(enrollRequest(newId, newKey, deviceProofEnrollment(a, newKey)));
    expect(result).toMatchObject({ ok: true, device_id: newId, rotated: false });
    expect(await row(newId)).toMatchObject({ device_kind: "legacy_unknown", device_kind_source: "unclassified" });
  });

  it("KONTROLL: eier-billetten er fortsatt veien til å re-nøkle en annen rad (også en nøkkelløs seed-rad)", async () => {
    const seed = fresh("dev-p12-seed");
    await addDevice(seed, "web_browser", "trusted_provisioning", true);
    const newKey = generateKeyPairSync("ed25519");
    const t = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: seed, device_kind: "web_browser" });
    const result = await observe.enroll(enrollRequest(seed, newKey, { kind: "enrollment_ticket", ticket: t.ticket }));
    expect(result).toMatchObject({ ok: true, device_id: seed, rotated: false });
    expect((await row(seed))?.public_key_pem).toBe(pem(newKey));
  });
});

describe("F10-4 (RØD PROBE): revisjonssporet sier hvem som gikk god, hvilken rad som ble endret, og gammelt/nytt nøkkelavtrykk", () => {
  it("`device.enrolled` ved re-nøkling med eierens billett bærer authorizing_device_id = null (ingen enhet vitnet) og gammelt og nytt nøkkelavtrykk (aldri nøkkelmaterialet)", async () => {
    const a = fresh("dev-p13");
    await addDevice(a, "iphone");
    const oldPem = (await row(a))?.public_key_pem as string;
    const newKey = generateKeyPairSync("ed25519");
    const t = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: a, device_kind: "iphone" });
    const result = await observe.enroll(enrollRequest(a, newKey, { kind: "enrollment_ticket", ticket: t.ticket }));
    expect(result.ok).toBe(true);
    const payload = (await audits(a, "device.enrolled")).at(-1)?.payload ?? {};
    const fingerprint = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
    expect(payload["authorizing_device_id"]).toBeNull();
    expect(payload["previous_key_fingerprint"]).toBe(fingerprint(oldPem));
    expect(payload["new_key_fingerprint"]).toBe(fingerprint(pem(newKey)));
    expect(JSON.stringify(payload)).not.toContain("BEGIN PUBLIC KEY");
  });

  it("avslaget av et forsøk på egen nøkkelrotasjon med bevis bærer enheten som vitnet, gammelt og forsøkt nøkkelavtrykk (aldri nøkkelmaterialet), og ingen `device.enrolled` skrives", async () => {
    const a = fresh("dev-p13-denied");
    await addDevice(a, "iphone");
    const oldPem = (await row(a))?.public_key_pem as string;
    const newKey = generateKeyPairSync("ed25519");
    expect(await observe.enroll(enrollRequest(a, newKey, deviceProofEnrollment(a, newKey)))).toEqual({ ok: false, reason: "enrollment_ticket_required" });
    expect(await audits(a, "device.enrolled")).toHaveLength(0);
    const denied = (await audits(a, "device.enrollment_denied")).at(-1);
    expect(denied).toMatchObject({ decision: "DENY", reason: "enrollment_ticket_required" });
    const fingerprint = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
    expect(denied?.payload).toMatchObject({
      authorizing_device_id: a, previous_key_fingerprint: fingerprint(oldPem), attempted_key_fingerprint: fingerprint(pem(newKey))
    });
    expect(JSON.stringify(denied?.payload)).not.toContain("BEGIN PUBLIC KEY");
  });

  it("`device.enrolled` for en NY enhet via bevis peker på enheten som gikk god (og har ingen tidligere nøkkel)", async () => {
    const a = fresh("dev-p14");
    await addDevice(a, "iphone");
    const newKey = generateKeyPairSync("ed25519");
    const newId = fresh("dev-p14-new");
    expect((await observe.enroll(enrollRequest(newId, newKey, deviceProofEnrollment(a, newKey)))).ok).toBe(true);
    const payload = (await audits(newId, "device.enrolled")).at(-1)?.payload ?? {};
    expect(payload["authorizing_device_id"]).toBe(a);
    expect(payload["previous_key_fingerprint"]).toBeNull();
    expect(typeof payload["new_key_fingerprint"]).toBe("string");
  });
});

describe("F10-1 ledd (e) (RØD PROBE): gjennomgangen før `enforce` teller også rader som er re-nøklet via enhetsbevis, ikke bare `legacy_label`", () => {
  /** Historisk rad slik gammel kode i `observe` skrev den: en aktiv step-up-enhet med VERIFISERT kilde hvis siste innrullering var et `device_proof` som byttet nøkkel (uten `authorizing_device_id`). */
  async function seedHistoricRekey(deviceId: string): Promise<void> {
    await addDevice(deviceId, "iphone");
    await adminPool.query(
      `INSERT INTO audit_events (tenant_id, person_id, device_id, type, decision, payload) VALUES ($1, $2, $3, 'device.enrolled', 'ALLOW', $4::jsonb)`,
      [TENANT, PERSON, deviceId, JSON.stringify({ enrollment_method: "device_proof", rotated: true, revoked_grants: 0, device_kind: "iphone", device_kind_source: "trusted_provisioning" })]
    );
  }

  it("en aktiv step-up-rad hvis siste innrullering var en `device_proof`-rotasjon uten kjent egen-rotasjon telles; en ren, billett-innrullert rad telles ikke", async () => {
    const before = await devices.countUnreviewedStepUpDevices(TENANT);
    await addDevice(fresh("dev-p15-clean"), "iphone");
    expect(await devices.countUnreviewedStepUpDevices(TENANT)).toBe(before);
    await seedHistoricRekey(fresh("dev-p15-rekeyed"));
    expect(await devices.countUnreviewedStepUpDevices(TENANT)).toBe(before + 1);
  });

  it("en ny innrullering med billett rydder raden (telles ikke lenger)", async () => {
    const before = await devices.countUnreviewedStepUpDevices(TENANT);
    const id = fresh("dev-p16-rekeyed");
    await seedHistoricRekey(id);
    expect(await devices.countUnreviewedStepUpDevices(TENANT)).toBe(before + 1);
    const t = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: id, device_kind: "iphone" });
    expect((await observe.enroll(enrollRequest(id, generateKeyPairSync("ed25519"), { kind: "enrollment_ticket", ticket: t.ticket }))).ok).toBe(true);
    expect(await devices.countUnreviewedStepUpDevices(TENANT)).toBe(before);
  });
});
