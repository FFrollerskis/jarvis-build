import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { AuthStrength } from "@jarvis/contracts";
import { DeviceTrustService, TrustAuditDedupe, authorizeProvenDevice, trustObservationFailureCount, type DeviceAuthorityDeps } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org, type Services } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 1 (testhull B: E08, E10; B-L2, B-I6): `observe` i `verify` og utstedelse.
 *  - E08: dedupe-nøkkelen har `device_id`: en annen enhets observasjon blir aldri svelget av en tidligere enhets rad (og samme enhet skrives høyst én gang pr vindu).
 *  - E10: `device.trust_would_deny` er en OBSERVASJON (decision `ALLOW`), `device.trust_denied` er et avslag (`DENY`).
 *  - B-L2: en feil i revisjonsskrivingen i `observe` gjør verken `verify` eller utstedelse til et unntak (best effort i savepoint; telles); i `enforce` er den fail-closed (feilen går videre).
 *  - B-I6: `enforce` skriver to revisjonsrader pr nektet `verify` (`device.trust_denied` + `session_grant.denied`), uten dedupe (MC-13a teller gjentatte avslag).
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix1ob");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix1ob");
  h = mc4aHelpers(db, "mc4afix1ob");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

type Mode = "off" | "observe" | "enforce";
function servicesFor(mode: Mode): { svc: Services; deps: DeviceAuthorityDeps } {
  const gate = mode === "off" ? undefined : new DeviceTrustService(app, { mode });
  const svc = fx.services({ grantOpts: gate !== undefined ? { deviceTrust: gate } : {} });
  return { svc, deps: { pool: app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices } };
}
const authReq = (cast: SigningCast, org: Org, strength: AuthStrength = "signed") => ({
  person_id: cast.person, tenant_id: org.tenant, device_id: org.device, memory_space: "business" as const, channel: "web" as const, auth_strength: strength, proven_key_fingerprint: cast.fingerprint
});
/** En enhet som får et signed grant mens tilliten er `trusted` (flagget AV), og deretter nedgraderes: grantet lever videre og `verify` vurderer det på nytt. */
async function grantThenLimit(token: { value?: string } = {}): Promise<{ cast: SigningCast; org: Org; token: string }> {
  const cast = await newSigningCast(db, "mc4afix1ob");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser" });
  const off = servicesFor("off");
  const out = await authorizeProvenDevice(off.deps, authReq(cast, org));
  if (!out.ok) throw new Error("setup");
  await h.forceState(org.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
  token.value = out.grant.grant_token;
  return { cast, org, token: out.grant.grant_token };
}
const wouldDeny = async (tenant: string, device: string) => (await admin.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND device_id = $2 AND type = 'device.trust_would_deny' ORDER BY audit_id", [tenant, device])).rows as Array<{ decision: string; reason: string; payload: Record<string, unknown> }>;

describe("E08 / E10: observe i verify", () => {
  it("E08: dedupen er pr ENHET: to forskjellige limited enheter (samme tenant, klasse og årsak) får hver sin observasjonsrad; samme enhet skrives høyst én gang i vinduet", async () => {
    const a = await grantThenLimit();
    // en andre enhet i SAMME tenant og for samme person (samme klasse D, samme årsak `device_trust_limited`)
    const second = await h.addDevice(a.cast, a.org, { pem: a.cast.pem, deviceKind: "web_browser" });
    const off = servicesFor("off");
    const issued = await authorizeProvenDevice(off.deps, { ...authReq(a.cast, a.org), device_id: second });
    if (!issued.ok) throw new Error("setup");
    await h.forceState(second, "limited", "owner", "owner_downgraded", `person:${a.cast.person}`);
    const { svc } = servicesFor("observe");
    for (let i = 0; i < 3; i += 1) expect((await svc.grants.verify(a.token)).ok).toBe(true);
    for (let i = 0; i < 2; i += 1) expect((await svc.grants.verify(issued.grant.grant_token)).ok).toBe(true);
    expect(await wouldDeny(a.org.tenant, a.org.device)).toHaveLength(1);
    expect(await wouldDeny(a.org.tenant, second)).toHaveLength(1);
  });

  it("E10: observasjonsraden i verify er decision ALLOW (aldri DENY), med faste felt; enforce skriver device.trust_denied med decision DENY og nektelsen", async () => {
    const a = await grantThenLimit();
    const observe = servicesFor("observe");
    expect((await observe.svc.grants.verify(a.token)).ok).toBe(true);
    const rows = await wouldDeny(a.org.tenant, a.org.device);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "device_trust_limited" });
    expect(rows[0]?.payload).toEqual({ mode: "observe", surface: "verify", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
    const enforce = servicesFor("enforce");
    // verify bærer den INTERNE årsaken (klienten får `reauthorization_required` i HTTP-laget, `clientSafeGrantReason`)
    expect(await enforce.svc.grants.verify(a.token)).toEqual({ ok: false, reason: "device_trust_limited" });
    const denied = (await admin.query("SELECT decision, reason FROM audit_events WHERE tenant_id = $1 AND device_id = $2 AND type = 'device.trust_denied'", [a.org.tenant, a.org.device])).rows;
    expect(denied).toEqual([{ decision: "DENY", reason: "device_trust_limited" }]);
  });

  it("dedupen er en støydemper med eksakte grenser: samme nøkkel skrives igjen først ved/etter utløpet, en annen nøkkel aldri svelges, og minnet er begrenset (eldste byttes ut)", () => {
    const d = new TrustAuditDedupe(1000, 3);
    expect(d.shouldWrite("a", 0)).toBe(true);
    expect(d.shouldWrite("a", 999)).toBe(false);
    expect(d.shouldWrite("a", 1000)).toBe(true);
    expect(d.shouldWrite("b", 1000)).toBe(true);
    expect(d.shouldWrite("c", 1000)).toBe(true);
    expect(d.shouldWrite("d", 1000)).toBe(true);
    expect(d.shouldWrite("a", 1000)).toBe(true);
  });
});

describe("B-L2 / B-I6: observe er fri for sideeffekt på svaret; enforce er fail-closed og skriver to rader", () => {
  async function withFailingAudit<T>(type: string, fn: () => Promise<T>): Promise<T> {
    await admin.query("CREATE OR REPLACE FUNCTION zz_fix1ob_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'zz_fix1ob_audit_failure'; END $$");
    await admin.query(`CREATE TRIGGER zz_fix1ob_fail_trg BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = '${type}') EXECUTE FUNCTION zz_fix1ob_fail()`);
    try {
      return await fn();
    } finally {
      await admin.query("DROP TRIGGER zz_fix1ob_fail_trg ON audit_events");
    }
  }

  it("verify i observe: en feilende observasjonsskriving gir SAMME svar som flagget AV (ok), feilen telles, og ingen halv transaksjon er igjen", async () => {
    const a = await grantThenLimit();
    const off = servicesFor("off");
    expect((await off.svc.grants.verify(a.token)).ok).toBe(true);
    const observe = servicesFor("observe");
    const before = trustObservationFailureCount();
    await withFailingAudit("device.trust_would_deny", async () => {
      expect((await observe.svc.grants.verify(a.token)).ok).toBe(true);
    });
    expect(trustObservationFailureCount()).toBe(before + 1);
    // uten feil igjen: raden skrives (en ny tjeneste, en ny dedupe)
    expect((await servicesFor("observe").svc.grants.verify(a.token)).ok).toBe(true);
    expect(await wouldDeny(a.org.tenant, a.org.device)).toHaveLength(1);
  });

  it("utstedelse i observe: en feilende observasjonsskriving gir et vanlig grant (som flagget AV), ingenting rulles tilbake, og feilen telles", async () => {
    const cast = await newSigningCast(db, "mc4afix1ob");
    const org = await fx.addOrg(cast, { deviceKind: "web_browser" });
    await h.forceState(org.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    const observe = servicesFor("observe");
    const before = trustObservationFailureCount();
    const out = await withFailingAudit("device.trust_would_deny", () => authorizeProvenDevice(observe.deps, authReq(cast, org)));
    expect(out.ok).toBe(true);
    expect(trustObservationFailureCount()).toBe(before + 1);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [org.tenant])).rows[0].n).toBe(1);
  });

  it("enforce er FAIL-CLOSED: en feilende `device.trust_denied`-skriving gir et unntak fra verify (aldri en stille ok), og en nektet verify skriver TO rader (device.trust_denied DENY + session_grant.denied), uten dedupe", async () => {
    const a = await grantThenLimit();
    const enforce = servicesFor("enforce");
    await withFailingAudit("device.trust_denied", async () => {
      await expect(enforce.svc.grants.verify(a.token)).rejects.toThrow(/zz_fix1ob_audit_failure/);
    });
    for (let i = 0; i < 3; i += 1) expect(await enforce.svc.grants.verify(a.token)).toEqual({ ok: false, reason: "device_trust_limited" });
    const types = (await admin.query("SELECT type, decision FROM audit_events WHERE tenant_id = $1 AND device_id = $2 AND type IN ('device.trust_denied', 'session_grant.denied') ORDER BY audit_id", [a.org.tenant, a.org.device])).rows as Array<{ type: string; decision: string }>;
    expect(types).toHaveLength(6);
    expect(types.filter((t) => t.type === "device.trust_denied").every((t) => t.decision === "DENY")).toBe(true);
    expect(types.filter((t) => t.type === "session_grant.denied")).toHaveLength(3);
  });
});
