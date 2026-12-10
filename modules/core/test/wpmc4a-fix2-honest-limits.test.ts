import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DeviceTrustService, withTenantTransaction } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 2: ÆRLIGE GRENSER som runbooken beskriver, låst som tester slik at teksten og koden ikke kan gli fra hverandre. En senere stramming skal endre BÅDE testen og runbooken bevisst.
 *  A. N-L2: historikken (`device_trust_events`) kan forfalskes av runtime-rollen for kanten `limited>limited` (A-M1): den er konsistent med en enhet som allerede er `limited`, så innsettingsvakten kan ikke skille en ekte fornyelse fra en forfalsket. Ingen autoritet påvirkes
 *     (årsaken som teller ligger i `devices`-raden), men historikken er et sporingsspor, ikke et bevis, mot en kompromittert runtime. Kontrollen `trusted>trusted` avvises.
 *  B. N-L3 (DEFERRED): hver `restated` gir 1 historikkrad + 1 revisjonsrad, også ved en IDENTISK gjentakelse (uavgrenset vekst). Ingen produsent er koblet; dedupe skal på plass før MC-4b/MC-13a kobles på (foreslått design i runbook §12).
 */
let db: Mc3Db;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix2hl");
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix2hl");
  h = mc4aHelpers(db, "mc4afix2hl");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

async function tryInsert(tenant: string, device: string, row: { from: string | null; to: string; source: string; reason: string; actor: string }): Promise<string> {
  try {
    await withTenantTransaction(app, tenant, (client) => client.query(
      "INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [tenant, device, row.from, row.to, row.source, row.reason, row.actor]
    ));
    return "accepted";
  } catch (err) {
    return `rejected:${(err instanceof Error ? err.message : String(err)).slice(0, 70)}`;
  }
}

describe("A (N-L2): runtime kan skrive limited>limited-rader i historikken uten enhetsendring og uten revisjonsrad", () => {
  it("rå INSERT som runtime-rollen (uten tillatelsesvariabelen): limited>limited fra owner (med valgfri person:<id>) og fra signal aksepteres på en limited enhet; enhetsraden og revisjonen er uendret; trusted>trusted og feil kjede avvises", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await h.forceState(org.device, "limited", "owner", "owner_downgraded", "person:real");
    const before = await h.events(org.device);
    const auditsBefore = (await h.audits(org.tenant, "device.trust_changed", org.device)).length;
    const forgedOwner = await tryInsert(org.tenant, org.device, { from: "limited", to: "limited", source: "owner", reason: "owner_downgraded", actor: "person:forged-actor" });
    const forgedSignal = await tryInsert(org.tenant, org.device, { from: "limited", to: "limited", source: "signal", reason: "org_tamper_suspected", actor: "system:signal" });
    // kontroller: det vakten FAKTISK avviser (tilstanden må være enhetens faktiske, og kjeden må henge sammen)
    const sameStateTrusted = await tryInsert(org.tenant, org.device, { from: "trusted", to: "trusted", source: "owner", reason: "owner_restored", actor: "person:forged-actor" });
    const wrongState = await tryInsert(org.tenant, org.device, { from: "limited", to: "trusted", source: "owner", reason: "owner_restored", actor: "person:forged-actor" });
    const brokenChain = await tryInsert(org.tenant, org.device, { from: "trusted", to: "limited", source: "owner", reason: "owner_downgraded", actor: "person:forged-actor" });
    const after = await h.events(org.device);
    expect(forgedOwner).toBe("accepted");
    expect(forgedSignal).toBe("accepted");
    expect(sameStateTrusted).toMatch(/^rejected/);
    expect(wrongState).toMatch(/^rejected/);
    expect(brokenChain).toMatch(/^rejected/);
    expect(after.length - before.length).toBe(2);
    expect(after.slice(-2).map((e) => `${e.from_state}>${e.to_state} ${e.source}/${e.reason_code} ${e.actor_ref}`)).toEqual(["limited>limited owner/owner_downgraded person:forged-actor", "limited>limited signal/org_tamper_suspected system:signal"]);
    // ingen autoritet påvirkes: enhetsraden (der årsaken som teller ligger) er uendret, og det finnes ingen ny revisjonsrad
    expect((await h.audits(org.tenant, "device.trust_changed", org.device)).length).toBe(auditsBefore);
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded", trust_changed_by: "person:real" });
  });
});

describe("B (N-L3, DEFERRED): hver restated gir én historikkrad og én revisjonsrad, også ved identisk gjentakelse", () => {
  it("fem identiske signaler og tre identiske eier-nedgraderinger mot en allerede limited enhet gir nøyaktig 5 + 3 nye historikkrader og like mange revisjonsrader (ingen dedupe ennå)", async () => {
    const trust = new DeviceTrustService(app, { mode: "enforce" });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await h.forceState(org.device, "limited", "owner", "owner_downgraded", `person:${cast.person}`);
    const eventsBefore = (await h.events(org.device)).length;
    const auditsBefore = (await h.audits(org.tenant, "device.trust_changed", org.device)).length;
    for (let i = 0; i < 5; i += 1) expect(await trust.handle({ kind: "login_anomaly", tenant_id: org.tenant, scope: { kind: "device", device_id: org.device } }), `signal ${i}`).toMatchObject({ unchanged: 1, restated: 1 });
    for (let i = 0; i < 3; i += 1) {
      expect(await trust.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: `person:${cast.person}` }), `eier ${i}`).toEqual({ ok: true, changed: false, from: "limited", to: "limited", restated: true });
    }
    expect((await h.events(org.device)).length - eventsBefore).toBe(8);
    expect((await h.audits(org.tenant, "device.trust_changed", org.device)).length - auditsBefore).toBe(8);
    expect((await h.expectConsistentChain(org.device)).slice(-8).every((e) => e.from_state === "limited" && e.to_state === "limited")).toBe(true);
  });
});
