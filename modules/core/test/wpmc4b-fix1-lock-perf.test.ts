import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RISK_CLASS_D_WINDOW_S, RISK_TRUST_WINDOW_S } from "@jarvis/contracts";
import { COMPANY_LOCK_RISK_SQL, CompanyLockService, PgCompanyLockRiskSource } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast } from "./support/wpmc4a-db.ts";
import { addClassDDenials, addTrustWouldDeny, ageDevices } from "./support/wpmc4b-db.ts";

/**
 * WP-MC4b fiks-runde 1 (A-M4): Company Lock på verify-stien under audit-volum (reviewer A: verify gikk fra 1,2 ms uten lås til 42,6 ms med 150 000 rader siste time, fordi de to risikotellingene skannet tenantens hele hendelsesstrøm). De DELVISE indeksene i migrasjonen
 * (`audit_events_class_d_deny_idx`, `audit_events_trust_would_deny_idx`) skal brukes av NØYAKTIG risikosetningen. Planen er det deterministiske beviset (en slettet indeks eller et endret predikat gir en sekvensiell skanning); tiden er en løs røyktest (delt maskin).
 */
let db: Mc3Db;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("mc4bpf");
  fx = mc3Fixtures(db, "mc4bpf");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Number.NaN;

describe("A-M4: risikotellingen bruker de delvise indeksene ved 150 000 audit-rader, og verify er rask", () => {
  it("EXPLAIN (ANALYZE) mot NØYAKTIG risikosetningen: begge indeksene brukes (ingen sekvensiell skanning av audit_events), og tellingen er rask; verify i high med lås er innenfor et løst tak", async () => {
    const cast = await newSigningCast(db, "mc4bpf");
    const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: "high" } });
    await ageDevices(db, org.tenant);
    // 150 000 hendelser siste 50 minutter fra 40 personer (vanlig trafikk: ingen av dem er klasse D-avslag eller trust-observasjoner)
    await db.admin.query(
      "INSERT INTO audit_events (at, tenant_id, person_id, type, decision, reason, payload) SELECT now() - (random() * interval '50 minutes'), $1, 'p-load-' || (g % 40), 'tool.executed', 'ALLOW', 'ok', '{}'::jsonb FROM generate_series(1, $2::int) g",
      [org.tenant, 150_000]
    );
    // støy som treffer de delvise predikatene (andre personer og andre enheter, også eldre enn vinduene): indeksene er ikke tomme
    await db.admin.query(
      "INSERT INTO audit_events (at, tenant_id, person_id, device_id, type, capability_class, decision, reason, payload) SELECT now() - (random() * interval '40 minutes'), $1, 'p-noise-' || (g % 30), 'd-noise-' || (g % 30), CASE WHEN g % 2 = 0 THEN 'authority.denied' ELSE 'device.trust_would_deny' END, CASE WHEN g % 2 = 0 THEN 'D' ELSE NULL END, CASE WHEN g % 2 = 0 THEN 'DENY' ELSE 'ALLOW' END, 'noise', '{}'::jsonb FROM generate_series(1, 6000) g",
      [org.tenant]
    );
    await addClassDDenials(db, org.tenant, cast.person, 2);
    await addTrustWouldDeny(db, org.tenant, cast.person, org.device, 2);
    await db.admin.query("ANALYZE audit_events");

    const params = [org.tenant, cast.person, org.device, RISK_CLASS_D_WINDOW_S, RISK_TRUST_WINDOW_S];
    const explained = await db.admin.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${COMPANY_LOCK_RISK_SQL}`, params);
    const planJson = JSON.stringify(explained.rows[0]["QUERY PLAN"]);
    expect(planJson).toContain("audit_events_class_d_deny_idx");
    expect(planJson).toContain("audit_events_trust_would_deny_idx");
    // ingen sekvensiell skanning av audit_events (heller ikke en parallell)
    const scans = [...planJson.matchAll(/"Node Type":"((?:Parallel )?Seq Scan)","[^}]*?"Relation Name":"audit_events"/g)].map((m) => m[1]);
    expect(scans).toEqual([]);
    const executionMs = Number(explained.rows[0]["QUERY PLAN"][0]["Execution Time"]);
    // eslint-disable-next-line no-console
    console.log(`A-M4 risikotelling ved 156 000 rader: ${executionMs.toFixed(2)} ms (plan med delvise indekser)`);
    expect(executionMs).toBeLessThan(20);

    // tellingene er riktige: kun avslagene til DENNE personen og trust-radene til DENNE enheten
    const counted = (await db.admin.query(COMPANY_LOCK_RISK_SQL, params)).rows[0];
    expect(counted).toMatchObject({ class_d_denials: 2, trust_would_deny: 2, recovery_open: false });

    // verify i high (11 setninger) med lås over det samme volumet: løs røyktest mot reviewerens 42,6 ms
    const lock = new CompanyLockService({ mode: "enforce", risk: new PgCompanyLockRiskSource(db.app), portTimeoutMs: 250 });
    const svc = fx.services({ grantOpts: { companyLock: lock } });
    const t0 = Date.now();
    const grant = await fx.sourceGrant(svc, cast, org, "signed", t0);
    const timings: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const started = performance.now();
      const verified = await svc.grants.verify(grant.token, t0 + 1_000 + i * 1_000);
      timings.push(performance.now() - started);
      expect(verified.ok, `verify ${i}`).toBe(true);
    }
    // eslint-disable-next-line no-console
    console.log(`A-M4 verify (high, lås) ved 156 000 rader: median ${median(timings).toFixed(1)} ms, maks ${Math.max(...timings).toFixed(1)} ms`);
    expect(median(timings)).toBeLessThan(40);
    expect(lock.stats().risk_failures).toBe(0);
  }, 280_000);
});
