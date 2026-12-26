import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPANY_LOCK_AUDIT_TYPES } from "@jarvis/contracts";
import { CompanyLockService, DeviceTrustService, VoiceSessionAuthority, withTenantTransaction } from "@jarvis/core";
import { RecordingCompanyLockSignalSink } from "@jarvis/core/testing";
import { mc3Fixtures, startMc3Db, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast } from "./support/wpmc4a-db.ts";
import { ageDevices, auditOf, lastSeenMs, setLastSeen } from "./support/wpmc4b-db.ts";

/**
 * WP-SECFIX20: `verify(..., { passive: true })` (talegatewayens revalidering) gir SAMME svar som en vanlig verify, men skriver ingenting ved et JA: en åpen mikrofon holder ikke en sesjon aktiv for
 * bedriftslåsen og lager ingen observe-rader.
 */
let db: Mc3Db;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("sf20pv");
  fx = mc3Fixtures(db, "sf20pv");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const sec = (n: number): number => n * 1000;

async function scene(mode: "observe" | "enforce") {
  const cast = await newSigningCast(db, "sf20pv");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: "elevated" } });
  await ageDevices(db, org.tenant);
  const lock = new CompanyLockService({ mode, signals: new RecordingCompanyLockSignalSink() });
  const svc = fx.services({ grantOpts: { companyLock: lock }, orgOpts: { companyLock: lock } });
  const t0 = Date.now();
  const source = await fx.sourceGrant(svc, cast, org, "signed", t0);
  await setLastSeen(db, org.tenant, org.device, t0);
  return { cast, org, svc, t0, token: source.token };
}

describe("passiv verify mot bedriftslåsen", () => {
  it("samme ja, men «sist brukt» røres ikke (en vanlig verify gjør det)", async () => {
    const s = await scene("enforce");
    expect((await s.svc.grants.verify(s.token, s.t0 + sec(100), { passive: true })).ok).toBe(true);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(s.t0);
    expect((await s.svc.grants.verify(s.token, s.t0 + sec(100))).ok).toBe(true);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(s.t0 + sec(100));
  });

  it("samme nei for en låst sesjon (revidert), og den låses ikke opp", async () => {
    const s = await scene("enforce");
    const result = await s.svc.grants.verify(s.token, s.t0 + sec(400), { passive: true });
    expect(result).toEqual({ ok: false, reason: "grant_company_locked" });
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(s.t0);
    expect((await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ decision: "DENY", reason: "idle_exceeded" });
    expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ reason: "grant_company_locked", payload: { detail: "idle_exceeded" } });
  });

  it("talegatewayens rute-oppslag (`validateVoiceGrant`) bruker den passive lesingen: ja for et talegrant, «sist brukt» urørt", async () => {
    const s = await scene("enforce");
    const space = s.org.kind === "business" ? "business" : "personal";
    // Grantet utstedes uten låseporten (en talekanal får ikke nytt grant i en forhøyet tenant); validering skjer mot tjenesten MED porten.
    const issued = await withTenantTransaction(db.app, s.org.tenant, (client) => fx.services().grants.issueOn(client, {
      tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device, session_id: s.org.session, memory_space: space, channel: "voice", auth_strength: "signed", device_key_fingerprint: s.cast.fingerprint
    }, s.t0));
    await setLastSeen(db, s.org.tenant, s.org.device, s.t0); // begge grantene (kilde og tale) har nå samme «sist brukt»
    const authority = new VoiceSessionAuthority({ pool: db.app, sessions: s.svc.sessions, identity: s.svc.identity, grants: s.svc.grants, devices: s.svc.devices });
    expect(await authority.validateVoiceGrant(issued.grant_token, s.t0 + sec(100))).toMatchObject({ ok: true });
    const seen = await db.admin.query("SELECT DISTINCT (EXTRACT(EPOCH FROM last_seen_at) * 1000)::bigint::float8 AS ms FROM session_grants WHERE tenant_id = $1 AND device_id = $2", [s.org.tenant, s.org.device]);
    expect(seen.rows).toEqual([{ ms: s.t0 }]);
  });

  it("observe: et ja uten noen skriving (ingen would_deny, ingen «sist brukt»)", async () => {
    const s = await scene("observe");
    expect((await s.svc.grants.verify(s.token, s.t0 + sec(400), { passive: true })).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toEqual([]);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(s.t0);
    expect((await s.svc.grants.verify(s.token, s.t0 + sec(400))).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toHaveLength(1);
  });
});

describe("passiv verify og enhetstillit i observe", () => {
  it("et ja skriver ingen `device.trust_would_deny` og bruker ikke opp vinduet for en vanlig verify", async () => {
    const h = mc4aHelpers(db, "sf20pv");
    const cast = await newSigningCast(db, "sf20pv");
    const org = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const source = await fx.sourceGrant(fx.services(), cast, org);
    await h.forceState(org.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    const observe = fx.services({ grantOpts: { deviceTrust: new DeviceTrustService(db.app, { mode: "observe" }) } });
    const wouldDeny = async () => auditOf(db, org.tenant, "device.trust_would_deny");
    for (let i = 0; i < 2; i += 1) expect((await observe.grants.verify(source.token, Date.now(), { passive: true })).ok).toBe(true);
    expect(await wouldDeny()).toEqual([]);
    expect((await observe.grants.verify(source.token)).ok).toBe(true);
    expect(await wouldDeny()).toHaveLength(1);
  });
});
