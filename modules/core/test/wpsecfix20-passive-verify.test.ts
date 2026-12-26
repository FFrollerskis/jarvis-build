import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPANY_LOCK_AUDIT_TYPES } from "@jarvis/contracts";
import { CompanyLockService } from "@jarvis/core";
import { RecordingCompanyLockSignalSink } from "@jarvis/core/testing";
import { mc3Fixtures, startMc3Db, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast } from "./support/wpmc4a-db.ts";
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

  it("observe: et ja uten noen skriving (ingen would_deny, ingen «sist brukt»)", async () => {
    const s = await scene("observe");
    expect((await s.svc.grants.verify(s.token, s.t0 + sec(400), { passive: true })).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toEqual([]);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(s.t0);
    expect((await s.svc.grants.verify(s.token, s.t0 + sec(400))).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toHaveLength(1);
  });
});
