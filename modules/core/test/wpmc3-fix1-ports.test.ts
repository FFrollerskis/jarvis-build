import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { IdpHealthSource, IdpHealthState, PolicyVersionSource } from "@jarvis/contracts";
import { OrgSessionIssueDenied, SessionGrantService, authorizeProvenDevice, grantIdFromToken, withTenantTransaction } from "@jarvis/core";
import { mc3Fixtures, sleep, startMc3Db, type Fixtures, type Mc3Db, type Org, type Cast } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 1: porter som leses INNE I en åpen transaksjon (IdP-helse ved utstedelse, policyversjon ved utstedelse og verify) har en kort, bundet tidsgrense, og policyversjonen har taket til int4-kolonnen.
 * En port som aldri svarer holdt før transaksjonen (og med den enhetens radlås og en pool-forbindelse) åpen uten grense. Mot EKTE Postgres som runtime-rolle.
 *  A. IdP-kilde som henger/er treg: fail closed (`idp_degraded` for nye signerte sesjoner) innen fristen, lås og forbindelse frigis; lavrisiko-sesjoner berøres ikke.
 *  B. policykilde som henger: utstedelsen nektes (`policy_version_unavailable`), verify gir `grant_policy_version_changed` (`policy_source_unavailable`), forbindelsen frigis.
 *  C. policyversjon utenfor 1..2147483647 nektes rent (aldri en rå databasefeil) før noe skrives.
 *  D. årsaken står i revisjonen (`identity.denied`) med en fast kode.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix1p");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "fix1p");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const hangingIdp = (): { source: IdpHealthSource; release: (state: IdpHealthState) => void; calls: () => number } => {
  let release: (state: IdpHealthState) => void = () => undefined;
  let calls = 0;
  const pending = new Promise<IdpHealthState>((resolve) => { release = resolve; });
  return { source: { current: () => { calls += 1; return pending; } }, release: (state) => release(state), calls: () => calls };
};
const hangingPolicy = (): PolicyVersionSource => ({ current: () => new Promise<number | null>(() => undefined) });

/** Samme mønster som `authorizeProvenDevice`: lås enhetsraden, så utstedelse (i SAMME transaksjon). */
async function lockAndIssue(svc: ReturnType<Fixtures["services"]>, cast: Cast, org: Org, strength: "signed" | "active"): Promise<{ grant_token: string }> {
  return withTenantTransaction(app, org.tenant, async (client) => {
    await svc.devices.lockDeviceKeyOn(client, { tenant_id: org.tenant, person_id: cast.person, device_id: org.device });
    return svc.grants.issueOn(client, { tenant_id: org.tenant, person_id: cast.person, device_id: org.device, session_id: org.session, memory_space: "business", channel: "web", auth_strength: strength, device_key_fingerprint: cast.fingerprint });
  });
}
const idleInTransaction = async (): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'idle in transaction' AND datname = 'jarvis_test' AND pid <> pg_backend_pid()")).rows[0].n as number;

describe("A: IdP-kilde som henger eller er treg", () => {
  it("en kilde som aldri svarer: nye signerte sesjoner nektes (idp_degraded, fail_closed) innen fristen, enhetslåsen frigis, ingen rad skrives", async () => {
    const hang = hangingIdp();
    const svc = fx.services({ idpSource: hang.source, grantOpts: { portTimeoutMs: 60 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const t0 = Date.now();
    const error = (await lockAndIssue(svc, cast, org, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
    const ms = Date.now() - t0;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect([error.reason, error.detail]).toEqual(["idp_degraded", "idp_degraded_new_high_risk_session"]);
    expect(error.audit).toMatchObject({ idp_state: "degraded_long", fail_closed: true });
    expect(ms).toBeGreaterThanOrEqual(50);
    expect(ms).toBeLessThan(2500);
    expect(hang.calls()).toBe(1);
    // enhetsraden er ikke lenger låst: en ny lås erverves umiddelbart
    const lock = await Promise.race([
      withTenantTransaction(app, org.tenant, (client) => svc.devices.lockDeviceKeyOn(client, { tenant_id: org.tenant, person_id: cast.person, device_id: org.device })).then(() => "lock-acquired" as const),
      sleep(2000).then(() => "LOCK_BLOCKED" as const)
    ]);
    expect(lock).toBe("lock-acquired");
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [org.tenant])).toBe(0);
    hang.release("healthy");
    await sleep(50);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [org.tenant])).toBe(0);
  });

  it("standardfristen er 250 ms (uten portTimeoutMs): den henger ikke lenger enn et par hundre millisekunder", async () => {
    const hang = hangingIdp();
    const svc = fx.services({ idpSource: hang.source });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const t0 = Date.now();
    const error = (await lockAndIssue(svc, cast, org, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
    const ms = Date.now() - t0;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect(error.reason).toBe("idp_degraded");
    expect(ms).toBeGreaterThanOrEqual(240);
    expect(ms).toBeLessThan(2500);
    hang.release("healthy");
  });

  it("en lavrisiko-sesjon (active) utstedes også når kilden henger (kun nye høyrisiko-sesjoner nektes under en degradert IdP)", async () => {
    const hang = hangingIdp();
    const svc = fx.services({ idpSource: hang.source, grantOpts: { portTimeoutMs: 40 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const issued = await lockAndIssue(svc, cast, org, "active");
    expect(issued.grant_token.startsWith("grt_")).toBe(true);
    const row = (await admin.query("SELECT auth_strength FROM session_grants WHERE grant_id = $1", [grantIdFromToken(issued.grant_token)])).rows[0];
    expect(row.auth_strength).toBe("active");
    const audit = (await fx.auditRows(org.tenant, "session.org_grant_issued"))[0];
    expect(audit?.payload["idp_state"]).toBe("degraded_long");
    hang.release("healthy");
  });

  it("et svar som kommer ETTER fristen (selv `healthy`) endrer ikke utfallet; et raskt svar innenfor fristen gjelder", async () => {
    const cast = await fx.newCast();
    const slow = fx.services({ idpSource: { current: async (): Promise<IdpHealthState> => { await sleep(150); return "healthy"; } }, grantOpts: { portTimeoutMs: 40 } });
    const orgSlow = await fx.addOrg(cast);
    const denied = (await lockAndIssue(slow, cast, orgSlow, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(denied).toBeInstanceOf(OrgSessionIssueDenied);
    expect(denied.reason).toBe("idp_degraded");
    const fast = fx.services({ idpSource: { current: async (): Promise<IdpHealthState> => { await sleep(10); return "healthy"; } }, grantOpts: { portTimeoutMs: 1000 } });
    const orgFast = await fx.addOrg(cast);
    expect((await lockAndIssue(fast, cast, orgFast, "signed")).grant_token.startsWith("grt_")).toBe(true);
  });

  it("en kilde som kaster eller gir en ukjent verdi er uendret degraded_long (fail closed); degraded_short og degraded_long nekter signerte, healthy slipper gjennom", async () => {
    const cast = await fx.newCast();
    const cases: Array<[string, IdpHealthSource, boolean]> = [
      ["kaster", { current: () => { throw new Error("nede"); } }, false],
      ["ukjent verdi", { current: () => "kanskje" as never }, false],
      ["degraded_short", { current: () => "degraded_short" }, false],
      ["degraded_long", { current: () => "degraded_long" }, false],
      ["healthy", { current: () => "healthy" }, true]
    ];
    for (const [name, source, allowed] of cases) {
      const org = await fx.addOrg(cast);
      const outcome = await lockAndIssue(fx.services({ idpSource: source }), cast, org, "signed").then(() => true).catch((err: unknown) => (err instanceof OrgSessionIssueDenied ? false : "feil"));
      expect(outcome, name).toBe(allowed);
    }
  });

  it("ingen forbindelse blir stående `idle in transaction` etter en tidsavbrutt utstedelse (poolen er hel)", async () => {
    const hang = hangingIdp();
    const svc = fx.services({ idpSource: hang.source, grantOpts: { portTimeoutMs: 30 } });
    const cast = await fx.newCast();
    for (let i = 0; i < 12; i += 1) {
      const org = await fx.addOrg(cast);
      await lockAndIssue(svc, cast, org, "signed").catch(() => undefined);
    }
    // 12 tidsavbrutte utstedelser > pool-størrelsen (10): hadde forbindelsene blitt holdt, ville en 13. aldri fått en
    const org = await fx.addOrg(cast);
    const ok = await Promise.race([
      withTenantTransaction(app, org.tenant, async (client) => (await client.query("SELECT 1 AS one")).rows[0].one as number),
      sleep(3000).then(() => "POOL_EXHAUSTED" as const)
    ]);
    expect(ok).toBe(1);
    expect(await idleInTransaction()).toBe(0);
    hang.release("healthy");
  });
});

describe("B: policykilde som henger", () => {
  it("utstedelse: nektes som policy_version_unavailable innen fristen, med fast revisjonskode, uten rad", async () => {
    const svc = fx.services({ policy: hangingPolicy(), grantOpts: { portTimeoutMs: 60 } });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const t0 = Date.now();
    const error = (await lockAndIssue(svc, cast, org, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
    const ms = Date.now() - t0;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect([error.reason, error.detail, error.audit]).toEqual(["unknown_membership", "policy_version_unavailable", { detail: "policy_version_unavailable" }]);
    expect(ms).toBeGreaterThanOrEqual(50);
    expect(ms).toBeLessThan(2500);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [org.tenant])).toBe(0);
  });

  it("verify: et grant bundet til en policyversjon nektes (grant_policy_version_changed, policy_source_unavailable) innen fristen når kilden henger, og forbindelsen frigis", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const issuer = fx.services({ policy: { current: async () => 3 } });
    const issued = await lockAndIssue(issuer, cast, org, "signed");
    const hanging = new SessionGrantService(app, { orgSessions: true, policyVersion: hangingPolicy(), portTimeoutMs: 60 });
    const t0 = Date.now();
    const verdict = await hanging.verify(issued.grant_token);
    const ms = Date.now() - t0;
    expect(verdict).toEqual({ ok: false, reason: "grant_policy_version_changed" });
    expect(ms).toBeGreaterThanOrEqual(50);
    expect(ms).toBeLessThan(2500);
    const detail = (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'session_grant.denied' ORDER BY audit_id DESC LIMIT 1", [org.tenant])).rows[0].payload as { detail?: string };
    expect(detail.detail).toBe("policy_source_unavailable");
    // poolen er hel etter mange tidsavbrutte verifiseringer
    for (let i = 0; i < 12; i += 1) await hanging.verify(issued.grant_token);
    expect(await Promise.race([hanging.verify("grt_ukjent").then(() => "ok" as const), sleep(3000).then(() => "POOL_EXHAUSTED" as const)])).toBe("ok");
  });

  it("verify: en kilde som svarer innenfor fristen med riktig versjon gir ok; en trege kilde (over fristen) nekter", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const issued = await lockAndIssue(fx.services({ policy: { current: async () => 3 } }), cast, org, "signed");
    const fast = new SessionGrantService(app, { orgSessions: true, policyVersion: { current: async () => { await sleep(10); return 3; } }, portTimeoutMs: 1000 });
    expect((await fast.verify(issued.grant_token)).ok).toBe(true);
    const slow = new SessionGrantService(app, { orgSessions: true, policyVersion: { current: async () => { await sleep(200); return 3; } }, portTimeoutMs: 40 });
    expect(await slow.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_policy_version_changed" });
  });

  it("standardfristen gjelder også policykilden: henger den, er svaret der innen et par hundre millisekunder", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const issued = await lockAndIssue(fx.services({ policy: { current: async () => 3 } }), cast, org, "signed");
    const hanging = new SessionGrantService(app, { orgSessions: true, policyVersion: hangingPolicy() });
    const t0 = Date.now();
    expect((await hanging.verify(issued.grant_token)).ok).toBe(false);
    const ms = Date.now() - t0;
    expect(ms).toBeGreaterThanOrEqual(240);
    expect(ms).toBeLessThan(2500);
  });
});

describe("C: policy_version utenfor 1..2147483647 (int4)", () => {
  it.each([[0], [-1], [1.5], [Number.NaN], ["3"], [2 ** 53], [2147483648], [Number.POSITIVE_INFINITY]])("kilden gir %j: nektes rent som policy_version_invalid (aldri en rå databasefeil), ingen rad", async (value) => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = fx.services({ policy: { current: async () => value as number } });
    const error = (await lockAndIssue(svc, cast, org, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect(error).toBeInstanceOf(OrgSessionIssueDenied);
    expect([error.reason, error.detail, error.audit]).toEqual(["unknown_membership", "policy_version_invalid", { detail: "policy_version_invalid" }]);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [org.tenant])).toBe(0);
  });

  it("2147483647 (største int4) lagres og leses tilbake; null = ingen policy (NULL lagres); 1 lagres", async () => {
    const cast = await fx.newCast();
    for (const [value, stored] of [[2147483647, 2147483647], [1, 1], [null, null]] as const) {
      const org = await fx.addOrg(cast);
      const issued = await lockAndIssue(fx.services({ policy: { current: async () => value } }), cast, org, "signed");
      const row = (await admin.query("SELECT policy_version FROM session_grants WHERE grant_id = $1", [grantIdFromToken(issued.grant_token)])).rows[0];
      expect(row.policy_version, String(value)).toBe(stored);
    }
  });

  it("en kilde som kaster er fortsatt policy_version_unavailable (ikke invalid)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = fx.services({ policy: { current: async () => { throw new Error("nede"); } } });
    const error = (await lockAndIssue(svc, cast, org, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
    expect([error.detail, error.audit]).toEqual(["policy_version_unavailable", { detail: "policy_version_unavailable" }]);
  });
});

describe("D: årsaken havner i revisjonen (identity.denied) med en fast kode", () => {
  async function authorize(svc: ReturnType<Fixtures["services"]>, cast: Cast, org: Org) {
    return authorizeProvenDevice(
      { pool: app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices, channelBindingMode: "observe" },
      { person_id: cast.person, tenant_id: org.tenant, device_id: org.device, memory_space: "business", channel: "web", auth_strength: "signed", proven_key_fingerprint: cast.fingerprint }
    );
  }
  const deniedRows = async (tenant: string) => (await admin.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'identity.denied' ORDER BY audit_id", [tenant])).rows as Array<{ reason: string; payload: Record<string, unknown> }>;

  it("policykilde som kaster: klienten får unknown_membership; revisjonen har detail policy_version_unavailable", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = fx.services({ policy: { current: async () => { throw new Error("nede"); } } });
    expect(await authorize(svc, cast, org)).toEqual({ ok: false, reason: "unknown_membership" });
    expect(await deniedRows(org.tenant)).toEqual([{ reason: "unknown_membership", payload: { detail: "policy_version_unavailable" } }]);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [org.tenant])).toBe(0);
  });

  it("policyversjon utenfor taket: revisjonen har detail policy_version_invalid", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = fx.services({ policy: { current: async () => 2147483648 } });
    expect(await authorize(svc, cast, org)).toEqual({ ok: false, reason: "unknown_membership" });
    expect(await deniedRows(org.tenant)).toEqual([{ reason: "unknown_membership", payload: { detail: "policy_version_invalid" } }]);
  });

  it("IdP-kilde som henger: klienten får idp_degraded; revisjonen har kode, tilstand og fail_closed", async () => {
    const hang = hangingIdp();
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = fx.services({ idpSource: hang.source, grantOpts: { portTimeoutMs: 40 } });
    expect(await authorize(svc, cast, org)).toEqual({ ok: false, reason: "idp_degraded" });
    expect(await deniedRows(org.tenant)).toEqual([{ reason: "idp_degraded", payload: { detail: "idp_degraded_new_high_risk_session", idp_state: "degraded_long", fail_closed: true } }]);
    hang.release("healthy");
  });
});
