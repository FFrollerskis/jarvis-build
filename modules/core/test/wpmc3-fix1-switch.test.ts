import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { OrgSessionService } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 1: egenskaper ved org-switch og medlemskapslisten som ingen eldre test låste (testhull funnet av mutasjonsanalysen av MC-3). Mot EKTE Postgres som runtime-rolle (RLS).
 *  A. en switch rører bare personens EGNE rader i måltenanten (andre personers sesjoner, andre personers enheter med samme nøkkel).
 *  B. svaret og revisjonen: styrken oppgraderes aldri, `step_up_required` står i begge revisjonsradene.
 *  C. kostnadsgrensene for medlemskapslisten: samtidighetstak 4 og svartak 100.
 *  D. samtidighet: samme kilde-grant mot samme mål (6 parallelle), og motsatte retninger.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix1s");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "fix1s");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A: en switch rører bare personens egne rader i måltenanten", () => {
  it("en ANNEN persons aktive sesjon i måltenanten er urørt (kun personens egen forrige sesjon lukkes)", async () => {
    const svc = fx.services();
    const p = await fx.newCast();
    const q = await fx.newCast();
    const a = await fx.addOrg(p);
    const b = await fx.addOrg(p);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [q.person, b.tenant]);
    const qSession = `sess-q-${b.tenant}`;
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [qSession, b.tenant, q.person, b.device]);
    const src = await fx.sourceGrant(svc, p, a);
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(out.ok).toBe(true);
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [qSession])).rows[0].status).toBe("active");
    expect((await admin.query("SELECT status FROM sessions WHERE session_id = $1", [b.session])).rows[0].status).toBe("closed");
  });

  it("en ANNEN persons enhet med samme nøkkel som sorterer først i måltenanten hindrer ikke personens egen enhet, og brukes aldri", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const other = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [other.person, b.tenant]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`a-annen-${b.tenant}`, b.tenant, other.person, cast.pem]);
    const src = await fx.sourceGrant(svc, cast, a);
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.grant.device_id).toBe(b.device);
  });

  it("en person som KUN har en annen persons enhet (samme nøkkel) i måltenanten får ingen switch (target_device_not_enrolled)", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const other = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast, { device: "none" });
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [other.person, b.tenant]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`d-annen-${b.tenant}`, b.tenant, other.person, cast.pem]);
    const src = await fx.sourceGrant(svc, cast, a);
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "target_device_not_enrolled" });
  });
});

describe("B: svaret og revisjonen", () => {
  it("styrken i svaret er IKKE oppgradert: grant og identitet har samme auth_strength som kilde-grantet (active forblir active)", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(svc, cast, a, "active");
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.grant.auth_strength).toBe("active");
    expect(out.identity.auth_strength).toBe("active");
    const stored = (await admin.query("SELECT auth_strength FROM session_grants WHERE tenant_id = $1 ORDER BY issued_at DESC LIMIT 1", [b.tenant])).rows[0];
    expect(stored.auth_strength).toBe("active");
  });

  it("revisjonsraden session.org_switch bærer step_up_required = sann på begge sider når step-up var påkrevd (ekstern organisasjon, signert kilde)", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const ext = await fx.addOrg(cast, { profile: { relation: "external" } });
    const src = await fx.sourceGrant(svc, cast, a, "signed");
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: ext.tenant });
    expect(out.ok && out.step_up_required).toBe(true);
    expect((await fx.auditRows(ext.tenant, "session.org_switch"))[0]?.payload["step_up_required"]).toBe(true);
    expect((await fx.auditRows(a.tenant, "session.org_switch")).at(-1)?.payload["step_up_required"]).toBe(true);
  });

  it("og usann når step-up ikke var påkrevd (eierens egen organisasjon, active kilde)", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const own = await fx.addOrg(cast, { profile: { relation: "owner_controlled" } });
    const src = await fx.sourceGrant(svc, cast, a, "active");
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: own.tenant });
    expect(out.ok && out.step_up_required).toBe(false);
    expect((await fx.auditRows(own.tenant, "session.org_switch"))[0]?.payload["step_up_required"]).toBe(false);
    expect((await fx.auditRows(a.tenant, "session.org_switch")).at(-1)?.payload["step_up_required"]).toBe(false);
  });
});

describe("C: kostnadsgrensene for medlemskapslisten", () => {
  it("listMemberships holder høyst 4 pool-forbindelser åpne samtidig (samtidighetstaket)", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { tenantId: "t-fix1s-cap4-current", profile: { relation: "owner_controlled" } });
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT 't-fix1s-cap4-fyll-' || g, 'Fyll', 'business' FROM generate_series(1, 60) g");
    let inflight = 0;
    let max = 0;
    const counting = {
      connect: async () => {
        const client = await app.connect();
        inflight += 1;
        max = Math.max(max, inflight);
        const release = client.release.bind(client);
        client.release = ((err?: Error | boolean) => { inflight -= 1; return release(err as never); }) as typeof client.release;
        return client;
      },
      query: (...args: unknown[]) => (app.query as (...a: unknown[]) => unknown)(...args)
    } as unknown as pg.Pool;
    const base = fx.services();
    const orgs = new OrgSessionService({ pool: counting, devices: base.devices, sessions: base.sessions, identity: base.identity, grants: base.grants, stepUpSatisfied: () => true });
    const src = await fx.sourceGrant(base, cast, a, "signed");
    const list = await orgs.listMemberships(src.identity);
    expect(list.map((m) => m.tenant_id)).toEqual([a.tenant]);
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(4);
  });

  it("listMemberships kapper svaret til høyst 100 organisasjoner (svartaket)", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const current = await fx.addOrg(cast, { tenantId: "t-fix1s-cap100-current", profile: { relation: "owner_controlled" } });
    for (let i = 0; i < 104; i += 1) await fx.addOrg(cast, { tenantId: `t-fix1s-cap100-${String(i).padStart(3, "0")}` });
    const src = await fx.sourceGrant(svc, cast, current, "signed");
    const list = await svc.orgs.listMemberships(src.identity);
    expect(list).toHaveLength(100);
    expect(new Set(list.map((m) => m.tenant_id)).size).toBe(100);
  });
});

describe("D: samtidighet", () => {
  it("6 samtidige switch A->B med SAMME kilde-grant: ingen unntak, ingen dødlås, nøyaktig én aktiv sesjon i B og A urørt", async () => {
    const svc = fx.services();
    const p = await fx.newCast();
    const a = await fx.addOrg(p);
    const b = await fx.addOrg(p);
    const src = await fx.sourceGrant(svc, p, a);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })));
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const outs = results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof svc.orgs.switchOrg>>>).value);
    expect(outs.every((o) => o.ok)).toBe(true);
    const active = async (tenant: string): Promise<number> => fx.count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [tenant, p.person]);
    expect(await active(b.tenant)).toBe(1);
    expect(await active(a.tenant)).toBe(1);
    for (const o of outs) if (o.ok) expect((await svc.grants.verify(o.grant.grant_token)).ok).toBe(true);
  }, 60_000);

  it("motsatte retninger samtidig (person P: A->B, person Q: B->A) i 4 runder: ingen dødlås, ingen unntak, alle lykkes", async () => {
    const svc = fx.services();
    for (let round = 0; round < 4; round += 1) {
      const p = await fx.newCast();
      const q = await fx.newCast();
      const a = await fx.addOrg(p);
      const b = await fx.addOrg(p);
      // Q er medlem av begge organisasjonene, med en enhet i hver (samme nøkkel)
      for (const org of [a, b]) {
        await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [q.person, org.tenant]);
        await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`dq-${org.tenant}`, org.tenant, q.person, q.pem]);
        await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [`sq-${org.tenant}`, org.tenant, q.person, `dq-${org.tenant}`]);
      }
      const srcP = await fx.sourceGrant(svc, p, a);
      const srcQ = await fx.sourceGrant(svc, q, { ...b, device: `dq-${b.tenant}`, session: `sq-${b.tenant}` });
      const results = await Promise.allSettled([
        svc.orgs.switchOrg({ identity: srcP.identity, grant: srcP.grant, target_tenant_id: b.tenant }),
        svc.orgs.switchOrg({ identity: srcQ.identity, grant: srcQ.grant, target_tenant_id: a.tenant }),
        svc.orgs.switchOrg({ identity: srcP.identity, grant: srcP.grant, target_tenant_id: b.tenant }),
        svc.orgs.switchOrg({ identity: srcQ.identity, grant: srcQ.grant, target_tenant_id: a.tenant })
      ]);
      expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), `runde ${round}`).toEqual([]);
      expect(results.filter((r) => r.status === "fulfilled" && (r.value as { ok: boolean }).ok).length, `runde ${round}`).toBe(4);
    }
  }, 120_000);
});
