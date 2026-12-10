import { createHash, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEFAULT_DEVICE_TRUST_POLICY, DeviceEnrollmentRequestSchema, isStoredId, parseDeviceTrustPolicy } from "@jarvis/contracts";
import { DeviceEnrollmentService, DevicePostureService, DeviceService, DeviceTrustService, SessionGrantService, createEnrollmentTicket, withTenantTransaction } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, pemOf, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 1 (A-H1, A-M2): DRIFT-VAKT mellom databasevaktene i migrasjon 163 og grammatikken OPPSTRØMS skrivere godtar.
 *  A. katalog: hver CHECK med lengde eller regex i de nye tabellene/kolonnene er kjent og begrunnet; en ny (eller endret) gir en rød test til noen har tatt stilling til oppstrøms grammatikk.
 *  B. oppførsel: enhver enhets-id innrullingen godtar (1 til 512 tegn: `DEVICE_ID_MAX_LENGTH`, N-H1) kan nedgraderes av ALLE aktører, få posture-evidens, motta signaler i alle omfang og TILBAKEKALLES (alle kodeveier) uten at en CHECK velter operasjonen.
 *     Fiks-runde 2 (N-H1): lange id-er her er INKOMPRESSIBLE (SHA-256-blokker i base64url): `x`-gjentakelser komprimeres i indekstuppelen og nådde aldri btree-radgrensen som gjenåpnet A-H1 (se `wpmc4a-fix2-device-id-cap`).
 *  C. hver verdi tjenestene godtar for aktørreferanse og korrelasjon godtas også av databasens CHECK (tjenesten er aldri LØSERE enn databasen).
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
const clock = Date.now();
const POLICY = parseDeviceTrustPolicy({
  required_evidence: { A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method"] },
  min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "server_observed" },
  on_missing: { A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" },
  min_app_version: "2.0.0",
  min_os_version: { ios: "17.0" },
  evidence_ttl_ms: DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms
});

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix1gd");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix1gd");
  h = mc4aHelpers(db, "mc4afix1gd");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

/** Hver CHECK i de nye tabellene (og de nye kolonnene på `devices`) som inneholder en lengde-, intervall- eller regexbegrensning, med den OPPSTRØMS grammatikken den må godta. */
const KNOWN_BOUNDED_CHECKS: Record<string, string> = {
  "device_trust_events.device_trust_events_device_id_check": "device_id: oppslag og eldre rader har ingen øvre grense (`isStoredId`), og NYE id-er er 1 til 512 tegn (`isNewDeviceId`, N-H1, kun ved opprettelse): databasen har bevisst ingen øvre grense og ingen regex, fordi en CHECK evalueres ved hver UPDATE og ville gjenåpne A-H1 for eldre enheter",
  "device_trust_events.device_trust_events_actor_ref_check": "actor_ref: `person:<id>` (id = `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`, `isSafeTrustId`) eller `system:<kilde>`; tjenesten skriver kun disse",
  "device_trust_events.device_trust_events_correlation_check": "correlation: `^[A-Za-z0-9_.:-]{1,64}$` (tjenestene validerer det samme før de skriver)",
  "device_trust_events.device_trust_events_owner_actor_ck": "en eier-hendelse bærer `person:...` (LIKE): tjenesten krever `ACTOR_REF_RE` for aktøren `owner`",
  "devices.devices_trust_changed_by_ck": "trust_changed_by: samme som actor_ref (kun `person:<id>` eller `system:<kilde>`)",
  "device_posture_evidence.device_posture_evidence_value_check": "value: 1..40 tegn (`POSTURE_VALUE_MAX_LENGTH`; lengste gyldige verdi er `windows:` + fire seksifrede deler = 35)",
  "device_posture_evidence.device_posture_evidence_value_ck": "value per evidenstype: speiler `validatePostureValue`"
};

describe("A: katalogen over lengde- og regex-CHECK-er i migrasjon 163 (en ny CHECK krever en bevisst vurdering av oppstrøms grammatikk)", () => {
  it("nøyaktig de kjente CHECK-ene har lengde-, intervall- eller regexbegrensning; ingen annen", async () => {
    const rows = (await admin.query(
      `SELECT c.conrelid::regclass::text AS tbl, c.conname, pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
        WHERE c.contype = 'c' AND c.conrelid IN ('devices'::regclass, 'device_posture_evidence'::regclass, 'device_trust_events'::regclass)
          AND (pg_get_constraintdef(c.oid) ~ 'char_length|length\\(|BETWEEN| ~ | !~ |~~|<= [0-9]|< [0-9]')
        ORDER BY 1, 2`
    )).rows as Array<{ tbl: string; conname: string; def: string }>;
    // `devices` har eldre CHECK-er fra før 163 (ikke våre); kun de som hører til trust-kolonnene teller her.
    const ours = rows.filter((r) => r.tbl !== "devices" || /trust_/.test(r.def));
    expect(ours.map((r) => `${r.tbl}.${r.conname}`).sort(), JSON.stringify(ours.map((r) => r.def))).toEqual(Object.keys(KNOWN_BOUNDED_CHECKS).sort());
  });

  it("`device_id` har INGEN CHECK med øvre grense og ingen regex i noen ny tabell (A-H1): kun `>= 1`; taket (512 tegn, N-H1) ligger oppstrøms, ikke i en CHECK (en CHECK evalueres ved hver UPDATE og ville gjenåpne A-H1 for eldre enheter)", async () => {
    const def = (await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'device_trust_events'::regclass AND conname = 'device_trust_events_device_id_check'")).rows[0]?.def as string;
    expect(def).toMatch(/char_length\(device_id\) >= 1/);
    expect(def).not.toMatch(/<=|BETWEEN|<\s*[0-9]|~/);
    // og ingen annen CHECK nevner en id-kolonne med en begrensning
    const idChecks = (await admin.query(
      `SELECT c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
        WHERE c.contype = 'c' AND c.conrelid IN ('device_posture_evidence'::regclass, 'device_trust_events'::regclass)
          AND pg_get_constraintdef(c.oid) ~ '(device_id|tenant_id|person_id)'`
    )).rows as Array<{ conname: string; def: string }>;
    expect(idChecks.map((r) => r.conname)).toEqual(["device_trust_events_device_id_check"]);
  });
});

/** Deterministisk, INKOMPRESSIBEL tekst (SHA-256-blokker i base64url): en `x`-gjentakelse komprimeres i indekstuppelen og når aldri btree-radgrensen (N-H1). */
function incompressible(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  return out.slice(0, length);
}
/** Inkompressible kinesiske tegn: ÉN UTF-16-enhet og TRE byte i UTF-8 pr tegn. */
function incompressibleWide(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) {
    const digest = createHash("sha256").update(`${seed}:${i}`).digest();
    for (let j = 0; j + 1 < digest.length && out.length < length; j += 2) out += String.fromCharCode(0x4e00 + ((((digest[j] as number) << 8) | (digest[j + 1] as number)) % 20_000));
  }
  return out;
}

/** Enhets-id-er innrullingen godtar (1 til 512 tegn): de gamle grensene (maks 128 tegn, ASCII, ingen mellomrom) og de gamle CHECK-grensene (200 tegn) er alle krysset; de lange er inkompressible (taket er 512 tegn, 1536 byte med tre byte pr tegn). */
const UPSTREAM_DEVICE_IDS: Array<[string, string]> = [
  ["ett tegn", "x"], ["mellomrom", "Min iPhone"], ["æøå", "telefon-æøå"], ["129 tegn", incompressible(129, "g129")], ["skråstrek", "a/b"], ["ledende bindestrek", "-startsWithDash"], ["etterfølgende mellomrom", "dev:1 "], ["utenfor ASCII", "devé"],
  ["200 tegn", incompressible(200, "g200")], ["201 tegn", incompressible(201, "g201")], ["511 tegn", incompressible(511, "g511")], ["512 tegn (taket)", incompressible(512, "g512")], ["512 tegn à tre byte (1536 byte)", incompressibleWide(512, "g512w")],
  ["stiangrep", "../x"], ["anførselstegn", "a'b\"c"]
];

describe("B: enhver id innrullingen godtar er nedgraderbar, får posture og signaler, og kan tilbakekalles", () => {
  async function enroll(cast: Cast, org: Org, deviceId: string): Promise<unknown> {
    const devices = new DeviceService(app);
    const grants = new SessionGrantService(app);
    const enrollment = new DeviceEnrollmentService({ pool: app, devices, grants, channelBindingMode: "observe" });
    const ticket = await createEnrollmentTicket(admin, { tenant_id: org.tenant, person_id: cast.person, device_kind: "iphone" });
    return enrollment.enroll({ tenant_id: org.tenant, person_id: cast.person, device: { device_id: deviceId, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
  }

  for (const [label, id] of UPSTREAM_DEVICE_IDS) {
    it(`${label}: innrulling OK; eier, posture og signal (enhet, person, tenant) virker; tilbakekalling går gjennom med historikk og revisjon`, async () => {
      // oppstrøms grammatikk: kontrakten godtar id-en (dette er selve driftsjekken)
      expect(DeviceEnrollmentRequestSchema.safeParse({ tenant_id: "t", person_id: "p", device: { device_id: id, public_key_pem: "pem" }, enrollment: { kind: "enrollment_ticket", ticket: "t" } }).success).toBe(true);
      expect(isStoredId(id)).toBe(true);
      const trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
      const posture = new DevicePostureService({ pool: app, trust, now: () => clock, rate: { max: 100000, windowMs: 60_000 } });
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      expect(await enroll(cast, org, id)).toMatchObject({ ok: true });
      const sibling = org.device;
      // eier: nedgradering og gjenoppretting
      const ref = `person:${cast.person}`;
      expect(await trust.transition({ tenant_id: org.tenant, device_id: id, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ref })).toEqual({ ok: true, changed: true, from: "trusted", to: "limited" });
      expect(await trust.transition({ tenant_id: org.tenant, device_id: id, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: ref })).toEqual({ ok: true, changed: true, from: "limited", to: "trusted" });
      // posture (klient-rapport under minimum) nedgraderer
      expect(await posture.recordClientReport({ tenant_id: org.tenant, person_id: cast.person, device_id: id }, { app_version: "1.0" })).toMatchObject({ ok: true, trust_changed: "limited" });
      // signal i alle tre omfang: ingen kaster, søskenenheten (id utenfor/innenfor grammatikken) blir også nedgradert, og omfanget rulles aldri tilbake
      expect(await trust.handle({ kind: "login_anomaly", tenant_id: org.tenant, scope: { kind: "device", device_id: id } })).toMatchObject({ unchanged: 1, restated: 1 });
      expect(await trust.handle({ kind: "stepup_anomaly", tenant_id: org.tenant, scope: { kind: "person", person_id: cast.person } })).toMatchObject({ downgraded: 1, unchanged: 1 });
      expect(await trust.handle({ kind: "org_tamper_suspected", tenant_id: org.tenant, scope: { kind: "tenant" } })).toMatchObject({ downgraded: 0, unchanged: 2 });
      expect(await h.state(sibling)).toBe("limited");
      expect(await h.state(id)).toBe("limited");
      // tilbakekalling: den ELDRE koden (DeviceService.revokeDeviceKeyOn) setter revoked_at; vakten skriver historikk og revisjon for enheten uansett id-form
      const devices = new DeviceService(app);
      expect(await withTenantTransaction(app, org.tenant, (client) => devices.revokeDeviceKeyOn(client, { tenant_id: org.tenant, device_id: id }, "test"))).toBe(true);
      expect(await h.row(id)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
      const chain = await h.expectConsistentChain(id);
      expect(chain.at(-1)).toMatchObject({ from_state: "limited", to_state: "revoked", device_id: id });
      expect(await h.audits(org.tenant, "device.trust_changed", id)).toHaveLength(chain.length);
    });
  }

  it("en id på taket (512 inkompressible tegn) kan få evidens (device_posture_evidence har ingen CHECK på device_id), og det samme gjelder en ELDRE id på 2000 inkompressible tegn (rå SQL, utover taket)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const id = incompressible(512, "g-evidence");
    expect(await enroll(cast, org, id)).toMatchObject({ ok: true });
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '3.1', 'client_reported', now(), now() + interval '1 day')", [org.tenant, id]);
    expect(await h.posture(org.tenant, id)).toHaveLength(1);
    const legacy = incompressible(2000, "g-evidence-legacy");
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [legacy, org.tenant, cast.person]);
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '3.1', 'client_reported', now(), now() + interval '1 day')", [org.tenant, legacy]);
    expect(await h.posture(org.tenant, legacy)).toHaveLength(1);
  });
});

describe("C: tjenestene er aldri LØSERE enn databasen (alt tjenesten godtar skrives uten CHECK-feil)", () => {
  const ID_BOUNDARIES = ["a", "A", "0", "a.b", "a:b", "a_b", "a-b", `a${"x".repeat(127)}`, `Z${"-".repeat(127)}`, "p:1:2", "x.y.z-1_2:3"];
  const CORRELATIONS = ["a", "A_1", "x.y:z-1", "9".repeat(64), `a${"_".repeat(63)}`, "revoke_all_0123456789abcdef", "cli_0123456789ab"];

  it("owner-aktørreferansen `person:<id>`: hver id tjenesten godtar (grammatikken `isSafeTrustId`) godtas av databasen (trust_changed_by og actor_ref), og hver korrelasjon også", async () => {
    const trust = new DeviceTrustService(app, { mode: "enforce" });
    let n = 0;
    for (const person of ID_BOUNDARIES) {
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      const correlation = CORRELATIONS[n % CORRELATIONS.length] as string;
      n += 1;
      const out = await trust.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: `person:${person}`, correlation });
      expect(out, `${person.slice(0, 20)}/${correlation.slice(0, 20)}`).toEqual({ ok: true, changed: true, from: "trusted", to: "limited" });
      expect((await h.events(org.device)).at(-1), person.slice(0, 20)).toMatchObject({ actor_ref: `person:${person}`, correlation });
    }
    for (const correlation of CORRELATIONS) {
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      expect(await trust.handle({ kind: "recovery_started", tenant_id: org.tenant, scope: { kind: "device", device_id: org.device }, correlation }), correlation.slice(0, 20)).toMatchObject({ downgraded: 1 });
      expect((await h.events(org.device)).at(-1)?.correlation).toBe(correlation);
    }
  });

  it("det som tjenesten AVVISER (utenfor `person:<id>`/korrelasjonsgrammatikken) når aldri databasen: input_invalid før noe skrives", async () => {
    const trust = new DeviceTrustService(app, { mode: "enforce" });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    for (const actorRef of ["person:", "person:-a", "person:a b", `person:${"x".repeat(129)}`, "person:æ", "someone", "system:owner"]) {
      expect(await trust.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: actorRef }), actorRef.slice(0, 20)).toEqual({ ok: false, code: "input_invalid" });
    }
    for (const correlation of ["", "a b", "x".repeat(65), "æ", "a/b"]) {
      expect(await trust.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: `person:${cast.person}`, correlation }), correlation.slice(0, 20)).toEqual({ ok: false, code: "input_invalid" });
    }
    expect(await h.state(org.device)).toBe("trusted");
  });
});
