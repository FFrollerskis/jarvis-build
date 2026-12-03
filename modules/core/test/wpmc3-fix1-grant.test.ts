import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { IdentityContext, PolicyVersionSource } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, OrgSessionIssueDenied, SessionGrantService, SessionService, fingerprintPem, grantIdFromToken, readMembershipFactsOn, withTenantTransaction, type SessionGrantIssueInput } from "@jarvis/core";
import { pemOf, startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 1: egenskaper ved org-bundne grants som ingen eldre test låste (testhull funnet av mutasjonsanalysen av MC-3). Alt kjører mot EKTE Postgres som runtime-rolle (RLS, tabellrettigheter).
 *  A. flere medlemmer i SAMME tenant: utstedelse, verify og segmentstart bruker alltid grant-personens EGEN rad.
 *  B. vindusgrenser på millisekundet (`valid_from` inklusiv, `valid_to` eksklusiv) i begge SQL-setningene, og `member_started` i verify.
 *  C. `expires_cap_ms` kanttilfeller (utløpt/lik nå/NaN nektes; aldri et grant som lever lenger enn kilden).
 *  D. policy-avslagets faste detaljkoder og `closed_previous`/`resumed` i `startSegmentOn`.
 *  E. interleavinger mellom medlemskapslesingen og INSERT (fail-safe), uttømmende orakel (status x vindu x organisasjon x epoke), epoke over 2^53, radlås umulig for runtime.
 *  F. segmentstart: samtidighet, andre tenants/personer røres aldri, ingen historikk følger med; kjent begrensning (epoke ved DELETE+INSERT) er pinnet bevisst.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let off: SessionGrantService;
let on: SessionGrantService;
let sessions: SessionService;
let seq = 0;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix1g");
  admin = db.admin;
  app = db.app;
  off = new SessionGrantService(app);
  on = new SessionGrantService(app, { orgSessions: true });
  sessions = new SessionService(app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

interface World { tenant: string; person: string; device: string; session: string; fingerprint: string }

async function world(opts: { lifecycle?: string | null } = {}): Promise<World> {
  seq += 1;
  const tenant = `t-fix1g-${seq}`;
  const person = `p-fix1g-${seq}`;
  const device = `d-fix1g-${seq}`;
  const session = `sess-fix1g-${seq}`;
  const pem = pemOf(generateKeyPairSync("ed25519"));
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${tenant}`, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [device, tenant, person, pem]);
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [session, tenant, person, device]);
  const lifecycle = opts.lifecycle === undefined ? "active" : opts.lifecycle;
  if (lifecycle !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, lifecycle]);
  return { tenant, person, device, session, fingerprint: fingerprintPem(pem) };
}

const input = (w: World, patch: Partial<SessionGrantIssueInput> = {}): SessionGrantIssueInput => ({
  tenant_id: w.tenant, person_id: w.person, device_id: w.device, session_id: w.session, memory_space: "personal", channel: "web", auth_strength: "signed", device_key_fingerprint: w.fingerprint, ...patch
});
const issueWith = (service: SessionGrantService, w: World, patch: Partial<SessionGrantIssueInput> = {}, nowMs = Date.now()) => withTenantTransaction(app, w.tenant, (client) => service.issueOn(client, input(w, patch), nowMs));
const epochOf = async (w: World): Promise<number> => Number((await admin.query("SELECT membership_epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant])).rows[0].membership_epoch);
const setOrg = async (w: World, state: string | null): Promise<void> => {
  await admin.query("DELETE FROM organizations WHERE tenant_id = $1", [w.tenant]);
  if (state !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${w.tenant}`, w.tenant, state]);
};
const principal = (w: World) => ({ tenant_id: w.tenant, person_id: w.person, device_id: w.device });
const activeCount = async (w: World): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [w.tenant, w.person])).rows[0].n as number;

/** Pakker en transaksjonsklient slik at `hook` kjøres ÉN gang rett ETTER at medlemskapslesingen (første setning som berører person_tenants) er ferdig og FØR neste setning (INSERT). */
function afterFactsRead(client: pg.PoolClient, hook: () => Promise<void>): pg.PoolClient {
  let fired = false;
  const original = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return async (...args: unknown[]) => {
          const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
          const result = await original(...args);
          if (!fired && /FROM person_tenants pt/.test(text) && /membership_epoch/.test(text)) {
            fired = true;
            await hook();
          }
          return result;
        };
      }
      return Reflect.get(target, prop, receiver);
    }
  }) as pg.PoolClient;
}

describe("A: flere medlemmer i samme tenant (person-spesifikk join i verify, facts og segmentstart)", () => {
  async function twoMembers(): Promise<{ a: World; otherPerson: string }> {
    // Den andre personen settes inn FØRST (heap-rekkefølge: hennes rad kommer først i en usortert join), så en join uten person-betingelse ville gitt HENNES rad.
    seq += 1;
    const tenant = `t-fix1g-${seq}`;
    const other = `p-fix1g-other-${seq}`;
    const person = `p-fix1g-${seq}`;
    const device = `d-fix1g-${seq}`;
    const session = `sess-fix1g-${seq}`;
    const pem = pemOf(generateKeyPairSync("ed25519"));
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ($2, $2)", [other, person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $3), ($2, $3)", [other, person, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${tenant}`, tenant]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [device, tenant, person, pem]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [session, tenant, person, device]);
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, 'active')", [`org-${tenant}`, tenant]);
    return { a: { tenant, person, device, session, fingerprint: fingerprintPem(pem) }, otherPerson: other };
  }

  it("grant-personens medlemskap er revokert mens den andre er aktiv: verify nekter (bruker ikke den andres rad)", async () => {
    const { a } = await twoMembers();
    const issued = await issueWith(on, a);
    await admin.query("UPDATE person_tenants SET status = 'revoked', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [a.person, a.tenant]);
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("utstedelse for en revokert person nektes selv om en annen aktiv person finnes i tenanten", async () => {
    const { a } = await twoMembers();
    await admin.query("UPDATE person_tenants SET status = 'revoked', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [a.person, a.tenant]);
    await expect(issueWith(on, a)).rejects.toBeInstanceOf(OrgSessionIssueDenied);
    expect(await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [a.tenant]).then((r) => r.rows[0].n)).toBe(0);
  });

  it("epoken som lagres er grant-personens egen: den andres endringer dreper ikke mitt grant, mine egne gjør det", async () => {
    const { a, otherPerson } = await twoMembers();
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [otherPerson, a.tenant]);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['system'] WHERE person_id = $1 AND tenant_id = $2", [otherPerson, a.tenant]);
    const issued = await issueWith(on, a);
    expect(issued.membership_epoch).toBe(1);
    expect((await on.verify(issued.grant_token)).ok).toBe(true);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [otherPerson, a.tenant]);
    expect((await on.verify(issued.grant_token)).ok).toBe(true);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [a.person, a.tenant]);
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });

  it("readMembershipFactsOn leser grant-personens rad (status, epoke), ikke den andres", async () => {
    const { a, otherPerson } = await twoMembers();
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [otherPerson, a.tenant]);
    const facts = await withTenantTransaction(app, a.tenant, (client) => readMembershipFactsOn(client, a.person, a.tenant));
    expect(facts).toMatchObject({ exists: true, status: "active", membership_epoch: 1 });
  });

  it("startSegmentOn lukker KUN personens egen aktive sesjon (ikke andre personers) i tenanten", async () => {
    const { a, otherPerson } = await twoMembers();
    const otherSession = `sess-other-${seq}`;
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [otherSession, a.tenant, otherPerson, a.device]);
    await withTenantTransaction(app, a.tenant, (c) => sessions.startSegmentOn(c, principal(a), "web"));
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [otherSession])).rows[0].status).toBe("active");
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [a.session])).rows[0].status).toBe("closed");
  });
});

describe("B: vindusgrenser på millisekundet (valid_from inklusiv, valid_to eksklusiv) i begge SQL-setningene", () => {
  /** Alt i ÉN transaksjon på én forbindelse (samme now()): vinduet settes til now() +/- 1 ms og både facts-lesingen og verify kjøres mot nøyaktig det tidspunktet. */
  function txPool(client: pg.PoolClient): pg.Pool {
    const wrapped = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return (text: unknown, ...rest: unknown[]) => {
            const sql = typeof text === "string" ? text : (text as { text: string }).text;
            if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/i.test(sql)) return Promise.resolve({ rows: [], rowCount: 0 });
            return (target.query as (...a: unknown[]) => unknown).call(target, text, ...rest);
          };
        }
        if (prop === "release") return () => undefined;
        return Reflect.get(target, prop, receiver);
      }
    });
    return { query: (...a: unknown[]) => (client.query as (...x: unknown[]) => unknown).apply(client, a), connect: async () => wrapped } as unknown as pg.Pool;
  }

  type Expected = { started: boolean; not_expired: boolean };
  const cases: Array<[string, string, Expected, "ok" | "grant_membership_changed"]> = [
    ["valid_to = now() (eksklusiv): utløpt", "valid_from = NULL, valid_to = now()", { started: true, not_expired: false }, "grant_membership_changed"],
    ["valid_to = now() + 1 ms: brukbart", "valid_from = NULL, valid_to = now() + interval '1 millisecond'", { started: true, not_expired: true }, "ok"],
    ["valid_to = now() - 1 ms: utløpt", "valid_from = NULL, valid_to = now() - interval '1 millisecond'", { started: true, not_expired: false }, "grant_membership_changed"],
    ["valid_from = now() (inklusiv): startet", "valid_to = NULL, valid_from = now()", { started: true, not_expired: true }, "ok"],
    ["valid_from = now() + 1 ms: ikke startet", "valid_to = NULL, valid_from = now() + interval '1 millisecond'", { started: false, not_expired: true }, "grant_membership_changed"],
    ["valid_from = now() - 1 ms: startet", "valid_to = NULL, valid_from = now() - interval '1 millisecond'", { started: true, not_expired: true }, "ok"]
  ];
  it.each(cases)("%s", async (_name, setClause, expectedFacts, expected) => {
    const w = await world({ lifecycle: null });
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`UPDATE person_tenants SET ${setClause} WHERE person_id = $1 AND tenant_id = $2`, [w.person, w.tenant]);
      expect(await readMembershipFactsOn(c, w.person, w.tenant)).toMatchObject(expectedFacts);
      // Grant satt inn direkte (utenom issueOn) med DEN GJELDENDE epoken, så verify avgjøres av vinduet alene.
      const token = `grt_fix1g_${w.tenant}`;
      await c.query(
        `INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, issued_at, expires_at, membership_epoch)
         SELECT $1, $2, $3, $4, $5, 'personal', 'web', 'signed', $6, now(), now() + interval '15 minutes', pt.membership_epoch FROM person_tenants pt WHERE pt.person_id = $3 AND pt.tenant_id = $2`,
        [grantIdFromToken(token), w.tenant, w.person, w.device, w.session, w.fingerprint]
      );
      const verdict = await new SessionGrantService(txPool(c), { orgSessions: true }).verify(token);
      expect(verdict.ok ? "ok" : verdict.reason).toBe(expected);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  });

  it("et vindu som ikke har startet nektes i verify selv når epoken er den samme (member_started)", async () => {
    const w = await world({ lifecycle: null });
    const issued = await issueWith(on, w);
    expect((await on.verify(issued.grant_token)).ok).toBe(true);
    // Epoken endres ikke av at vinduet flyttes (kun status/roller/grenser/vindu øker den): her settes vinduet direkte med triggeren av, slik at KUN vindu-leddet kan avgjøre.
    await admin.query("ALTER TABLE person_tenants DISABLE TRIGGER person_tenants_guard");
    try {
      await admin.query("UPDATE person_tenants SET valid_from = now() + interval '1 hour' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    } finally {
      await admin.query("ALTER TABLE person_tenants ENABLE TRIGGER person_tenants_guard");
    }
    expect(await epochOf(w)).toBe(issued.membership_epoch);
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
    const detail = (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'session_grant.denied' ORDER BY audit_id DESC LIMIT 1", [w.tenant])).rows[0].payload as { detail?: string };
    expect(detail.detail).toBe("membership_not_started");
  });
});

describe("C: expires_cap_ms (et avledet grant lever aldri lenger enn kilden)", () => {
  const NOW = 1_700_000_000_000;
  it.each([
    ["NaN", Number.NaN, "deny"],
    ["-Infinity", Number.NEGATIVE_INFINITY, "deny"],
    ["lik nowMs", NOW, "deny"],
    ["nowMs + 1", NOW + 1, "issue"],
    ["Infinity", Number.POSITIVE_INFINITY, "issue"],
    ["0", 0, "deny"],
    ["-1", -1, "deny"]
  ] as const)("tak %s", async (_label, cap, expected) => {
    const w = await world();
    const run = () => issueWith(on, w, { expires_cap_ms: cap }, NOW);
    if (expected === "deny") {
      await expect(run()).rejects.toMatchObject({ name: "OrgSessionIssueDenied", reason: "unknown_membership", detail: "source_grant_expired" });
      expect(await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.tenant]).then((r) => r.rows[0].n)).toBe(0);
    } else {
      const issued = await run();
      expect(Number.isFinite(issued.expires_at_ms)).toBe(true);
      expect(issued.expires_at_ms).toBeGreaterThan(NOW);
      expect(issued.expires_at_ms).toBeLessThanOrEqual(Math.min(NOW + 15 * 60_000, Number.isFinite(cap) ? cap : Infinity));
    }
  });
});

describe("D: faste detaljkoder og segmentfakta", () => {
  const source = (value: number | null | "throw"): PolicyVersionSource => ({ current: async () => { if (value === "throw") throw new Error("nede"); return value; } });
  const deniedDetails = async (w: World): Promise<unknown[]> => (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'session_grant.denied' ORDER BY audit_id", [w.tenant])).rows.map((r) => (r.payload as { detail?: string }).detail);

  it("policyavslag har faste detaljkoder (mangler kilde / kilde utilgjengelig / annen versjon / ingen policy)", async () => {
    const w = await world();
    const issued = await issueWith(new SessionGrantService(app, { orgSessions: true, policyVersion: source(2) }), w);
    expect(issued.policy_version).toBe(2);
    const verifyWith = (policyVersion?: PolicyVersionSource) => new SessionGrantService(app, { orgSessions: true, ...(policyVersion !== undefined ? { policyVersion } : {}) }).verify(issued.grant_token);
    const denied = { ok: false, reason: "grant_policy_version_changed" };
    expect(await verifyWith()).toEqual(denied);
    expect(await verifyWith(source("throw"))).toEqual(denied);
    expect(await verifyWith(source(3))).toEqual(denied);
    expect(await verifyWith(source(null))).toEqual(denied);
    expect((await verifyWith(source(2))).ok).toBe(true);
    expect(await deniedDetails(w)).toEqual(["policy_source_missing", "policy_source_unavailable", "policy_version_mismatch", "policy_version_mismatch"]);
  });

  it("startSegmentOn: closed_previous teller lukkede sesjoner (1 med en aktiv, 0 uten) og segmentet er ikke «gjenopptatt»", async () => {
    const w = await world();
    const first = await withTenantTransaction(app, w.tenant, (c) => sessions.startSegmentOn(c, principal(w), "web"));
    expect(first.resumed).toBe(false);
    await admin.query("UPDATE sessions SET status = 'closed' WHERE tenant_id = $1 AND person_id = $2", [w.tenant, w.person]);
    const second = await withTenantTransaction(app, w.tenant, (c) => sessions.startSegmentOn(c, principal(w), "web"));
    expect(second.resumed).toBe(false);
    const rows = (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'session.created' ORDER BY audit_id", [w.tenant])).rows.map((r) => r.payload);
    expect(rows).toEqual([{ channel: "web", segment: "org_switch", closed_previous: 1 }, { channel: "web", segment: "org_switch", closed_previous: 0 }]);
  });
});

describe("E: interleavinger, uttømmende orakel, epoke over 2^53 og radlås", () => {
  const interleavings: Array<[string, (w: World) => Promise<void>, string]> = [
    ["revoke committed", async (w) => { await admin.query("UPDATE person_tenants SET status = 'revoked', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]); }, "grant_membership_changed"],
    ["suspend committed", async (w) => { await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]); }, "grant_membership_changed"],
    ["roles committed", async (w) => { await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]); }, "grant_membership_changed"],
    ["limits committed", async (w) => { await admin.query("UPDATE person_tenants SET limits = '{\"a\":1}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]); }, "grant_membership_changed"],
    ["window expired committed", async (w) => { await admin.query("UPDATE person_tenants SET valid_to = now() - interval '1 second' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]); }, "grant_membership_changed"],
    ["org archived committed", async (w) => { await setOrg(w, "archived"); }, "grant_org_not_active"],
    ["org deleted committed", async (w) => { await setOrg(w, "deleted"); }, "grant_org_not_active"]
  ];
  it.each(interleavings)("%s mellom lesing og INSERT: grantet bindes til GAMMEL tilstand og verify nekter umiddelbart", async (_name, mutate, expected) => {
    const w = await world();
    const before = await epochOf(w);
    const issued = await withTenantTransaction(app, w.tenant, (client) => on.issueOn(afterFactsRead(client, () => mutate(w)), input(w)));
    expect(issued.membership_epoch).toBe(before);
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: expected });
  });

  it("en endring som ikke er committet før INSERT (åpen admin-transaksjon) men committes etter issueOn: verify nekter først etter commit", async () => {
    const w = await world();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE person_tenants SET status = 'revoked', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      const issued = await issueWith(on, w);
      expect((await on.verify(issued.grant_token)).ok).toBe(true);
      await c.query("COMMIT");
      expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
    } finally {
      c.release();
    }
  });

  it("tilstand lest som UBRUKBAR (committet før lesing) gir ingen grant og ingen rad", async () => {
    const w = await world();
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'x' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    await expect(issueWith(on, w)).rejects.toBeInstanceOf(OrgSessionIssueDenied);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.tenant])).rows[0].n).toBe(0);
  });

  describe("uttømmende orakel (status x vindu x organisasjonstilstand x epokeendring)", () => {
    const statuses = ["active", "suspended", "revoked", "invited"] as const;
    const windows = ["none", "open", "future", "expired"] as const;
    const orgStates = ["none", "active", "suspended", "offboarding", "archived", "delete_pending", "deleted"] as const;
    const bumps = ["none", "roles"] as const;

    async function mutate(w: World, status: string, window: string, bump: string): Promise<boolean> {
      let changed = false;
      const q = (sql: string) => admin.query(sql.replace(/\$P/g, `'${w.person}'`).replace(/\$T/g, `'${w.tenant}'`));
      if (window === "open") { await q("UPDATE person_tenants SET valid_from = now() - interval '1 day', valid_to = now() + interval '1 day' WHERE person_id = $P AND tenant_id = $T"); changed = true; }
      if (window === "future") { await q("UPDATE person_tenants SET valid_from = now() + interval '1 day' WHERE person_id = $P AND tenant_id = $T"); changed = true; }
      if (window === "expired") { await q("UPDATE person_tenants SET valid_to = now() - interval '1 hour' WHERE person_id = $P AND tenant_id = $T"); changed = true; }
      if (bump === "roles") { await q("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $P AND tenant_id = $T"); changed = true; }
      if (status === "suspended") { await q("UPDATE person_tenants SET status = 'suspended', status_reason = 'r' WHERE person_id = $P AND tenant_id = $T"); changed = true; }
      if (status === "revoked" || status === "invited") { await q("UPDATE person_tenants SET status = 'revoked', status_reason = 'r' WHERE person_id = $P AND tenant_id = $T"); changed = true; }
      if (status === "invited") { await q("UPDATE person_tenants SET status = 'invited' WHERE person_id = $P AND tenant_id = $T"); }
      return changed;
    }

    it("alle 224 kombinasjoner: verify (PÅ) = uavhengig orakel; verify (AV) = alltid ok (main)", async () => {
      const mismatches: string[] = [];
      let n = 0;
      for (const status of statuses) for (const window of windows) for (const org of orgStates) for (const bump of bumps) {
        const w = await world({ lifecycle: "active" });
        const issued = await issueWith(on, w);
        const changed = await mutate(w, status, window, bump);
        if (org !== "active") await setOrg(w, org === "none" ? null : org);
        const memberUsable = status === "active" && (window === "none" || window === "open");
        const orgOk = org === "none" || org === "active" || org === "suspended" || org === "offboarding";
        const expected = !orgOk ? "grant_org_not_active" : !memberUsable ? "grant_membership_changed" : changed ? "grant_membership_changed" : "ok";
        const got = await on.verify(issued.grant_token);
        const gotKey = got.ok ? "ok" : got.reason;
        const gotOff = await off.verify(issued.grant_token);
        n += 1;
        if (gotKey !== expected) mismatches.push(`${status}/${window}/${org}/${bump}: PÅ ga ${gotKey}, forventet ${expected}`);
        if (!gotOff.ok) mismatches.push(`${status}/${window}/${org}/${bump}: AV ga ${gotOff.reason} (main ville gitt ok)`);
      }
      expect(n).toBe(224);
      expect(mismatches).toEqual([]);
    }, 240_000);
  });

  it("epoke over 2^53 gjennom ekte bigint-streng fra pg: utstedelse nektes, et grant bundet til samme verdi nektes i verify, 2^53-1 virker", async () => {
    const w = await world({ lifecycle: null });
    await admin.query("ALTER TABLE person_tenants DISABLE TRIGGER person_tenants_guard");
    try {
      await admin.query("UPDATE person_tenants SET membership_epoch = 9007199254740993 WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      await expect(issueWith(on, w)).rejects.toBeInstanceOf(OrgSessionIssueDenied);
      const token = `grt_fix1g_big_${w.tenant}`;
      await admin.query(
        `INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, issued_at, expires_at, membership_epoch)
         VALUES ($1, $2, $3, $4, $5, 'personal', 'web', 'signed', $6, now(), now() + interval '15 minutes', 9007199254740993)`,
        [grantIdFromToken(token), w.tenant, w.person, w.device, w.session, w.fingerprint]
      );
      expect(await on.verify(token)).toEqual({ ok: false, reason: "grant_membership_changed" });
      await admin.query("UPDATE person_tenants SET membership_epoch = 9007199254740991 WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      const issued = await issueWith(on, w);
      expect(issued.membership_epoch).toBe(9007199254740991);
      expect((await on.verify(issued.grant_token)).ok).toBe(true);
    } finally {
      await admin.query("ALTER TABLE person_tenants ENABLE TRIGGER person_tenants_guard");
    }
  });

  it.each(["FOR SHARE", "FOR KEY SHARE", "FOR UPDATE", "FOR NO KEY UPDATE"])("radlås (%s) på person_tenants er umulig for runtime-rollen (42501): derfor leses medlemskapet uten lås", async (lock) => {
    const w = await world({ lifecycle: null });
    await expect(withTenantTransaction(app, w.tenant, (c) => c.query(`SELECT 1 FROM person_tenants WHERE person_id = '${w.person}' AND tenant_id = '${w.tenant}' ${lock}`))).rejects.toMatchObject({ code: "42501" });
  });

  it("runtime kan ikke skrive medlemskapsepoken (UPDATE person_tenants avvist, 42501)", async () => {
    const w = await world({ lifecycle: null });
    await expect(withTenantTransaction(app, w.tenant, (c) => c.query("UPDATE person_tenants SET membership_epoch = 5 WHERE person_id = $1", [w.person]))).rejects.toMatchObject({ code: "42501" });
  });

  it("transaksjonens now(): et vindu som utløper mens utstedelsen venter leses som brukbart, men grantet er da ubrukelig i neste verify", async () => {
    const w = await world({ lifecycle: null });
    await admin.query("UPDATE person_tenants SET valid_to = now() + interval '1500 milliseconds' WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    const issued = await withTenantTransaction(app, w.tenant, async (c) => {
      await c.query("SELECT pg_sleep(2)"); // ventetid på enhetslåsen før utstedelsen
      return on.issueOn(c, input(w));
    });
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  }, 30_000);
});

describe("F: segmentstart og kjente begrensninger", () => {
  it("12 samtidige startSegmentOn for samme (tenant, person): ingen feil, nøyaktig én aktiv sesjon til slutt", async () => {
    const w = await world();
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => withTenantTransaction(app, w.tenant, (c) => sessions.startSegmentOn(c, principal(w), "web"))));
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason?.message)).toEqual([]);
    expect(await activeCount(w)).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2", [w.tenant, w.person])).rows[0].n).toBe(13);
  }, 60_000);

  it("blandet resumeOrCreate og startSegmentOn samtidig: nøyaktig én aktiv, ingen unik-feil", async () => {
    const w = await world();
    const jobs = Array.from({ length: 10 }, (_v, i) => i % 2 === 0
      ? withTenantTransaction(app, w.tenant, (c) => sessions.startSegmentOn(c, principal(w), "web"))
      : withTenantTransaction(app, w.tenant, (c) => sessions.resumeOrCreateOn(c, principal(w), "web")));
    const results = await Promise.allSettled(jobs);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason?.message)).toEqual([]);
    expect(await activeCount(w)).toBe(1);
  }, 60_000);

  it("kilde-tenantens aktive sesjon (annen tenant, samme person) røres aldri; to tenants med samme person: to aktive er lov", async () => {
    const a = await world();
    const b = await world();
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [a.person, b.tenant]);
    await withTenantTransaction(app, b.tenant, (c) => sessions.startSegmentOn(c, { tenant_id: b.tenant, person_id: a.person, device_id: b.device }, "web"));
    expect(await activeCount(a)).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [b.tenant, a.person])).rows[0].n).toBe(1);
  });

  it("RLS: startSegmentOn med en klient i tenant A og principal for tenant B feiler og skriver ingenting", async () => {
    const a = await world();
    const b = await world();
    await expect(withTenantTransaction(app, a.tenant, (c) => sessions.startSegmentOn(c, principal(b), "web"))).rejects.toBeTruthy();
    expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant])).rows[0].n).toBe(1);
  });

  it("ingen historikk følger med: nytt segment har tom kontekst; kilde-organisasjonens historikk og sesjon er urørt; målets forrige sesjon er lukket", async () => {
    const a = await world();
    const b = await world();
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [a.person, b.tenant]);
    const previous = `sess-bprev-${seq}`;
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [previous, b.tenant, a.person, b.device]);
    const idA: IdentityContext = { person_id: a.person, tenant_id: a.tenant, memory_space_id: "personal", session_id: a.session, device_id: a.device, channel: "web", auth_strength: "signed" };
    const idPrev: IdentityContext = { person_id: a.person, tenant_id: b.tenant, memory_space_id: "personal", session_id: previous, device_id: b.device, channel: "web", auth_strength: "signed" };
    const store = new MessageStore(app);
    await store.save(idA, "user", "melding i kilden");
    await store.save(idPrev, "user", "tidligere melding i målet");
    const seg = await withTenantTransaction(app, b.tenant, (c) => sessions.startSegmentOn(c, { tenant_id: b.tenant, person_id: a.person, device_id: b.device }, "web"));
    expect((await new ContextBuilder(app).build({ ...idPrev, session_id: seg.session_id })).history).toEqual([]);
    expect((await new ContextBuilder(app).build(idA)).history.map((m) => m.content)).toEqual(["melding i kilden"]);
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [previous])).rows[0].status).toBe("closed");
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [a.session])).rows[0].status).toBe("active");
    expect((await withTenantTransaction(app, b.tenant, (c) => c.query("SELECT count(*)::int AS n FROM messages WHERE session_id = $1", [a.session]))).rows[0].n).toBe(0);
  });

  it("KJENT BEGRENSNING (arvet fra MC-2, DEFERRED): epoken nullstilles ved DELETE+INSERT av medlemsraden (kun admin); et grant bundet til epoke 1 gjelder da igjen. Pinnet så en endring blir bevisst", async () => {
    const w = await world({ lifecycle: null });
    const issued = await issueWith(on, w);
    expect(issued.membership_epoch).toBe(1);
    await admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" }); // mens raden er borte
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [w.person, w.tenant]);
    expect((await on.verify(issued.grant_token)).ok).toBe(true);
  });

  it("et grant bundet til en HØYERE epoke gjelder ikke mot en gjenopprettet rad med epoke 1", async () => {
    const w = await world({ lifecycle: null });
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    await admin.query("UPDATE person_tenants SET org_roles = ARRAY['system'] WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    const issued = await issueWith(on, w);
    expect(issued.membership_epoch).toBe(3);
    await admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [w.person, w.tenant]);
    expect(await on.verify(issued.grant_token)).toEqual({ ok: false, reason: "grant_membership_changed" });
  });
});
