import { createHash, generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEFAULT_DEVICE_TRUST_POLICY, DEVICE_ID_MAX_LENGTH, deviceKeyDigestFromPem, parseDeviceTrustPolicy, signDeviceProof, type IdentityContext } from "@jarvis/contracts";
import { DeviceEnrollmentService, DevicePostureService, DeviceService, DeviceTrustService, InvalidDeviceIdError, SessionGrantService, createEnrollmentTicket, fingerprintPem, withTenantTransaction } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, pemOf, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 2 (N-H1, delta-review): btree-radgrensen (ca. 2704 byte) gjenåpnet A-H1. En INKOMPRESSIBEL `device_id` på ca. 2669-2676 tegn kunne innrulles (`devices`-indeksene tok den) men ikke tilbakekalles (hendelsesskriveren feilet på `device_trust_events_device_idx`).
 * Byggerens lange testid-er var `x`-gjentakelser, som komprimeres i indekstuppelen og derfor aldri nådde grensen. Alle id-er her er INKOMPRESSIBLE (SHA-256-blokker i base64url, og tilfeldige kinesiske tegn med tre byte pr tegn), deterministiske (samme id hver gang).
 *  A. taket (512 tegn): ekte innrulling (billett og device_proof) av en id på maks lengde lykkes, og nedgradering, posture, signal i alle omfang og tilbakekalling virker (ASCII og 1536 byte).
 *  B. over taket: 513 og hele btree-vinduet 2640-2712 (og alt over) avvises som `malformed_request` FØR noe skrives (ingen enhet, ingen revisjon, billetten og utfordringen er ikke konsumert).
 *  C. `registerDeviceOn` (alle andre skrivere) avviser en ugyldig id før noe skrives.
 *  D. eldre enheter utover taket (opprettet før fiksen, rå SQL) kan fortsatt nedgraderes, få evidens, motta signaler og tilbakekalles: oppslag har bevisst ingen øvre grense (A-M2).
 *  E. restrisikoen er ÆRLIG dokumentert og målt: en eldre enhet i det smale vinduet kan ikke tilbakekalles via triggerstien; den manuelle nødveien (hendelsesskriveren slås av i én admin-transaksjon) virker. Kontrollen beviser at hjelperen er inkompressibel.
 *  F. (fiks-runde 3, N2-I3) en ENSLIG surrogat avvises i alle opprettelsesveier (billett, device_proof ny og autoriserende, `registerDeviceOn`, `registerDeviceTrusted`, `createEnrollmentTicket`) før noe skrives; et gyldig surrogatpar innrulles og kan tilbakekalles.
 */
const RUNBOOK = fileURLToPath(new URL("../../../docs/runbooks/WPMC4A_DEVICE_TRUST.md", import.meta.url));
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
const clock = Date.now();
const NUL = String.fromCharCode(0);
const POLICY = parseDeviceTrustPolicy({
  required_evidence: { A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method"] },
  min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "server_observed" },
  on_missing: { A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" },
  min_app_version: "2.0.0",
  min_os_version: { ios: "17.0" },
  evidence_ttl_ms: DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms
});

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix2dc");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix2dc");
  h = mc4aHelpers(db, "mc4afix2dc");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

/** Deterministisk, INKOMPRESSIBEL tekst: SHA-256-blokker i base64url (seks bit pr tegn, ingen gjentakelser). En `x`-gjentakelse komprimeres i indekstuppelen og når aldri btree-radgrensen. */
function incompressible(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  return out.slice(0, length);
}
/** Inkompressible tegn fra CJK-blokken (U+4E00 og oppover): hvert tegn er ÉN UTF-16-enhet og TRE byte i UTF-8, så `length` tegn er `3 * length` byte. */
function incompressibleWide(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) {
    const digest = createHash("sha256").update(`${seed}:${i}`).digest();
    for (let j = 0; j + 1 < digest.length && out.length < length; j += 2) out += String.fromCharCode(0x4e00 + ((((digest[j] as number) << 8) | (digest[j + 1] as number)) % 20_000));
  }
  return out;
}

/** Inkompressible SUPPLEMENTÆRE tegn: hvert er ett surrogatpar (to UTF-16-enheter) og fire byte i UTF-8, så `count` tegn er `2 * count` enheter og `4 * count` byte (taket telles i enheter, N2-I1). */
function incompressibleAstral(count: number, seed: string): string {
  let out = "";
  for (let i = 0; i < count; i += 1) out += String.fromCodePoint(0x20000 + (createHash("sha256").update(`${seed}:${i}`).digest().readUInt16BE(0) % 40_000));
  return out;
}

async function enrollTicket(cast: Cast, org: Org, deviceId: string, key = generateKeyPairSync("ed25519")): Promise<unknown> {
  const service = new DeviceEnrollmentService({ pool: app, devices: new DeviceService(app), grants: new SessionGrantService(app), channelBindingMode: "observe" });
  const ticket = await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_kind: "iphone" });
  return service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: deviceId, public_key_pem: pemOf(key) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
}

/** Alle veier som skriver `device_trust_events`/`device_posture_evidence` for en enhet: eier, posture, signal (enhet, person, tenant) og tilbakekalling gjennom den ELDRE koden; historikk og revisjon er hele og ubrutt. */
async function exerciseAllPaths(cast: Cast, org: Org, id: string): Promise<void> {
  const trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
  const posture = new DevicePostureService({ pool: app, trust, now: () => clock, rate: { max: 100_000, windowMs: 60_000 } });
  const ref = `person:${cast.person}`;
  const subject = { tenant_id: org.tenant, person_id: cast.person, device_id: id };
  expect(await trust.transition({ tenant_id: org.tenant, device_id: id, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ref })).toEqual({ ok: true, changed: true, from: "trusted", to: "limited" });
  expect(await trust.transition({ tenant_id: org.tenant, device_id: id, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: ref })).toEqual({ ok: true, changed: true, from: "limited", to: "trusted" });
  expect(await posture.recordClientReport(subject, { app_version: "1.0" })).toMatchObject({ ok: true, trust_changed: "limited" });
  expect(await posture.recordObserved(subject, [{ evidence_kind: "os_version", value: "ios:17.4" }])).toMatchObject({ ok: true });
  expect((await h.posture(org.tenant, id)).map((r) => r.evidence_kind).sort()).toEqual(["app_version", "os_version"]);
  expect(await trust.handle({ kind: "login_anomaly", tenant_id: org.tenant, scope: { kind: "device", device_id: id } })).toMatchObject({ unchanged: 1, restated: 1 });
  expect(await trust.handle({ kind: "stepup_anomaly", tenant_id: org.tenant, scope: { kind: "person", person_id: cast.person } })).toMatchObject({ downgraded: 1, unchanged: 1 });
  expect(await trust.handle({ kind: "org_tamper_suspected", tenant_id: org.tenant, scope: { kind: "tenant" } })).toMatchObject({ downgraded: 0, unchanged: 2 });
  expect(await h.state(id)).toBe("limited");
  expect(await withTenantTransaction(app, org.tenant, (client) => new DeviceService(app).revokeDeviceKeyOn(client, { tenant_id: org.tenant, device_id: id }, "test"))).toBe(true);
  expect(await h.row(id)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
  const chain = await h.expectConsistentChain(id);
  expect(chain.at(-1)).toMatchObject({ from_state: "limited", to_state: "revoked", device_id: id });
  expect(await h.audits(org.tenant, "device.trust_changed", id)).toHaveLength(chain.length);
}

describe("A: en id på maks lengde (512 tegn, inkompressibel) kan innrulles og tilbakekalles, og alle veier virker", () => {
  const CASES: Array<[string, (seed: string) => string]> = [
    ["512 ASCII-tegn (base64url)", (seed) => incompressible(DEVICE_ID_MAX_LENGTH, seed)],
    ["511 ASCII-tegn", (seed) => incompressible(DEVICE_ID_MAX_LENGTH - 1, seed)],
    ["512 tegn à tre byte (1536 byte i UTF-8)", (seed) => incompressibleWide(DEVICE_ID_MAX_LENGTH, seed)],
    ["256 supplementære tegn (512 UTF-16-enheter, 1024 byte; N2-I1)", (seed) => incompressibleAstral(256, seed)],
    ["511 CJK-tegn + 1 ASCII (512 enheter, 1534 byte; N2-I1)", (seed) => `${incompressibleWide(511, seed)}a`]
  ];
  for (const [label, make] of CASES) {
    it(`${label}: ekte innrulling (billett), og nedgradering, posture, signal (enhet, person, tenant) og tilbakekalling gjennom den eldre koden virker med historikk og revisjon`, async () => {
      const id = make(`a-${label}`);
      expect(id.length).toBeLessThanOrEqual(DEVICE_ID_MAX_LENGTH);
      if (label.includes("tre byte")) expect(Buffer.byteLength(id, "utf8")).toBe(3 * DEVICE_ID_MAX_LENGTH);
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      expect(await enrollTicket(cast, org, id)).toMatchObject({ ok: true, device_id: id });
      await exerciseAllPaths(cast, org, id);
    });
  }

  it("device_proof: en enhet med en 512-tegns id kan autorisere (og selv bli innrullet via) en annen 512-tegns enhet; begge kan tilbakekalles", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const first = incompressible(DEVICE_ID_MAX_LENGTH, "dp-first");
    const second = incompressibleWide(DEVICE_ID_MAX_LENGTH, "dp-second");
    const key = generateKeyPairSync("ed25519");
    expect(await enrollTicket(cast, org, first, key)).toMatchObject({ ok: true });
    const deviceService = new DeviceService(app);
    const service = new DeviceEnrollmentService({ pool: app, devices: deviceService, grants: new SessionGrantService(app), channelBindingMode: "observe" });
    // WP-SECFIX2 (F1-5): beviset er bundet til formålet `enroll` og til nøkkelen som innrulleres.
    const secondPem = pemOf(generateKeyPairSync("ed25519"));
    const challenge = deviceService.issueChallenge(first, "enroll");
    const signature = signDeviceProof(key.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(secondPem) });
    const result = await service.enroll({
      tenant_id: org.tenant, person_id: cast.person, device: { device_id: second, public_key_pem: secondPem },
      enrollment: { kind: "device_proof", authorizing_device_id: first, challenge, signature }
    });
    expect(result).toMatchObject({ ok: true, device_id: second });
    for (const id of [first, second]) {
      expect(await withTenantTransaction(app, org.tenant, (client) => deviceService.revokeDeviceKeyOn(client, { tenant_id: org.tenant, device_id: id }, "test")), id.slice(0, 8)).toBe(true);
      expect((await h.row(id)).revoked_at).not.toBeNull();
      expect((await h.expectConsistentChain(id)).at(-1)).toMatchObject({ to_state: "revoked" });
    }
  });
});

describe("B: over taket avvises innrullingen som malformed_request FØR noe skrives (513, hele btree-vinduet 2640-2712, og alt over)", () => {
  const LENGTHS = [513, 514, 600, 1000, 2000, ...Array.from({ length: 2712 - 2640 + 1 }, (_unused, i) => 2640 + i), 5000, 20_000, 65_000];

  it("ticket: hver lengde gir malformed_request; ingen enhet, ingen revisjonsrad, og billetten er IKKE konsumert (den virker fortsatt for en gyldig id)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const service = new DeviceEnrollmentService({ pool: app, devices: new DeviceService(app), grants: new SessionGrantService(app), channelBindingMode: "observe" });
    const ticket = await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_kind: "iphone" });
    const devicesBefore = await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant]);
    const auditsBefore = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant]);
    for (const length of LENGTHS) {
      for (const make of [incompressible, incompressibleWide]) {
        const id = make(length, `b-${length}`);
        const out = await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: id, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
        expect(out, `${length}`).toEqual({ ok: false, reason: "malformed_request" });
      }
    }
    expect(await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant])).toBe(devicesBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant])).toBe(auditsBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1 AND consumed_at IS NOT NULL", [org.tenant])).toBe(0);
    // billetten er intakt: samme billett virker for en gyldig id (maks lengde)
    const valid = incompressible(DEVICE_ID_MAX_LENGTH, "b-valid");
    expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: valid, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } })).toMatchObject({ ok: true, device_id: valid });
  });

  it("N2-I1 (fiks-runde 3): taket telles i UTF-16-ENHETER: 257 supplementære tegn (514 enheter, 1028 byte) og mer avvises som malformed_request FØR noe skrives, mens 256 (512 enheter) godtas med samme billett", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const service = new DeviceEnrollmentService({ pool: app, devices: new DeviceService(app), grants: new SessionGrantService(app), channelBindingMode: "observe" });
    const ticket = await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_kind: "iphone" });
    const devicesBefore = await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant]);
    const auditsBefore = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant]);
    for (const count of [257, 258, 300, 700, 5000]) {
      const id = incompressibleAstral(count, `b-astral-${count}`);
      expect(id.length, "to enheter pr tegn").toBe(2 * count);
      expect(Array.from(id).length, "men bare `count` kodepunkter: et tak i kodepunkter ville sluppet den inn").toBe(count);
      const out = await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: id, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
      expect(out, `${count}`).toEqual({ ok: false, reason: "malformed_request" });
    }
    expect(await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant])).toBe(devicesBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant])).toBe(auditsBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1 AND consumed_at IS NOT NULL", [org.tenant])).toBe(0);
    const ok = incompressibleAstral(256, "b-astral-ok");
    expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: ok, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } })).toMatchObject({ ok: true, device_id: ok });
  });

  it("device_proof: en for lang NY id eller en for lang AUTORISERENDE id gir malformed_request uten å bruke utfordringen opp (nonce) og uten revisjon", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const first = incompressible(DEVICE_ID_MAX_LENGTH, "bd-first");
    const key = generateKeyPairSync("ed25519");
    expect(await enrollTicket(cast, org, first, key)).toMatchObject({ ok: true });
    const deviceService = new DeviceService(app);
    const service = new DeviceEnrollmentService({ pool: app, devices: deviceService, grants: new SessionGrantService(app), channelBindingMode: "observe" });
    const shortPem = pemOf(generateKeyPairSync("ed25519"));
    const challenge = deviceService.issueChallenge(first, "enroll");
    const signature = signDeviceProof(key.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(shortPem) });
    const auditsBefore = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant]);
    for (const length of [513, 2669, 2676, 5000]) {
      const tooLong = incompressible(length, `bd-${length}`);
      expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: tooLong, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "device_proof", authorizing_device_id: first, challenge, signature } }), `ny ${length}`).toEqual({ ok: false, reason: "malformed_request" });
      expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: "ny-kort", public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "device_proof", authorizing_device_id: tooLong, challenge, signature } }), `autoriserende ${length}`).toEqual({ ok: false, reason: "malformed_request" });
    }
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant])).toBe(auditsBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1 AND device_id = 'ny-kort'", [org.tenant])).toBe(0);
    // utfordringen er ikke brukt opp: den samme (utfordring, signatur) virker for en gyldig forespørsel
    expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: "ny-kort", public_key_pem: shortPem }, enrollment: { kind: "device_proof", authorizing_device_id: first, challenge, signature } })).toMatchObject({ ok: true, device_id: "ny-kort" });
  });
});

describe("C: DeviceService.registerDeviceOn (alle andre skrivere) avviser en ugyldig id før noe skrives", () => {
  it("513 tegn, tom id og NUL kaster InvalidDeviceIdError uten enhet og uten revisjon; 512 tegn lykkes; registerDeviceTrusted har samme vakt", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const service = new DeviceService(app);
    const principal = { tenant_id: org.tenant, person_id: cast.person };
    const devicesBefore = await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant]);
    const auditsBefore = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant]);
    for (const bad of [incompressible(DEVICE_ID_MAX_LENGTH + 1, "c1"), incompressible(2672, "c2"), incompressible(5000, "c3"), "", `ab${NUL}cd`]) {
      await expect(withTenantTransaction(app, org.tenant, (client) => service.registerDeviceOn(client, principal, { device_id: bad, kind: "web", public_key_pem: pemOf(generateKeyPairSync("ed25519")) })), `${bad.length}`).rejects.toBeInstanceOf(InvalidDeviceIdError);
    }
    // registerDeviceTrusted bruker kun tenant og person fra identiteten
    const identity = { tenant_id: org.tenant, person_id: cast.person } as unknown as IdentityContext;
    await expect(service.registerDeviceTrusted(identity, { device_id: incompressible(513, "c4"), kind: "web", public_key_pem: pemOf(generateKeyPairSync("ed25519")) })).rejects.toBeInstanceOf(InvalidDeviceIdError);
    expect(await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant])).toBe(devicesBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant])).toBe(auditsBefore);
    const ok = incompressible(DEVICE_ID_MAX_LENGTH, "c-ok");
    expect(await withTenantTransaction(app, org.tenant, (client) => service.registerDeviceOn(client, principal, { device_id: ok, kind: "web", public_key_pem: pemOf(generateKeyPairSync("ed25519")) }))).toBe(true);
    expect(await h.state(ok)).toBe("trusted");
  });
});

describe("C2: eierens billett (`createEnrollmentTicket --device`) kan ikke innsnevres til en id innrullingen avviser", () => {
  it("513 tegn, tom id og NUL kaster InvalidDeviceIdError uten å skrive en billett; 512 tegn og ingen innsnevring virker", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const tickets = async (): Promise<number> => fx.count("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [org.tenant]);
    const before = await tickets();
    for (const bad of [incompressible(DEVICE_ID_MAX_LENGTH + 1, "t1"), incompressible(2672, "t2"), "", `a${NUL}b`]) {
      await expect(createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_id: bad, device_kind: "iphone" }), `${bad.length}`).rejects.toBeInstanceOf(InvalidDeviceIdError);
    }
    expect(await tickets()).toBe(before);
    const bound = incompressible(DEVICE_ID_MAX_LENGTH, "t-ok");
    const created = await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_id: bound, device_kind: "iphone" });
    await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_kind: "iphone" });
    expect(await tickets()).toBe(before + 2);
    // en billett innsnevret til en 512-tegns id kan brukes av nettopp den enheten
    const service = new DeviceEnrollmentService({ pool: app, devices: new DeviceService(app), grants: new SessionGrantService(app), channelBindingMode: "observe" });
    expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: bound, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: created.ticket } })).toMatchObject({ ok: true, device_id: bound });
  });
});

describe("F (N2-I3, fiks-runde 3): en ENSLIG surrogat avvises i ALLE opprettelsesveier før noe skrives (ikke HTTP 500 `invalid input syntax for type json`)", () => {
  const HIGH = String.fromCharCode(0xd800);
  const LOW = String.fromCharCode(0xdc00);
  const PAIR = String.fromCodePoint(0x1f600);
  const LONE = [`a${HIGH}b`, LOW, `x${LOW}${HIGH}y`, `${PAIR[0] as string}x${PAIR[1] as string}`, `${"q".repeat(511)}${HIGH}`];
  const counts = async (org: Org): Promise<{ devices: number; audits: number; consumed: number }> => ({
    devices: await fx.count("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [org.tenant]),
    audits: await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [org.tenant]),
    consumed: await fx.count("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1 AND consumed_at IS NOT NULL", [org.tenant])
  });

  it("ticket: hver id med en enslig surrogat gir malformed_request uten enhet, uten revisjonsrad og uten å bruke opp billetten; billetten virker fortsatt for et gyldig surrogatpar, som kan tilbakekalles", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const service = new DeviceEnrollmentService({ pool: app, devices: new DeviceService(app), grants: new SessionGrantService(app), channelBindingMode: "observe" });
    const ticket = await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_kind: "iphone" });
    const before = await counts(org);
    for (const bad of LONE) {
      const out = await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: bad, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
      expect(out, JSON.stringify(bad)).toEqual({ ok: false, reason: "malformed_request" });
    }
    expect(await counts(org)).toEqual(before);
    const valid = `ok-${PAIR}-${incompressible(20, "f-ok")}`;
    expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: valid, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } })).toMatchObject({ ok: true, device_id: valid });
    await exerciseAllPaths(cast, org, valid);
  });

  it("device_proof: en enslig surrogat i den NYE id-en eller i den AUTORISERENDE id-en gir malformed_request uten å bruke opp utfordringen og uten revisjon; samme utfordring virker for en gyldig forespørsel", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const first = incompressible(DEVICE_ID_MAX_LENGTH, "f-first");
    const key = generateKeyPairSync("ed25519");
    expect(await enrollTicket(cast, org, first, key)).toMatchObject({ ok: true });
    const deviceService = new DeviceService(app);
    const service = new DeviceEnrollmentService({ pool: app, devices: deviceService, grants: new SessionGrantService(app), channelBindingMode: "observe" });
    const shortPem = pemOf(generateKeyPairSync("ed25519"));
    const challenge = deviceService.issueChallenge(first, "enroll");
    const signature = signDeviceProof(key.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(shortPem) });
    const before = await counts(org);
    for (const bad of LONE) {
      expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: bad, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "device_proof", authorizing_device_id: first, challenge, signature } }), `ny ${JSON.stringify(bad)}`).toEqual({ ok: false, reason: "malformed_request" });
      expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: "f-ny-kort", public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "device_proof", authorizing_device_id: bad, challenge, signature } }), `autoriserende ${JSON.stringify(bad)}`).toEqual({ ok: false, reason: "malformed_request" });
    }
    expect(await counts(org)).toEqual(before);
    expect(await service.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: "f-ny-kort", public_key_pem: shortPem }, enrollment: { kind: "device_proof", authorizing_device_id: first, challenge, signature } })).toMatchObject({ ok: true, device_id: "f-ny-kort" });
  });

  it("registerDeviceOn, registerDeviceTrusted og createEnrollmentTicket (--device) kaster InvalidDeviceIdError uten enhet, uten revisjon og uten billett", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const service = new DeviceService(app);
    const principal = { tenant_id: org.tenant, person_id: cast.person };
    const identity = { tenant_id: org.tenant, person_id: cast.person } as unknown as IdentityContext;
    const tickets = async (): Promise<number> => fx.count("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [org.tenant]);
    const before = await counts(org);
    const ticketsBefore = await tickets();
    for (const bad of LONE) {
      await expect(withTenantTransaction(app, org.tenant, (client) => service.registerDeviceOn(client, principal, { device_id: bad, kind: "web", public_key_pem: pemOf(generateKeyPairSync("ed25519")) })), `registerDeviceOn ${JSON.stringify(bad)}`).rejects.toBeInstanceOf(InvalidDeviceIdError);
      await expect(service.registerDeviceTrusted(identity, { device_id: bad, kind: "web", public_key_pem: pemOf(generateKeyPairSync("ed25519")) }), `registerDeviceTrusted ${JSON.stringify(bad)}`).rejects.toBeInstanceOf(InvalidDeviceIdError);
      await expect(createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_id: bad, device_kind: "iphone" }), `createEnrollmentTicket ${JSON.stringify(bad)}`).rejects.toBeInstanceOf(InvalidDeviceIdError);
    }
    expect(await counts(org)).toEqual(before);
    expect(await tickets()).toBe(ticketsBefore);
  });
});

describe("D: eldre enheter utover taket (opprettet før fiksen) kan fortsatt nedgraderes, få evidens og tilbakekalles: oppslag har ingen øvre grense", () => {
  // Lengder innenfor det `devices`- og hendelsesindeksene tar (under vinduet); ikke-kompressible, så de er ekte (ikke bare komprimerte) lange id-er.
  for (const length of [513, 700, 1200, 2000, 2600]) {
    it(`${length} inkompressible tegn (rå SQL, som en enhet fra før taket): alle veier virker, også signal i person- og tenantomfang uten å velte omfanget`, async () => {
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      const id = incompressible(length, `d-${length}`);
      await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, org.tenant, cast.person, pemOf(generateKeyPairSync("ed25519"))]);
      await exerciseAllPaths(cast, org, id);
    });
  }

  it("en komprimerbar eldre id (20 000 tegn) virker også (indekstuppelen komprimeres), men er IKKE grunnlaget for noen påstand om at lange id-er er trygge", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const id = `k${"x".repeat(19_999)}`;
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, org.tenant, cast.person, pemOf(generateKeyPairSync("ed25519"))]);
    await exerciseAllPaths(cast, org, id);
  });
});

describe("E: restrisikoen er dokumentert og målt (en eldre enhet i det smale btree-vinduet) og den manuelle nødveien virker", () => {
  /** Den lengste inkompressible id-en `devices`-indeksene tar i denne tenanten (skannes ned fra 2712: vinduet flytter seg med tenant-id-lengden). */
  async function longestAcceptedByDevices(cast: Cast, org: Org, seed: string): Promise<{ id: string; pem: string }> {
    for (let length = 2712; length >= 2500; length -= 1) {
      const id = incompressible(length, `${seed}-${length}`);
      const pem = pemOf(generateKeyPairSync("ed25519"));
      try {
        await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, org.tenant, cast.person, pem]);
        return { id, pem };
      } catch (err) {
        if (!/index row size/.test(String(err instanceof Error ? err.message : err))) throw err;
      }
    }
    throw new Error("ingen lengde ble akseptert");
  }

  it("kontroll: hjelperen er virkelig inkompressibel (2800 inkompressible tegn feiler mot indeksen, mens 5000 `x` går inn), så `x`-gjentakelser i de gamle testene aldri kunne nå grensen", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await expect(admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [incompressible(2800, "e-ctl"), org.tenant, cast.person])).rejects.toThrow(/index row size/);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [`x${"x".repeat(4999)}${org.tenant}`, org.tenant, cast.person]);
  });

  /** SQL-blokken i runbook §8 («Nødvei for en ELDRE enhet»), ordrett, én setning pr linje: testen KJØRER selve dokumentasjonen (med `<tenant>` og `<id>` som parametre). */
  async function documentedEmergencyStatements(): Promise<string[]> {
    const text = await readFile(RUNBOOK, "utf8");
    const start = text.indexOf("**Nødvei for en ELDRE enhet");
    expect(start, "nødveien står i runbook §8").toBeGreaterThan(0);
    const fence = text.indexOf("```sql\n", start);
    const end = text.indexOf("\n```", fence + 7);
    expect(fence).toBeGreaterThan(start);
    return text.slice(fence + 7, end).split("\n").map((line) => line.trim()).filter((line) => line !== "");
  }

  it("en eldre enhet med den lengste id-en `devices` tar kan ikke tilbakekalles eller nedgraderes via triggerstien (admin og runtime feiler likt), og nødveien fra runbooken (KJØRT ordrett: hendelsesskriveren slås av i ÉN admin-transaksjon) tilbakekaller den, lagrer nøkkelavtrykket og tilbakekaller grantene; skriveren er påslått igjen etterpå", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const { id: stuck, pem } = await longestAcceptedByDevices(cast, org, "e-stuck");
    expect(stuck.length, "vinduet ligger rundt 2670 tegn (btree versjon 4, 8 KB blokker)").toBeGreaterThanOrEqual(2600);
    // et levende grant på enheten (nødveien skal tilbakekalle det også)
    await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'signed', 'fp', now() + interval '1 hour')", [`g-${org.tenant}-stuck`, org.tenant, cast.person, stuck, org.session]);
    const trust = new DeviceTrustService(app, { mode: "enforce" });
    // tjenestene feiler (indeksraden er for stor), enheten forblir levende
    await expect(trust.transition({ tenant_id: org.tenant, device_id: stuck, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: `person:${cast.person}` })).rejects.toThrow(/index row size/);
    await expect(withTenantTransaction(app, org.tenant, (client) => new DeviceService(app).revokeDeviceKeyOn(client, { tenant_id: org.tenant, device_id: stuck }, "test"))).rejects.toThrow(/index row size/);
    await expect(admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [stuck])).rejects.toThrow(/index row size/);
    expect((await h.row(stuck)).revoked_at).toBeNull();
    // nødveien fra runbooken (§8), KJØRT ORDRETT: setningene leses fra runbooken, `<tenant>` og `<id>` blir parametre
    const statements = await documentedEmergencyStatements();
    expect(statements[0]).toBe("BEGIN;");
    expect(statements.at(-1)).toBe("COMMIT;");
    expect(statements.some((s) => s.startsWith("ALTER TABLE devices DISABLE TRIGGER devices_trust_event_writer"))).toBe(true);
    expect(statements.some((s) => s.startsWith("ALTER TABLE devices ENABLE TRIGGER devices_trust_event_writer"))).toBe(true);
    const client = await admin.connect();
    try {
      for (const raw of statements) {
        const sql = raw.replaceAll("'<tenant>'", "$1").replaceAll("'<id>'", "$2");
        if (sql === raw) await client.query(sql);
        else await client.query(sql, [org.tenant, stuck]);
      }
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    expect(await h.row(stuck)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
    expect((await h.row(stuck)).revoked_at).not.toBeNull();
    // nøkkelen er borte og avtrykket lagret (samme nøkkel kan ikke rulles inn igjen under en ny id), og grantet er tilbakekalt
    expect((await admin.query("SELECT public_key_pem, revoked_key_fingerprint, revoked_reason FROM devices WHERE device_id = $1", [stuck])).rows[0]).toEqual({ public_key_pem: null, revoked_key_fingerprint: fingerprintPem(pem), revoked_reason: "emergency_manual" });
    expect(await withTenantTransaction(app, org.tenant, (c) => new DeviceService(app).isKeyRevokedOn(c, org.tenant, pem))).toBe(true);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND device_id = $2 AND revoked_at IS NULL", [org.tenant, stuck])).rows[0].n).toBe(0);
    // `revoke-all`/signaler rører ikke lenger en enhet som feiler: den er tilbakekalt (hoppes over), og resten av omfanget går gjennom
    expect(await new DeviceTrustService(app, { mode: "enforce" }).handle({ kind: "org_tamper_suspected", tenant_id: org.tenant, scope: { kind: "tenant" } })).toMatchObject({ skipped_revoked: 1 });
    // ingen historikkrad kan skrives for denne id-en (samme indeksgrense); skriveren er påslått igjen (`O` = aktiv)
    expect(await h.events(stuck)).toHaveLength(0);
    expect((await admin.query("SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'devices'::regclass AND tgname = 'devices_trust_event_writer'")).rows).toEqual([{ tgenabled: "O" }]);
  });
});
