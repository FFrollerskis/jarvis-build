import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEFAULT_DEVICE_TRUST_POLICY, parseDeviceTrustPolicy, type DevicePostureSource, type PostureObservation } from "@jarvis/contracts";
import { DevicePostureService, DeviceTrustService, type PostureSubject } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a (K7): `DevicePostureService` mot EKTE Postgres som runtime-rolle (RLS). Posture-innsamling med klient-rapport (lav tillit), server-observert evidens og kilder bak porten `DevicePostureSource`.
 *  A. klient-rapport: streng validering, rategrense, lagring med utløp, revisjon uten PII, nedgradering under minimum og at klienten ALDRI kan løfte seg selv.
 *  B. person-/tenantisolasjon med flere personer i samme tenant og samme person i flere tenants.
 *  C. server-observert evidens og gjenoppretting; en eier- eller signal-nedgradering gjenopprettes aldri av posture.
 *  D. kilder bak porten (tidsgrense, ugyldige observasjoner, falsk kilde) uten leverandør-SDK.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let clock = Date.now();

const POLICY = parseDeviceTrustPolicy({
  required_evidence: { A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method"] },
  min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "server_observed" },
  on_missing: { A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" },
  min_app_version: "2.0.0",
  min_os_version: { ios: "17.0" },
  evidence_ttl_ms: DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms
});
const DAY = 24 * 60 * 60 * 1000;

function services(opts: { rate?: { max: number; windowMs: number }; portTimeoutMs?: number } = {}): { trust: DeviceTrustService; posture: DevicePostureService } {
  const trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
  const posture = new DevicePostureService({ pool: app, trust, now: () => clock, ...(opts.rate !== undefined ? { rate: opts.rate } : {}), ...(opts.portTimeoutMs !== undefined ? { portTimeoutMs: opts.portTimeoutMs } : {}) });
  return { trust, posture };
}
const subject = (cast: Cast, org: Org, device: string = org.device): PostureSubject => ({ tenant_id: org.tenant, person_id: cast.person, device_id: device });
const ownerRef = (cast: Cast): string => `person:${cast.person}`;

beforeAll(async () => {
  db = await startMc3Db("wpmc4apo");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4apo");
  h = mc4aHelpers(db, "mc4apo");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A: klient-rapport", () => {
  it("en gyldig rapport lagres som client_reported med utløp = observert + levetid, og revisjonen bærer kun faste koder og validerte versjoner", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    const out = await posture.recordClientReport(subject(cast, org), { app_version: "2.4.1", os_version: "ios:17.5" });
    expect(out).toEqual({ ok: true, recorded: ["app_version", "os_version"], rejected: 0, trust_state: "trusted", trust_changed: null, below_minimum: false });
    const rows = await h.posture(org.tenant, org.device);
    expect(rows.map((r) => [r.evidence_kind, r.value, r.source])).toEqual([["app_version", "2.4.1", "client_reported"], ["os_version", "ios:17.5", "client_reported"]]);
    for (const r of rows) {
      expect(Math.abs(r.observed_ms - clock)).toBeLessThan(2);
      expect(Math.round(r.expires_ms - r.observed_ms)).toBe(7 * DAY);
    }
    const audits = await h.audits(org.tenant, "device.posture_recorded", org.device);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ decision: "ALLOW", person_id: cast.person, device_id: org.device });
    expect(audits[0]?.payload).toEqual({ source: "client_reported", kinds: ["app_version", "os_version"], app_version: "2.4.1", os_version: "ios:17.5", rejected: 0, below_minimum: false, trust_changed: null });
  });

  it("en ny rapport erstatter den gamle for samme (enhet, type, kilde): én rad, nyere tidspunkt", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    await posture.recordClientReport(subject(cast, org), { app_version: "2.1.0" });
    const first = (await h.posture(org.tenant, org.device))[0];
    clock += 5_000;
    await posture.recordClientReport(subject(cast, org), { app_version: "2.2.0" });
    const rows = await h.posture(org.tenant, org.device);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe("2.2.0");
    expect((rows[0]?.observed_ms ?? 0) - (first?.observed_ms ?? 0)).toBeGreaterThanOrEqual(4_999);
  });

  it("ugyldige rapporter avvises i sin helhet (report_invalid) uten å lagre noe eller røre enheten: tomme, ukjente felt, feil format, injeksjon, for lange og feil typer", async () => {
    const { posture } = services({ rate: { max: 500, windowMs: 60_000 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const bad: unknown[] = [
      {}, [], null, undefined, "2.0.0", 5, { app_version: "" }, { app_version: "2" + ".1".repeat(4) }, { app_version: "v2.0" }, { app_version: "2.0-beta" }, { app_version: "2.0.0 " }, { app_version: " 2.0.0" },
      { app_version: "1234567.0" }, { app_version: "ios:17.0" }, { app_version: 2 }, { app_version: ["2.0.0"] }, { os_version: "17.0" }, { os_version: "plan9:1.0" }, { os_version: "ios:" }, { os_version: "ios:17.0.0.0.0" },
      { os_version: "IOS:17.0" }, { app_version: "2.0.0", extra: "x" }, { app_version: "2.0.0", attestation: "passed" }, { app_version: "2.0.0", enrollment_method: "enrollment_ticket" },
      { app_version: "1.0'; DROP TABLE devices;--" }, { app_version: "2.0.0\n" }, { app_version: "9".repeat(41) }, { os_version: `ios:${"9".repeat(40)}` },
      // Fra JSON blir `__proto__` en egen nøkkel: den er et ukjent felt og avvises (ingen prototypeforurensning).
      JSON.parse('{"__proto__":{"app_version":"2.0.0"}}') as unknown, JSON.parse('{"app_version":"2.0.0","__proto__":{"x":1}}') as unknown
    ];
    for (const raw of bad) {
      expect(await posture.recordClientReport(subject(cast, org), raw), JSON.stringify(raw)).toEqual({ ok: false, code: "report_invalid" });
    }
    expect(await h.posture(org.tenant, org.device)).toEqual([]);
    expect(await h.state(org.device)).toBe("trusted");
    expect(await h.audits(org.tenant, "device.posture_recorded", org.device)).toEqual([]);
  });

  it("rategrense pr enhet (glidende vindu): over grensen gir rate_limited (også for søppel), en annen enhet er uberørt, og vinduet slipper igjen etter fristen", async () => {
    const { posture } = services({ rate: { max: 3, windowMs: 60_000 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const other = await h.addDevice(cast, org);
    clock = Date.now();
    expect((await posture.recordClientReport(subject(cast, org), { app_version: "2.0.0" })).ok).toBe(true);
    expect((await posture.recordClientReport(subject(cast, org), { app_version: "2.0.1" })).ok).toBe(true);
    // Søppel teller mot grensen (den sjekkes FØR validering).
    expect(await posture.recordClientReport(subject(cast, org), { nope: 1 })).toEqual({ ok: false, code: "report_invalid" });
    expect(await posture.recordClientReport(subject(cast, org), { app_version: "2.0.2" })).toEqual({ ok: false, code: "rate_limited" });
    expect((await posture.recordClientReport(subject(cast, org, other), { app_version: "2.0.0" })).ok).toBe(true);
    clock += 59_999;
    expect(await posture.recordClientReport(subject(cast, org), { app_version: "2.0.2" })).toEqual({ ok: false, code: "rate_limited" });
    // Nøyaktig PÅ vindusgrensen (60 000 ms etter de tre første treffene) er vinduet utløpt (mutant PO02: `<=` holdt dem igjen).
    clock += 1;
    expect((await posture.recordClientReport(subject(cast, org), { app_version: "2.0.2" })).ok).toBe(true);
    expect((await h.posture(org.tenant, org.device))[0]?.value).toBe("2.0.2");
  });

  it("rapport under minimum nedgraderer en trusted enhet (kilde posture_policy, årsak per type); enheten kan IKKE løfte seg selv med en ny rapport over minimum", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const low = await posture.recordClientReport(subject(cast, org), { app_version: "1.9.9" });
    expect(low).toEqual({ ok: true, recorded: ["app_version"], rejected: 0, trust_state: "limited", trust_changed: "limited", below_minimum: true });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "posture_policy", trust_reason_code: "app_version_below_minimum", trust_changed_by: null });
    const audit = (await h.audits(org.tenant, "device.posture_recorded", org.device)).at(-1);
    expect(audit?.payload).toMatchObject({ below_minimum: true, trust_changed: "limited", app_version: "1.9.9" });
    // Enheten oppgir nå en høy versjon: evidensen oppdateres, men tilstanden består (klient-evidens kan aldri gjenopprette).
    const high = await posture.recordClientReport(subject(cast, org), { app_version: "9.9.9" });
    expect(high).toEqual({ ok: true, recorded: ["app_version"], rejected: 0, trust_state: "limited", trust_changed: null, below_minimum: false });
    expect(await h.state(org.device)).toBe("limited");
    expect(await h.expectConsistentChain(org.device)).toHaveLength(1);
  });

  it("OS-versjon under minimum for sin familie nedgraderer med årsak os_version_below_minimum; en annen familie uten minimum gjør ikke det", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const second = await h.addDevice(cast, org);
    expect(await posture.recordClientReport(subject(cast, org, second), { os_version: "android:1.0" })).toMatchObject({ ok: true, trust_changed: null, below_minimum: false });
    expect(await h.state(second)).toBe("trusted");
    const out = await posture.recordClientReport(subject(cast, org), { os_version: "ios:16.7.1" });
    expect(out).toMatchObject({ ok: true, trust_changed: "limited", below_minimum: true });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_reason_code: "os_version_below_minimum" });
  });

  it("grenseverdier: nøyaktig minimum er ikke under; en tilbakekalt enhet avvises (device_revoked) uten å lagre noe", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    expect((await posture.recordClientReport(subject(cast, org), { app_version: "2.0.0" })).ok).toBe(true);
    expect(await h.state(org.device)).toBe("trusted");
    expect((await posture.recordClientReport(subject(cast, org), { app_version: "2.0" })).ok).toBe(true);
    expect(await h.state(org.device)).toBe("trusted");
    expect((await posture.recordClientReport(subject(cast, org), { app_version: "1.99.99.99" })).ok).toBe(true);
    expect(await h.state(org.device)).toBe("limited");
    const revoked = await h.addDevice(cast, org);
    await h.revokeLegacy(revoked);
    expect(await posture.recordClientReport(subject(cast, org, revoked), { app_version: "3.0.0" })).toEqual({ ok: false, code: "device_revoked" });
    expect(await h.posture(org.tenant, revoked)).toEqual([]);
  });
});

describe("B: person- og tenantisolasjon", () => {
  it("en rapport for en ANNEN persons enhet i samme tenant gir device_not_found (samme svar som en ukjent enhet) og lagrer ingenting", async () => {
    const { posture } = services();
    const p = await fx.newCast();
    const q = await fx.newCast();
    const org = await fx.addOrg(p);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [q.person, org.tenant]);
    const qDevice = await h.addDevice(q, org);
    const stolen = await posture.recordClientReport({ tenant_id: org.tenant, person_id: p.person, device_id: qDevice }, { app_version: "1.0.0" });
    const unknown = await posture.recordClientReport({ tenant_id: org.tenant, person_id: p.person, device_id: "d-finnes-ikke" }, { app_version: "1.0.0" });
    expect(stolen).toEqual({ ok: false, code: "device_not_found" });
    expect(unknown).toEqual(stolen);
    expect(await h.posture(org.tenant, qDevice)).toEqual([]);
    expect(await h.state(qDevice)).toBe("trusted");
    // Eieren av enheten kan rapportere for sin egen.
    expect((await posture.recordClientReport({ tenant_id: org.tenant, person_id: q.person, device_id: qDevice }, { app_version: "1.0.0" })).ok).toBe(true);
  });

  it("samme person i to tenants: en rapport i tenant A skriver aldri i tenant B, og en enhet i A kan ikke adresseres med tenant B", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    expect((await posture.recordClientReport(subject(cast, a), { app_version: "1.0.0" })).ok).toBe(true);
    expect(await h.posture(b.tenant, b.device)).toEqual([]);
    expect(await h.state(b.device)).toBe("trusted");
    expect(await posture.recordClientReport({ tenant_id: b.tenant, person_id: cast.person, device_id: a.device }, { app_version: "1.0.0" })).toEqual({ ok: false, code: "device_not_found" });
    // RLS: runtime-rollen i tenant B ser ikke tenant A sin evidens.
    const seen = await app.connect();
    try {
      await seen.query("BEGIN");
      await seen.query("SELECT set_config('jarvis.tenant_id', $1, true)", [b.tenant]);
      expect((await seen.query("SELECT 1 FROM device_posture_evidence WHERE device_id = $1", [a.device])).rowCount).toBe(0);
      expect((await seen.query("SELECT 1 FROM device_trust_events WHERE device_id = $1", [a.device])).rowCount).toBe(0);
    } finally {
      await seen.query("ROLLBACK");
      seen.release();
    }
  });

  it("ugyldige id-former avvises før noe leses (subject_invalid); fiks-runde 1 (A-M2): kun tomme/ikke-tekst/NUL-id-er, aldri en id innrullingen godtar (mellomrom, lange, andre tegnsett gir `device_not_found` hvis den ikke finnes)", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    for (const patch of [{ tenant_id: "" }, { person_id: "" }, { device_id: "" }, { device_id: undefined }, { tenant_id: 5 }, { device_id: `a${String.fromCharCode(0)}b` }]) {
      expect(await posture.recordClientReport({ ...subject(cast, org), ...patch } as never, { app_version: "2.0.0" }), JSON.stringify(patch)).toEqual({ ok: false, code: "subject_invalid" });
    }
    // Id-er utenfor den gamle, strengere grammatikken er gyldige oppslag: de avvises ikke som ugyldige, men gir samme svar som enhver ukjent enhet (ingen orakel)
    for (const patch of [{ tenant_id: "a b" }, { person_id: "x;y" }, { device_id: "x".repeat(129) }, { device_id: "æøå" }]) {
      expect(await posture.recordClientReport({ ...subject(cast, org), ...patch } as never, { app_version: "2.0.0" }), JSON.stringify(patch)).toEqual({ ok: false, code: "device_not_found" });
    }
    expect(await posture.recordClientReport(null as never, { app_version: "2.0.0" })).toEqual({ ok: false, code: "subject_invalid" });
    expect(await h.posture(org.tenant, org.device)).toEqual([]);
  });
});

describe("C: server-observert evidens og gjenoppretting", () => {
  async function downgradeByClient(posture: DevicePostureService, cast: Cast, org: Org, device: string = org.device): Promise<void> {
    const out = await posture.recordClientReport(subject(cast, org, device), { app_version: "1.0.0" });
    expect(out).toMatchObject({ ok: true, trust_changed: "limited" });
  }

  it("server-observert versjon over minimum gjenoppretter en posture-nedgradert enhet (posture_restored), men først når ingen fersk evidens er under minimum", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    await downgradeByClient(posture, cast, org);
    // Klientens egen (lave) rapport står fortsatt: server-evidens alene kan ikke overstyre den.
    const stillLow = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "app_version", value: "3.0.0" }]);
    expect(stillLow).toMatchObject({ ok: true, trust_state: "limited", trust_changed: null, below_minimum: true });
    // Klienten oppgir en høy versjon (ingen gjenoppretting alene), så bekrefter serveren.
    await posture.recordClientReport(subject(cast, org), { app_version: "3.0.0" });
    expect(await h.state(org.device)).toBe("limited");
    const restored = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "app_version", value: "3.0.0" }]);
    expect(restored).toEqual({ ok: true, recorded: ["app_version"], rejected: 0, trust_state: "trusted", trust_changed: "trusted", below_minimum: false });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "trusted", trust_state_source: "posture_policy", trust_reason_code: "posture_restored" });
    const chain = await h.expectConsistentChain(org.device);
    expect(chain.map((e) => e.reason_code)).toEqual(["app_version_below_minimum", "posture_restored"]);
    const audit = (await h.audits(org.tenant, "device.posture_recorded", org.device)).at(-1);
    expect(audit?.payload).toMatchObject({ source: "server_observed", trust_changed: "trusted", below_minimum: false });
  });

  it("gjenoppretting krever fersk IKKE-klient-evidens for NETTOPP typen som utløste nedgraderingen: en fersk, høy klient-rapport sammen med server-evidens for en ANNEN type er ikke bevis (mutant PO06)", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    await downgradeByClient(posture, cast, org); // app_version 1.0.0 (klient) -> limited, årsak app_version_below_minimum
    // Klienten løfter seg selv med en høy, fersk rapport: ingen gjenoppretting (klient-evidens).
    expect(await posture.recordClientReport(subject(cast, org), { app_version: "3.0.0" })).toMatchObject({ ok: true, trust_state: "limited", trust_changed: null, below_minimum: false });
    // Serveren observerer noe ANNET (sist sett): ikke-klient-evidens finnes nå, men ikke for app_version, og den er ikke under minimum lenger.
    const other = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "last_seen", value: "seen" }]);
    expect(other).toEqual({ ok: true, recorded: ["last_seen"], rejected: 0, trust_state: "limited", trust_changed: null, below_minimum: false });
    expect(await h.state(org.device)).toBe("limited");
    // Først når serveren selv har sett versjonen, er beviset der.
    const proven = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "app_version", value: "3.0.0" }]);
    expect(proven).toMatchObject({ ok: true, trust_state: "trusted", trust_changed: "trusted" });
  });

  it("en eier-nedgradert eller signal-nedgradert enhet gjenopprettes ALDRI av posture, uansett evidens", async () => {
    const { posture, trust } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const byOwner = await h.addDevice(cast, org);
    const bySignal = await h.addDevice(cast, org);
    await trust.transition({ tenant_id: org.tenant, device_id: byOwner, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) });
    await trust.transition({ tenant_id: org.tenant, device_id: bySignal, to: "limited", actor: "signal", reason: "recovery_started" });
    for (const device of [byOwner, bySignal]) {
      await posture.recordClientReport(subject(cast, org, device), { app_version: "9.0.0", os_version: "ios:18.0" });
      const out = await posture.recordObserved(subject(cast, org, device), [{ evidence_kind: "app_version", value: "9.0.0" }, { evidence_kind: "os_version", value: "ios:18.0" }, { evidence_kind: "last_seen", value: "seen" }]);
      expect(out).toMatchObject({ ok: true, trust_state: "limited", trust_changed: null });
      expect(await h.state(device)).toBe("limited");
    }
    expect(await h.row(byOwner)).toMatchObject({ trust_state_source: "owner" });
    expect(await h.row(bySignal)).toMatchObject({ trust_state_source: "signal" });
  });

  it("en trusted enhet nedgraderes også av server-observert evidens under minimum, men en posture-nedgradering gjenopprettes ikke av evidens for en ANNEN type", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const out = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "os_version", value: "ios:16.0" }]);
    expect(out).toMatchObject({ ok: true, trust_changed: "limited", below_minimum: true });
    expect(await h.row(org.device)).toMatchObject({ trust_reason_code: "os_version_below_minimum" });
    // App-versjon fra serveren er ikke beviset som mangler (os_version er fortsatt under minimum).
    const other = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "app_version", value: "5.0.0" }]);
    expect(other).toMatchObject({ ok: true, trust_state: "limited", trust_changed: null, below_minimum: true });
    const fixed = await posture.recordObserved(subject(cast, org), [{ evidence_kind: "os_version", value: "ios:17.2" }]);
    expect(fixed).toMatchObject({ ok: true, trust_state: "trusted", trust_changed: "trusted" });
  });

  it("recordObserved avviser ugyldige poster i sin helhet (observation_invalid): ukjent type, feil verdi, kilde som ikke kan levere typen (attestation), tom liste", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const bad: Array<Array<{ evidence_kind: string; value: string }>> = [
      [], [{ evidence_kind: "nope", value: "x" }], [{ evidence_kind: "app_version", value: "x" }], [{ evidence_kind: "attestation", value: "passed" }], [{ evidence_kind: "last_seen", value: "now" }],
      [{ evidence_kind: "app_version", value: "2.0.0" }, { evidence_kind: "os_version", value: "bad" }]
    ];
    for (const items of bad) {
      expect(await posture.recordObserved(subject(cast, org), items as never), JSON.stringify(items)).toEqual({ ok: false, code: "observation_invalid" });
    }
    expect(await h.posture(org.tenant, org.device)).toEqual([]);
    // Innrullingsmåte og sist sett fra serveren er gyldig server-evidens.
    expect((await posture.recordObserved(subject(cast, org), [{ evidence_kind: "enrollment_method", value: "enrollment_ticket" }, { evidence_kind: "last_seen", value: "seen" }])).ok).toBe(true);
    expect((await h.posture(org.tenant, org.device)).map((r) => `${r.evidence_kind}:${r.source}`)).toEqual(["enrollment_method:server_observed", "last_seen:server_observed"]);
  });
});

describe("D: kilder bak porten (ingen leverandør-SDK)", () => {
  const ref = (cast: Cast, org: Org, device: string = org.device) => ({ tenant_id: org.tenant, person_id: cast.person, device_id: device, device_kind: "iphone" });
  const fakeSource = (over: Partial<DevicePostureSource> & { collect?: DevicePostureSource["collect"] } = {}): DevicePostureSource => ({
    name: "fake_mdm", source: "server_observed", collect: () => Promise.resolve([]), ...over
  });
  const obs = (kind: PostureObservation["evidence_kind"], value: string, at: number = clock): PostureObservation => ({ evidence_kind: kind, value, observed_at_ms: at });

  it("en server-kilde leverer gyldige observasjoner som lagres med kilden server_observed; ugyldige telles som avvist og de gyldige lagres likevel", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    const source = fakeSource({
      collect: () => Promise.resolve([
        obs("app_version", "4.0.0"), obs("os_version", "ios:18.1"),
        obs("attestation", "passed"), // en server-kilde kan ikke utgi seg for å attestere
        obs("app_version", "not-a-version"),
        obs("last_seen", "seen", clock + 10 * 60_000), // for langt frem i tid
        obs("last_seen", "seen", clock - 2 * DAY), // allerede utløpt (levetid 1 døgn)
        { evidence_kind: "enrollment_method", value: "device_proof", observed_at_ms: -1 }, // negativ tid
        { evidence_kind: "os_version", value: "ios:18.1" } as never, // mangler tidspunkt
        null as never, "tekst" as never
      ])
    });
    const out = await posture.refreshFromSource(source, ref(cast, org));
    expect(out).toMatchObject({ ok: true, recorded: ["app_version", "os_version"], rejected: 8, below_minimum: false });
    expect((await h.posture(org.tenant, org.device)).map((r) => `${r.evidence_kind}=${r.value}:${r.source}`)).toEqual(["app_version=4.0.0:server_observed", "os_version=ios:18.1:server_observed"]);
  });

  it("en attestert kilde kan levere attestation; en kilde som oppgir klient-oppgitt eller ugyldig navn avvises (source_invalid)", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    const attested = fakeSource({ name: "platform_attest", source: "attested", collect: () => Promise.resolve([obs("attestation", "passed"), obs("enrollment_method", "device_proof")]) });
    const out = await posture.refreshFromSource(attested, ref(cast, org));
    // `enrollment_method` kan kun være server_observed: en attestert kilde får ikke levere den.
    expect(out).toMatchObject({ ok: true, recorded: ["attestation"], rejected: 1 });
    expect((await h.posture(org.tenant, org.device)).map((r) => `${r.evidence_kind}:${r.source}`)).toEqual(["attestation:attested"]);
    for (const broken of [{ source: "client_reported" }, { name: "Bad Name" }, { name: "" }, { name: "x".repeat(40) }, { source: "trusted" }] as Array<Partial<DevicePostureSource>>) {
      expect(await posture.refreshFromSource(fakeSource(broken as never), ref(cast, org)), JSON.stringify(broken)).toEqual({ ok: false, code: "source_invalid" });
    }
  });

  it("en kilde som kaster, svarer med noe annet enn en liste, eller ikke svarer innen fristen endrer ingenting (fail closed)", async () => {
    const { posture } = services({ portTimeoutMs: 30 });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const throwing = fakeSource({ collect: () => Promise.reject(new Error("hemmelig-detalj-skal-ikke-lekke")) });
    const notList = fakeSource({ collect: () => Promise.resolve({ evidence_kind: "app_version" } as never) });
    const hanging = fakeSource({ collect: () => new Promise<never>(() => undefined) });
    const syncThrow = fakeSource({ collect: () => { throw new Error("sync"); } });
    for (const source of [throwing, notList, hanging, syncThrow]) {
      expect(await posture.refreshFromSource(source, ref(cast, org))).toEqual({ ok: false, code: "source_unavailable" });
    }
    expect(await h.posture(org.tenant, org.device)).toEqual([]);
    expect(await h.audits(org.tenant, "device.posture_recorded", org.device)).toEqual([]);
  });

  it("tidsgrensene ved innsamling fra en kilde er presise (±1 ms): utløp NØYAKTIG nå avvises, 1 ms før er gyldig; 5 minutters tidsavvik er gyldig og klemmes til nå, 1 ms over avvises (mutantene PO07-PO09)", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    const SKEW = 5 * 60_000;
    const run = (items: PostureObservation[]) => posture.refreshFromSource(fakeSource({ collect: () => Promise.resolve(items) }), ref(cast, org));
    // Utløp: observert + levetid (last_seen: ett døgn) <= nå er allerede utløpt; 1 ms senere er den fersk.
    expect(await run([obs("last_seen", "seen", clock - DAY)])).toMatchObject({ ok: true, recorded: [], rejected: 1 });
    expect(await h.posture(org.tenant, org.device)).toEqual([]);
    expect(await run([obs("last_seen", "seen", clock - DAY + 1)])).toMatchObject({ ok: true, recorded: ["last_seen"], rejected: 0 });
    // Tidsavvik: nøyaktig 5 minutter frem er gyldig og klemmes til nå (ingen evidens som «lever» fra et fremtidig tidspunkt), 1 ms over avvises.
    expect(await run([obs("last_seen", "seen", clock + SKEW)])).toMatchObject({ ok: true, recorded: ["last_seen"], rejected: 0 });
    const lastSeen = (await h.posture(org.tenant, org.device)).find((r) => r.evidence_kind === "last_seen");
    expect(Math.abs((lastSeen?.observed_ms ?? 0) - clock)).toBeLessThan(2);
    expect(Math.round((lastSeen?.expires_ms ?? 0) - (lastSeen?.observed_ms ?? 0))).toBe(DAY);
    expect(await run([obs("app_version", "4.0.0", clock + SKEW + 1)])).toMatchObject({ ok: true, recorded: [], rejected: 1 });
    expect((await h.posture(org.tenant, org.device)).some((r) => r.evidence_kind === "app_version")).toBe(false);
  });

  it("tak på observasjoner: nr. 33 og utover leses aldri (verdien i nr. 33 når ikke databasen) og telles som avvist (mutant PO12)", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    const items = [...Array.from({ length: 32 }, () => obs("app_version", "3.0.0")), obs("app_version", "2.5.0")];
    const out = await posture.refreshFromSource(fakeSource({ collect: () => Promise.resolve(items) }), ref(cast, org));
    expect(out).toMatchObject({ ok: true, recorded: ["app_version"], rejected: 1 });
    expect((await h.posture(org.tenant, org.device)).find((r) => r.evidence_kind === "app_version")?.value).toBe("3.0.0");
  });

  it("kilden får aldri se nøkkel eller personopplysninger: kun tenant, enhet og enhetstype; og mer enn 32 observasjoner kappes (resten telles som avvist)", async () => {
    const { posture } = services();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    let seen: unknown;
    const many = Array.from({ length: 40 }, () => obs("last_seen", "seen"));
    const source = fakeSource({ collect: (r) => { seen = r; return Promise.resolve(many); } });
    const out = await posture.refreshFromSource(source, ref(cast, org));
    expect(seen).toEqual({ tenant_id: org.tenant, device_id: org.device, device_kind: "iphone" });
    expect(out).toMatchObject({ ok: true, rejected: 8 });
    expect((await h.posture(org.tenant, org.device)).filter((r) => r.evidence_kind === "last_seen")).toHaveLength(1);
  });

  it("kilden gjelder bare personens egen enhet (device_not_found for en annen persons enhet, også med gyldige observasjoner) og aldri en tilbakekalt enhet", async () => {
    const { posture } = services();
    const p = await fx.newCast();
    const q = await fx.newCast();
    const org = await fx.addOrg(p);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [q.person, org.tenant]);
    const qDevice = await h.addDevice(q, org);
    const revoked = await h.addDevice(p, org);
    await h.revokeLegacy(revoked);
    clock = Date.now();
    const source = fakeSource({ collect: () => Promise.resolve([obs("app_version", "1.0.0")]) });
    expect(await posture.refreshFromSource(source, ref(p, org, qDevice))).toEqual({ ok: false, code: "device_not_found" });
    expect(await posture.refreshFromSource(source, ref(p, org, revoked))).toEqual({ ok: false, code: "device_revoked" });
    expect(await h.posture(org.tenant, qDevice)).toEqual([]);
    expect(await h.state(qDevice)).toBe("trusted");
    // En kilde-observasjon under minimum nedgraderer enheten den faktisk gjelder.
    expect(await posture.refreshFromSource(source, ref(p, org))).toMatchObject({ ok: true, trust_changed: "limited" });
  });

  it("samtidige rapporter og en eier-endring på samme enhet: ingen vranglås, ubrutt historikk, og eieren vinner aldri over en senere rapport uten at historikken viser det", async () => {
    const { posture, trust } = services({ rate: { max: 500, windowMs: 60_000 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    clock = Date.now();
    const work: Array<Promise<unknown>> = [];
    for (let i = 0; i < 6; i += 1) {
      work.push(posture.recordClientReport(subject(cast, org), { app_version: i % 2 === 0 ? "1.0.0" : "3.0.0" }));
      work.push(posture.recordObserved(subject(cast, org), [{ evidence_kind: "last_seen", value: "seen" }]));
      work.push(trust.transition({ tenant_id: org.tenant, device_id: org.device, to: i % 2 === 0 ? "limited" : "trusted", actor: "owner", reason: i % 2 === 0 ? "owner_downgraded" : "owner_restored", actor_ref: ownerRef(cast) }));
    }
    const settled = await Promise.all(work);
    expect(settled).toHaveLength(18);
    await h.expectConsistentChain(org.device);
  });
});
