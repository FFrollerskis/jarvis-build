import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEFAULT_DEVICE_TRUST_POLICY, parseDeviceTrustPolicy } from "@jarvis/contracts";
import { DevicePostureService, DeviceTrustService, withTenantTransaction } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, inRolledBackTenantTx, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 1 (A-M1, A-L2): ÅRSAKSMODELLEN. En eier-nedgradering eller et signal mot en enhet som ALLEREDE er `limited` (av posture) gikk før tapt (`changed: false`, ingen historikk), og posture kunne senere gjenopprette enheten.
 * Nå: den siste BEGRENSENDE hendelsen er den gjeldende årsaken (historikken har alle), hver slik hendelse får historikk og revisjon, posture kan aldri fornye en begrensning, og posture kan KUN gjenopprette en begrensning som selv skyldte posture
 * (tjenesten og databasevakten). Dette er de inverterte reviewer-probene S1 og de tilhørende vaktene.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let trust: DeviceTrustService;
let posture: DevicePostureService;
let clock = Date.now();
const POLICY = parseDeviceTrustPolicy({
  required_evidence: { A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method"] },
  min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "server_observed" },
  on_missing: { A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" },
  min_app_version: "2.0.0",
  min_os_version: { ios: "17.0" },
  evidence_ttl_ms: DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms
});

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix1tc");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix1tc");
  h = mc4aHelpers(db, "mc4afix1tc");
  trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
  posture = new DevicePostureService({ pool: app, trust, now: () => clock, rate: { max: 100_000, windowMs: 60_000 } });
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

const subject = (cast: Cast, org: Org) => ({ tenant_id: org.tenant, person_id: cast.person, device_id: org.device });
const ownerRef = (cast: Cast): string => `person:${cast.person}`;
const chainOf = async (device: string): Promise<string[]> => (await h.expectConsistentChain(device)).map((e) => `${e.from_state}>${e.to_state} ${e.source}/${e.reason_code}`);

/** Enheten er `limited` av posture (klient-rapport under minimum), og posture-evidensen som kan gjenopprette den er klar. */
async function postureLimited(): Promise<{ cast: Cast; org: Org }> {
  const cast = await fx.newCast();
  const org = await fx.addOrg(cast);
  expect(await posture.recordClientReport(subject(cast, org), { app_version: "1.0" })).toMatchObject({ ok: true, trust_changed: "limited" });
  expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "posture_policy", trust_reason_code: "app_version_below_minimum" });
  return { cast, org };
}
/** «Enheten oppdaterer»: en klient-rapport kan aldri løfte, en server-observert 3.0 kan (når begrensningen skyldes posture). */
async function updateApp(cast: Cast, org: Org): Promise<void> {
  expect(await posture.recordClientReport(subject(cast, org), { app_version: "3.0" })).toMatchObject({ ok: true, trust_state: "limited" });
  await posture.recordObserved(subject(cast, org), [{ evidence_kind: "app_version", value: "3.0" }]);
}

describe("A: et signal eller en eier-nedgradering mot en allerede posture-begrenset enhet går aldri tapt (inverterte S1-prober)", () => {
  it("signal (login_anomaly) mot en posture-begrenset enhet registreres (restated), og senere posture-gjenoppretting løfter IKKE begrensningen", async () => {
    const { cast, org } = await postureLimited();
    const auditsBefore = (await h.audits(org.tenant, "device.trust_changed", org.device)).length;
    const sig = await trust.handle({ kind: "login_anomaly", tenant_id: org.tenant, scope: { kind: "device", device_id: org.device } });
    expect(sig).toEqual({ downgraded: 0, unchanged: 1, skipped_revoked: 0, restated: 1 });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "signal", trust_reason_code: "login_anomaly", trust_changed_by: null });
    expect((await h.audits(org.tenant, "device.trust_changed", org.device)).length).toBe(auditsBefore + 1);
    // enheten oppdaterer seg og får server-observert evidens for at versjonen er fin: posture kan IKKE løfte en signalbegrensning
    await updateApp(cast, org);
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "signal", trust_reason_code: "login_anomaly" });
    expect(await chainOf(org.device)).toEqual(["trusted>limited posture_policy/app_version_below_minimum", "limited>limited signal/login_anomaly"]);
    // og historikken viser signalet (som probe S1 viste at den ALDRI gjorde før)
    const audits = await h.audits(org.tenant, "device.trust_changed", org.device);
    expect(audits.at(-1)?.payload).toEqual({ from: "limited", to: "limited", source: "signal", reason_code: "login_anomaly" });
  });

  it("eier-nedgradering av en posture-begrenset enhet er registrert (changed=false, restated=true); posture kan ikke gjenopprette den; eieren kan", async () => {
    const { cast, org } = await postureLimited();
    const own = await trust.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast), correlation: "corr-own" });
    expect(own).toEqual({ ok: true, changed: false, from: "limited", to: "limited", restated: true });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded", trust_changed_by: ownerRef(cast) });
    expect((await h.events(org.device)).at(-1)).toMatchObject({ from_state: "limited", to_state: "limited", source: "owner", reason_code: "owner_downgraded", actor_ref: ownerRef(cast), correlation: "corr-own" });
    await updateApp(cast, org);
    expect((await h.row(org.device)).trust_state).toBe("limited");
    // eieren er suveren: gjenopprettingen virker (limited -> trusted, owner_restored)
    expect(await trust.transition({ tenant_id: org.tenant, device_id: org.device, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: ownerRef(cast) })).toEqual({ ok: true, changed: true, from: "limited", to: "trusted" });
    expect(await chainOf(org.device)).toEqual(["trusted>limited posture_policy/app_version_below_minimum", "limited>limited owner/owner_downgraded", "limited>trusted owner/owner_restored"]);
  });

  it("motsatt rekkefølge (signal først) er fortsatt trygg: posture kan ikke gjenopprette, og en posture-vurdering mot en allerede begrenset enhet endrer ingen årsak", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await trust.handle({ kind: "login_anomaly", tenant_id: org.tenant, scope: { kind: "device", device_id: org.device } });
    // posture under minimum mot en enhet som allerede er begrenset av et signal: årsaken består (en posture-begrensning innbefattes av den eksisterende)
    const below = await posture.recordClientReport(subject(cast, org), { app_version: "1.0" });
    expect(below).toMatchObject({ ok: true, trust_state: "limited", trust_changed: null, below_minimum: true });
    await updateApp(cast, org);
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "signal", trust_reason_code: "login_anomaly" });
    expect(await chainOf(org.device)).toEqual(["trusted>limited signal/login_anomaly"]);
  });

  it("hver gjentatte begrensende hendelse får SIN EGEN historikk- og revisjonsrad (også en identisk gjentakelse), og tidspunktet går fremover", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const same = { kind: "stepup_anomaly", tenant_id: org.tenant, scope: { kind: "device", device_id: org.device } } as const;
    expect(await trust.handle(same)).toEqual({ downgraded: 1, unchanged: 0, skipped_revoked: 0 });
    const t1 = (await h.row(org.device)).trust_changed_at as Date;
    expect(await trust.handle(same)).toEqual({ downgraded: 0, unchanged: 1, skipped_revoked: 0, restated: 1 });
    const t2 = (await h.row(org.device)).trust_changed_at as Date;
    expect(await trust.handle(same)).toEqual({ downgraded: 0, unchanged: 1, skipped_revoked: 0, restated: 1 });
    const t3 = (await h.row(org.device)).trust_changed_at as Date;
    expect(t2.getTime()).toBeGreaterThanOrEqual(t1.getTime());
    expect(t3.getTime()).toBeGreaterThanOrEqual(t2.getTime());
    expect((await h.events(org.device)).map((e) => `${e.from_state}>${e.to_state}`)).toEqual(["trusted>limited", "limited>limited", "limited>limited"]);
    expect(await h.audits(org.tenant, "device.trust_changed", org.device)).toHaveLength(3);
  });

  it("en identisk gjentakelse i SAMME transaksjon (transaksjonstidspunktet er det samme) gir likevel sin egen historikkrad: tidspunktet for en fornyelse er `clock_timestamp()`, ikke transaksjonsstart", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const counts = await inRolledBackTenantTx(app, org.tenant, async (client) => {
      const input = { tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "signal", reason: "org_tamper_suspected" } as const;
      const outcomes = [await trust.transitionOn(client, input), await trust.transitionOn(client, input), await trust.transitionOn(client, input)];
      const events = (await client.query("SELECT count(*)::int AS n FROM device_trust_events WHERE device_id = $1", [org.device])).rows[0].n as number;
      const audits = (await client.query("SELECT count(*)::int AS n FROM audit_events WHERE device_id = $1 AND type = 'device.trust_changed'", [org.device])).rows[0].n as number;
      return { outcomes, events, audits };
    });
    expect(counts.outcomes).toEqual([
      { ok: true, changed: true, from: "trusted", to: "limited" },
      { ok: true, changed: false, from: "limited", to: "limited", restated: true },
      { ok: true, changed: false, from: "limited", to: "limited", restated: true }
    ]);
    expect(counts.events).toBe(3);
    expect(counts.audits).toBe(3);
  });

  it("fornyelsen skjer i samme transaksjon som tjenestekallet: en rullet tilbake fornyelse etterlater ingenting, og tillatelsen lekker ikke videre", async () => {
    const { cast, org } = await postureLimited();
    const outcome = await inRolledBackTenantTx(app, org.tenant, async (client) => {
      const out = await trust.transitionOn(client, { tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) });
      const guc = (await client.query("SELECT current_setting('jarvis.device_trust_change', true) AS change")).rows[0] as { change: string | null };
      return { out, change: guc.change ?? "" };
    });
    expect(outcome.out).toMatchObject({ ok: true, restated: true });
    expect(outcome.change).toBe("");
    expect(await h.row(org.device)).toMatchObject({ trust_state_source: "posture_policy", trust_reason_code: "app_version_below_minimum" });
    expect(await h.events(org.device)).toHaveLength(1);
  });
});

describe("B: posture kan kun gjenopprette en begrensning som selv skyldes posture (tjenesten og databasen)", () => {
  it("tjenesten: posture_policy -> trusted mot en eier-/signalbegrenset enhet gir `posture_cannot_restore` (selv med ikke-klient-evidens); mot en posture-begrenset gir den ok", async () => {
    const cast = await fx.newCast();
    const owner = await fx.addOrg(cast);
    await trust.transition({ tenant_id: owner.tenant, device_id: owner.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) });
    const sig = await fx.addOrg(cast);
    await trust.handle({ kind: "org_tamper_suspected", tenant_id: sig.tenant, scope: { kind: "device", device_id: sig.device } });
    for (const device of [owner, sig]) {
      expect(await trust.transition({ tenant_id: device.tenant, device_id: device.device, to: "trusted", actor: "posture_policy", reason: "posture_restored", non_client_evidence: true })).toEqual({ ok: false, code: "posture_cannot_restore" });
      expect((await h.row(device.device)).trust_state).toBe("limited");
    }
    for (const reason of ["app_version_below_minimum", "os_version_below_minimum"] as const) {
      const p = await fx.addOrg(cast);
      await trust.transition({ tenant_id: p.tenant, device_id: p.device, to: "limited", actor: "posture_policy", reason });
      expect(await trust.transition({ tenant_id: p.tenant, device_id: p.device, to: "trusted", actor: "posture_policy", reason: "posture_restored", non_client_evidence: true })).toEqual({ ok: true, changed: true, from: "limited", to: "trusted" });
    }
  });

  it("databasevakten gjør det samme selv for en rå UPDATE med tillatelse (en bug i tjenesten kan ikke løfte en eier-/signalbegrensning via posture)", async () => {
    const cast = await fx.newCast();
    for (const start of [["owner", "owner_downgraded", ownerRef(cast)], ["signal", "recovery_started", null]] as const) {
      const org = await fx.addOrg(cast);
      await h.forceState(org.device, "limited", start[0], start[1], start[2]);
      await expect(h.forceState(org.device, "trusted", "posture_policy", "posture_restored", null)).rejects.toThrow(/device_trust_posture_cannot_restore/);
      expect((await h.row(org.device)).trust_state).toBe("limited");
    }
    const ok = await fx.addOrg(cast);
    await h.forceState(ok.device, "limited", "posture_policy", "os_version_below_minimum", null);
    await h.forceState(ok.device, "trusted", "posture_policy", "posture_restored", null);
    expect((await h.row(ok.device)).trust_state).toBe("trusted");
  });

  it("databasevakten: en fornyet begrensning (limited -> limited) kun fra eier/signal og kun med tillatelse; posture kan aldri, og uten tillatelse avvises alt", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await h.forceState(org.device, "limited", "posture_policy", "app_version_below_minimum", null);
    await expect(h.forceState(org.device, "limited", "posture_policy", "os_version_below_minimum", null)).rejects.toThrow(/device_trust_meta_only_change/);
    await expect(withTenantTransaction(app, org.tenant, (c) => c.query("UPDATE devices SET trust_state_source = 'signal', trust_reason_code = 'login_anomaly', trust_changed_at = clock_timestamp() WHERE device_id = $1", [org.device]))).rejects.toThrow(/device_trust_change_not_authorized/);
    await h.forceState(org.device, "limited", "signal", "login_anomaly", null);
    await h.forceState(org.device, "limited", "owner", "owner_downgraded", ownerRef(cast));
    expect(await chainOf(org.device)).toEqual(["trusted>limited posture_policy/app_version_below_minimum", "limited>limited signal/login_anomaly", "limited>limited owner/owner_downgraded"]);
    // en eier-fornyelse uten hvem avvises (som for enhver eier-endring)
    await expect(h.forceState(org.device, "limited", "owner", "owner_downgraded", null)).rejects.toThrow(/device_trust_owner_requires_actor/);
  });
});
