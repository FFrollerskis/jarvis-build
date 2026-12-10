import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DeviceTrustService } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 1 (testhull A): databasevaktene i migrasjon 163 som reviewer A sine mutanter fant uten en test som feilet uten dem. Hver `it` navngir mutanten den dreper:
 *  SQL03 (INSERT nullstiller ikke `trust_changed_by`), SQL06 (eksplisitt `trust_state = 'revoked'` sammen med `revoked_at`), SQL07 (tilbakekalling setter `trust_changed_at`), SQL19 (innsettingsvakten sammenligner mot SISTE hendelse: tre og flere overganger),
 *  SQL20 (tiden i historikken settes av databasen), SQL37 (historikken har FK mot tenants).
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix1dg");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix1dg");
  h = mc4aHelpers(db, "mc4afix1dg");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

describe("testhull A (SQL03, SQL06, SQL07, SQL19, SQL20, SQL37)", () => {
  it("SQL03: en rå INSERT av en tilbakekalt rad med en oppgitt trust_changed_by får alltid NULL (tilstanden følger nøkkelen, aldri en påstått aktør)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const id = `d-fix1dg-ins-${fx.next()}`;
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, revoked_at, trust_changed_by) VALUES ($1, $2, $3, 'web', now(), 'person:forged')", [id, org.tenant, cast.person]);
    expect(await h.row(id)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_changed_by: null });
  });

  it("SQL06: eksplisitt trust_state='revoked' sammen med revoked_at (eldre kode som setter begge) godtas og gir kilde revocation / årsak key_revoked", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const id = await h.addDevice(cast, org);
    await app.connect().then(async (c) => {
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [org.tenant]);
        await c.query("UPDATE devices SET revoked_at = now(), trust_state = 'revoked', public_key_pem = NULL WHERE device_id = $1", [id]);
        await c.query("COMMIT");
      } finally { c.release(); }
    });
    expect(await h.row(id)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
    // og en eksplisitt tilstand som IKKE er `revoked` sammen med revoked_at avvises (tilstanden følger nøkkelen)
    const other = await h.addDevice(cast, org);
    await expect(admin.query("UPDATE devices SET revoked_at = now(), trust_state = 'limited' WHERE device_id = $1", [other])).rejects.toThrow(/device_trust_transition_illegal/);
    expect((await h.row(other)).trust_state).toBe("trusted");
  });

  it("SQL07: en eldre kodevei som setter revoked_at oppdaterer trust_changed_at (serverens tid, ikke en gammel verdi)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const id = `d-fix1dg-rev-${fx.next()}`;
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, trust_changed_at) VALUES ($1, $2, $3, 'web', 'pem', now() - interval '1 day')", [id, org.tenant, cast.person]);
    await h.revokeLegacy(id);
    const at = (await h.row(id)).trust_changed_at as Date;
    expect(Date.now() - at.getTime()).toBeLessThan(60_000);
    expect(at.getTime()).toBeLessThanOrEqual(Date.now() + 2000);
  });

  it("SQL19: tre og flere overganger på samme enhet gir en ubrutt kjede (innsettingsvakten sammenligner mot SISTE hendelse, ikke den første)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const svc = new DeviceTrustService(app, { mode: "enforce" });
    const ref = `person:${cast.person}`;
    for (const to of ["limited", "trusted", "limited", "trusted", "limited"] as const) {
      expect(await svc.transition({ tenant_id: org.tenant, device_id: org.device, to, actor: "owner", reason: to === "limited" ? "owner_downgraded" : "owner_restored", actor_ref: ref })).toMatchObject({ ok: true, changed: true });
    }
    expect((await h.expectConsistentChain(org.device)).length).toBe(5);
    // runtime kan ikke skrive en hendelse som kjeder seg på den FØRSTE (trusted>limited) i stedet for den siste (trusted>limited>...>limited): enheten er `limited`, siste hendelse endte `limited`, en rad med from `trusted` er brutt
    await expect(app.connect().then(async (c) => {
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [org.tenant]);
        await c.query("INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref) VALUES ($1, $2, 'trusted', 'limited', 'owner', 'owner_downgraded', 'person:p')", [org.tenant, org.device]);
        await c.query("COMMIT");
      } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    })).rejects.toThrow(/device_trust_event_chain_broken/);
  });

  it("SQL20: runtime kan ikke sette tidspunktet i historikken (`at` settes alltid av databasen)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [org.tenant]);
      await c.query("INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref, at) VALUES ($1, $2, NULL, 'trusted', 'migration', 'backfill_active', 'system:migration', '2000-01-01T00:00:00Z')", [org.tenant, org.device]);
      const at = (await c.query("SELECT at FROM device_trust_events WHERE device_id = $1", [org.device])).rows[0].at as Date;
      expect(at.getFullYear()).toBeGreaterThan(2020);
      expect(Date.now() - at.getTime()).toBeLessThan(60_000);
    } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
  });

  it("SQL37: device_trust_events har FK mot tenants (en historikkrad kan ikke peke på en ukjent tenant)", async () => {
    const fks = (await admin.query("SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = 'device_trust_events'::regclass AND c.contype = 'f'")).rows.map((r) => r.def as string);
    expect(fks.some((d) => /FOREIGN KEY \(tenant_id\) REFERENCES tenants\(tenant_id\)/.test(d)), fks.join("|")).toBe(true);
    // og oppførselen: admin kan ikke skrive en hendelse for en tenant som ikke finnes
    await expect(admin.query("INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref) VALUES ('t-finnes-ikke-fix1', 'd-x', NULL, 'trusted', 'migration', 'backfill_active', 'system:migration')")).rejects.toThrow(/foreign key|violates/);
  });
});
