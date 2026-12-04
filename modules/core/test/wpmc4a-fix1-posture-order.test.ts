import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEFAULT_DEVICE_TRUST_POLICY, parseDeviceTrustPolicy, type DevicePostureSource, type PostureObservation } from "@jarvis/contracts";
import { DevicePostureService, DeviceTrustService } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 1 (A-L1): beviset er MONOTONT på observasjonstid. Før kunne en ELDRE observasjon (levert senere, f.eks. en kilde som svarer i feil rekkefølge) overskrive en nyere (`ON CONFLICT ... DO UPDATE` uten vilkår) og gjenopprette
 * en enhet på eldre bevis. Nå erstatter en ny rad den lagrede kun når `observed_at` ikke er eldre; en eldre observasjon telles som avvist og endrer verken raden eller enhetens tilstand. Dette er den inverterte reviewer-proben F3.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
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
  db = await startMc3Db("wpmc4afix1po");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix1po");
  h = mc4aHelpers(db, "mc4afix1po");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

const src = (obs: PostureObservation[]): DevicePostureSource => ({ name: "mdm_fake", source: "server_observed", collect: async () => obs });

async function scene() {
  const trust = new DeviceTrustService(app, { mode: "enforce", policy: POLICY });
  const posture = new DevicePostureService({ pool: app, trust, now: () => clock, rate: { max: 100_000, windowMs: 60_000 } });
  const cast = await fx.newCast();
  const org = await fx.addOrg(cast);
  const ref = { tenant_id: org.tenant, device_id: org.device, device_kind: "web", person_id: cast.person };
  return { posture, cast, org, ref };
}

describe("A-L1: monotont bevis på observasjonstid", () => {
  it("en ELDRE observasjon (3.0 @T-1t) levert etter en nyere (1.0 @T) erstatter ikke raden og gjenoppretter ikke enheten; den telles som avvist", async () => {
    const { posture, org, ref } = await scene();
    const T = Date.now();
    clock = T;
    expect(await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "1.0", observed_at_ms: T }]), ref)).toMatchObject({ ok: true, trust_state: "limited", trust_changed: "limited", rejected: 0 });
    clock = T + 1000;
    const late = await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "3.0", observed_at_ms: T - 3_600_000 }]), ref);
    expect(late).toEqual({ ok: true, recorded: [], rejected: 1, trust_state: "limited", trust_changed: null, below_minimum: true });
    const rows = await h.posture(org.tenant, org.device);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ value: "1.0", observed_ms: T, source: "server_observed" });
    expect(await h.state(org.device)).toBe("limited");
    // revisjonen sier det samme: ingen versjon, ingen innspilt type, ett avvist
    const audit = (await h.audits(org.tenant, "device.posture_recorded", org.device)).at(-1);
    expect(audit?.payload).toMatchObject({ source: "server_observed", kinds: [], rejected: 1, below_minimum: true, trust_changed: null });
    expect(JSON.stringify(audit?.payload)).not.toContain("3.0");
  });

  it("en NYERE observasjon erstatter raden; en LIKE gammel (samme observed_at) erstatter også (>=, ikke >), og enheten gjenopprettes kun av den nyere/like", async () => {
    const { posture, org, ref } = await scene();
    const T = Date.now();
    clock = T;
    await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "1.0", observed_at_ms: T - 10_000 }]), ref);
    expect(await h.state(org.device)).toBe("limited");
    // samme observed_at: erstatter (verdien endres), men fortsatt under minimum
    expect(await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "1.5", observed_at_ms: T - 10_000 }]), ref)).toMatchObject({ ok: true, recorded: ["app_version"], rejected: 0, trust_state: "limited" });
    expect((await h.posture(org.tenant, org.device))[0]).toMatchObject({ value: "1.5", observed_ms: T - 10_000 });
    // 1 ms eldre: avvist (grensen er eksakt)
    expect(await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "9.9", observed_at_ms: T - 10_001 }]), ref)).toMatchObject({ ok: true, recorded: [], rejected: 1 });
    expect((await h.posture(org.tenant, org.device))[0]).toMatchObject({ value: "1.5", observed_ms: T - 10_000 });
    // nyere: erstatter og gjenoppretter (ikke-klient-evidens for typen som utløste nedgraderingen)
    expect(await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "3.0", observed_at_ms: T - 5_000 }]), ref)).toMatchObject({ ok: true, recorded: ["app_version"], trust_state: "trusted", trust_changed: "trusted" });
    expect((await h.posture(org.tenant, org.device))[0]).toMatchObject({ value: "3.0", observed_ms: T - 5_000 });
  });

  it("uavhengige rader påvirkes ikke: en eldre observasjon av EN type avvises, mens en nyere av en ANNEN type fra samme kall lagres; to kilder for samme type har hver sin rad", async () => {
    const { posture, org, ref } = await scene();
    const T = Date.now();
    clock = T;
    await posture.refreshFromSource(src([{ evidence_kind: "app_version", value: "3.0", observed_at_ms: T }]), ref);
    const mixed = await posture.refreshFromSource(src([
      { evidence_kind: "app_version", value: "1.0", observed_at_ms: T - 60_000 },
      { evidence_kind: "os_version", value: "ios:16.0", observed_at_ms: T - 60_000 }
    ]), ref);
    expect(mixed).toMatchObject({ ok: true, recorded: ["os_version"], rejected: 1, trust_state: "limited" });
    const rows = await h.posture(org.tenant, org.device);
    expect(rows.map((r) => `${r.evidence_kind}=${r.value}`)).toEqual(["app_version=3.0", "os_version=ios:16.0"]);
    // en klient-rapport (egen kilde) er en egen rad og påvirkes ikke av server-radens tid
    const report = await posture.recordClientReport({ tenant_id: org.tenant, person_id: ref.person_id, device_id: org.device }, { app_version: "3.5" });
    expect(report).toMatchObject({ ok: true, recorded: ["app_version"], rejected: 0 });
    expect((await h.posture(org.tenant, org.device)).map((r) => `${r.evidence_kind}/${r.source}=${r.value}`)).toEqual(["app_version/client_reported=3.5", "app_version/server_observed=3.0", "os_version/server_observed=ios:16.0"]);
  });

  it("klient-rapporter bruker serverens klokke: en rapport lagret med en senere klokke blir stående når klokken så går bakover (aldri en eldre rapport over en nyere)", async () => {
    const { posture, cast, org } = await scene();
    const s = { tenant_id: org.tenant, person_id: cast.person, device_id: org.device };
    clock = Date.now();
    await posture.recordClientReport(s, { app_version: "1.0" });
    expect(await h.state(org.device)).toBe("limited");
    clock -= 60_000;
    expect(await posture.recordClientReport(s, { app_version: "9.0" })).toMatchObject({ ok: true, recorded: [], rejected: 1, trust_state: "limited" });
    expect((await h.posture(org.tenant, org.device))[0]).toMatchObject({ value: "1.0", source: "client_reported" });
    clock = Date.now();
  });
});
