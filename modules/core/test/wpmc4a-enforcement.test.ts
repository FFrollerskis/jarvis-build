import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { clientSafeGrantReason, parseDeviceTrustPolicy, DEFAULT_DEVICE_TRUST_POLICY, type AuthStrength, type DeviceTrustPolicy } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, DeviceTrustService, TrustAuditDedupe, VoiceSessionAuthority, authorizeProvenDevice, checkTrustOnIssue, gateVerdict, trustAuditPayload, trustCheck, withTenantTransaction, type DeviceAuthorityDeps
} from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org, type Services } from "./support/wpmc3-fix1-db.ts";
import { deviceProofFor, mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a K5: håndhevingen (observe -> enforce) mot EKTE Postgres som runtime-rolle:
 *  A. utstedelse (`authorizeProvenDevice`, `ChannelSessionAuthority`, `VoiceSessionAuthority`): AV = main, observe = revisjon uten atferdsendring, enforce = nekt uten sideeffekt og med ÉN klientkode.
 *  B. `verify` (ÉN setning, begge SQL-variantene: med og uten org-sesjoner): et eksisterende grant nedgraderes ved neste verify; posture-utløp ±1 ms; observe-revisjonen dedupes.
 *  C. org-switch (MC-3 I4): målets enhet må ha tillit til sesjonen; limited/revoked/mangler posture kommer ikke inn.
 *  D. flere personer i samme tenant og samme person i flere tenants.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("wpmc4aen");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4aen");
  h = mc4aHelpers(db, "mc4aen");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

type Mode = "off" | "observe" | "enforce";
interface Scene {
  cast: SigningCast;
  org: Org;
  svc: Services;
  deps: DeviceAuthorityDeps;
  gate: DeviceTrustService | undefined;
}

/** Org med en enhet hvis type er verifisert av server-kode (`trusted_provisioning`), slik at innrullingsmåten er server-observert evidens. */
async function scene(mode: Mode, opts: { policy?: DeviceTrustPolicy; orgSessions?: boolean; verified?: boolean } = {}): Promise<Scene> {
  const cast = await newSigningCast(db, "mc4aen");
  const org = await fx.addOrg(cast, opts.verified === false ? {} : { deviceKind: "web_browser" });
  return sceneFor(mode, cast, org, opts);
}

function sceneFor(mode: Mode, cast: SigningCast, org: Org, opts: { policy?: DeviceTrustPolicy; orgSessions?: boolean } = {}): Scene {
  const gate = mode === "off" ? undefined : new DeviceTrustService(app, { mode, ...(opts.policy !== undefined ? { policy: opts.policy } : {}) });
  const svc = fx.services({ grantOpts: { ...(gate !== undefined ? { deviceTrust: gate } : {}), ...(opts.orgSessions === false ? { orgSessions: false } : {}) } });
  const deps: DeviceAuthorityDeps = { pool: app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices };
  return { cast, org, svc, deps, gate };
}

const request = (s: Scene, strength: AuthStrength = "signed", device: string = s.org.device) => ({
  person_id: s.cast.person, tenant_id: s.org.tenant, device_id: device, memory_space: "business" as const, channel: "web" as const, auth_strength: strength, proven_key_fingerprint: s.cast.fingerprint
});
const grantCount = async (deviceId: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE device_id = $1", [deviceId])).rows[0].n as number;
const trustAudits = async (tenant: string, deviceId: string, type: string) => h.audits(tenant, type, deviceId);
const limit = (s: Scene, device: string = s.org.device): Promise<void> => h.forceState(device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);

describe("A: utstedelse", () => {
  it("AV (ingen gate): en limited enhet og en enhet uten verifisert type får grant akkurat som i main, og ingen trust-rader skrives", async () => {
    const s = await scene("off", { verified: false });
    await limit(s);
    const out = await authorizeProvenDevice(s.deps, request(s));
    expect(out.ok).toBe(true);
    expect(await grantCount(s.org.device)).toBe(1);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny")).toEqual([]);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).toEqual([]);
  });

  it("observe: et grant utstedes uendret for en limited enhet, og device.trust_would_deny (ALLOW, faste koder, ingen PII) skrives i samme transaksjon; ingen device.trust_denied", async () => {
    const s = await scene("observe");
    await limit(s);
    const out = await authorizeProvenDevice(s.deps, request(s));
    expect(out.ok).toBe(true);
    expect(await grantCount(s.org.device)).toBe(1);
    const rows = await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "device_trust_limited", person_id: s.cast.person });
    expect(rows[0]?.payload).toEqual({ mode: "observe", surface: "issue", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
    expect(JSON.stringify(rows)).not.toMatch(/grt_|BEGIN|PRIVATE|pem/i);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).toEqual([]);
  });

  it("enforce: en trusted enhet med verifisert innrullingsmåte får grant uten noen trust-rad", async () => {
    const s = await scene("enforce");
    const out = await authorizeProvenDevice(s.deps, request(s));
    expect(out.ok).toBe(true);
    expect(await grantCount(s.org.device)).toBe(1);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny")).toEqual([]);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).toEqual([]);
  });

  it("enforce: en limited enhet nektes med ÉN klientkode (reauthorization_required), uten sesjons- eller grant-sideeffekt, og device.trust_denied bærer den interne årsaken", async () => {
    const s = await scene("enforce");
    await limit(s);
    const sessionBefore = (await admin.query("SELECT last_active_at, last_channel FROM sessions WHERE session_id = $1", [s.org.session])).rows[0];
    const out = await authorizeProvenDevice(s.deps, request(s));
    expect(out).toEqual({ ok: false, reason: "reauthorization_required" });
    expect(await grantCount(s.org.device)).toBe(0);
    expect((await admin.query("SELECT last_active_at, last_channel FROM sessions WHERE session_id = $1", [s.org.session])).rows[0]).toEqual(sessionBefore);
    expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [s.org.tenant])).rows[0].n).toBe(1);
    const rows = await trustAudits(s.org.tenant, s.org.device, "device.trust_denied");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "DENY", reason: "device_trust_limited", person_id: s.cast.person });
    expect(rows[0]?.payload).toEqual({ mode: "enforce", surface: "issue", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny")).toEqual([]);
  });

  it("enforce: en enhet uten verifisert type (posture mangler) nektes, men klienten ser samme kode som for limited (ingen orakel)", async () => {
    const limited = await scene("enforce");
    await limit(limited);
    const missing = await scene("enforce", { verified: false });
    const a = await authorizeProvenDevice(limited.deps, request(limited));
    const b = await authorizeProvenDevice(missing.deps, request(missing));
    expect(a).toEqual({ ok: false, reason: "reauthorization_required" });
    expect(b).toEqual(a);
    expect((await trustAudits(missing.org.tenant, missing.org.device, "device.trust_denied"))[0]).toMatchObject({ reason: "device_posture_missing" });
    expect(await grantCount(missing.org.device)).toBe(0);
  });

  it("enforce: utløpt posture gir device_posture_stale (skilt fra mangler) i revisjonen; fersk posture slipper gjennom", async () => {
    const policy = parseDeviceTrustPolicy({
      required_evidence: { A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method", "app_version"] },
      min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "client_reported" },
      on_missing: { A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" },
      min_app_version: null, min_os_version: {}, evidence_ttl_ms: DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms
    });
    const s = await scene("enforce", { policy });
    const missing = await authorizeProvenDevice(s.deps, request(s));
    expect(missing).toEqual({ ok: false, reason: "reauthorization_required" });
    const now = Date.now();
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '2.0.0', 'client_reported', to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0))", [s.org.tenant, s.org.device, now - 7_200_000, now - 3_600_000]);
    expect(await authorizeProvenDevice(s.deps, request(s), now)).toEqual({ ok: false, reason: "reauthorization_required" });
    const reasons = (await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).map((r) => r.reason);
    expect(reasons).toEqual(["device_posture_missing", "device_posture_stale"]);
    await admin.query("UPDATE device_posture_evidence SET observed_at = to_timestamp($3 / 1000.0), expires_at = to_timestamp($4 / 1000.0) WHERE tenant_id = $1 AND device_id = $2", [s.org.tenant, s.org.device, now - 1_000, now + 3_600_000]);
    expect((await authorizeProvenDevice(s.deps, request(s), now)).ok).toBe(true);
  });

  it("enforce: styrken avgjør klassen: passive (A) er tillatt for en limited enhet, active (B) og signed (D) nektes", async () => {
    const s = await scene("enforce");
    await limit(s);
    expect((await authorizeProvenDevice(s.deps, request(s, "passive"))).ok).toBe(true);
    expect(await authorizeProvenDevice(s.deps, request(s, "active"))).toEqual({ ok: false, reason: "reauthorization_required" });
    expect(await authorizeProvenDevice(s.deps, request(s, "signed"))).toEqual({ ok: false, reason: "reauthorization_required" });
    expect(await grantCount(s.org.device)).toBe(1);
    const classes = (await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).map((r) => r.payload["class"]);
    expect(classes).toEqual(["B", "D"]);
  });

  it("en tilbakekalt enhet gir unknown_device som i main, i ALLE moduser (revoked håndheves uavhengig av flagget, FØR trust vurderes), og et revoked-grant er dødt i alle moduser", async () => {
    for (const mode of ["off", "observe", "enforce"] as const) {
      const s = await scene(mode);
      const second = await h.addDevice(s.cast, s.org, { pem: s.cast.pem });
      await h.revokeLegacy(second);
      const out = await authorizeProvenDevice(s.deps, request(s, "signed", second));
      expect(out, mode).toEqual({ ok: false, reason: "unknown_device" });
      expect(await grantCount(second), mode).toBe(0);
      expect(await trustAudits(s.org.tenant, second, "device.trust_would_deny"), mode).toEqual([]);
    }
  });

  it("begge autoritetene (kanal og tale) gir reauthorization_required til klienten når enforce nekter, og et gyldig bevis for en trusted enhet virker som før", async () => {
    const s = await scene("enforce");
    const channel = new ChannelSessionAuthority(s.deps);
    const voice = new VoiceSessionAuthority(s.deps);
    const okChannel = await channel.authorize("web", deviceProofFor(s.svc.devices, s.cast, s.org.tenant, s.org.device));
    expect(okChannel.ok).toBe(true);
    const okVoice = await voice.authorize(deviceProofFor(s.svc.devices, s.cast, s.org.tenant, s.org.device, "business", "voice_session"));
    expect(okVoice.ok).toBe(true);
    await limit(s);
    expect(await channel.authorize("web", deviceProofFor(s.svc.devices, s.cast, s.org.tenant, s.org.device))).toEqual({ ok: false, reason: "reauthorization_required" });
    expect(await voice.authorize(deviceProofFor(s.svc.devices, s.cast, s.org.tenant, s.org.device, "business", "voice_session"))).toEqual({ ok: false, reason: "reauthorization_required" });
  });
});

describe.each([[true], [false]])("B: verify (org-sesjoner = %s)", (orgSessions) => {
  const opts = { orgSessions };

  it("enforce: et signert grant utstedt mens enheten var trusted nektes ved NESTE verify etter en nedgradering, og virker igjen etter gjenoppretting (uten ny utstedelse)", async () => {
    const s = await scene("off");
    const out = await authorizeProvenDevice(s.deps, request(s));
    if (!out.ok) throw new Error("setup");
    const token = out.grant.grant_token;
    const enforcing = sceneFor("enforce", s.cast, s.org, opts);
    expect((await enforcing.svc.grants.verify(token)).ok).toBe(true);
    await limit(s);
    const denied = await enforcing.svc.grants.verify(token);
    expect(denied).toEqual({ ok: false, reason: "device_trust_limited" });
    expect(clientSafeGrantReason((denied as { reason: string }).reason)).toBe("reauthorization_required");
    expect((await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).at(-1)).toMatchObject({ decision: "DENY", reason: "device_trust_limited" });
    expect((await h.audits(s.org.tenant, "session_grant.denied", s.org.device)).at(-1)).toMatchObject({ reason: "device_trust_limited" });
    await h.forceState(s.org.device, "trusted", "owner", "owner_restored", `person:${s.cast.person}`);
    expect((await enforcing.svc.grants.verify(token)).ok).toBe(true);
  });

  it("enforce: et grant med styrken passive (klasse A) består for en limited enhet; active og signed gjør det ikke", async () => {
    const s = await scene("off");
    const tokens: Record<string, string> = {};
    for (const strength of ["passive", "active", "signed"] as const) {
      const out = await authorizeProvenDevice(s.deps, request(s, strength));
      if (!out.ok) throw new Error("setup");
      tokens[strength] = out.grant.grant_token;
    }
    await limit(s);
    const enforcing = sceneFor("enforce", s.cast, s.org, opts);
    expect((await enforcing.svc.grants.verify(tokens["passive"])).ok).toBe(true);
    expect(await enforcing.svc.grants.verify(tokens["active"])).toEqual({ ok: false, reason: "device_trust_limited" });
    expect(await enforcing.svc.grants.verify(tokens["signed"])).toEqual({ ok: false, reason: "device_trust_limited" });
  });

  it("observe: verify gir samme svar som uten gate, og device.trust_would_deny skrives høyst én gang pr 5-minuttersvindu pr (enhet, klasse, årsak)", async () => {
    const s = await scene("off");
    const out = await authorizeProvenDevice(s.deps, request(s));
    if (!out.ok) throw new Error("setup");
    await limit(s);
    const observing = sceneFor("observe", s.cast, s.org, opts);
    const t0 = Date.now();
    for (let i = 0; i < 5; i += 1) expect((await observing.svc.grants.verify(out.grant.grant_token, t0 + i)).ok).toBe(true);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny")).toHaveLength(1);
    expect((await observing.svc.grants.verify(out.grant.grant_token, t0 + 5 * 60_000 - 1)).ok).toBe(true);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny")).toHaveLength(1);
    expect((await observing.svc.grants.verify(out.grant.grant_token, t0 + 5 * 60_000 + 10)).ok).toBe(true);
    const rows = await trustAudits(s.org.tenant, s.org.device, "device.trust_would_deny");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.payload).toEqual({ mode: "observe", surface: "verify", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).toEqual([]);
  });

  it("enforce: posture som utløper ved T er fersk ved T-1 og utløpt ved T og T+1 (±1 ms); utløpt gir intern årsak device_posture_stale", async () => {
    const policy = parseDeviceTrustPolicy({
      required_evidence: { A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method", "app_version"] },
      min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "client_reported" },
      on_missing: { A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" },
      min_app_version: null, min_os_version: {}, evidence_ttl_ms: DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms
    });
    const s = await scene("off");
    const issuedAt = Date.now();
    const out = await authorizeProvenDevice(s.deps, request(s), issuedAt);
    if (!out.ok) throw new Error("setup");
    const expiry = issuedAt + 60_000;
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '3.1.4', 'client_reported', to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0))", [s.org.tenant, s.org.device, expiry - 3_600_000, expiry]);
    const enforcing = sceneFor("enforce", s.cast, s.org, { ...opts, policy });
    expect((await enforcing.svc.grants.verify(out.grant.grant_token, expiry - 1)).ok).toBe(true);
    expect(await enforcing.svc.grants.verify(out.grant.grant_token, expiry)).toEqual({ ok: false, reason: "device_posture_stale" });
    expect(await enforcing.svc.grants.verify(out.grant.grant_token, expiry + 1)).toEqual({ ok: false, reason: "device_posture_stale" });
  });

  it("enforce: en enhet uten verifisert type (posture mangler) mister et grant som ble utstedt før enforce; en annen persons enhet i samme tenant berøres ikke", async () => {
    const s = await scene("off", { verified: false });
    const out = await authorizeProvenDevice(s.deps, request(s));
    if (!out.ok) throw new Error("setup");
    // Q: en annen person i SAMME tenant med verifisert enhet.
    const q = await newSigningCast(db, "mc4aen");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [q.person, s.org.tenant]);
    const qDevice = await h.addDevice(q, s.org, { pem: q.pem, deviceKind: "web_browser" });
    const qOut = await authorizeProvenDevice(s.deps, { ...request(s), person_id: q.person, device_id: qDevice, proven_key_fingerprint: q.fingerprint });
    if (!qOut.ok) throw new Error("setup q");
    const enforcing = sceneFor("enforce", s.cast, s.org, opts);
    expect(await enforcing.svc.grants.verify(out.grant.grant_token)).toEqual({ ok: false, reason: "device_posture_missing" });
    expect((await enforcing.svc.grants.verify(qOut.grant.grant_token)).ok).toBe(true);
  });

  it("AV: verify kjører uten trust (en limited enhet beholder et signert grant som i main)", async () => {
    const s = await scene("off");
    const out = await authorizeProvenDevice(s.deps, request(s));
    if (!out.ok) throw new Error("setup");
    await limit(s);
    expect((await s.svc.grants.verify(out.grant.grant_token)).ok).toBe(true);
    expect(await trustAudits(s.org.tenant, s.org.device, "device.trust_denied")).toEqual([]);
  });

  it("nøkkelrotasjon/tilbakekalling slår fortsatt inn FØR trust (device_authority_revoked), uavhengig av modus", async () => {
    const s = await scene("off");
    const second = await h.addDevice(s.cast, s.org, { pem: s.cast.pem, deviceKind: "web_browser" });
    const out = await authorizeProvenDevice(s.deps, request(s, "signed", second));
    if (!out.ok) throw new Error("setup");
    await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [second]);
    for (const mode of ["off", "observe", "enforce"] as const) {
      const other = sceneFor(mode, s.cast, s.org, opts);
      expect(await other.svc.grants.verify(out.grant.grant_token), mode).toEqual({ ok: false, reason: "device_authority_revoked" });
    }
  });
});

describe("C: org-switch (MC-3 I4)", () => {
  async function twoOrgs(mode: Mode, opts: { verified?: boolean; targetKind?: string } = {}) {
    const cast = await newSigningCast(db, "mc4aen");
    const a = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const b = await fx.addOrg(cast, opts.verified === false ? {} : { deviceKind: opts.targetKind ?? "web_browser" });
    const s = sceneFor(mode, cast, a);
    return { cast, a, b, s };
  }

  it("enforce: en limited måltenant-enhet kommer IKKE inn (target_authorization_failed), uten grant/segment i måltenanten; kilde-tenanten reviderer med intern årsak og faste koder", async () => {
    const { cast, a, b, s } = await twoOrgs("enforce");
    await h.forceState(b.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    const src = await fx.sourceGrant(s.svc, cast, a);
    const segmentsBefore = (await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant])).rows[0].n as number;
    const out = await s.svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(out).toEqual({ ok: false, code: "target_authorization_failed" });
    expect(await grantCount(b.device)).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant])).rows[0].n).toBe(segmentsBefore);
    const denied = (await fx.auditRows(a.tenant, "session.org_switch_denied")).at(-1);
    expect(denied).toMatchObject({ decision: "DENY", reason: "target_authorization_failed" });
    expect(denied?.payload).toMatchObject({ detail: "device_trust_limited", mode: "enforce", surface: "switch", state: "limited", requested_strength: "signed", class: "D", reason: "device_trust_limited" });
    expect(await fx.auditRows(b.tenant, "session.org_switch")).toEqual([]);
  });

  it("enforce: måltenant-enhet uten verifisert type (posture mangler) kommer ikke inn; en trusted og verifisert enhet kommer inn som før", async () => {
    const missing = await twoOrgs("enforce", { verified: false });
    const src1 = await fx.sourceGrant(missing.s.svc, missing.cast, missing.a);
    expect(await missing.s.svc.orgs.switchOrg({ identity: src1.identity, grant: src1.grant, target_tenant_id: missing.b.tenant })).toEqual({ ok: false, code: "target_authorization_failed" });
    expect((await fx.auditRows(missing.a.tenant, "session.org_switch_denied")).at(-1)?.payload).toMatchObject({ detail: "device_posture_missing" });
    const good = await twoOrgs("enforce");
    const src2 = await fx.sourceGrant(good.s.svc, good.cast, good.a);
    const out = await good.s.svc.orgs.switchOrg({ identity: src2.identity, grant: src2.grant, target_tenant_id: good.b.tenant });
    expect(out.ok).toBe(true);
    expect(await grantCount(good.b.device)).toBe(1);
  });

  it("en tilbakekalt måltenant-enhet kommer ikke inn i noen modus (target_device_not_enrolled, som i main)", async () => {
    for (const mode of ["off", "observe", "enforce"] as const) {
      const { cast, a, b, s } = await twoOrgs(mode);
      await h.revokeLegacy(b.device);
      const src = await fx.sourceGrant(s.svc, cast, a);
      expect(await s.svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant }), mode).toEqual({ ok: false, code: "target_device_not_enrolled" });
      expect(await grantCount(b.device), mode).toBe(0);
    }
  });

  it("observe: en limited måltenant-enhet kommer inn som før, og device.trust_would_deny (surface switch) skrives i måltenanten", async () => {
    const { cast, a, b, s } = await twoOrgs("observe");
    await h.forceState(b.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    const src = await fx.sourceGrant(s.svc, cast, a);
    const out = await s.svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(out.ok).toBe(true);
    const rows = await trustAudits(b.tenant, b.device, "device.trust_would_deny");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ mode: "observe", surface: "switch", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
  });

  it("AV: en limited måltenant-enhet kommer inn som i main, uten trust-rader", async () => {
    const { cast, a, b, s } = await twoOrgs("off");
    await h.forceState(b.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    const src = await fx.sourceGrant(s.svc, cast, a);
    expect((await s.svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).ok).toBe(true);
    expect(await trustAudits(b.tenant, b.device, "device.trust_would_deny")).toEqual([]);
  });

  it("enforce: kilde-enheten som er limited kan ikke engang vise frem kilde-grantet (verify nekter), så en switch kan aldri startes fra den", async () => {
    const { cast, a, s } = await twoOrgs("enforce");
    const src = await fx.sourceGrant(s.svc, cast, a);
    await h.forceState(a.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    expect(await s.svc.grants.verify(src.token)).toEqual({ ok: false, reason: "device_trust_limited" });
  });

  it("enforce: en annen persons enheter i måltenanten påvirker ikke personens egen switch (flere personer i samme tenant)", async () => {
    const { cast, a, b, s } = await twoOrgs("enforce");
    const other = await newSigningCast(db, "mc4aen");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [other.person, b.tenant]);
    const otherDevice = await h.addDevice(other, b, { pem: other.pem });
    await h.forceState(otherDevice, "limited", "owner", "owner_downgraded", `person:${other.person}`);
    const src = await fx.sourceGrant(s.svc, cast, a);
    expect((await s.svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).ok).toBe(true);
    expect(await grantCount(otherDevice)).toBe(0);
  });
});

describe("D: samme person i flere tenants, flere personer i en tenant", () => {
  it("nedgradering av en enhet i tenant A rører aldri personens enhet i tenant B (egen rad, egen tilstand)", async () => {
    const cast = await newSigningCast(db, "mc4aen");
    const a = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const b = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const sa = sceneFor("enforce", cast, a);
    const sb = sceneFor("enforce", cast, b);
    await h.forceState(a.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    expect(await authorizeProvenDevice(sa.deps, request(sa))).toEqual({ ok: false, reason: "reauthorization_required" });
    expect((await authorizeProvenDevice(sb.deps, request(sb))).ok).toBe(true);
  });

  it("to personer i samme tenant: P limited, Q trusted; Q får grant og P nektes, og audit-radene bærer riktig person", async () => {
    const p = await newSigningCast(db, "mc4aen");
    const q = await newSigningCast(db, "mc4aen");
    const org = await fx.addOrg(p, { deviceKind: "web_browser" });
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [q.person, org.tenant]);
    const qDevice = await h.addDevice(q, org, { pem: q.pem, deviceKind: "web_browser" });
    const sp = sceneFor("enforce", p, org);
    await h.forceState(org.device, "limited", "owner", "owner_downgraded", `person:${p.person}`);
    expect(await authorizeProvenDevice(sp.deps, request(sp))).toEqual({ ok: false, reason: "reauthorization_required" });
    const qOut = await authorizeProvenDevice(sp.deps, { ...request(sp), person_id: q.person, device_id: qDevice, proven_key_fingerprint: q.fingerprint });
    expect(qOut.ok).toBe(true);
    expect((await trustAudits(org.tenant, org.device, "device.trust_denied"))[0]).toMatchObject({ person_id: p.person });
    expect(await trustAudits(org.tenant, qDevice, "device.trust_denied")).toEqual([]);
  });
});

describe("E: gaten alene (fail closed, revisjonsnyttelast uten rå verdier, dedupe)", () => {
  const gate = { mode: "enforce" as const, policy: DEFAULT_DEVICE_TRUST_POLICY };

  it("uleselige fakta (enheten finnes ikke) er `revoked` for ALLE styrker, også en ukjent: ingen styrke slipper gjennom (mutant G01), og checkTrustOnIssue nekter en enhet som ikke finnes", async () => {
    for (const strength of ["passive", "active", "signed", "bogus", undefined]) {
      const check = trustCheck(gate, null, strength, Date.now(), "issue");
      expect(check.allowed, String(strength)).toBe(false);
      expect(check.reason, String(strength)).toBe("device_trust_revoked");
      expect(check.payload, String(strength)).toMatchObject({ mode: "enforce", surface: "issue", state: "unknown", decision: "deny", reason: "device_trust_revoked" });
    }
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const service = new DeviceTrustService(app, { mode: "enforce" });
    await expect(
      withTenantTransaction(app, org.tenant, (client) =>
        checkTrustOnIssue(client, service, { tenant_id: org.tenant, person_id: cast.person, device_id: "d-finnes-ikke", session_id: "s-x", auth_strength: "passive", surface: "issue" }, Date.now()))
    ).rejects.toMatchObject({ name: "DeviceTrustIssueDenied", reason: "device_trust_revoked" });
  });

  it("revisjonsnyttelasten bærer kun kjente koder: en ukjent tilstand, styrke eller årsak blir `unknown`, aldri en rå verdi (mutant G04)", () => {
    const garbage = "<script>tok_hemmelig_123";
    const facts = { state: garbage, device_kind_source: garbage, evidence: [garbage] };
    const verdict = gateVerdict(gate, facts, garbage, Date.now());
    const payload = trustAuditPayload("observe", "verify", facts, garbage, verdict);
    expect(payload).toEqual({ mode: "observe", surface: "verify", state: "unknown", requested_strength: "unknown", class: "D", decision: "deny", reason: "device_trust_revoked" });
    expect(JSON.stringify(payload)).not.toContain("script");
    expect(JSON.stringify(payload)).not.toContain("hemmelig");
    // kjente verdier går uendret gjennom
    const limited = { state: "limited", device_kind_source: "enrollment_ticket", evidence: [] };
    expect(trustAuditPayload("enforce", "switch", limited, "passive", gateVerdict(gate, limited, "passive", Date.now()))).toEqual({
      mode: "enforce", surface: "switch", state: "limited", requested_strength: "passive", class: "A", decision: "allow_limited", reason: "device_trust_limited"
    });
  });

  it("dedupe av observe-revisjonen: samme nøkkel skrives høyst én gang pr vindu, vinduet er utløpt NØYAKTIG ved fristen, bakover i tid er ikke «innenfor», og størrelsen er begrenset (mutantene G05/G06)", () => {
    const d = new TrustAuditDedupe(1_000, 3);
    expect(d.shouldWrite("a", 0)).toBe(true);
    expect(d.shouldWrite("a", 1)).toBe(false);
    expect(d.shouldWrite("a", 999)).toBe(false);
    expect(d.shouldWrite("a", 1_000)).toBe(true);
    expect(d.shouldWrite("a", 1_999)).toBe(false);
    // klokken har gått bakover: en oppføring «fra fremtiden» regnes ikke som innenfor vinduet
    expect(d.shouldWrite("a", 500)).toBe(true);
    // en annen nøkkel er uavhengig; tak på 3 oppføringer (eldste byttes ut)
    expect(d.shouldWrite("b", 500)).toBe(true);
    expect(d.shouldWrite("c", 500)).toBe(true);
    expect(d.shouldWrite("x", 500)).toBe(true); // a (eldst) byttes ut
    expect(d.shouldWrite("c", 501)).toBe(false);
    expect(d.shouldWrite("a", 501)).toBe(true); // a var byttet ut: skrives igjen (og b byttes ut)
    expect(d.shouldWrite("b", 502)).toBe(true);
  });
});
