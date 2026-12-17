import { createHash, generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_PROOF_PURPOSES, STEP_UP_DEVICE_KINDS, deviceKeyDigestFromPem, signDeviceProof, type DeviceKind, type DeviceProofPurpose } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, DeviceEnrollmentService, DeviceProofPurposeError, DeviceService, IdentityService, SessionGrantService, SessionService, VoiceSessionAuthority,
  createEnrollmentTicket, createPool, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SECFIX2: formåls- og innholdsbindingen av enhetsbeviset (F1-5) og re-nøklingsregelen (F10-1) mot de TRE ekte forbrukerne (`/session/authorize`, `/voice/session/authorize`, innrullering med enhetsbevis), ekte embedded Postgres, ekte RLS
 * (app-rolle) og ekte Ed25519. Det som er låst her (på toppen av de røde probene i `secfix2-probes.test.ts`):
 *   A  3x3-matrisen: kun beviset utstedt og signert for forbrukerens eget formål gir en økt/innrullering; alle seks andre kombinasjoner gir avslag OG brenner challengen (aldri gjenbrukbar mot riktig forbruker etterpå)
 *   B  det gamle formatet (signatur over den rå challenge-strengen) og en challenge uten lagret formål er ugyldige for alle tre; engangsbruk; feil enhet/person/tenant
 *   C  `issueChallenge` utsteder aldri uten et gyldig formål; `verifyChallenge` krever formål og (for `enroll`) nøkkelavtrykk
 *   D  E1: en eksisterende rad (en annen enhets, og fra fiksrunde 1 også enhetens EGEN) kan ikke re-nøkles med en signatur i NOEN modus; avslaget revideres med hvem, hvilken rad og avtrykk; billetten er veien; revisjonen av vellykket innrulling bærer avtrykkene
 *   E  tellingen før `enforce` (`countUnreviewedStepUpDevices`) tar også med rader som en annen enhets signatur har re-nøklet
 */
const TENANT = "tenant-sf2m";
const OTHER_TENANT = "tenant-sf2m-other";
const PERSON = "person-sf2m";
const OTHER_PERSON = "person-sf2m-other";
const SPACE = "personal";

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let devices: DeviceService;
let observe: DeviceEnrollmentService;
let enforce: DeviceEnrollmentService;
let plain: DeviceEnrollmentService;
let channelAuthority: ChannelSessionAuthority;
let voiceAuthority: VoiceSessionAuthority;
const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
let counter = 0;

type KeyPair = ReturnType<typeof generateKeyPairSync>;
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const fresh = (prefix: string): string => `${prefix}-${++counter}`;
const fingerprint = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

async function addDevice(deviceId: string, kind: DeviceKind = "web_browser", opts: { source?: string; keyless?: boolean; person?: string; tenant?: string } = {}): Promise<KeyPair> {
  const k = generateKeyPairSync("ed25519");
  keys.set(deviceId, k);
  await adminPool.query(
    `INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [deviceId, opts.tenant ?? TENANT, opts.person ?? PERSON, `label-${kind}`, opts.keyless === true ? null : pem(k), kind, kind === "legacy_unknown" ? "unclassified" : (opts.source ?? "trusted_provisioning")]
  );
  return k;
}
const keyOf = async (deviceId: string): Promise<string | null> => ((await adminPool.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [deviceId])).rows[0]?.public_key_pem as string | null | undefined)?.trim() ?? null;
const audits = async (deviceId: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown> }>> =>
  (await adminPool.query("SELECT decision, reason, payload FROM audit_events WHERE device_id = $1 AND type = $2 ORDER BY audit_id", [deviceId, type])).rows;

type Proof = { challenge: string; signature: string };
/** Utsteder en challenge for `issuedFor` og signerer meldingen for `signedFor` (normalt det samme) med enhetens nøkkel. `enrolled` er nøkkelen en `enroll`-signatur dekker. */
function proofFor(deviceId: string, issuedFor: DeviceProofPurpose, signedFor: DeviceProofPurpose = issuedFor, enrolled?: KeyPair): Proof {
  const challenge = devices.issueChallenge(deviceId, issuedFor);
  const k = keys.get(deviceId) as KeyPair;
  return {
    challenge,
    signature: signDeviceProof(k.privateKey, signedFor === "enroll" ? { purpose: signedFor, challenge, enrolled_key_sha256: deviceKeyDigestFromPem(pem(enrolled ?? generateKeyPairSync("ed25519"))) } : { purpose: signedFor, challenge })
  };
}
const evidence = (deviceId: string, proof: Proof, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  person_id: PERSON, tenant_id: TENANT, device_id: deviceId, memory_space: SPACE, device_proof: proof, ...over
});
const enrollRequest = (deviceId: string, newKey: KeyPair, enrollment: unknown, over: Record<string, unknown> = {}): unknown => ({
  tenant_id: TENANT, person_id: PERSON, device: { device_id: deviceId, public_key_pem: pem(newKey) }, enrollment, ...over
});

type Consumer = DeviceProofPurpose;
/** Forbrukeren `consumer` får beviset; `true` = økten/innrulleringen ble gitt. For `enroll` er det en NY enhet (og nøkkelen `newKey`) som innrulleres. */
async function consume(consumer: Consumer, deviceId: string, proof: Proof, newKey: KeyPair = generateKeyPairSync("ed25519")): Promise<boolean> {
  if (consumer === "session") return (await channelAuthority.authorize("web", evidence(deviceId, proof))).ok;
  if (consumer === "voice_session") return (await voiceAuthority.authorize(evidence(deviceId, proof))).ok;
  return (await observe.enroll(enrollRequest(fresh("dev-mx-new"), newKey, { kind: "device_proof", authorizing_device_id: deviceId, ...proof }))).ok;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf2m-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 8 });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf2m LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf2m");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SF2M', 'person'), ('${OTHER_TENANT}', 'SF2M other', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'SF2M Person'), ('${OTHER_PERSON}', 'SF2M Other');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${PERSON}', '${TENANT}'), ('${OTHER_PERSON}', '${TENANT}'), ('${OTHER_PERSON}', '${OTHER_TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf2m', '${TENANT}', '${SPACE}'), ('sp-sf2m-o', '${OTHER_TENANT}', '${SPACE}');`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf2m", password: "pw2" });
  devices = new DeviceService(appPool);
  const grants = new SessionGrantService(appPool);
  observe = new DeviceEnrollmentService({ pool: appPool, devices, grants, channelBindingMode: "observe" });
  enforce = new DeviceEnrollmentService({ pool: appPool, devices, grants, channelBindingMode: "enforce" });
  plain = new DeviceEnrollmentService({ pool: appPool, devices, grants });
  const deps = { pool: appPool, devices, sessions: new SessionService(appPool), identity: new IdentityService(appPool), grants };
  channelAuthority = new ChannelSessionAuthority(deps);
  voiceAuthority = new VoiceSessionAuthority(deps);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

describe("A: 3x3-matrisen (utstedt/signert for X, presentert for Y) mot de tre ekte forbrukerne", () => {
  for (const signedFor of DEVICE_PROOF_PURPOSES) {
    for (const consumer of DEVICE_PROOF_PURPOSES) {
      const allowed = signedFor === consumer;
      it(`bevis for «${signedFor}» presentert for «${consumer}»: ${allowed ? "GIR økt/innrullering (kontroll), og kan ikke gjenbrukes" : "AVSLÅS og brenner challengen"}`, async () => {
        const id = fresh(`dev-mx-${signedFor}-${consumer}`);
        await addDevice(id);
        const newKey = generateKeyPairSync("ed25519");
        const proof = proofFor(id, signedFor, signedFor, newKey);
        expect(await consume(consumer, id, proof, newKey), `${signedFor} -> ${consumer}`).toBe(allowed);
        // Uansett utfall er challengen brukt opp: samme (challenge, signatur) kan aldri brukes en gang til, heller ikke mot forbrukeren den ble utstedt for.
        expect(await consume(signedFor, id, proof, newKey), `replay ${signedFor} -> ${signedFor}`).toBe(false);
      });
    }
  }

  it("en challenge UTSTEDT for ett formål men SIGNERT for et annet (signaturen passer forbrukeren) avslås: formålet er bestemt ved utstedelsen, ikke av klientens signatur", async () => {
    for (const issuedFor of DEVICE_PROOF_PURPOSES) {
      for (const signedFor of DEVICE_PROOF_PURPOSES) {
        if (issuedFor === signedFor) continue;
        const id = fresh(`dev-mx-mixed-${issuedFor}-${signedFor}`);
        await addDevice(id);
        const newKey = generateKeyPairSync("ed25519");
        // Forbrukeren er den signaturen er laget for; challengen ble derimot utstedt for et annet formål.
        expect(await consume(signedFor, id, proofFor(id, issuedFor, signedFor, newKey), newKey), `utstedt ${issuedFor}, signert ${signedFor}`).toBe(false);
      }
    }
  });
});

describe("B: gammelt format, formålsløs challenge, engangsbruk og feil enhet/person/tenant", () => {
  it("en signatur over den RÅ challenge-strengen (formatet før WP-SECFIX2) er ugyldig for alle tre forbrukerne, selv med riktig formål utstedt", async () => {
    for (const consumer of DEVICE_PROOF_PURPOSES) {
      const id = fresh(`dev-raw-${consumer}`);
      await addDevice(id);
      const challenge = devices.issueChallenge(id, consumer);
      const raw = nodeSign(null, Buffer.from(challenge, "utf8"), (keys.get(id) as KeyPair).privateKey).toString("base64");
      expect(await consume(consumer, id, { challenge, signature: raw }), consumer).toBe(false);
    }
  });

  it("en challenge UTEN lagret formål (en oppføring som gammel kode kunne laget) er ugyldig for alle tre forbrukerne, uansett hvilken melding som er signert", async () => {
    const challenges = (devices as unknown as { challenges: Map<string, { device_id: string; expires: number }> }).challenges;
    for (const consumer of DEVICE_PROOF_PURPOSES) {
      for (const signedFor of ["raw", ...DEVICE_PROOF_PURPOSES] as const) {
        const id = fresh(`dev-legacy-${consumer}-${signedFor}`);
        await addDevice(id);
        const challenge = `chal-legacy-${counter}`;
        challenges.set(challenge, { device_id: id, expires: Date.now() + 60_000 });
        const k = keys.get(id) as KeyPair;
        const newKey = generateKeyPairSync("ed25519");
        const signature = signedFor === "raw"
          ? nodeSign(null, Buffer.from(challenge, "utf8"), k.privateKey).toString("base64")
          : signDeviceProof(k.privateKey, signedFor === "enroll" ? { purpose: signedFor, challenge, enrolled_key_sha256: deviceKeyDigestFromPem(pem(newKey)) } : { purpose: signedFor, challenge });
        expect(await consume(consumer, id, { challenge, signature }, newKey), `${consumer} med ${signedFor}-signatur`).toBe(false);
        expect(challenges.has(challenge), "oppføringen er brukt opp").toBe(false);
      }
    }
  });

  it("riktig formål, men en annen ENHETS challenge, en annen PERSON eller en annen TENANT gir avslag (og en annen enhets challenge brennes ikke av feil enhet)", async () => {
    const a = fresh("dev-xd-a");
    const b = fresh("dev-xd-b");
    await addDevice(a);
    await addDevice(b);
    // enhet A sin challenge presentert for enhet B: avslag, og A sin challenge er IKKE brukt opp (avslaget kom fra feil enhet)
    const proofA = proofFor(a, "session");
    expect((await channelAuthority.authorize("web", evidence(b, proofA))).ok).toBe(false);
    expect((await channelAuthority.authorize("web", evidence(a, proofA))).ok, "A kan fortsatt bruke sin egen challenge").toBe(true);
    // B signerer en challenge utstedt for B, men påstår at enheten er A
    const challengeB = devices.issueChallenge(b, "session");
    const signedByB = signDeviceProof((keys.get(b) as KeyPair).privateKey, { purpose: "session", challenge: challengeB });
    expect((await channelAuthority.authorize("web", evidence(a, { challenge: challengeB, signature: signedByB }))).ok).toBe(false);
    // en enhet som tilhører en ANNEN person (i samme tenant) kan ikke bevise seg som `PERSON`
    const foreign = fresh("dev-xd-foreign");
    await addDevice(foreign, "web_browser", { person: OTHER_PERSON });
    expect((await channelAuthority.authorize("web", evidence(foreign, proofFor(foreign, "session")))).ok, "annen person").toBe(false);
    expect((await voiceAuthority.authorize(evidence(foreign, proofFor(foreign, "voice_session")))).ok, "annen person (tale)").toBe(false);
    // en enhet i en ANNEN tenant kan ikke bevise seg i `TENANT`
    const elsewhere = fresh("dev-xd-tenant");
    await addDevice(elsewhere, "web_browser", { person: OTHER_PERSON, tenant: OTHER_TENANT });
    expect((await channelAuthority.authorize("web", evidence(elsewhere, proofFor(elsewhere, "session")))).ok, "annen tenant").toBe(false);
    // og et innrullingsbevis fra en annen persons enhet kan ikke innrullere en enhet for `PERSON`
    const newKey = generateKeyPairSync("ed25519");
    const result = await observe.enroll(enrollRequest(fresh("dev-xd-new"), newKey, { kind: "device_proof", authorizing_device_id: foreign, ...proofFor(foreign, "enroll", "enroll", newKey) }));
    expect(result).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
  });

  it("en utløpt challenge og en challenge som aldri er utstedt gir avslag (formålet redder dem ikke)", async () => {
    const id = fresh("dev-expired");
    await addDevice(id);
    const challenges = (devices as unknown as { challenges: Map<string, { device_id: string; purpose: DeviceProofPurpose; expires: number }> }).challenges;
    const expired = "chal-expired-1";
    challenges.set(expired, { device_id: id, purpose: "session", expires: Date.now() - 1 });
    const signature = signDeviceProof((keys.get(id) as KeyPair).privateKey, { purpose: "session", challenge: expired });
    expect((await channelAuthority.authorize("web", evidence(id, { challenge: expired, signature }))).ok).toBe(false);
    const never = "chal-never-issued";
    const signatureNever = signDeviceProof((keys.get(id) as KeyPair).privateKey, { purpose: "session", challenge: never });
    expect((await channelAuthority.authorize("web", evidence(id, { challenge: never, signature: signatureNever }))).ok).toBe(false);
  });
});

describe("C: issueChallenge og verifyChallenge på tjenestenivå", () => {
  it("issueChallenge utsteder ALDRI uten et gyldig formål (kaster DeviceProofPurposeError)", () => {
    const id = fresh("dev-c-issue");
    for (const bad of [undefined, null, "", "Session", "SESSION", "login", "session ", "toString", "__proto__", 7, ["session"], { purpose: "session" }]) {
      expect(() => devices.issueChallenge(id, bad as never), String(bad)).toThrow(DeviceProofPurposeError);
    }
    for (const purpose of DEVICE_PROOF_PURPOSES) expect(devices.issueChallenge(id, purpose)).toMatch(/^chal-[0-9a-f-]{36}$/);
  });

  it("verifyChallenge: manglende/feil binding gir null og brenner challengen; enroll uten eller med feil nøkkelavtrykk gir null; session/voice med avtrykk gir null", async () => {
    const id = fresh("dev-c-verify");
    await addDevice(id);
    const k = keys.get(id) as KeyPair;
    const newKey = generateKeyPairSync("ed25519");
    const digest = deviceKeyDigestFromPem(pem(newKey));
    const verify = (challenge: string, signature: string, binding: unknown): Promise<string | null> => devices.verifyChallenge(TENANT, id, challenge, signature, binding as never, PERSON);
    const sig = (challenge: string, purpose: DeviceProofPurpose, d?: string): string => signDeviceProof(k.privateKey, { purpose, challenge, ...(d !== undefined ? { enrolled_key_sha256: d } : {}) });

    let c = devices.issueChallenge(id, "session");
    expect(await verify(c, sig(c, "session"), undefined), "binding mangler").toBeNull();
    c = devices.issueChallenge(id, "session");
    expect(await verify(c, sig(c, "session"), { purpose: "bogus" }), "ukjent formål i binding").toBeNull();
    c = devices.issueChallenge(id, "session");
    expect(await verify(c, sig(c, "session"), { purpose: "session", enrolled_key_sha256: digest }), "session med avtrykk").toBeNull();
    c = devices.issueChallenge(id, "voice_session");
    expect(await verify(c, sig(c, "voice_session"), { purpose: "voice_session", enrolled_key_sha256: digest }), "voice med avtrykk").toBeNull();
    c = devices.issueChallenge(id, "enroll");
    expect(await verify(c, sig(c, "enroll", digest), { purpose: "enroll" }), "enroll uten avtrykk").toBeNull();
    c = devices.issueChallenge(id, "enroll");
    expect(await verify(c, sig(c, "enroll", digest), { purpose: "enroll", enrolled_key_sha256: deviceKeyDigestFromPem(pem(generateKeyPairSync("ed25519"))) }), "enroll med feil avtrykk").toBeNull();
    c = devices.issueChallenge(id, "enroll");
    expect(await verify(c, sig(c, "enroll", digest), { purpose: "enroll", enrolled_key_sha256: digest.toUpperCase() }), "enroll med store bokstaver").toBeNull();
    // kontroller: riktig binding gir avtrykket av nøkkelen som faktisk verifiserte (aldri null)
    c = devices.issueChallenge(id, "enroll");
    expect(await verify(c, sig(c, "enroll", digest), { purpose: "enroll", enrolled_key_sha256: digest })).toBe(fingerprint(pem(k)));
    c = devices.issueChallenge(id, "session");
    expect(await verify(c, sig(c, "session"), { purpose: "session" })).toBe(fingerprint(pem(k)));
  });

  it("det gamle kallet uten binding (signaturen i femte posisjon, personId i sjette) gir null: aldri en stille aksept", async () => {
    const id = fresh("dev-c-oldcall");
    await addDevice(id);
    const c = devices.issueChallenge(id, "session");
    const signature = signDeviceProof((keys.get(id) as KeyPair).privateKey, { purpose: "session", challenge: c });
    const oldStyle = devices.verifyChallenge as unknown as (...args: unknown[]) => Promise<string | null>;
    expect(await oldStyle.call(devices, TENANT, id, c, signature, PERSON)).toBeNull();
  });

  it("beviset er bundet til den PÅSTÅTTE personen og tenanten, direkte på tjenesten (uavhengig av autoritetens senere radlås): feil person, feil tenant eller en annen persons rad gir null; riktig person gir avtrykket", async () => {
    const mine = fresh("dev-c-bind-mine");
    const foreign = fresh("dev-c-bind-foreign");
    const elsewhere = fresh("dev-c-bind-tenant");
    const mineKey = await addDevice(mine);
    const foreignKey = await addDevice(foreign, "web_browser", { person: OTHER_PERSON });
    await addDevice(elsewhere, "web_browser", { person: OTHER_PERSON, tenant: OTHER_TENANT });
    const attempt = (deviceId: string, tenant: string, person: string | undefined): Promise<string | null> => {
      const c = devices.issueChallenge(deviceId, "session");
      const signature = signDeviceProof((keys.get(deviceId) as KeyPair).privateKey, { purpose: "session", challenge: c });
      return devices.verifyChallenge(tenant, deviceId, c, signature, { purpose: "session" }, person);
    };
    expect(await attempt(foreign, TENANT, PERSON), "enhet hos en annen person, påstått som PERSON").toBeNull();
    expect(await attempt(foreign, TENANT, OTHER_PERSON), "samme enhet med riktig person").toBe(fingerprint(pem(foreignKey)));
    expect(await attempt(elsewhere, TENANT, OTHER_PERSON), "enhet i en annen tenant").toBeNull();
    expect(await attempt(elsewhere, OTHER_TENANT, PERSON), "riktig tenant, men feil person").toBeNull();
    expect(await attempt(mine, TENANT, OTHER_PERSON), "egen enhet påstått som en annen person").toBeNull();
    expect(await attempt(mine, TENANT, PERSON), "egen enhet, riktig person").toBe(fingerprint(pem(mineKey)));
  });
});

describe("D: F10-1 (E1) - en eksisterende rad (også enhetens egen) kan ikke re-nøkles med en signatur, i noen modus", () => {
  const services = [["observe", (): DeviceEnrollmentService => observe], ["enforce", (): DeviceEnrollmentService => enforce], ["standard (uten modus)", (): DeviceEnrollmentService => plain]] as const;

  for (const [label, svcOf] of services) {
    it(`${label}: verifisert iPhone mot en annen rad med nøkkel og mot en nøkkelløs seed-rad gir enrollment_ticket_required; revisjonen sier hvem, hvilken rad og avtrykkene (aldri nøkkelmaterialet)`, async () => {
      const svc = svcOf();
      const phone = fresh("dev-e1-phone");
      const web = fresh("dev-e1-web");
      const seed = fresh("dev-e1-seed");
      await addDevice(phone, "iphone", { source: "enrollment_ticket" });
      await addDevice(web, "web_browser", { source: "enrollment_ticket" });
      await addDevice(seed, "web_browser", { source: "trusted_provisioning", keyless: true });
      const webBefore = await keyOf(web);
      const webPemAsStored = pem(keys.get(web) as KeyPair); // avtrykket regnes over PEM-teksten slik den står i databasen (med avsluttende linjeskift)
      const attacker = generateKeyPairSync("ed25519");
      for (const target of [web, seed]) {
        const result = await svc.enroll(enrollRequest(target, attacker, { kind: "device_proof", authorizing_device_id: phone, ...proofFor(phone, "enroll", "enroll", attacker) }));
        expect(result, `${label} -> ${target}`).toEqual({ ok: false, reason: "enrollment_ticket_required" });
      }
      expect(await keyOf(web)).toBe(webBefore);
      expect(await keyOf(seed)).toBeNull();
      expect(await audits(web, "device.enrolled")).toHaveLength(0);
      const [denied] = await audits(web, "device.enrollment_denied");
      expect(denied).toMatchObject({ decision: "DENY", reason: "enrollment_ticket_required" });
      expect(denied?.payload).toMatchObject({
        rule: "device_proof_existing_row", authorizing_device_id: phone, authorizing_device_kind: "iphone", target_device_kind: "web_browser", target_had_key: true,
        previous_key_fingerprint: fingerprint(webPemAsStored), attempted_key_fingerprint: fingerprint(pem(attacker))
      });
      const [deniedSeed] = await audits(seed, "device.enrollment_denied");
      expect(deniedSeed?.payload).toMatchObject({ target_had_key: false, previous_key_fingerprint: null, attempted_key_fingerprint: fingerprint(pem(attacker)) });
      expect(JSON.stringify(denied?.payload)).not.toContain("BEGIN PUBLIC KEY");
    });
  }

  it("signaturen er brukt opp etter avslaget (replay mot samme rad eller en NY enhet feiler), en NY enhet virker fortsatt i alle moduser, og enhetens EGEN rad krever billett i alle moduser (nøkkelen står uendret)", async () => {
    const phone = fresh("dev-e1-ok-phone");
    const web = fresh("dev-e1-ok-web");
    await addDevice(phone, "iphone", { source: "enrollment_ticket" });
    await addDevice(web, "web_browser", { source: "enrollment_ticket" });
    const attacker = generateKeyPairSync("ed25519");
    const proof = proofFor(phone, "enroll", "enroll", attacker);
    expect((await observe.enroll(enrollRequest(web, attacker, { kind: "device_proof", authorizing_device_id: phone, ...proof }))).ok).toBe(false);
    const replay = await observe.enroll(enrollRequest(fresh("dev-e1-replay-new"), attacker, { kind: "device_proof", authorizing_device_id: phone, ...proof }));
    expect(replay).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });

    const webBefore = await keyOf(web);
    for (const [label, svc] of [["observe", observe], ["enforce", enforce], ["standard", plain]] as const) {
      const brandNew = fresh(`dev-e1-new-${label}`);
      const newKey = generateKeyPairSync("ed25519");
      expect(await svc.enroll(enrollRequest(brandNew, newKey, { kind: "device_proof", authorizing_device_id: phone, ...proofFor(phone, "enroll", "enroll", newKey) })), `${label}: ny enhet`).toEqual({ ok: true, device_id: brandNew, rotated: false, revoked_grants: 0 });
      expect(await keyOf(brandNew)).toBe(pem(newKey).trim());
      // en eksisterende rad krever eierens billett, også enhetens EGEN rad (ingen unntak, uansett modus)
      const own = generateKeyPairSync("ed25519");
      const result = await svc.enroll(enrollRequest(web, own, { kind: "device_proof", authorizing_device_id: web, ...proofFor(web, "enroll", "enroll", own) }));
      expect(result, `${label}: egen rotasjon`).toEqual({ ok: false, reason: "enrollment_ticket_required" });
      expect(await keyOf(web), `${label}: nøkkelen er uendret`).toBe(webBefore);
    }
    expect(await audits(web, "device.enrolled")).toHaveLength(0);
  });

  it("en enhet som tilhører en ANNEN person eller tenant kan ikke overtas (`device_owned_by_other_principal`), og en TILBAKEKALT rad gir `device_revoked` (ikke billettkravet)", async () => {
    const phone = fresh("dev-e1-x-phone");
    await addDevice(phone, "iphone", { source: "enrollment_ticket" });
    const foreign = fresh("dev-e1-x-foreign");
    const foreignKey = await addDevice(foreign, "web_browser", { person: OTHER_PERSON });
    const elsewhere = fresh("dev-e1-x-tenant");
    const elsewhereKey = await addDevice(elsewhere, "web_browser", { person: OTHER_PERSON, tenant: OTHER_TENANT });
    const revoked = fresh("dev-e1-x-revoked");
    await addDevice(revoked, "web_browser");
    await adminPool.query("UPDATE devices SET revoked_at = now() WHERE device_id = $1", [revoked]);
    for (const [target, reason] of [[foreign, "device_owned_by_other_principal"], [elsewhere, "device_owned_by_other_principal"], [revoked, "device_revoked"]] as const) {
      const attacker = generateKeyPairSync("ed25519");
      expect(await observe.enroll(enrollRequest(target, attacker, { kind: "device_proof", authorizing_device_id: phone, ...proofFor(phone, "enroll", "enroll", attacker) })), target).toEqual({ ok: false, reason });
    }
    expect(await keyOf(foreign)).toBe(pem(foreignKey).trim());
    expect(await keyOf(elsewhere)).toBe(pem(elsewhereKey).trim());
  });

  it("eierens billett for nettopp raden er veien: den re-nøkler en rad med nøkkel og tar i bruk en nøkkelløs seed-rad; revisjonen sier at ingen enhet vitnet (authorizing_device_id null) og bærer avtrykkene", async () => {
    const web = fresh("dev-e1-t-web");
    const seed = fresh("dev-e1-t-seed");
    await addDevice(web, "web_browser", { source: "enrollment_ticket" });
    await addDevice(seed, "web_browser", { keyless: true });
    const webBefore = pem(keys.get(web) as KeyPair); // PEM-teksten slik den står i databasen
    const webNew = generateKeyPairSync("ed25519");
    const seedNew = generateKeyPairSync("ed25519");
    const t1 = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: web, device_kind: "web_browser" });
    const t2 = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: seed, device_kind: "web_browser" });
    expect(await observe.enroll(enrollRequest(web, webNew, { kind: "enrollment_ticket", ticket: t1.ticket }))).toEqual({ ok: true, device_id: web, rotated: true, revoked_grants: 0 });
    expect(await observe.enroll(enrollRequest(seed, seedNew, { kind: "enrollment_ticket", ticket: t2.ticket }))).toEqual({ ok: true, device_id: seed, rotated: false, revoked_grants: 0 });
    const [rekeyed] = (await audits(web, "device.enrolled")).slice(-1);
    expect(rekeyed?.payload).toMatchObject({ enrollment_method: "enrollment_ticket", authorizing_device_id: null, previous_key_fingerprint: fingerprint(webBefore), new_key_fingerprint: fingerprint(pem(webNew)) });
    const [taken] = (await audits(seed, "device.enrolled")).slice(-1);
    expect(taken?.payload).toMatchObject({ enrollment_method: "enrollment_ticket", authorizing_device_id: null, previous_key_fingerprint: null, new_key_fingerprint: fingerprint(pem(seedNew)) });
    // en billett for en ANNEN rad gjelder ikke
    const wrong = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: seed, device_kind: "web_browser" });
    expect(await observe.enroll(enrollRequest(web, generateKeyPairSync("ed25519"), { kind: "enrollment_ticket", ticket: wrong.ticket }))).toEqual({ ok: false, reason: "enrollment_ticket_invalid" });
  });

  it("revisjonen av et avslått forsøk på egen rotasjon har authorizing_device_id lik raden selv, og avtrykkene er SHA-256 av PEM-teksten (ikke redigert bort av revisjonsskriveren); ingen `device.enrolled` skrives og nøkkelen er uendret", async () => {
    const a = fresh("dev-e1-self");
    const before = pem(await addDevice(a, "iphone"));
    const next = generateKeyPairSync("ed25519");
    expect(await observe.enroll(enrollRequest(a, next, { kind: "device_proof", authorizing_device_id: a, ...proofFor(a, "enroll", "enroll", next) }))).toEqual({ ok: false, reason: "enrollment_ticket_required" });
    expect(await audits(a, "device.enrolled")).toHaveLength(0);
    expect(await keyOf(a)).toBe(before.trim());
    const [row] = (await audits(a, "device.enrollment_denied")).slice(-1);
    expect(row).toMatchObject({ decision: "DENY", reason: "enrollment_ticket_required" });
    expect(row?.payload).toMatchObject({
      rule: "device_proof_existing_row", authorizing_device_id: a, target_had_key: true,
      previous_key_fingerprint: fingerprint(before), attempted_key_fingerprint: fingerprint(pem(next))
    });
    expect(String(row?.payload["previous_key_fingerprint"])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("E: tellingen før `enforce` (countUnreviewedStepUpDevices) tar med rader en annen enhets signatur har re-nøklet", () => {
  /** En historisk innrullingshendelse slik gammel kode skrev den (uten authorizing_device_id) eller ny kode (med). `tenant` styrer hvilken tenant raden og hendelsen hører til. */
  async function event(deviceId: string, payload: Record<string, unknown>, tenant: string = TENANT, person: string = PERSON): Promise<void> {
    await adminPool.query(`INSERT INTO audit_events (tenant_id, person_id, device_id, type, decision, payload) VALUES ($1, $2, $3, 'device.enrolled', 'ALLOW', $4::jsonb)`, [tenant, person, deviceId, JSON.stringify(payload)]);
  }
  const proofEvent = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ enrollment_method: "device_proof", rotated: true, revoked_grants: 0, ...extra });
  const ticketEvent = { enrollment_method: "enrollment_ticket", rotated: true, revoked_grants: 0, authorizing_device_id: null };
  const count = (tenant: string = TENANT): Promise<number> => devices.countUnreviewedStepUpDevices(tenant);

  it("teller: rad hvis siste innrullering var en ANNEN enhets device_proof (uten authorizing_device_id = historisk, eller med en annen enhet) - også en nøkkelløs seed-rad som ble tatt i bruk (rotated=false)", async () => {
    const n0 = await count();
    const historic = fresh("dev-n-historic");
    await addDevice(historic, "iphone");
    await event(historic, proofEvent());
    expect(await count()).toBe(n0 + 1);
    const foreign = fresh("dev-n-foreign");
    await addDevice(foreign, "mac");
    await event(foreign, proofEvent({ authorizing_device_id: historic }));
    expect(await count()).toBe(n0 + 2);
    const seed = fresh("dev-n-seed");
    await addDevice(seed, "web_browser");
    await event(seed, proofEvent({ rotated: false }));
    expect(await count()).toBe(n0 + 3);
  });

  it("teller IKKE: egen rotasjon (authorizing_device_id lik raden), billett-innrullering, en type uten step-up-kanal, en tilbakekalt rad, en annen tenant, og en rad uten innrulleringshendelse", async () => {
    const n0 = await count();
    const own = fresh("dev-n-own");
    await addDevice(own, "iphone");
    await event(own, proofEvent({ authorizing_device_id: own }));
    const ticket = fresh("dev-n-ticket");
    await addDevice(ticket, "iphone");
    await event(ticket, ticketEvent);
    const watch = fresh("dev-n-watch");
    await addDevice(watch, "watch");
    await event(watch, proofEvent());
    const revoked = fresh("dev-n-revoked");
    await addDevice(revoked, "iphone");
    await event(revoked, proofEvent());
    await adminPool.query("UPDATE devices SET revoked_at = now() WHERE device_id = $1", [revoked]);
    const other = fresh("dev-n-other");
    await addDevice(other, "iphone", { person: OTHER_PERSON, tenant: OTHER_TENANT });
    await event(other, proofEvent(), OTHER_TENANT, OTHER_PERSON);
    await addDevice(fresh("dev-n-none"), "iphone");
    expect(await count()).toBe(n0);
    expect(await count(OTHER_TENANT)).toBeGreaterThanOrEqual(1); // den andre tenantens rad telles der, aldri i vår
  });

  it("den SISTE hendelsen avgjør: billett etter en fremmed signatur rydder raden, og en fremmed signatur etter en billett setter den tilbake", async () => {
    const n0 = await count();
    const id = fresh("dev-n-latest");
    await addDevice(id, "iphone");
    await event(id, proofEvent());
    expect(await count()).toBe(n0 + 1);
    await event(id, ticketEvent);
    expect(await count()).toBe(n0);
    await event(id, proofEvent({ authorizing_device_id: "dev-somebody-else" }));
    expect(await count()).toBe(n0 + 1);
    await event(id, proofEvent({ authorizing_device_id: id }));
    expect(await count()).toBe(n0);
  });

  it("legacy_label teller som før, og en rad som oppfyller begge vilkår telles ÉN gang", async () => {
    const n0 = await count();
    const legacy = fresh("dev-n-legacy");
    await addDevice(legacy, "web_browser", { source: "legacy_label" });
    expect(await count()).toBe(n0 + 1);
    await event(legacy, proofEvent());
    expect(await count()).toBe(n0 + 1);
    await event(legacy, ticketEvent);
    expect(await count(), "kilden står fortsatt som legacy_label (kun en ekte billett-innrullering endrer den), så raden telles fortsatt").toBe(n0 + 1);
  });

  it("tellingen fanger raden som en ekte observe-innrullering faktisk skrev FØR fiksen, og ikke raden etter: nye avslag skriver ingen `device.enrolled`", async () => {
    const n0 = await count();
    const phone = fresh("dev-n-real-phone");
    const web = fresh("dev-n-real-web");
    await addDevice(phone, "iphone", { source: "enrollment_ticket" });
    await addDevice(web, "web_browser", { source: "enrollment_ticket" });
    const attacker = generateKeyPairSync("ed25519");
    expect((await observe.enroll(enrollRequest(web, attacker, { kind: "device_proof", authorizing_device_id: phone, ...proofFor(phone, "enroll", "enroll", attacker) }))).ok).toBe(false);
    expect(await count()).toBe(n0); // avslaget etterlot ingen re-nøklet rad
  });

  it("SQL-en eieren får i runbooken (§10) kjører mot det ekte skjemaet, og listen over rader en annen enhet har re-nøklet gir sammen med `legacy_label` NØYAKTIG tallet tjenesten gir (ingen drift mellom runbooken og koden)", async () => {
    const runbook = readFileSync(new URL("../../../docs/runbooks/WPSECFIX2_DEVICE_PROOF_PURPOSE.md", import.meta.url), "utf8");
    const statements = [...runbook.matchAll(/psql -U postgres -d jarvis -c \\\n\s*"([^"]+)"/g)].map((m) => m[1] as string);
    expect(statements, "runbooken har tre SQL-kommandoer (to revisjonsspørringer og listen over uvurderte rader)").toHaveLength(3);
    for (const sql of statements) await adminPool.query(sql);
    const listing = statements.find((s) => s.includes("FROM devices d")) as string;
    const reRekeyed = new Set(((await adminPool.query(listing)).rows as Array<{ tenant_id: string; device_id: string }>).filter((r) => r.tenant_id === TENANT).map((r) => r.device_id));
    const legacy = (await adminPool.query(
      `SELECT device_id FROM devices WHERE tenant_id = $1 AND revoked_at IS NULL AND device_kind_source = 'legacy_label' AND device_kind = ANY($2::text[])`, [TENANT, [...STEP_UP_DEVICE_KINDS]]
    )).rows.map((r) => (r as { device_id: string }).device_id);
    expect(reRekeyed.size, "testen har rader av begge slag, ellers sier sammenligningen ingenting").toBeGreaterThan(0);
    expect(legacy.length).toBeGreaterThan(0);
    expect(new Set([...reRekeyed, ...legacy]).size).toBe(await count());
  });
});
