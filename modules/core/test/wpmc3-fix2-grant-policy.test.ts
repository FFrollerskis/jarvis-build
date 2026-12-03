import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { OrgSessionIssueDenied, SessionGrantService, authorizeProvenDevice, grantIdFromToken, withTenantTransaction } from "@jarvis/core";
import { mc3Fixtures, startMc3Db, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 2: policykilden (`PolicyVersionSource`) er en port. Det eneste den kan si om «ingen policy» er `null`; alt annet som ikke er et heltall i 1..2147483647 er fail closed.
 * Mot EKTE Postgres som runtime-rolle.
 *  A. ved utstedelse: en kilde som gir `undefined` (eller en annen verdi som ikke er et tall) nektes som `policy_version_invalid` FØR noe skrives; `undefined` er ikke det samme som `null`.
 *  B. samme avslag helt ut til autorisasjonen (`authorizeProvenDevice`): ingen sesjon, og revisjonen har den faste koden.
 *  C. ved verify: en kilde som gir `undefined`, `null` eller feil verdi gjør et policybundet grant ugyldig (`grant_policy_version_changed`); riktig versjon gir ok.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix2g");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "fix2g");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

/** Samme mønster som `authorizeProvenDevice`: lås enhetsraden, så utstedelse (i SAMME transaksjon). */
async function lockAndIssue(svc: ReturnType<Fixtures["services"]>, cast: Cast, org: Org, strength: "signed" | "active"): Promise<{ grant_token: string; policy_version?: number | null }> {
  return withTenantTransaction(app, org.tenant, async (client) => {
    await svc.devices.lockDeviceKeyOn(client, { tenant_id: org.tenant, person_id: cast.person, device_id: org.device });
    return svc.grants.issueOn(client, { tenant_id: org.tenant, person_id: cast.person, device_id: org.device, session_id: org.session, memory_space: "business", channel: "web", auth_strength: strength, device_key_fingerprint: cast.fingerprint });
  });
}
const grantRows = (tenant: string): Promise<number> => fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [tenant]);
const auditRowCount = (tenant: string): Promise<number> => fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [tenant]);

/** Alt en kilde kan svare som IKKE er `null` (ingen policy) eller et heltall i 1..2147483647. */
const NOT_A_VERSION: Array<[string, unknown]> = [
  ["undefined", undefined],
  ["0", 0],
  ["-1", -1],
  ["1.5", 1.5],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ["2147483648", 2147483648],
  ["2^53", 2 ** 53],
  ["streng 7", "7"],
  ["tom streng", ""],
  ["true", true],
  ["false", false],
  ["tom liste", []],
  ["tomt objekt", {}],
  ["bigint 7", 7n]
];

describe("A: utstedelse mot en kilde som ikke gir et tall eller null", () => {
  for (const [name, value] of NOT_A_VERSION) {
    it(`kilden gir ${name}: OrgSessionIssueDenied(unknown_membership, policy_version_invalid), ingen grant-rad, ingen revisjonsrad, ingen rå databasefeil`, async () => {
      const svc = fx.services({ policy: { current: async () => value as never } });
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      const auditBefore = await auditRowCount(org.tenant);
      const error = (await lockAndIssue(svc, cast, org, "signed").catch((err: unknown) => err)) as Error & { code?: unknown };
      expect(error).toBeInstanceOf(OrgSessionIssueDenied);
      const denied = error as OrgSessionIssueDenied;
      expect([denied.reason, denied.detail, denied.audit]).toEqual(["unknown_membership", "policy_version_invalid", { detail: "policy_version_invalid" }]);
      expect(error.code).toBeUndefined();
      expect(error.message).not.toMatch(/integer|out of range|22003|invalid input/i);
      expect(await grantRows(org.tenant)).toBe(0);
      expect(await auditRowCount(org.tenant)).toBe(auditBefore);
    });
  }

  it("undefined er IKKE «ingen policy»: en kilde som gir null utstedes uten versjon (NULL lagres), mens undefined (async, synkront og som løst løfte) nektes", async () => {
    const cast = await fx.newCast();
    const noPolicyOrg = await fx.addOrg(cast);
    const issued = await lockAndIssue(fx.services({ policy: { current: async () => null } }), cast, noPolicyOrg, "signed");
    expect(issued.policy_version).toBeNull();
    const stored = (await admin.query("SELECT policy_version FROM session_grants WHERE grant_id = $1", [grantIdFromToken(issued.grant_token)])).rows[0] as { policy_version: number | null };
    expect(stored.policy_version).toBeNull();

    const sources: Array<[string, () => unknown]> = [
      ["async undefined", async () => undefined],
      ["synkron undefined", () => undefined],
      ["løst løfte med undefined", () => Promise.resolve(undefined)],
      ["ingen retur", () => { /* ingen retur */ }]
    ];
    for (const [name, current] of sources) {
      const org = await fx.addOrg(cast);
      const error = (await lockAndIssue(fx.services({ policy: { current: current as never } }), cast, org, "signed").catch((err: unknown) => err)) as OrgSessionIssueDenied;
      expect(error, name).toBeInstanceOf(OrgSessionIssueDenied);
      expect([error.reason, error.detail], name).toEqual(["unknown_membership", "policy_version_invalid"]);
      expect(await grantRows(org.tenant), name).toBe(0);
    }
  });

  it("kantene godtas fortsatt: 1 og 2147483647 lagres og leses tilbake, så avslagene over skyldes verdien og ikke selve kilden", async () => {
    const cast = await fx.newCast();
    for (const value of [1, 2147483647]) {
      const org = await fx.addOrg(cast);
      const issued = await lockAndIssue(fx.services({ policy: { current: async () => value } }), cast, org, "signed");
      const stored = (await admin.query("SELECT policy_version FROM session_grants WHERE grant_id = $1", [grantIdFromToken(issued.grant_token)])).rows[0] as { policy_version: number };
      expect(stored.policy_version).toBe(value);
    }
  });
});

describe("B: samme avslag helt ut til autorisasjonen", () => {
  it("authorizeProvenDevice mot en kilde som gir undefined: unknown_membership, ingen grant, og identity.denied har detaljen policy_version_invalid", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = fx.services({ policy: { current: async () => undefined as never } });
    const outcome = await authorizeProvenDevice(
      { pool: app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices, channelBindingMode: "observe" },
      { person_id: cast.person, tenant_id: org.tenant, device_id: org.device, memory_space: "business", channel: "web", auth_strength: "signed", proven_key_fingerprint: cast.fingerprint }
    );
    expect(outcome).toEqual({ ok: false, reason: "unknown_membership" });
    const rows = (await admin.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'identity.denied' ORDER BY audit_id", [org.tenant])).rows as Array<{ reason: string; payload: Record<string, unknown> }>;
    expect(rows).toEqual([{ reason: "unknown_membership", payload: { detail: "policy_version_invalid" } }]);
    expect(await grantRows(org.tenant)).toBe(0);
  });
});

describe("C: verify av et policybundet grant", () => {
  it("en kilde som gir undefined, null, NaN, en streng eller en annen versjon gjør grantet ugyldig; kun nøyaktig samme versjon gir ok", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const issued = await lockAndIssue(fx.services({ policy: { current: async () => 5 } }), cast, org, "signed");
    const verifyWith = (current: unknown): ReturnType<SessionGrantService["verify"]> =>
      new SessionGrantService(app, { orgSessions: true, policyVersion: { current: async () => current as never } }).verify(issued.grant_token);

    const wrong: Array<[string, unknown]> = [["undefined", undefined], ["null", null], ["NaN", Number.NaN], ["streng 5", "5"], ["4", 4], ["6", 6], ["0", 0], ["Infinity", Number.POSITIVE_INFINITY], ["2147483647", 2147483647]];
    for (const [name, current] of wrong) expect(await verifyWith(current), name).toEqual({ ok: false, reason: "grant_policy_version_changed" });
    expect((await verifyWith(5)).ok).toBe(true);
  });
});
