import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { DeviceTrustService, authorizeProvenDevice, type DeviceAuthorityDeps } from "@jarvis/core";
import { GOLDEN } from "./support/wpmc4a-golden-sql.ts";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast, type SigningCast } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a K8: DIFFERENSIALTEST. Med flagget AV (ingen `deviceTrust`) kjører autorisasjonen og `verify` med NØYAKTIG de setningene main kjørte (ingen DB-lesing ekstra, ingen ny SQL): hele setningsrekken fra `authorizeProvenDevice` og `verify`
 * (med og uten org-sesjoner) er låst ordrett (mellomrom normalisert) i `support/wpmc4a-golden-sql.ts`, og de låste setningene er de samme som i grunnlaget (`git diff` mot MC3-spissen viser ingen endrede SQL-linjer i disse banene).
 * Med `observe`/`enforce` er rekken den samme PLUSS nøyaktig ÉN faktalesing (tillit + evidens) før utstedelsen, og `verify` kjører trust-varianten av SELECT-en: kun tre ekstra kolonner.
 */
let db: Mc3Db;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc4adf");
  fx = mc3Fixtures(db, "mc4adf");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();
const textOf = (arg: unknown): string => (typeof arg === "string" ? arg : typeof arg === "object" && arg !== null && typeof (arg as { text?: unknown }).text === "string" ? (arg as { text: string }).text : "");

async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; sql: string[] }> {
  const spy = vi.spyOn(pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }, "query");
  try {
    const result = await fn();
    return { result, sql: spy.mock.calls.map((call) => norm(textOf(call[0]))).filter((s) => s.length > 0) };
  } finally {
    spy.mockRestore();
  }
}

interface Setup { cast: SigningCast; org: Org; deps: DeviceAuthorityDeps; verify: (token: string) => Promise<unknown> }
async function setup(opts: { orgSessions: boolean; mode?: "observe" | "enforce" }): Promise<Setup> {
  const cast = await newSigningCast(db, "mc4adf");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser" });
  const gate = opts.mode === undefined ? undefined : new DeviceTrustService(db.app, { mode: opts.mode });
  const svc = fx.services({ grantOpts: { orgSessions: opts.orgSessions, ...(gate !== undefined ? { deviceTrust: gate } : {}) } });
  const deps: DeviceAuthorityDeps = { pool: db.app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices };
  return { cast, org, deps, verify: (token) => svc.grants.verify(token) };
}
const request = (s: Setup) => ({ person_id: s.cast.person, tenant_id: s.org.tenant, device_id: s.org.device, memory_space: "business" as const, channel: "web" as const, auth_strength: "signed" as const, proven_key_fingerprint: s.cast.fingerprint });

/** Setningene med tenant-, person-, enhets-, sesjons- og grant-id-er er parametrisert ($1...), så rekken er uavhengig av data; kun rekkefølgen og teksten teller. */
async function authorizeSql(s: Setup): Promise<string[]> {
  const { result, sql } = await capture(() => authorizeProvenDevice(s.deps, request(s)));
  expect(result.ok).toBe(true);
  return sql;
}
async function verifySql(s: Setup): Promise<{ sql: string[]; token: string }> {
  const issued = await authorizeProvenDevice(s.deps, request(s));
  if (!issued.ok) throw new Error("setup");
  const { result, sql } = await capture(() => s.verify(issued.grant.grant_token));
  expect((result as { ok: boolean }).ok).toBe(true);
  return { sql, token: issued.grant.grant_token };
}

const TRUST_FACT = /trust_state|device_posture_evidence|posture_evidence|device_trust_events/;
/** De tre ekstra kolonnene i trust-varianten av verify-SELECT-en (skrevet ut her, uavhengig av implementasjonen). */
const TRUST_FRAGMENT = ", d.trust_state, d.device_kind_source, (SELECT COALESCE(jsonb_agg(jsonb_build_object('evidence_kind', e.evidence_kind, 'value', e.value, 'source', e.source, 'observed_at_ms', (EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint, 'expires_at_ms', (EXTRACT(EPOCH FROM e.expires_at) * 1000)::bigint) ORDER BY e.evidence_kind, e.source), '[]'::jsonb) FROM device_posture_evidence e WHERE e.tenant_id = g.tenant_id AND e.device_id = g.device_id) AS posture_evidence";

describe("K8: flagg AV = main (ordrett SQL)", () => {
  it("authorizeProvenDevice (org-sesjoner PÅ): hele setningsrekken er låst, og ingen setning nevner trust eller posture", async () => {
    const sql = await authorizeSql(await setup({ orgSessions: true }));
    if (process.env["MC4A_DUMP"] !== undefined) writeFileSync(`${process.env["MC4A_DUMP"]}/authorize-org.json`, JSON.stringify(sql, null, 1));
    expect(sql).toEqual(GOLDEN.authorizeOrg);
    expect(sql.filter((s) => TRUST_FACT.test(s))).toEqual([]);
  });

  it("authorizeProvenDevice (org-sesjoner AV): hele setningsrekken er låst, og ingen setning nevner trust eller posture", async () => {
    const sql = await authorizeSql(await setup({ orgSessions: false }));
    if (process.env["MC4A_DUMP"] !== undefined) writeFileSync(`${process.env["MC4A_DUMP"]}/authorize-main.json`, JSON.stringify(sql, null, 1));
    expect(sql).toEqual(GOLDEN.authorizeMain);
    expect(sql.filter((s) => TRUST_FACT.test(s))).toEqual([]);
  });

  it("verify (org-sesjoner PÅ): setningsrekken og SELECT-en er låst ordrett", async () => {
    const { sql } = await verifySql(await setup({ orgSessions: true }));
    if (process.env["MC4A_DUMP"] !== undefined) writeFileSync(`${process.env["MC4A_DUMP"]}/verify-org.json`, JSON.stringify(sql, null, 1));
    expect(sql).toEqual(GOLDEN.verifyOrg);
    expect(sql.filter((s) => TRUST_FACT.test(s))).toEqual([]);
  });

  it("verify (org-sesjoner AV): setningsrekken og SELECT-en er låst ordrett", async () => {
    const { sql } = await verifySql(await setup({ orgSessions: false }));
    if (process.env["MC4A_DUMP"] !== undefined) writeFileSync(`${process.env["MC4A_DUMP"]}/verify-main.json`, JSON.stringify(sql, null, 1));
    expect(sql).toEqual(GOLDEN.verifyMain);
    expect(sql.filter((s) => TRUST_FACT.test(s))).toEqual([]);
  });
});

describe("K8: observe/enforce = AV pluss nøyaktig det som er nytt", () => {
  for (const mode of ["observe", "enforce"] as const) {
    for (const orgSessions of [true, false]) {
      it(`${mode}, org-sesjoner ${orgSessions ? "PÅ" : "AV"}: utstedelsen er AV-rekken pluss ÉN faktalesing (tillit + evidens), og alt annet er ordrett likt`, async () => {
        const sql = await authorizeSql(await setup({ orgSessions, mode }));
        const reads = sql.filter((s) => TRUST_FACT.test(s));
        expect(reads).toHaveLength(1);
        expect(reads[0]).toMatch(/^SELECT d\.trust_state, d\.device_kind_source, \(SELECT COALESCE\(jsonb_agg/);
        expect(reads[0]).toMatch(/FROM devices d WHERE d\.tenant_id = \$1 AND d\.device_id = \$2$/);
        expect(sql.filter((s) => !TRUST_FACT.test(s))).toEqual(orgSessions ? GOLDEN.authorizeOrg : GOLDEN.authorizeMain);
        // Lesingen står FØR utstedelsen (INSERT INTO session_grants), på samme transaksjon.
        const readAt = sql.findIndex((s) => TRUST_FACT.test(s));
        const insertAt = sql.findIndex((s) => s.startsWith("INSERT INTO session_grants"));
        expect(readAt).toBeGreaterThan(0);
        expect(readAt).toBeLessThan(insertAt);
      });

      it(`${mode}, org-sesjoner ${orgSessions ? "PÅ" : "AV"}: verify kjører trust-varianten (kun tre ekstra kolonner) og ellers samme rekke`, async () => {
        const { sql } = await verifySql(await setup({ orgSessions, mode }));
        const off = orgSessions ? GOLDEN.verifyOrg : GOLDEN.verifyMain;
        expect(sql).toHaveLength(off.length);
        const diffs = sql.map((s, i) => [s, off[i] as string] as const).filter(([a, b]) => a !== b);
        // Nøyaktig ÉN setning er forskjellig (verify-SELECT-en), og den er AV-setningen med de tre kolonnene satt inn rett etter `d.device_kind` (skrevet uavhengig her).
        expect(diffs).toHaveLength(1);
        const [withTrust, without] = diffs[0] as readonly [string, string];
        expect(without.startsWith("SELECT g.person_id, g.device_id, g.session_id")).toBe(true);
        expect(without.split("d.public_key_pem, d.device_kind").length).toBe(2);
        expect(withTrust).toBe(without.replace("d.public_key_pem, d.device_kind", `d.public_key_pem, d.device_kind${TRUST_FRAGMENT}`));
      });
    }
  }
});
