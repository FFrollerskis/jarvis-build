import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPANY_LOCK_AUDIT_TYPES, SESSION_GRANT_TTL_MS, type AuthStrength, type CompanyLockRisk } from "@jarvis/contracts";
import { CompanyLockIssueDenied, CompanyLockService, PgCompanyLockRiskSource, SessionGrantService, authorizeProvenDevice, withTenantTransaction, type CompanyLockServiceOptions, type DeviceAuthorityDeps } from "@jarvis/core";
import { RecordingCompanyLockSignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org, type Services } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";
import { addClassDDenials, addTrustWouldDeny, ageDevices, auditOf, lastSeenMs, normalizeSql, openRecovery, policyWith, publishLockPolicy, setLastSeen, spyPool } from "./support/wpmc4b-db.ts";

/**
 * WP-MC4b K3 (DV4, §3.2): Company Lock mot EKTE Postgres som runtime-rolle (RLS). Hvert blokk-tall tester ÉN egenskap; tidene er injiserte (`nowMs`), terskelgrensene prøves ±1 ms.
 *  A. standard-tier (og NULL/uten profil) har ingen ny friksjon (D-41) og NØYAKTIG én ekstra lesing · B. flagget AV er lik main (setningene) · C. enforce i `verify`: hver terskel og hvert risikosignal fra databasen · D. observe: kun `company_lock.would_deny`
 *  E. utstedelse (`open`) · F. org-switch · G. policy (kun skjerping, kontrollsum, versjoner) · H. risikokilde og signalmottaker feiler aldri en avgjørelse · I. revisjonsinnholdet · J. kryss-tenant.
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("mc4bl");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bl");
  h = mc4aHelpers(db, "mc4bl");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

type Mode = "observe" | "enforce";
interface Scene {
  cast: SigningCast;
  org: Org;
  lock: CompanyLockService;
  sink: RecordingCompanyLockSignalSink;
  svc: Services;
  plain: Services;
}

/** En person med ÉN organisasjon (ekstern, så profilen finnes) og en eldet enhet. `tier` er rå verdi i `organizations.security_tier` (`null` = ingen tier, `"no_profile"` = ingen organisasjonsrad). */
async function scene(tier: string | null, mode: Mode = "enforce", opts: { aged?: boolean; lock?: Partial<CompanyLockServiceOptions>; noRisk?: boolean; sink?: RecordingCompanyLockSignalSink } = {}): Promise<Scene> {
  const cast = await newSigningCast(db, "mc4bl");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: tier === "no_profile" ? null : { relation: "external", tier } });
  if (opts.aged !== false) await ageDevices(db, org.tenant);
  const sink = opts.sink ?? new RecordingCompanyLockSignalSink();
  const lock = new CompanyLockService({ mode, signals: sink, ...(opts.noRisk === true ? {} : { risk: new PgCompanyLockRiskSource(app) }), ...(opts.lock ?? {}) });
  const svc = fx.services({ grantOpts: { companyLock: lock }, orgOpts: { companyLock: lock } });
  return { cast, org, lock, sink, svc, plain: fx.services() };
}

const issue = (s: Scene, nowMs: number, strength: AuthStrength = "signed", viaPlain = false) => fx.sourceGrant(viaPlain ? s.plain : s.svc, s.cast, s.org, strength, nowMs);
const sec = (n: number): number => n * 1000;
const grantRows = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [tenant])).rows[0].n as number;
const NONE: CompanyLockRisk = { recent_class_d_denials: 0, recovery_open: false, device_age_s: null, trust_would_deny_count: 0 };
/**
 * Fiks-runde 1 (B-M5): et FERSKT signert step-up fjerner risikoårsakene, så risikoen når en `request` KUN når step-up-alderen har nådd grensen (elevated 600 s, high 300 s) og sesjonen ellers er i orden (under maks sesjon, ingen inaktivitet). `STALE_AT` er tidspunktet
 * (sekunder etter utstedelsen) der step-up er gammelt: 650 s for elevated (maks sesjon 900 s) og 350 s for high (maks sesjon 600 s). Et verify på dette tidspunktet (med «sist brukt» 5 s før) er det risikotestene bruker; et verify rett etter utstedelsen (fersk) er alltid ok.
 */
const STALE_AT = { elevated: sec(650), high: sec(350) } as const;
async function verifyStale(s: { svc: Services; org: Org }, token: string, t0: number, tier: "elevated" | "high"): ReturnType<Services["grants"]["verify"]> {
  const at = t0 + STALE_AT[tier];
  await setLastSeen(db, s.org.tenant, s.org.device, at - sec(5));
  return s.svc.grants.verify(token, at);
}

describe("A: standard-tier har ingen ny friksjon (D-41) og kun tier-lesingen koster noe", () => {
  it.each([["standard"], [null], ["no_profile"]])("tier %s: utstedelse og verify ved +0/+200/+839 s er ok, uten lock-revisjon, uten «sist brukt», uten signaler (selv med en ny enhet)", async (tier) => {
    const s = await scene(tier, "enforce", { aged: false });
    const t0 = Date.now();
    const src = await issue(s, t0, "signed");
    for (const dt of [0, sec(200), sec(839)]) expect((await s.svc.grants.verify(src.token, t0 + dt)).ok, `+${dt}`).toBe(true);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBeNull();
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toEqual([]);
    expect(s.sink.count).toBe(0);
  });

  it("selv en svak styrke (passive) og en begrenset enhet er ikke Company Lock sin sak i standard-tier (MC-4a-porten eier tilliten)", async () => {
    const s = await scene("standard");
    const t0 = Date.now();
    const src = await issue(s, t0, "passive", true);
    await h.forceState(s.org.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    expect((await s.svc.grants.verify(src.token, t0 + sec(100))).ok).toBe(true);
  });

  it("kostnaden: verify i standard-tier = flagg AV + NØYAKTIG én ekstra setning (tier-lesingen: organizations + org_lock_policies), og ingen av dem skriver", async () => {
    const s = await scene("standard");
    const t0 = Date.now();
    const src = await issue(s, t0, "signed", true);
    const offLog: string[] = [];
    const onLog: string[] = [];
    const off = new SessionGrantService(spyPool(app, offLog), { orgSessions: true });
    const on = new SessionGrantService(spyPool(app, onLog), { orgSessions: true, companyLock: s.lock });
    expect((await off.verify(src.token, t0 + sec(1))).ok).toBe(true);
    expect((await on.verify(src.token, t0 + sec(1))).ok).toBe(true);
    const extra = onLog.filter((sql) => !offLog.includes(sql));
    expect(onLog.length).toBe(offLog.length + 1);
    expect(extra).toHaveLength(1);
    expect(normalizeSql(extra[0] ?? "")).toMatch(/FROM organizations|LEFT JOIN organizations/);
    expect(extra[0]).toContain("org_lock_policies");
    expect(onLog.filter((sql) => /^\s*(UPDATE|INSERT)/i.test(sql) && !offLog.includes(sql))).toEqual([]);
  });
});

describe("B: flagget AV (ingen tjeneste) er lik main", () => {
  it("verify rører aldri de nye objektene: ingen lock-tabell, ingen «sist brukt», ingen savepoint, ingen recovery-lesing", async () => {
    const s = await scene("high");
    const t0 = Date.now();
    const src = await issue(s, t0, "signed", true);
    const log: string[] = [];
    const off = new SessionGrantService(spyPool(app, log), { orgSessions: true });
    expect((await off.verify(src.token, t0 + sec(5))).ok).toBe(true);
    expect(log.length).toBeGreaterThan(2);
    expect(log.join("\n")).not.toMatch(/org_lock_policies|last_seen_at|security_tier|recovery_requests|jarvis_lock_touch|company_lock|approval_prompt_events/);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBeNull();
  });

  it("en tier som ville låst (high, 900 s gammelt grant i verify-vinduet) slipper gjennom uten tjeneste: AV håndhever ingenting og skriver ingenting", async () => {
    const s = await scene("high");
    const t0 = Date.now();
    const src = await issue(s, t0, "signed", true);
    expect((await s.plain.grants.verify(src.token, t0 + sec(800))).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toEqual([]);
  });

  it("utstedelse uten tjeneste: ingen ekstra setninger mot tier eller recovery, og en NY enhet i high-tier får grant som i main", async () => {
    const s = await scene("high", "enforce", { aged: false });
    const log: string[] = [];
    const off = new SessionGrantService(spyPool(app, log), { orgSessions: true });
    await withTenantTransaction(spyPool(app, log), s.org.tenant, (client) => off.issueOn(client, {
      tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device, session_id: s.org.session, memory_space: "business", channel: "web", auth_strength: "signed", device_key_fingerprint: s.cast.fingerprint
    }, Date.now()));
    expect(await grantRows(s.org.tenant)).toBe(1);
    expect(log.join("\n")).not.toMatch(/org_lock_policies|security_tier|recovery_requests|company_lock/);
  });
});

describe("C: enforce i verify (elevated og high): hver terskel og hvert risikosignal", () => {
  it("«sist brukt» strupes: første verify skriver, en verify < 15 s senere skriver ikke, > 15 s senere skriver (grensen ±1 ms)", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(t0);
    expect((await s.svc.grants.verify(src.token, t0 + sec(10))).ok).toBe(true);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(t0);
    expect((await s.svc.grants.verify(src.token, t0 + sec(15))).ok).toBe(true);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(t0);
    expect((await s.svc.grants.verify(src.token, t0 + sec(15) + 1)).ok).toBe(true);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(t0 + sec(15) + 1);
  });

  it("inaktivitetslåsen (elevated 300 s): 299 s er ok, 300 s er låst; låsen er `grant_company_locked` med fast detalj, og en låst sesjon forblir låst (sist brukt røres ikke)", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    expect((await s.svc.grants.verify(src.token, t0 + sec(299) + 999)).ok).toBe(true);
    // `ok` over rørte «sist brukt» (t0 + 299,999 s): flytt tilbake til t0 for å prøve grensen presist.
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(300) - 1)).toMatchObject({ ok: true });
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(300))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(301))).toEqual({ ok: false, reason: "grant_company_locked" });
    const denied = await auditOf(db, s.org.tenant, "session_grant.denied");
    expect(denied.at(-1)).toMatchObject({ decision: "DENY", reason: "grant_company_locked", payload: { detail: "idle_exceeded" } });
    expect(s.sink.kinds()).toContain("lock_denied");
  });

  it("resume-grensen (60 s): ved 59 s er en forespørsel `request` (step-up-alder sjekkes ikke), ved 60 s er den `resume` og et gammelt step-up avslås", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0 + sec(700));
    expect(await s.svc.grants.verify(src.token, t0 + sec(759) + 999)).toMatchObject({ ok: true });
    await setLastSeen(db, s.org.tenant, s.org.device, t0 + sec(700));
    expect(await s.svc.grants.verify(src.token, t0 + sec(760))).toEqual({ ok: false, reason: "grant_company_step_up" });
    expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ reason: "grant_company_step_up", payload: { detail: "step_up_stale" } });
  });

  it("step-up-alderen ved resume (elevated 600 s): 599 s er ok, 600 s krever nytt bevis (`step_up_stale`)", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0 + sec(500));
    expect(await s.svc.grants.verify(src.token, t0 + sec(599) + 999)).toMatchObject({ ok: true });
    await setLastSeen(db, s.org.tenant, s.org.device, t0 + sec(500));
    expect(await s.svc.grants.verify(src.token, t0 + sec(600))).toEqual({ ok: false, reason: "grant_company_step_up" });
  });

  it("maks sesjonstid (high 600 s) låser selv med jevn aktivitet: 599 s er ok, 600 s er `max_session_exceeded` (grantets egen levetid er 900 s)", async () => {
    expect(SESSION_GRANT_TTL_MS).toBe(900_000);
    const s = await scene("high");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0 + sec(595));
    expect(await s.svc.grants.verify(src.token, t0 + sec(599) + 999)).toMatchObject({ ok: true });
    await setLastSeen(db, s.org.tenant, s.org.device, t0 + sec(595));
    expect(await s.svc.grants.verify(src.token, t0 + sec(600))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "max_session_exceeded" } });
  });

  it("styrken: et grant utstedt UTEN signert bevis (passive/active) kan ikke leve i en elevated/high-organisasjon (`auth_strength_insufficient`)", async () => {
    for (const strength of ["passive", "active"] as const) {
      const s = await scene("elevated");
      const t0 = Date.now();
      const src = await issue(s, t0, strength, true);
      expect(await s.svc.grants.verify(src.token, t0 + sec(5)), strength).toEqual({ ok: false, reason: "grant_company_step_up" });
      expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "auth_strength_insufficient" } });
    }
  });

  it("enhetens tillit leses fra databasen: begrenset enhet = lås (`device_limited`); en tilbakekalt nøkkel nektes fortsatt FØR låsen (MC-3)", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await h.forceState(s.org.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    expect(await s.svc.grants.verify(src.token, t0 + sec(5))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "device_limited" } });
    await h.revokeLegacy(s.org.device);
    expect(await s.svc.grants.verify(src.token, t0 + sec(6))).toEqual({ ok: false, reason: "device_authority_revoked" });
  });

  it("åpen recovery for personen låser sesjonene hennes (`recovery_open`); en recovery for en ANNEN person gjør det ikke", async () => {
    const s = await scene("elevated");
    const other = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await openRecovery(db, s.org.tenant, other.cast.person);
    expect((await s.svc.grants.verify(src.token, t0 + sec(5))).ok).toBe(true);
    await openRecovery(db, s.org.tenant, s.cast.person);
    expect(await s.svc.grants.verify(src.token, t0 + sec(6))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "recovery_open" } });
  });

  it("klasse D-avslag (elevated 3 -> step-up, high 2 -> lås) når en forespørsel med et GAMMELT step-up: N-1 er ok; `contract: none`, eldre enn 10 min og en annen person teller ikke; et FERSKT step-up fjerner risikoen (B-M5)", async () => {
    const e = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(e, t0);
    await addClassDDenials(db, e.org.tenant, e.cast.person, 2);
    await addClassDDenials(db, e.org.tenant, e.cast.person, 5, { contract: "none" });
    await addClassDDenials(db, e.org.tenant, e.cast.person, 5, { agoSeconds: 601 });
    await addClassDDenials(db, e.org.tenant, "p-annen-person", 5);
    expect((await verifyStale(e, src.token, t0, "elevated")).ok).toBe(true);
    await addClassDDenials(db, e.org.tenant, e.cast.person, 1, { agoSeconds: 599, type: "tool.denied" });
    // fersk (5 s etter utstedelsen): risikoen er fjernet av step-up; gammel (650 s): step-up kreves
    expect((await e.svc.grants.verify(src.token, t0 + sec(5))).ok).toBe(true);
    expect(await verifyStale(e, src.token, t0, "elevated")).toEqual({ ok: false, reason: "grant_company_step_up" });
    expect((await auditOf(db, e.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "risk_class_d_denials" } });

    const hi = await scene("high");
    const src2 = await issue(hi, t0);
    await addClassDDenials(db, hi.org.tenant, hi.cast.person, 1);
    expect((await verifyStale(hi, src2.token, t0, "high")).ok).toBe(true);
    await addClassDDenials(db, hi.org.tenant, hi.cast.person, 1);
    expect((await hi.svc.grants.verify(src2.token, t0 + sec(6))).ok).toBe(true);
    expect(await verifyStale(hi, src2.token, t0, "high")).toEqual({ ok: false, reason: "grant_company_locked" });
  });

  it("ny enhet (< 24 t): high eskalerer ved forespørsler med et gammelt step-up (±1 s rundt grensen), elevated kun ved åpning/bytte (ikke i verify); et ferskt step-up fjerner den (B-M5)", async () => {
    const hi = await scene("high", "enforce", { aged: false });
    const t0 = Date.now();
    await ageDevices(db, hi.org.tenant, 86_401);
    const src = await issue(hi, t0);
    expect((await verifyStale(hi, src.token, t0, "high")).ok).toBe(true);
    await ageDevices(db, hi.org.tenant, 86_399);
    expect((await hi.svc.grants.verify(src.token, t0 + sec(6))).ok).toBe(true);
    expect(await verifyStale(hi, src.token, t0, "high")).toEqual({ ok: false, reason: "grant_company_step_up" });
    expect((await auditOf(db, hi.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "risk_new_device" } });

    const el = await scene("elevated", "enforce", { aged: false });
    await ageDevices(db, el.org.tenant, 86_401);
    const src2 = await issue(el, t0);
    await ageDevices(db, el.org.tenant, 60);
    expect((await verifyStale(el, src2.token, t0, "elevated")).ok).toBe(true);
  });

  it("trust-avslag fra MC-4a (high 3 siste time, ellers ikke i verify for elevated): N-1 er ok, N eskalerer ved et gammelt step-up (ikke ved et ferskt); en annen enhets rader teller ikke", async () => {
    const hi = await scene("high");
    const t0 = Date.now();
    const src = await issue(hi, t0);
    await addTrustWouldDeny(db, hi.org.tenant, hi.cast.person, "d-en-annen-enhet", 5);
    await addTrustWouldDeny(db, hi.org.tenant, hi.cast.person, hi.org.device, 2);
    expect((await verifyStale(hi, src.token, t0, "high")).ok).toBe(true);
    await addTrustWouldDeny(db, hi.org.tenant, hi.cast.person, hi.org.device, 1);
    expect((await hi.svc.grants.verify(src.token, t0 + sec(6))).ok).toBe(true);
    expect(await verifyStale(hi, src.token, t0, "high")).toEqual({ ok: false, reason: "grant_company_step_up" });
    expect((await auditOf(db, hi.org.tenant, "session_grant.denied")).at(-1)).toMatchObject({ payload: { detail: "risk_trust_denials" } });

    const el = await scene("elevated");
    const src2 = await issue(el, t0);
    await addTrustWouldDeny(db, el.org.tenant, el.cast.person, el.org.device, 9);
    expect((await verifyStale(el, src2.token, t0, "elevated")).ok).toBe(true);
  });

  it("en ukjent tier-verdi (uten vokabular-CHECK) behandles som high, aldri som standard", async () => {
    const s = await scene("high");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await admin.query("ALTER TABLE organizations DROP CONSTRAINT organizations_security_tier_vocab_ck");
    try {
      await admin.query("UPDATE organizations SET security_tier = 'tier_x' WHERE tenant_id = $1", [s.org.tenant]);
      await setLastSeen(db, s.org.tenant, s.org.device, t0);
      expect(await s.svc.grants.verify(src.token, t0 + sec(121))).toEqual({ ok: false, reason: "grant_company_locked" });
      expect((await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ payload: { tier: "high", tier_unknown: true } });
    } finally {
      await admin.query("UPDATE organizations SET security_tier = 'high' WHERE tenant_id = $1", [s.org.tenant]);
      await admin.query("ALTER TABLE organizations ADD CONSTRAINT organizations_security_tier_vocab_ck CHECK (security_tier IS NULL OR security_tier IN ('standard', 'elevated', 'high')) NOT VALID");
      await admin.query("ALTER TABLE organizations VALIDATE CONSTRAINT organizations_security_tier_vocab_ck");
    }
  });
});

describe("D: observe skriver kun company_lock.would_deny og endrer aldri svaret", () => {
  it("idle-låsen i observe: verify er ok, en would_deny-rad (ALLOW, faste koder) er skrevet, «sist brukt» røres, og INGEN company_lock.denied/signal", async () => {
    const s = await scene("elevated", "observe");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect((await s.svc.grants.verify(src.token, t0 + sec(400))).ok).toBe(true);
    const rows = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "idle_exceeded", payload: { mode: "observe", surface: "verify", event: "resume", tier: "elevated", tier_unknown: false, decision: "lock", reason: "idle_exceeded" } });
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(await lastSeenMs(db, s.org.tenant, s.org.device)).toBe(t0 + sec(400));
    expect(s.sink.count).toBe(0);
  });

  it("en vedvarende årsak (begrenset enhet) dedupes til én rad per 5 min (±1 ms) og skriver en ny rad etter vinduet", async () => {
    const s = await scene("elevated", "observe");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await h.forceState(s.org.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    for (const dt of [5, 10, 100]) expect((await s.svc.grants.verify(src.token, t0 + sec(dt))).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toHaveLength(1);
    expect((await s.svc.grants.verify(src.token, t0 + sec(5) + 5 * 60_000 - 1)).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toHaveLength(1);
    expect((await s.svc.grants.verify(src.token, t0 + sec(5) + 5 * 60_000)).ok).toBe(true);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toHaveLength(2);
  });

  it("observe: en utstedelse som ville blitt nektet (åpen recovery) lykkes, grantet finnes, og would_deny (surface issue, event open) er skrevet i samme tenant", async () => {
    const s = await scene("high", "observe");
    await openRecovery(db, s.org.tenant, s.cast.person);
    const t0 = Date.now();
    const src = await issue(s, t0, "signed");
    expect(src.token).toMatch(/^grt_/);
    const rows = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny);
    expect(rows.map((r) => r.payload["surface"])).toContain("issue");
    expect(rows.find((r) => r.payload["surface"] === "issue")).toMatchObject({ reason: "recovery_open", payload: { event: "open", mode: "observe", decision: "deny" } });
    expect(await grantRows(s.org.tenant)).toBe(1);
  });

  it("observe: en NY enhet åpner en sesjon med et ferskt signert step-up uten at noe ville blitt nektet (ingen would_deny; B-M5)", async () => {
    const s = await scene("high", "observe", { aged: false });
    const src = await issue(s, Date.now(), "signed");
    expect(src.token).toMatch(/^grt_/);
    expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toEqual([]);
    expect(await grantRows(s.org.tenant)).toBe(1);
  });
});

describe("E: utstedelse (open)", () => {
  const input = (s: Scene, over: Record<string, unknown> = {}) => ({
    tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device, session_id: s.org.session, memory_space: "business" as const, channel: "web" as const, auth_strength: "signed" as const, device_key_fingerprint: s.cast.fingerprint, ...over
  });
  const open = (s: Scene, over: Record<string, unknown> = {}) => withTenantTransaction(app, s.org.tenant, (client) => s.svc.grants.issueOn(client, input(s, over), Date.now()));

  it("en eldet, tillitsfull enhet med signert bevis fra en eier-kanal får grant i elevated og high", async () => {
    for (const tier of ["elevated", "high"]) {
      const s = await scene(tier);
      expect((await open(s)).grant_token).toMatch(/^grt_/);
    }
  });

  it("en NY enhet (< 24 t) med et ferskt signert bevis åpner en sesjon i elevated og high (B-M5: et step-up er oppfyllelsen; ikke lenger utestengt i 24 t), uten lock-revisjon og uten signaler", async () => {
    for (const tier of ["elevated", "high"]) {
      const s = await scene(tier, "enforce", { aged: false });
      expect((await open(s)).grant_token, tier).toMatch(/^grt_/);
      expect(await grantRows(s.org.tenant)).toBe(1);
      expect(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
      expect(s.sink.count).toBe(0);
    }
  });

  it("en nektet åpning (åpen recovery) avslås FØR noe er skrevet: ingen grant, ingen sesjonsendring, ett signal", async () => {
    const s = await scene("elevated");
    await openRecovery(db, s.org.tenant, s.cast.person);
    const before = (await admin.query("SELECT last_active_at FROM sessions WHERE session_id = $1", [s.org.session])).rows[0];
    const err = await open(s).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompanyLockIssueDenied);
    expect((err as CompanyLockIssueDenied).decision).toMatchObject({ decision: "deny", reason: "recovery_open" });
    expect(await grantRows(s.org.tenant)).toBe(0);
    expect((await admin.query("SELECT last_active_at FROM sessions WHERE session_id = $1", [s.org.session])).rows[0]).toEqual(before);
    expect(s.sink.kinds()).toEqual(["lock_denied"]);
  });

  it("begrenset enhet, åpen recovery og en kanal som ikke er en eier-kanal avslås ved åpning", async () => {
    const limited = await scene("elevated");
    await h.forceState(limited.org.device, "limited", "owner", "owner_downgraded", `person:${limited.cast.person}`);
    expect(((await open(limited).catch((e: unknown) => e)) as CompanyLockIssueDenied).decision).toMatchObject({ decision: "deny", reason: "device_limited" });
    const rec = await scene("high");
    await openRecovery(db, rec.org.tenant, rec.cast.person);
    expect(((await open(rec).catch((e: unknown) => e)) as CompanyLockIssueDenied).decision).toMatchObject({ decision: "deny", reason: "recovery_open" });
    const voice = await scene("elevated");
    expect(((await open(voice, { channel: "voice" }).catch((e: unknown) => e)) as CompanyLockIssueDenied).decision).toMatchObject({ decision: "step_up_required", reason: "switch_step_up" });
  });

  it("gjennom `authorizeProvenDevice`: klienten får KUN reauthorization_required, og company_lock.denied bærer den faste årsaken (ingen token, ingen nøkkel)", async () => {
    const s = await scene("elevated");
    await openRecovery(db, s.org.tenant, s.cast.person);
    const deps: DeviceAuthorityDeps = { pool: app, sessions: s.svc.sessions, identity: s.svc.identity, grants: s.svc.grants, devices: s.svc.devices };
    const out = await authorizeProvenDevice(deps, { person_id: s.cast.person, tenant_id: s.org.tenant, device_id: s.org.device, memory_space: "business", channel: "web", auth_strength: "signed", proven_key_fingerprint: s.cast.fingerprint });
    expect(out).toEqual({ ok: false, reason: "reauthorization_required" });
    const rows = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "DENY", reason: "recovery_open", person_id: s.cast.person, device_id: s.org.device });
    expect(rows[0]?.payload).toEqual({ mode: "enforce", surface: "issue", event: "open", tier: "elevated", tier_unknown: false, decision: "deny", reason: "recovery_open" });
    expect(JSON.stringify(rows)).not.toMatch(/grt_|BEGIN|PRIVATE|pem/i);
    expect(await grantRows(s.org.tenant)).toBe(0);
    // Uten tjeneste (AV) får den samme personen grant (recovery er ikke Company Lock sin sak når flagget er av).
    const off = await authorizeProvenDevice({ ...deps, grants: s.plain.grants }, { person_id: s.cast.person, tenant_id: s.org.tenant, device_id: s.org.device, memory_space: "business", channel: "web", auth_strength: "signed", proven_key_fingerprint: s.cast.fingerprint });
    expect(off.ok).toBe(true);
  });

  it("standard-tier og tier NULL har ingen åpningssperre selv med en ny enhet og svak styrke", async () => {
    for (const tier of ["standard", null]) {
      const s = await scene(tier, "enforce", { aged: false });
      expect((await open(s, { auth_strength: "passive", channel: "voice" })).grant_token).toMatch(/^grt_/);
      expect(s.sink.count).toBe(0);
    }
  });

  it("en risikokilde som ikke er satt (ingen kilde) gir ingen risiko-eskalering (og er ikke `unavailable`), men tier-reglene gjelder fortsatt", async () => {
    const s = await scene("high", "enforce", { aged: false, noRisk: true });
    // Uten kilde er risikoen null og IKKE `unavailable`: en ny enhet åpner med et ferskt bevis, også i high (ingen fail closed uten en kilde som kan svikte).
    expect((await open(s)).grant_token).toMatch(/^grt_/);
    expect(s.sink.count).toBe(0);
    // Tier-reglene gjelder fortsatt: en kanal som ikke er en eier-kanal krever step-up.
    const voice = await scene("elevated", "enforce", { aged: false, noRisk: true });
    expect(((await open(voice, { channel: "voice" }).catch((e: unknown) => e)) as CompanyLockIssueDenied).decision).toMatchObject({ reason: "switch_step_up" });
  });
});

interface SwitchScene {
  cast: SigningCast;
  source: Org;
  target: Org;
  lock: CompanyLockService;
  sink: RecordingCompanyLockSignalSink;
  svc: Services;
  plain: Services;
}

/** Kilde: eierens egen organisasjon (ingen tier). Mål: en ekstern organisasjon med `targetTier`. Begge enhetene eldes (med mindre `targetAged: false`). */
async function switchScene(targetTier: string | null, mode: Mode = "enforce", opts: { targetAged?: boolean; lock?: Partial<CompanyLockServiceOptions>; orgPool?: pg.Pool } = {}): Promise<SwitchScene> {
  const cast = await newSigningCast(db, "mc4bl");
  const source = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "owner_controlled", tier: null } });
  const target = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: targetTier } });
  await ageDevices(db, source.tenant);
  if (opts.targetAged !== false) await ageDevices(db, target.tenant);
  const sink = new RecordingCompanyLockSignalSink();
  const lock = new CompanyLockService({ mode, signals: sink, risk: new PgCompanyLockRiskSource(app), ...(opts.lock ?? {}) });
  const svc = fx.services({ grantOpts: { companyLock: lock }, orgOpts: { companyLock: lock }, ...(opts.orgPool !== undefined ? { orgPool: opts.orgPool } : {}) });
  return { cast, source, target, lock, sink, svc, plain: fx.services() };
}

const doSwitch = async (s: SwitchScene, issuedAt: number, switchAt: number, strength: AuthStrength = "signed") => {
  const src = await fx.sourceGrant(s.plain, s.cast, s.source, strength, issuedAt);
  return s.svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: s.target.tenant }, switchAt);
};

describe("F: org-bytte (hendelsen switch, måltenantens tier)", () => {
  it("elevated mål med signert kilde og ferskt step-up: ok; svaret sier at step-up var påkrevd; ingen lock-revisjon", async () => {
    const s = await switchScene("elevated");
    const t0 = Date.now();
    const out = await doSwitch(s, t0, t0 + sec(30));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.step_up_required).toBe(true);
    expect(await auditOf(db, s.target.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(await auditOf(db, s.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(s.sink.count).toBe(0);
  });

  it("(fiks-runde 1, OS02) svaret og revisjonen bærer lockens eget step-up-krav (forsvar i dybden) selv der MC-3s regel ikke krever det: kun i enforce, i observe er det false", async () => {
    for (const [mode, expected] of [["enforce", true], ["observe", false]] as const) {
      const t0 = Date.now();
      const cast = await newSigningCast(db, "mc4bl");
      // Kilde og mål er eierens egne organisasjoner uten tier: MC-3s regel (`switchRequiresStepUp`) gir FALSE, så kun lockens krav kan gjøre svaret til true.
      const source = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "owner_controlled", tier: null } });
      const target = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "owner_controlled", tier: null } });
      await ageDevices(db, source.tenant);
      await ageDevices(db, target.tenant);
      const real = new CompanyLockService({ mode, signals: new RecordingCompanyLockSignalSink(), risk: new PgCompanyLockRiskSource(app) });
      const demanding = Object.create(real) as CompanyLockService;
      (demanding as { evaluateSwitchOn: CompanyLockService["evaluateSwitchOn"] }).evaluateSwitchOn = async (client, args, nowMs) => {
        const out = await real.evaluateSwitchOn(client, args, nowMs);
        return { ...out, thresholds: { ...out.thresholds, switch_requires_step_up: true } };
      };
      const svc = fx.services({ orgOpts: { companyLock: demanding } });
      const src = await fx.sourceGrant(fx.services(), cast, source, "signed", t0);
      const control = await fx.services().orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: target.tenant }, t0 + sec(20));
      expect(control.ok, `${mode}: kontroll uten lock`).toBe(true);
      if (control.ok) expect(control.step_up_required, `${mode}: MC-3s regel alene`).toBe(false);
      const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: target.tenant }, t0 + sec(30));
      expect(out.ok, mode).toBe(true);
      if (out.ok) expect(out.step_up_required, mode).toBe(expected);
      const rows = await auditOf(db, target.tenant, "session.org_switch");
      expect(rows.at(-1)?.payload, mode).toMatchObject({ direction: "in", step_up_required: expected });
    }
  });

  it("step-up-alderen på kilden (elevated 600 s): 599 s er ok, 600 s krever nytt bevis; avslaget skriver KUN i kilde-tenanten og rører ikke måltenanten", async () => {
    const t0 = Date.now();
    const ok = await switchScene("elevated");
    expect((await doSwitch(ok, t0, t0 + sec(599) + 999)).ok).toBe(true);
    const s = await switchScene("elevated");
    const out = await doSwitch(s, t0, t0 + sec(600));
    expect(out).toEqual({ ok: false, code: "step_up_required" });
    const denied = await auditOf(db, s.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied);
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ decision: "DENY", reason: "step_up_stale", payload: { mode: "enforce", surface: "switch", event: "switch", tier: "elevated", decision: "step_up_required", reason: "step_up_stale" } });
    expect(typeof denied[0]?.payload["switch_ref"]).toBe("string");
    expect(JSON.stringify(denied)).not.toContain(s.target.tenant);
    expect((await auditOf(db, s.source.tenant, "session.org_switch_denied")).at(-1)).toMatchObject({ reason: "step_up_required" });
    expect(await auditOf(db, s.target.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(await auditOf(db, s.target.tenant, "session.org_switch")).toEqual([]);
    expect(await grantRows(s.target.tenant)).toBe(0);
  });

  it("high mål har strengere grense (300 s): 299 s er ok, 300 s krever nytt bevis", async () => {
    const t0 = Date.now();
    expect((await doSwitch(await switchScene("high"), t0, t0 + sec(299) + 999)).ok).toBe(true);
    expect(await doSwitch(await switchScene("high"), t0, t0 + sec(300))).toEqual({ ok: false, code: "step_up_required" });
  });

  it("en NY enhet i måltenanten (< 24 t) kan bytte med et ferskt signert step-up fra kilden (B-M5), og en gammel step-up stoppes av step_up_stale FØR risikoen; ingen lock-revisjon ved et ferskt step-up", async () => {
    const t0 = Date.now();
    const fresh = await switchScene("elevated", "enforce", { targetAged: false });
    const out = await doSwitch(fresh, t0, t0 + sec(5));
    expect(out.ok).toBe(true);
    expect(await auditOf(db, fresh.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(await auditOf(db, fresh.target.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    const stale = await switchScene("elevated", "enforce", { targetAged: false });
    expect(await doSwitch(stale, t0, t0 + sec(600))).toEqual({ ok: false, code: "step_up_required" });
    expect((await auditOf(db, stale.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ reason: "step_up_stale" });
    expect((await doSwitch(await switchScene("elevated"), t0, t0 + sec(5))).ok).toBe(true);
  });

  it("begrenset enhet og åpen recovery i måltenanten gir `company_locked` (klienten ser den nøytrale switch_denied-koden); begge skrives som company_lock.denied i KILDE-tenanten", async () => {
    const t0 = Date.now();
    const limited = await switchScene("elevated");
    await h.forceState(limited.target.device, "limited", "owner", "owner_downgraded", `person:${limited.cast.person}`);
    expect(await doSwitch(limited, t0, t0 + sec(5))).toEqual({ ok: false, code: "company_locked" });
    expect((await auditOf(db, limited.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ reason: "device_limited", payload: { decision: "deny" } });
    expect((await auditOf(db, limited.source.tenant, "session.org_switch_denied")).at(-1)).toMatchObject({ reason: "company_locked" });

    const rec = await switchScene("high");
    await openRecovery(db, rec.target.tenant, rec.cast.person);
    expect(await doSwitch(rec, t0, t0 + sec(5))).toEqual({ ok: false, code: "company_locked" });
    expect((await auditOf(db, rec.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ reason: "recovery_open" });
    // En åpen recovery i KILDE-tenanten stenger ikke bytte til en annen organisasjon (recovery er organisasjonsskopet; MC-4a begrenser enhetene).
    const other = await switchScene("elevated");
    await openRecovery(db, other.source.tenant, other.cast.person);
    expect((await doSwitch(other, t0, t0 + sec(5))).ok).toBe(true);
  });

  it("observe: byttet lykkes, `company_lock.would_deny` (surface switch) skrives i MÅLtenanten (dedupet), og ingenting nektes", async () => {
    const t0 = Date.now();
    const s = await switchScene("elevated", "observe");
    await h.forceState(s.target.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    const out = await doSwitch(s, t0, t0 + sec(5));
    expect(out.ok).toBe(true);
    const rows = await auditOf(db, s.target.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "device_limited", payload: { mode: "observe", surface: "switch", event: "switch", decision: "deny" } });
    expect(await auditOf(db, s.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
    expect(s.sink.count).toBe(0);
  });

  it("standard-tier mål (og mål uten tier): ingen lock-rad, ingen ekstra friksjon utover MC-3s egen regel; kostnaden er én ekstra lesing", async () => {
    const t0 = Date.now();
    for (const tier of [null, "standard"]) {
      const offLog: string[] = [];
      const onLog: string[] = [];
      const off = await switchScene(tier);
      const on = await switchScene(tier, "enforce", { orgPool: spyPool(app, onLog) });
      const offSvc = fx.services({ orgPool: spyPool(app, offLog) });
      const srcOff = await fx.sourceGrant(offSvc, off.cast, off.source, "signed", t0);
      const srcOn = await fx.sourceGrant(on.plain, on.cast, on.source, "signed", t0);
      offLog.length = 0;
      onLog.length = 0;
      const resultOff = await offSvc.orgs.switchOrg({ identity: srcOff.identity, grant: srcOff.grant, target_tenant_id: off.target.tenant }, t0 + sec(5));
      const resultOn = await on.svc.orgs.switchOrg({ identity: srcOn.identity, grant: srcOn.grant, target_tenant_id: on.target.tenant }, t0 + sec(5));
      expect(resultOff.ok).toBe(true);
      expect(resultOn.ok).toBe(true);
      expect(onLog.length, `${String(tier)}: ${onLog.length} mot ${offLog.length}`).toBe(offLog.length + 1);
      expect(onLog.filter((sql) => !offLog.includes(sql)).filter((sql) => !/org_lock_policies/.test(sql))).toEqual([]);
      expect(await auditOf(db, on.target.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
      expect(await auditOf(db, on.target.tenant, COMPANY_LOCK_AUDIT_TYPES.would_deny)).toEqual([]);
    }
  });

  it("flagget AV: byttet rører aldri lock-tabellen, og `company_locked` kan ikke oppstå", async () => {
    const t0 = Date.now();
    const log: string[] = [];
    const s = await switchScene("high", "enforce", { targetAged: false });
    await h.forceState(s.target.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    const svc = fx.services({ orgPool: spyPool(app, log) });
    const src = await fx.sourceGrant(svc, s.cast, s.source, "signed", t0);
    log.length = 0;
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: s.target.tenant }, t0 + sec(5));
    expect(out.ok).toBe(true);
    expect(log.join("\n")).not.toMatch(/org_lock_policies|company_lock|recovery_requests|last_seen_at/);
    expect(await auditOf(db, s.source.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).toEqual([]);
  });

  it("gjentatte avslag: nøyaktig ÉN `org_switch_denied_repeated` ved 5. avslag per (tenant, person) innen vinduet; 4 gir ingen", async () => {
    const t0 = Date.now();
    const s = await switchScene("elevated");
    await h.forceState(s.target.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    for (let i = 0; i < 4; i += 1) expect(await doSwitch(s, t0, t0 + sec(5 + i))).toEqual({ ok: false, code: "company_locked" });
    expect(s.sink.kinds().filter((k) => k === "org_switch_denied_repeated")).toEqual([]);
    expect(await doSwitch(s, t0, t0 + sec(10))).toEqual({ ok: false, code: "company_locked" });
    const rep = s.sink.signals.filter((x) => x.kind === "org_switch_denied_repeated");
    expect(rep).toHaveLength(1);
    expect(rep[0]).toMatchObject({ tenant_id: s.source.tenant, person_id: s.cast.person, count: 5, code: "org_switch_denied_repeated" });
  });
});

describe("G: policy (kun skjerping, kontrollsum, versjoner)", () => {
  it("en strammere policy gjelder: elevated idle 60 s låser ved 60 s der standarden (300 s) slipper gjennom", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 60 }));
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(59) + 999)).toMatchObject({ ok: true });
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(60))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect(s.sink.kinds()).not.toContain("policy_unreadable");
  });

  it("siste versjon gjelder: v1 (60 s) erstattes av v2 (120 s); eldre versjoner ignoreres", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    expect(await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 60 }))).toBe(1);
    expect(await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 120 }))).toBe(2);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(119) + 999)).toMatchObject({ ok: true });
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(120))).toEqual({ ok: false, reason: "grant_company_locked" });
  });

  it("en LØSERE policy (idle 900 > 300) avvises: standarden gjelder og `policy_unreadable` signaleres; det samme for standard-tier med lock-grenser og for en policy med feil kontrollsum", async () => {
    const t0 = Date.now();
    const loose = await scene("elevated");
    const srcLoose = await issue(loose, t0);
    await publishLockPolicy(db, loose.org.tenant, policyWith("elevated", { idle_lock_s: 900 }));
    await setLastSeen(db, loose.org.tenant, loose.org.device, t0);
    expect(await loose.svc.grants.verify(srcLoose.token, t0 + sec(300))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect(loose.sink.kinds()).toContain("policy_unreadable");
    expect(loose.sink.signals.find((x) => x.kind === "policy_unreadable")).toMatchObject({ code: "org_lock_policy_unreadable", tenant_id: loose.org.tenant });

    const std = await scene("elevated");
    const srcStd = await issue(std, t0);
    await publishLockPolicy(db, std.org.tenant, policyWith("standard", { idle_lock_s: 300 }));
    await setLastSeen(db, std.org.tenant, std.org.device, t0);
    expect(await std.svc.grants.verify(srcStd.token, t0 + sec(299) + 999)).toMatchObject({ ok: true });
    expect(std.sink.kinds()).toContain("policy_unreadable");

    const tampered = await scene("elevated");
    const srcT = await issue(tampered, t0);
    await publishLockPolicy(db, tampered.org.tenant, policyWith("elevated", { idle_lock_s: 60 }), { digest: "0".repeat(64) });
    await setLastSeen(db, tampered.org.tenant, tampered.org.device, t0);
    // Standarden (300 s) gjelder: 100 s er ok selv om policyen (60 s) ville låst.
    expect(await tampered.svc.grants.verify(srcT.token, t0 + sec(100))).toMatchObject({ ok: true });
    expect(tampered.sink.kinds()).toContain("policy_unreadable");
  });

  it("B-L3/A-L4: en uleselig SISTE versjon faller til forrige LESBARE versjon (ikke til en løsere kode-standard), `policy_unreadable` signaleres; en nyere lesbar versjon gjelder uten signal; er ingen av dem lesbare, gjelder kode-standarden", async () => {
    const t0 = Date.now();
    const s = await scene("elevated");
    const src = await issue(s, t0);
    // v1 = idle 60 s (lesbar), v2 = idle 120 s med feil kontrollsum (uleselig): v1 gjelder (60 s), ikke kode-standarden (300 s)
    expect(await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 60 }))).toBe(1);
    expect(await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 120 }), { digest: "0".repeat(64) })).toBe(2);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(59) + 999)).toMatchObject({ ok: true });
    expect(s.sink.signals.filter((x) => x.kind === "policy_unreadable").length).toBeGreaterThanOrEqual(1);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(60))).toEqual({ ok: false, reason: "grant_company_locked" });
    // to uleselige versjoner øverst (v2, v3) og en lesbar v1 under: v1 gjelder fortsatt
    expect(await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 90 }), { digest: "1".repeat(64) })).toBe(3);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(60))).toEqual({ ok: false, reason: "grant_company_locked" });
    // en NYERE lesbar versjon (v4, 200 s) gjelder uten signal for denne vurderingen
    expect(await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 200 }))).toBe(4);
    const before = s.sink.signals.filter((x) => x.kind === "policy_unreadable").length;
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(199) + 999)).toMatchObject({ ok: true });
    expect(s.sink.signals.filter((x) => x.kind === "policy_unreadable").length).toBe(before);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(200))).toEqual({ ok: false, reason: "grant_company_locked" });

    // ingen lesbare versjoner: kode-standarden (300 s) gjelder
    const none = await scene("elevated");
    const srcNone = await issue(none, t0);
    await publishLockPolicy(db, none.org.tenant, policyWith("elevated", { idle_lock_s: 60 }), { digest: "2".repeat(64) });
    await setLastSeen(db, none.org.tenant, none.org.device, t0);
    expect(await none.svc.grants.verify(srcNone.token, t0 + sec(100))).toMatchObject({ ok: true });
    expect(none.sink.kinds()).toContain("policy_unreadable");
  });

  it("databasen avviser en policy med feil form (23514) og en versjon som ikke er forrige + 1; runtime kan ikke publisere (kun SELECT)", async () => {
    const s = await scene("elevated");
    await expect(admin.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason) VALUES ($1, 1, '{}'::jsonb, $2, 'person:x', 'test')", [s.org.tenant, "a".repeat(64)])).rejects.toMatchObject({ code: "23514" });
    await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 60 }));
    await expect(admin.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) SELECT tenant_id, 5, policy, policy_digest, created_by, reason, 4 FROM org_lock_policies WHERE tenant_id = $1", [s.org.tenant])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("org_lock_policy_version_not_next") });
    await expect(withTenantTransaction(app, s.org.tenant, (client) => client.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason) VALUES ($1, 2, '{}'::jsonb, $2, 'person:x', 'test')", [s.org.tenant, "a".repeat(64)]))).rejects.toMatchObject({ code: "42501" });
    await expect(admin.query("UPDATE org_lock_policies SET reason = 'x' WHERE tenant_id = $1", [s.org.tenant])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("DELETE FROM org_lock_policies WHERE tenant_id = $1", [s.org.tenant])).rejects.toMatchObject({ code: "23514" });
  });
});

describe("H: risikokilden og signalmottakeren kan aldri endre en avgjørelse", () => {
  it("en risikokilde som kaster gir i ELEVATED INGEN eskalering (ok, fail-open) men et synlig signal og en telling; det samme for en som henger (frist) og en som gir søppel", async () => {
    const kinds: Array<[string, CompanyLockServiceOptions["risk"]]> = [
      ["kaster", { read: () => Promise.reject(new Error("kilden er nede")) }],
      ["henger", { read: () => new Promise<CompanyLockRisk>(() => undefined) }],
      ["søppel", { read: () => Promise.resolve(null as unknown as CompanyLockRisk) }]
    ];
    for (const [label, risk] of kinds) {
      const s = await scene("elevated", "enforce", { lock: { risk, portTimeoutMs: 30 } });
      const t0 = Date.now();
      const started = Date.now();
      const src = await issue(s, t0);
      expect((await s.svc.grants.verify(src.token, t0 + sec(5))).ok, label).toBe(true);
      expect((await verifyStale(s, src.token, t0, "elevated")).ok, `${label} (gammelt step-up)`).toBe(true);
      expect(Date.now() - started, label).toBeLessThan(5_000);
      expect(s.sink.kinds(), label).toContain("risk_source_unavailable");
      expect(s.lock.stats().risk_failures, label).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(s.sink.signals), label).not.toContain("kilden er nede");
    }
  });

  it("A-M4: en risikokilde som sviktet er FAIL CLOSED i high: step_up_required (`risk_source_unavailable`) uten et ferskt step-up, ok med et ferskt step-up; signalet sendes begge ganger", async () => {
    const kinds: Array<[string, CompanyLockServiceOptions["risk"]]> = [
      ["kaster", { read: () => Promise.reject(new Error("kilden er nede")) }],
      ["henger", { read: () => new Promise<CompanyLockRisk>(() => undefined) }],
      ["søppel", { read: () => Promise.resolve(null as unknown as CompanyLockRisk) }]
    ];
    for (const [label, risk] of kinds) {
      const s = await scene("high", "enforce", { lock: { risk, portTimeoutMs: 30 } });
      const t0 = Date.now();
      const src = await issue(s, t0);
      expect((await s.svc.grants.verify(src.token, t0 + sec(5))).ok, `${label} fersk`).toBe(true);
      expect(await verifyStale(s, src.token, t0, "high"), `${label} gammelt`).toEqual({ ok: false, reason: "grant_company_step_up" });
      expect((await auditOf(db, s.org.tenant, "session_grant.denied")).at(-1), label).toMatchObject({ payload: { detail: "risk_source_unavailable" } });
      expect((await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1), label).toMatchObject({ decision: "DENY", reason: "risk_source_unavailable", payload: { tier: "high", decision: "step_up_required", reason: "risk_source_unavailable" } });
      // fiks-runde 2 (B-INFO c): helsesignalet struper til ÉN per tenant og kode per minutt, men HVER vurdering teller (begge gangene traff kilden feilen)
      expect(s.sink.kinds().filter((k) => k === "risk_source_unavailable").length, label).toBe(1);
      expect(s.lock.stats().risk_failures, label).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(s.sink.signals), label).not.toContain("kilden er nede");
    }
    // en kilde som IKKE er satt (ingen kilde) er ikke en feil: ingen fail closed
    const none = await scene("high", "enforce", { noRisk: true });
    const t0 = Date.now();
    const srcNone = await issue(none, t0);
    expect((await verifyStale(none, srcNone.token, t0, "high")).ok).toBe(true);
    expect(none.sink.count).toBe(0);
  });

  it("A-M4: en risikokilde som er en ekte, men for treg database-spørring avbrytes på fristen (statement_timeout), transaksjonen er frisk etterpå (revisjonen skrives) og fristen lekker ikke videre; high gir step_up_required, elevated går videre med signal", async () => {
    const source = new PgCompanyLockRiskSource(app);
    const probe = await scene("high");
    const input = { tenant_id: probe.org.tenant, person_id: probe.cast.person, device_id: probe.org.device };
    // (1) en vellykket lesing med frist setter fristen tilbake (ingen lekkasje til de neste setningene), og uten frist er lesingen uendret
    await withTenantTransaction(app, probe.org.tenant, async (client) => {
      const before = (await client.query("SHOW statement_timeout")).rows[0].statement_timeout as string;
      expect(await source.readOn(client, { ...input, timeout_ms: 250 })).toMatchObject({ recent_class_d_denials: 0, recovery_open: false, trust_would_deny_count: 0 });
      expect((await client.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe(before);
      expect(await source.readOn(client, input)).toMatchObject({ recent_class_d_denials: 0 });
    });
    // (2) en spørring som blokkeres av en tabelllås avbrytes på fristen (57014), og transaksjonen kan brukes videre med fristen satt tilbake
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE");
      await withTenantTransaction(app, probe.org.tenant, async (client) => {
        const before = (await client.query("SHOW statement_timeout")).rows[0].statement_timeout as string;
        const started = Date.now();
        await expect(source.readOn(client, { ...input, timeout_ms: 150 })).rejects.toMatchObject({ code: "57014" });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect((await client.query("SELECT 1 AS one")).rows[0].one).toBe(1);
        expect((await client.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe(before);
      });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    // (3) gjennom tjenesten: high nekter (step_up_required), elevated går videre, begge med signal; tabelllåsen slippes etter 700 ms så revisjonsskrivingen kan fullføres
    for (const tier of ["high", "elevated"] as const) {
      const s = await scene(tier, "enforce", { lock: { risk: new PgCompanyLockRiskSource(app), portTimeoutMs: 150 } });
      const t0 = Date.now();
      const src = await issue(s, t0);
      await setLastSeen(db, s.org.tenant, s.org.device, t0 + STALE_AT[tier] - sec(5));
      const lockHolder = await admin.connect();
      try {
        await lockHolder.query("BEGIN");
        await lockHolder.query("LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE");
        const release = setTimeout(() => void lockHolder.query("ROLLBACK").catch(() => undefined), 700);
        const started = Date.now();
        const out = await s.svc.grants.verify(src.token, t0 + STALE_AT[tier]);
        clearTimeout(release);
        expect(Date.now() - started, tier).toBeLessThan(5_000);
        if (tier === "high") expect(out, tier).toEqual({ ok: false, reason: "grant_company_step_up" });
        else expect(out.ok, tier).toBe(true);
      } finally {
        await lockHolder.query("ROLLBACK").catch(() => undefined);
        lockHolder.release();
      }
      expect(s.sink.kinds(), tier).toContain("risk_source_unavailable");
      expect(s.lock.stats().risk_failures, tier).toBe(1);
      if (tier === "high") expect((await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ reason: "risk_source_unavailable" });
    }
  });

  it("risikoen kommer fra porten: en kilde som melder 99 klasse D-avslag eskalerer (ved et gammelt step-up; et ferskt fjerner det), og en som melder åpen recovery låser alltid", async () => {
    const t0 = Date.now();
    const d = await scene("elevated", "enforce", { lock: { risk: { read: () => Promise.resolve({ ...NONE, recent_class_d_denials: 99 }) } } });
    const srcD = await fx.sourceGrant(d.plain, d.cast, d.org, "signed", t0);
    expect((await d.svc.grants.verify(srcD.token, t0 + sec(5))).ok).toBe(true);
    expect(await verifyStale(d, srcD.token, t0, "elevated")).toEqual({ ok: false, reason: "grant_company_step_up" });
    const r = await scene("elevated", "enforce", { lock: { risk: { read: () => Promise.resolve({ ...NONE, recovery_open: true }) } } });
    const srcR = await fx.sourceGrant(r.plain, r.cast, r.org, "signed", t0);
    expect(await r.svc.grants.verify(srcR.token, t0 + sec(5))).toEqual({ ok: false, reason: "grant_company_locked" });
  });

  it("en signalmottaker som kaster endrer ikke avslaget; feilen telles", async () => {
    const sink = new RecordingCompanyLockSignalSink(new Error("mottakeren er nede"));
    const s = await scene("elevated", "enforce", { sink });
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(300))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect(s.lock.stats().signal_failures).toBeGreaterThanOrEqual(1);
  });

  it("gjentatt avslag per (tenant, enhet, person): `repeated_deny` ved 5. avslag innen 10 min, ikke ved 4", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    for (let i = 0; i < 4; i += 1) expect((await s.svc.grants.verify(src.token, t0 + sec(400 + i))).ok).toBe(false);
    expect(s.sink.kinds().filter((k) => k === "repeated_deny")).toEqual([]);
    expect((await s.svc.grants.verify(src.token, t0 + sec(410))).ok).toBe(false);
    const rep = s.sink.signals.filter((x) => x.kind === "repeated_deny");
    expect(rep).toHaveLength(1);
    expect(rep[0]).toMatchObject({ tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device, count: 5, code: "company_lock_repeated_deny" });
  });
});

describe("H2 (fiks-runde 2): risikokildens `unavailable`, repeat-nøkkelen og struping av helsesignalene", () => {
  it("(LS04) en kilde som SELV melder `unavailable: true` (uten å kaste) er fail closed i high (`step_up_required`/`risk_source_unavailable`) og fail-open i elevated; en kilde uten flagget er en vanlig lesing", async () => {
    const unavailable: CompanyLockRisk = { ...NONE, unavailable: true };
    const high = await scene("high", "enforce", { lock: { risk: { read: () => Promise.resolve(unavailable) } } });
    const t0 = Date.now();
    const srcHigh = await issue(high, t0);
    expect(await verifyStale(high, srcHigh.token, t0, "high")).toEqual({ ok: false, reason: "grant_company_step_up" });
    expect((await auditOf(db, high.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied)).at(-1)).toMatchObject({ reason: "risk_source_unavailable", payload: { tier: "high", decision: "step_up_required" } });
    const elevated = await scene("elevated", "enforce", { lock: { risk: { read: () => Promise.resolve(unavailable) } } });
    const srcElevated = await issue(elevated, t0);
    expect((await verifyStale(elevated, srcElevated.token, t0, "elevated")).ok).toBe(true);
    // kontroll: samme kilde uten flagget er ikke «utilgjengelig»
    const plain = await scene("high", "enforce", { lock: { risk: { read: () => Promise.resolve(NONE) } } });
    const srcPlain = await issue(plain, t0);
    expect((await verifyStale(plain, srcPlain.token, t0, "high")).ok).toBe(true);
  });

  it("(LS13) repeat-nøkkelen er (tenant, enhet, PERSON): to personer med samme enhets-id i samme tenant deler ikke teller (to avslag hver ved terskel 3 gir ingen `repeated_deny`), mens tre avslag for ÉN person gir signalet med antall 3", async () => {
    const s = await scene("elevated", "enforce", { lock: { repeat: { threshold: 3, window_ms: 600_000 } } });
    const other = await newSigningCast(db, "mc4bl");
    /** Et grant uten rad (kan ikke skje i drift): vurderingen er fail closed og går den vanlige avslagsveien (revisjon, signal, repeat-teller). */
    const deny = (person: string, n: number) => withTenantTransaction(app, s.org.tenant, (client) => s.lock.checkVerifyOn(client, {
      grant_id: `grt-ls13-${person}-${n}`, tenant_id: s.org.tenant, person_id: person, device_id: s.org.device, session_id: s.org.session, auth_strength: "signed", channel: "web", expires_at_ms: Date.now() + 900_000
    }, Date.now()));
    for (let i = 0; i < 2; i += 1) {
      expect((await deny(s.cast.person, i)).allowed).toBe(false);
      expect((await deny(other.person, i)).allowed).toBe(false);
    }
    expect(s.sink.kinds().filter((k) => k === "repeated_deny")).toEqual([]);
    expect((await deny(s.cast.person, 2)).allowed).toBe(false);
    const repeated = s.sink.signals.filter((x) => x.kind === "repeated_deny");
    expect(repeated).toHaveLength(1);
    expect(repeated[0]).toMatchObject({ tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device, count: 3, code: "company_lock_repeated_deny" });
  });

  it("(B-INFO c) `risk_source_unavailable` sendes høyst ÉN gang per tenant og minutt (tellerne og vurderingene er uberørt); etter et minutt og for en annen tenant sendes det igjen", async () => {
    let now = 5_000_000;
    const down = { read: () => Promise.reject(new Error("kilden er nede")) };
    const a = await scene("high", "enforce", { lock: { risk: down, portTimeoutMs: 30, clock: () => now } });
    const t0 = Date.now();
    const srcA = await issue(a, t0);
    const signalsOf = (s: Scene): number => s.sink.signals.filter((x) => x.kind === "risk_source_unavailable").length;
    // utstedelsen (hendelsen `open`) leste også kilden: tellingen og signalet er målt fra her
    const signalsBefore = signalsOf(a);
    const failuresBefore = a.lock.stats().risk_failures;
    for (let i = 0; i < 4; i += 1) expect(await verifyStale(a, srcA.token, t0, "high"), `vurdering ${i}`).toEqual({ ok: false, reason: "grant_company_step_up" });
    expect(signalsOf(a)).toBe(1);
    expect(signalsBefore).toBeLessThanOrEqual(1);
    expect(a.lock.stats().risk_failures - failuresBefore).toBe(4);
    // 59 999 ms senere er fortsatt samme minutt, 60 000 ms senere sendes det igjen
    now += 59_999;
    await verifyStale(a, srcA.token, t0, "high");
    expect(signalsOf(a)).toBe(1);
    now += 1;
    await verifyStale(a, srcA.token, t0, "high");
    expect(signalsOf(a)).toBe(2);
    // en ANNEN tenant (samme tjenesteinstans) har sin egen teller
    const b = await scene("high", "enforce", {});
    b.lock = a.lock;
    b.sink = a.sink;
    b.svc = fx.services({ grantOpts: { companyLock: a.lock }, orgOpts: { companyLock: a.lock } });
    const srcB = await issue(b, t0);
    await verifyStale(b, srcB.token, t0, "high");
    expect(signalsOf(a)).toBe(3);
    expect(a.sink.signals.filter((x) => x.kind === "risk_source_unavailable").map((x) => x.tenant_id).sort()).toEqual([a.org.tenant, a.org.tenant, b.org.tenant].sort());
  });

  it("(B-INFO c) `policy_unreadable` struper på samme måte (en uleselig policy ville gitt ett signal per verify): ett per tenant og minutt, så igjen etter et minutt; en annen kode eller kilde er en egen teller", async () => {
    let now = 9_000_000;
    const s = await scene("elevated", "enforce", { lock: { clock: () => now } });
    await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 60 }), { digest: "3".repeat(64) });
    const t0 = Date.now();
    const src = await issue(s, t0);
    const unreadable = (): number => s.sink.signals.filter((x) => x.kind === "policy_unreadable").length;
    for (let i = 0; i < 4; i += 1) {
      await setLastSeen(db, s.org.tenant, s.org.device, t0);
      await s.svc.grants.verify(src.token, t0 + sec(100 + i));
    }
    expect(unreadable()).toBe(1);
    now += 60_000;
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    await s.svc.grants.verify(src.token, t0 + sec(110));
    expect(unreadable()).toBe(2);
    expect(s.sink.signals.filter((x) => x.kind === "policy_unreadable")[0]).toMatchObject({ code: "org_lock_policy_unreadable", tenant_id: s.org.tenant });
  });

  it("(B-INFO c, siste lesbare) en uleselig NYESTE versjon over en lesbar eldre (den eldre gjelder) struper signalet på samme måte: ett per tenant og minutt, så igjen etter et minutt, og den lesbare policyen håndheves hele tiden", async () => {
    let now = 9_500_000;
    const s = await scene("elevated", "enforce", { lock: { clock: () => now } });
    await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 60 }));
    await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { idle_lock_s: 30 }), { digest: "4".repeat(64) });
    const t0 = Date.now();
    const src = await issue(s, t0);
    const unreadable = (): number => s.sink.signals.filter((x) => x.kind === "policy_unreadable").length;
    for (let i = 0; i < 4; i += 1) {
      await setLastSeen(db, s.org.tenant, s.org.device, t0);
      // den eldre, lesbare policyen (60 s hvile) gjelder: 100 s er over grensen (kode-standarden, 300 s, ville sluppet gjennom)
      expect(await s.svc.grants.verify(src.token, t0 + sec(100 + i)), `verify ${i}`).toEqual({ ok: false, reason: "grant_company_locked" });
    }
    expect(unreadable()).toBe(1);
    now += 60_000;
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    expect(await s.svc.grants.verify(src.token, t0 + sec(110))).toEqual({ ok: false, reason: "grant_company_locked" });
    expect(unreadable()).toBe(2);
  });
});

describe("I: revisjonsinnholdet (K12): kun faste koder, aldri token, nøkkel eller ukjente verdier", () => {
  it("company_lock.denied (verify) har nøyaktig de syv nyttelastfeltene, og ingen rad inneholder grant-token, person-id i nyttelasten eller råverdier", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await setLastSeen(db, s.org.tenant, s.org.device, t0);
    await s.svc.grants.verify(src.token, t0 + sec(400));
    const rows = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.denied);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]?.payload ?? {}).sort()).toEqual(["decision", "event", "mode", "reason", "surface", "tier", "tier_unknown"]);
    expect(rows[0]).toMatchObject({ decision: "DENY", reason: "idle_exceeded", person_id: s.cast.person, device_id: s.org.device, session_id: s.org.session });
    const all = JSON.stringify(rows) + JSON.stringify((await auditOf(db, s.org.tenant, "session_grant.denied")));
    expect(all).not.toContain(src.token);
    expect(all).not.toMatch(/grt_|BEGIN|PRIVATE|-----/);
    expect(JSON.stringify(s.sink.signals)).not.toMatch(/grt_|BEGIN|PRIVATE|-----/);
  });

  it("revisjonsraden og signalet bærer kun id-er og faste koder (signalets kode er `^[a-z0-9_]{1,64}$`)", async () => {
    const s = await scene("elevated");
    const t0 = Date.now();
    const src = await issue(s, t0);
    await h.forceState(s.org.device, "limited", "owner", "owner_downgraded", `person:${s.cast.person}`);
    await s.svc.grants.verify(src.token, t0 + sec(5));
    for (const signal of s.sink.signals) expect(signal.code).toMatch(/^[a-z0-9_]{1,64}$/);
    expect(s.sink.signals[0]).toMatchObject({ kind: "lock_denied", code: "device_limited", tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device });
  });
});

describe("J: kryss-tenant", () => {
  it("en policy i tenant B påvirker aldri tenant A (samme tier, samme enhetsnøkkel); hver verify bruker grantets egen tenant", async () => {
    const t0 = Date.now();
    const a = await scene("elevated");
    const b = await scene("elevated");
    const srcA = await issue(a, t0);
    const srcB = await issue(b, t0);
    await publishLockPolicy(db, b.org.tenant, policyWith("elevated", { idle_lock_s: 60 }));
    await setLastSeen(db, a.org.tenant, a.org.device, t0);
    await setLastSeen(db, b.org.tenant, b.org.device, t0);
    expect((await a.svc.grants.verify(srcA.token, t0 + sec(100))).ok).toBe(true);
    expect((await b.svc.grants.verify(srcB.token, t0 + sec(100))).ok).toBe(false);
  });

  it("risikoen er tenant-skopet: klasse D-avslag og recovery i tenant B teller ikke for samme person i tenant A", async () => {
    const t0 = Date.now();
    const cast = await newSigningCast(db, "mc4bl");
    const a = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: "elevated" } });
    const b = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: "elevated" } });
    await ageDevices(db, a.tenant);
    await ageDevices(db, b.tenant);
    const lock = new CompanyLockService({ mode: "enforce", risk: new PgCompanyLockRiskSource(app) });
    const svc = fx.services({ grantOpts: { companyLock: lock } });
    const src = await fx.sourceGrant(svc, cast, a, "signed", t0);
    await addClassDDenials(db, b.tenant, cast.person, 10);
    await openRecovery(db, b.tenant, cast.person);
    const staleAt = t0 + STALE_AT.elevated;
    await setLastSeen(db, a.tenant, a.device, staleAt - sec(5));
    expect((await svc.grants.verify(src.token, staleAt)).ok).toBe(true);
    await addClassDDenials(db, a.tenant, cast.person, 3);
    expect((await svc.grants.verify(src.token, staleAt)).ok).toBe(false);
    // (et ferskt step-up fjerner risikoen også her)
    expect((await svc.grants.verify(src.token, t0 + sec(6))).ok).toBe(true);
  });
});
