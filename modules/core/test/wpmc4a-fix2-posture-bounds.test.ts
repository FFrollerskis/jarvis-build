import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEFAULT_DEVICE_TRUST_POLICY, OS_FAMILIES, POSTURE_VALUE_MAX_LENGTH, parseDeviceTrustPolicy, validatePostureValue } from "@jarvis/contracts";
import { DevicePostureService, DeviceTrustService } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 2 (N-L5, delta-review mutant D16): grensetester rundt den FAKTISKE lengdegrensen for evidensverdier. Kolonnen `device_posture_evidence.value` har `CHECK (char_length(value) BETWEEN 1 AND 40)` og en regex pr evidenstype; ingen test skrev en gyldig `os_version` på
 * 31-35 tegn, så en mutant som senket grensen til 30 overlevde. Lengste gyldige verdi er `windows:` (8) + fire seksifrede deler med tre punktum (27) = 35 tegn; korteste er ett tegn (`app_version` «7»). Her: hver lengde 31-35 (og 8-30) gjennom tjenesten (klient og server) OG databasen, 1-tegnsverdien, og at
 * det som ligger over (36 og oppover) avvises av begge lagene.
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
  db = await startMc3Db("wpmc4afix2pb");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix2pb");
  h = mc4aHelpers(db, "mc4afix2pb");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

/** En gyldig punktdelt versjon (1-4 deler à 1-6 siffer) på NØYAKTIG `bodyLength` tegn (1-27): færrest mulige deler, sifrene fordelt jevnt. */
function versionOfLength(bodyLength: number): string {
  if (bodyLength < 1 || bodyLength > 27) throw new Error(`utenfor området: ${bodyLength}`);
  const parts = Math.ceil((bodyLength + 1) / 7);
  const digits = bodyLength - (parts - 1);
  const base = Math.floor(digits / parts);
  const extra = digits % parts;
  return Array.from({ length: parts }, (_unused, i) => "9".repeat(base + (i < extra ? 1 : 0))).join(".");
}
/** `windows:` + en gyldig versjon: gir nøyaktig `length` tegn for 9-35 (35 = fire seksifrede deler). */
const windowsOfLength = (length: number): string => `windows:${versionOfLength(length - 8)}`;

describe("N-L5: lengdegrensene for evidensverdier", () => {
  it("korteste og lengste gyldige verdi: ett tegn (app_version) og 35 tegn (os_version) ligger innenfor grensen på 40; ingen gyldig verdi er lengre enn 35 (den generelle grensen 40 er en sikkerhetsmargin)", () => {
    expect(POSTURE_VALUE_MAX_LENGTH).toBe(40);
    expect(validatePostureValue("app_version", "7")).toBe(true);
    const longest = windowsOfLength(35);
    expect(longest).toBe("windows:999999.999999.999999.999999");
    expect(longest).toHaveLength(35);
    expect(validatePostureValue("os_version", longest)).toBe(true);
    // ingen familie gir en lengre gyldig verdi enn 35 tegn
    for (const family of OS_FAMILIES) {
      const value = `${family}:999999.999999.999999.999999`;
      expect(validatePostureValue("os_version", value), value).toBe(true);
      expect(value.length, value).toBeLessThanOrEqual(35);
      expect(validatePostureValue("os_version", `${value}9`), `${value}9`).toBe(false);
      expect(validatePostureValue("os_version", `${family}:9999999.1`), "sju siffer").toBe(false);
    }
    expect(validatePostureValue("app_version", "999999.999999.999999.999999")).toBe(true);
    expect(validatePostureValue("app_version", "999999.999999.999999.999999.1")).toBe(false);
    expect(validatePostureValue("os_version", `windows:${"9".repeat(33)}`)).toBe(false);
  });

  for (const length of [31, 32, 33, 34, 35]) {
    it(`en gyldig os_version på ${length} tegn lagres: klient-rapport, server-observasjon og rå SQL (databasens CHECK-er), med eksakt verdi`, async () => {
      const value = windowsOfLength(length);
      expect(value).toHaveLength(length);
      const trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
      const posture = new DevicePostureService({ pool: app, trust, now: () => clock, rate: { max: 100_000, windowMs: 60_000 } });
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      const subject = { tenant_id: org.tenant, person_id: cast.person, device_id: org.device };
      expect(await posture.recordClientReport(subject, { os_version: value })).toMatchObject({ ok: true, rejected: 0 });
      expect(await posture.recordObserved(subject, [{ evidence_kind: "os_version", value }])).toMatchObject({ ok: true, rejected: 0 });
      expect((await h.posture(org.tenant, org.device)).map((r) => `${r.evidence_kind}/${r.source}/${r.value.length}`).sort()).toEqual([`os_version/client_reported/${length}`, `os_version/server_observed/${length}`]);
      // databasens egne CHECK-er (rå SQL som admin) tar den samme verdien, og en verdi ett tegn lengre (36) tas ikke av noen
      const other = await h.addDevice(cast, org);
      await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'os_version', $3, 'client_reported', now(), now() + interval '1 hour')", [org.tenant, other, value]);
      await expect(admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'os_version', $3, 'server_observed', now(), now() + interval '1 hour')", [org.tenant, other, `${value}${length === 35 ? "9" : "99999999".slice(0, 36 - length)}`])).rejects.toThrow(/device_posture_evidence_(value|value_ck)/);
    });
  }

  it("hver lengde fra 9 til 35 går gjennom (grensene er ikke bare testet i toppen; ingen lengde hoppes over), og et enkelt tegn (app_version `7`) lagres: nedre grense 1", async () => {
    const trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
    const posture = new DevicePostureService({ pool: app, trust, now: () => clock, rate: { max: 100_000, windowMs: 60_000 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const subject = { tenant_id: org.tenant, person_id: cast.person, device_id: org.device };
    let written = 0;
    for (let length = 9; length <= 35; length += 1) {
      const value = windowsOfLength(length);
      expect(value, `${length}`).toHaveLength(length);
      expect(validatePostureValue("os_version", value), value).toBe(true);
      expect(await posture.recordObserved(subject, [{ evidence_kind: "os_version", value }]), value).toMatchObject({ ok: true, rejected: 0 });
      expect((await h.posture(org.tenant, org.device)).find((r) => r.evidence_kind === "os_version")?.value, `lagret ${length}`).toBe(value);
      written += 1;
    }
    expect(written).toBe(27);
    expect(await posture.recordObserved(subject, [{ evidence_kind: "app_version", value: "7" }])).toMatchObject({ ok: true, rejected: 0 });
    const rows = await h.posture(org.tenant, org.device);
    expect(rows.find((r) => r.evidence_kind === "app_version")?.value).toBe("7");
    const other = await h.addDevice(cast, org);
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '7', 'server_observed', now(), now() + interval '1 hour')", [org.tenant, other]);
  });

  it("over taket: en verdi på 41 tegn og tom verdi avvises av både kontrakten og databasen (også for typene uten tallformat)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const posture = new DevicePostureService({ pool: app, trust: new DeviceTrustService(app, { mode: "enforce", policy: POLICY }), now: () => clock, rate: { max: 100_000, windowMs: 60_000 } });
    const subject = { tenant_id: org.tenant, person_id: cast.person, device_id: org.device };
    for (const bad of ["", "9".repeat(41), `windows:${"9".repeat(33)}`]) {
      expect(validatePostureValue("os_version", bad), bad.length.toString()).toBe(false);
      expect(await posture.recordClientReport(subject, { os_version: bad }), `klient ${bad.length}`).toMatchObject({ ok: false });
    }
    for (const [kind, value] of [["app_version", "9".repeat(41)], ["app_version", ""], ["attestation", "passed".repeat(8)], ["last_seen", "seen".repeat(11)]] as const) {
      const source = kind === "attestation" ? "attested" : kind === "last_seen" ? "server_observed" : "client_reported";
      await expect(admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, $3, $4, $5, now(), now() + interval '1 hour')", [org.tenant, org.device, kind, value, source]), `${kind}/${value.length}`).rejects.toThrow(/device_posture_evidence_(value|value_ck)/);
    }
  });
});
