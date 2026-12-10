import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DEVICE_TRUST_SIGNAL_KINDS, SIGNAL_REASON, type DeviceTrustSignal } from "@jarvis/contracts";
import { DeviceService, DeviceTrustService, DeviceTrustSignalInvalid, withTenantTransaction } from "@jarvis/core";
import { RecordingDeviceTrustSignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { inRolledBackTenantTx, mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a (K4): `DeviceTrustService` mot EKTE Postgres som runtime-rolle (RLS, databasevakt).
 *  A. den vaktede tilstandsstien: kilde/årsak/hvem/tidspunkt, historikk og revisjon, idempotens, avvisninger som verdier, `revoked` terminal, tenant-isolasjon, tillatelsen lekker aldri, samtidighet.
 *  B. signaler (K4c): omfang enhet/person/tenant med FLERE personer i samme tenant og samme person i flere tenants; kun nedgradering; ugyldige signaler endrer ingenting; låsrekkefølge uten vranglås; testsinken.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let svc: DeviceTrustService;

beforeAll(async () => {
  db = await startMc3Db("wpmc4ats");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4ats");
  h = mc4aHelpers(db, "mc4ats");
  svc = new DeviceTrustService(app, { mode: "enforce" });
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const ownerRef = (cast: Cast): string => `person:${cast.person}`;
async function joinTenant(cast: Cast, org: Org): Promise<void> {
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [cast.person, org.tenant]);
}

describe("A: den vaktede tilstandsstien", () => {
  it("eier nedgraderer og gjenoppretter: kilde, årsak, hvem, tidspunkt, historikk og revisjon (kun faste koder)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    expect(await h.row(org.device)).toMatchObject({ trust_state: "trusted", trust_state_source: "default", trust_reason_code: "initial_enrollment", trust_changed_by: null });

    const down = await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast), correlation: "corr-a1" });
    expect(down).toEqual({ ok: true, changed: true, from: "trusted", to: "limited" });
    const limited = await h.row(org.device);
    expect(limited).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded", trust_changed_by: ownerRef(cast) });
    expect(limited.trust_changed_at).toBeInstanceOf(Date);
    expect(limited.revoked_at).toBeNull();

    const up = await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: ownerRef(cast) });
    expect(up).toEqual({ ok: true, changed: true, from: "limited", to: "trusted" });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "trusted", trust_state_source: "owner", trust_reason_code: "owner_restored" });

    const chain = await h.expectConsistentChain(org.device);
    expect(chain).toHaveLength(2);
    expect(chain[0]).toMatchObject({ from_state: "trusted", to_state: "limited", source: "owner", reason_code: "owner_downgraded", actor_ref: ownerRef(cast), correlation: "corr-a1" });
    expect(chain[1]).toMatchObject({ from_state: "limited", to_state: "trusted", source: "owner", reason_code: "owner_restored", correlation: null });

    const audits = await h.audits(org.tenant, "device.trust_changed", org.device);
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ decision: "ALLOW", reason: "owner_downgraded", person_id: cast.person });
    expect(audits[0]?.payload).toEqual({ from: "trusted", to: "limited", source: "owner", reason_code: "owner_downgraded", correlation: "corr-a1" });
    expect(audits[1]?.payload).toEqual({ from: "limited", to: "trusted", source: "owner", reason_code: "owner_restored" });
    // Revisjonen bærer aldri hvem som gjorde endringen (kun historikken har aktør-referansen), og aldri fritekst.
    expect(JSON.stringify(audits)).not.toContain("person:");
  });

  it("modusen er fail closed: kun eksakt `observe` gir observe; en ukjent verdi (kun mulig ved en feil i kallerens kode) er `enforce`, aldri en stille svakere modus (mutant S09)", () => {
    for (const bad of ["bogus", "", "OBSERVE", " observe", "off", undefined, null, 1, {}]) expect(new DeviceTrustService(app, { mode: bad as never }).mode, String(bad)).toBe("enforce");
    expect(new DeviceTrustService(app, { mode: "observe" }).mode).toBe("observe");
    expect(new DeviceTrustService(app, { mode: "enforce" }).mode).toBe("enforce");
  });

  it("samme tilstand er idempotent uten spor, UNNTATT en ny begrensende hendelse (fiks-runde 1, A-M1): en gjentatt posture-/gjenopprettingsforespørsel endrer ingenting, mens en eier-/signalbegrensning på en allerede begrenset enhet REGISTRERES (changed=false, restated=true, historikk + revisjon)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const input = { tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "signal", reason: "login_anomaly" } as const;
    expect(await svc.transition(input)).toEqual({ ok: true, changed: true, from: "trusted", to: "limited" });
    // posture kan aldri fornye en begrensning: ingen endring, ingen spor (kilden til den første endringen består)
    expect(await svc.transition({ ...input, actor: "posture_policy", reason: "os_version_below_minimum" })).toEqual({ ok: true, changed: false, from: "limited", to: "limited" });
    expect(await h.events(org.device)).toHaveLength(1);
    expect(await h.audits(org.tenant, "device.trust_changed", org.device)).toHaveLength(1);
    // et nytt signal og en eier-nedgradering registreres: tilstanden er den samme, men årsaken er ny
    expect(await svc.transition(input)).toEqual({ ok: true, changed: false, from: "limited", to: "limited", restated: true });
    expect(await svc.transition({ ...input, actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) })).toEqual({ ok: true, changed: false, from: "limited", to: "limited", restated: true });
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded", trust_changed_by: ownerRef(cast) });
    const chain = await h.expectConsistentChain(org.device);
    expect(chain.map((e) => `${e.from_state}>${e.to_state} ${e.source}/${e.reason_code}`)).toEqual(["trusted>limited signal/login_anomaly", "limited>limited signal/login_anomaly", "limited>limited owner/owner_downgraded"]);
    expect(await h.audits(org.tenant, "device.trust_changed", org.device)).toHaveLength(3);
    // en gjenoppretting av en enhet som allerede er trusted er fortsatt idempotent uten spor
    const other = await h.addDevice(cast, org);
    expect(await svc.transition({ tenant_id: org.tenant, device_id: other, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: ownerRef(cast) })).toEqual({ ok: true, changed: false, from: "trusted", to: "trusted" });
    expect(await h.events(other)).toHaveLength(0);
  });

  it("posture-policy kan nedgradere, men en gjenoppretting krever evidens som IKKE er klient-oppgitt", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    expect((await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "posture_policy", reason: "app_version_below_minimum" })).ok).toBe(true);
    expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "posture_policy", trust_reason_code: "app_version_below_minimum", trust_changed_by: null });
    const refused = await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "trusted", actor: "posture_policy", reason: "posture_restored" });
    expect(refused).toEqual({ ok: false, code: "client_evidence_cannot_restore" });
    expect(await h.state(org.device)).toBe("limited");
    const restored = await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "trusted", actor: "posture_policy", reason: "posture_restored", non_client_evidence: true });
    expect(restored).toEqual({ ok: true, changed: true, from: "limited", to: "trusted" });
    const chain = await h.expectConsistentChain(org.device);
    expect(chain.map((e) => e.actor_ref)).toEqual(["system:posture_policy", "system:posture_policy"]);
  });

  it("et signal kan aldri gjenopprette: ingen gyldig årsak finnes for en gjenoppretting med kilden signal", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "signal", reason: "recovery_started" });
    for (const reason of ["owner_restored", "posture_restored", "recovery_started"] as const) {
      expect(await svc.transition({ tenant_id: org.tenant, device_id: org.device, to: "trusted", actor: "signal", reason })).toEqual({ ok: false, code: "input_invalid" });
    }
    expect(await h.state(org.device)).toBe("limited");
  });

  it("ugyldig input avvises som verdi (input_invalid) og endrer ingenting: id-er, mål, aktør, årsak, kilde/årsak-par, hvem og korrelasjon", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const base = { tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) } as const;
    // Fiks-runde 1 (A-M2): tenant og enhet SLÅS OPP og valideres som innrullingen (ikke-tom, uten NUL); mellomrom, lange og ikke-ASCII-id-er er gyldige oppslag (de gir `device_not_found` hvis de ikke finnes, se under).
    const bad: Array<Record<string, unknown>> = [
      { tenant_id: "" }, { tenant_id: 123 }, { tenant_id: undefined }, { tenant_id: `x${String.fromCharCode(0)}` },
      { device_id: "" }, { device_id: null }, { device_id: `a${String.fromCharCode(0)}b` },
      { to: "revoked" }, { to: "other" }, { to: undefined }, { to: "TRUSTED" },
      { actor: "device" }, { actor: "revocation" }, { actor: "root" }, { actor: undefined },
      { reason: "revoke_all" }, { reason: "owner_restored" }, { reason: "login_anomaly" }, { reason: "x" }, { reason: undefined },
      { actor_ref: undefined }, { actor_ref: "person:" }, { actor_ref: "somebody" }, { actor_ref: "person:a b" }, { actor_ref: "system:migration" }, { actor_ref: `person:${"x".repeat(129)}` },
      { correlation: "bad corr!" }, { correlation: "x".repeat(65) }, { correlation: "" }, { correlation: 5 }
    ];
    for (const patch of bad) {
      const result = await svc.transition({ ...base, ...patch } as never);
      expect(result, JSON.stringify(patch)).toEqual({ ok: false, code: "input_invalid" });
    }
    expect(await h.state(org.device)).toBe("trusted");
    expect(await h.events(org.device)).toHaveLength(0);
    for (const patch of [{ tenant_id: "har mellomrom" }, { tenant_id: "x".repeat(129) }, { device_id: "a;b" }, { device_id: "../x" }, { device_id: "x".repeat(5000) }]) {
      expect(await svc.transition({ ...base, ...patch }), JSON.stringify(patch).slice(0, 60)).toEqual({ ok: false, code: "device_not_found" });
    }
  });

  it("en tilbakekalt enhet er terminal for ALLE aktører: ingen endring, ingen ny historikk", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const revoked = await h.addDevice(cast, org);
    await h.revokeLegacy(revoked);
    expect(await h.state(revoked)).toBe("revoked");
    const before = await h.events(revoked);
    const attempts = [
      { to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) },
      { to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: ownerRef(cast) },
      { to: "limited", actor: "posture_policy", reason: "os_version_below_minimum" },
      { to: "trusted", actor: "posture_policy", reason: "posture_restored", non_client_evidence: true },
      { to: "limited", actor: "signal", reason: "org_tamper_suspected" }
    ] as const;
    for (const attempt of attempts) {
      expect(await svc.transition({ tenant_id: org.tenant, device_id: revoked, ...attempt }), JSON.stringify(attempt)).toEqual({ ok: false, code: "revoked_is_terminal" });
    }
    expect(await h.state(revoked)).toBe("revoked");
    expect(await h.events(revoked)).toEqual(before);
    // Også databasen selv nekter en endring på en tilbakekalt enhet, med full tillatelse.
    await expect(h.forceState(revoked, "trusted", "owner", "owner_restored")).rejects.toThrow(/device_trust_revoked_is_terminal/);
  });

  it("ukjent enhet og en enhet i en ANNEN tenant gir device_not_found (ingen orakel); den andre tenantens enhet er urørt", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    expect(await svc.transition({ tenant_id: a.tenant, device_id: "d-finnes-ikke", to: "limited", actor: "signal", reason: "login_anomaly" })).toEqual({ ok: false, code: "device_not_found" });
    expect(await svc.transition({ tenant_id: b.tenant, device_id: a.device, to: "limited", actor: "signal", reason: "login_anomaly" })).toEqual({ ok: false, code: "device_not_found" });
    expect(await svc.transition({ tenant_id: "t-finnes-ikke", device_id: a.device, to: "limited", actor: "signal", reason: "login_anomaly" })).toEqual({ ok: false, code: "device_not_found" });
    expect(await h.state(a.device)).toBe("trusted");
    expect(await h.state(b.device)).toBe("trusted");
  });

  it("tillatelsen og korrelasjonen lekker ikke ut av tjenestestien: neste setning i samme transaksjon kan ikke endre tilstand", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const second = await h.addDevice(cast, org);
    const outcome = await inRolledBackTenantTx(app, org.tenant, async (client) => {
      const first = await svc.transitionOn(client, { tenant_id: org.tenant, device_id: org.device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast), correlation: "corr-guc" });
      const guc = (await client.query("SELECT current_setting('jarvis.device_trust_change', true) AS change, current_setting('jarvis.device_trust_correlation', true) AS corr")).rows[0] as { change: string | null; corr: string | null };
      let rawError = "";
      try {
        await client.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:x' WHERE device_id = $1", [second]);
      } catch (err) {
        rawError = String((err as Error).message);
      }
      return { first, guc, rawError };
    });
    expect(outcome.first.ok).toBe(true);
    expect(outcome.guc.change ?? "").toBe("");
    expect(outcome.guc.corr ?? "").toBe("");
    expect(outcome.rawError).toMatch(/device_trust_change_not_authorized/);
    // Rullet tilbake: ingenting ble igjen.
    expect(await h.state(org.device)).toBe("trusted");
  });

  it("en rå UPDATE som runtime-rollen uten tjenestestien nektes av databasevakten (alle kolonnene, også `trusted -> limited` med gyldig triple)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    await expect(withTenantTransaction(app, org.tenant, (client) => client.query(
      "UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:x' WHERE device_id = $1", [org.device]
    ))).rejects.toThrow(/device_trust_change_not_authorized/);
    await expect(withTenantTransaction(app, org.tenant, (client) => client.query("UPDATE devices SET trust_reason_code = 'login_anomaly' WHERE device_id = $1", [org.device]))).rejects.toThrow();
    expect(await h.state(org.device)).toBe("trusted");
  });

  it("samtidige endringer: åtte parallelle nedgraderinger gir nøyaktig ÉN tilstandsendring og en ubrutt historikk (fiks-runde 1: hver signalhendelse som kommer ETTER den første er registrert som fornyet begrensning; posture-forespørslene er idempotente uten spor)", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const results = await Promise.all(Array.from({ length: 8 }, (_unused, i) => svc.transition({
      tenant_id: org.tenant, device_id: org.device, to: "limited", actor: i % 2 === 0 ? "signal" : "posture_policy", reason: i % 2 === 0 ? "login_anomaly" : "os_version_below_minimum"
    })));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && r.changed)).toHaveLength(1);
    const restated = results.filter((r) => r.ok && r.restated === true).length;
    // historikk = ÉN tilstandsendring + én rad pr registrert fornyelse; revisjon = historikk (en rad pr hendelse, aldri flere eller færre)
    expect(await h.expectConsistentChain(org.device)).toHaveLength(1 + restated);
    expect(await h.audits(org.tenant, "device.trust_changed", org.device)).toHaveLength(1 + restated);
    expect(restated).toBeGreaterThanOrEqual(3);
    expect(restated).toBeLessThanOrEqual(4);
  });

  it("samtidig tilbakekalling og endring: utfallet er alltid enten (nedgradert, så tilbakekalt) eller (terminal), og historikken er ubrutt", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const outcomes = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const device = await h.addDevice(cast, org);
      const [transition] = await Promise.all([
        svc.transition({ tenant_id: org.tenant, device_id: device, to: "limited", actor: "owner", reason: "owner_downgraded", actor_ref: ownerRef(cast) }),
        h.revokeLegacy(device)
      ]);
      expect(await h.state(device)).toBe("revoked");
      const chain = await h.expectConsistentChain(device);
      if (transition.ok) {
        expect(chain.map((e) => e.to_state)).toEqual(["limited", "revoked"]);
        outcomes.add("downgraded_then_revoked");
      } else {
        expect(transition.code).toBe("revoked_is_terminal");
        expect(chain.map((e) => e.to_state)).toEqual(["revoked"]);
        outcomes.add("terminal");
      }
    }
    expect(outcomes.size).toBeGreaterThanOrEqual(1);
  });

  it("revoke via DeviceService.revokeDeviceKeyOn synkroniserer tilstanden (kilde revocation, årsak key_revoked) også når tjenesten ikke er involvert", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const devices = new DeviceService(app);
    await withTenantTransaction(app, org.tenant, (client) => devices.revokeDeviceKeyOn(client, { tenant_id: org.tenant, device_id: org.device }, "test"));
    expect(await h.row(org.device)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
    expect((await h.row(org.device)).revoked_at).toBeInstanceOf(Date);
    await h.expectConsistentChain(org.device);
  });
});

describe("B: signaler (K4c)", () => {
  /** Tenant med to personer (P: fire enheter i fire tilstander; Q: to enheter) og P i en ANNEN tenant (U) med en enhet. */
  async function scene(): Promise<{ p: Cast; q: Cast; a: Org; u: Org; pTrusted1: string; pTrusted2: string; pLimited: string; pRevoked: string; qDevice1: string; qDevice2: string; uDevice: string }> {
    const p = await fx.newCast();
    const q = await fx.newCast();
    const a = await fx.addOrg(p);
    const u = await fx.addOrg(p);
    await joinTenant(q, a);
    const pTrusted2 = await h.addDevice(p, a);
    const pLimited = await h.addDevice(p, a);
    await h.forceState(pLimited, "limited", "owner", "owner_downgraded", ownerRef(p));
    const pRevoked = await h.addDevice(p, a);
    await h.revokeLegacy(pRevoked);
    const qDevice1 = await h.addDevice(q, a);
    const qDevice2 = await h.addDevice(q, a);
    return { p, q, a, u, pTrusted1: a.device, pTrusted2, pLimited, pRevoked, qDevice1, qDevice2, uDevice: u.device };
  }
  const signal = (tenant: string, scope: DeviceTrustSignal["scope"], kind: DeviceTrustSignal["kind"] = "login_anomaly", correlation?: string): DeviceTrustSignal =>
    ({ kind, tenant_id: tenant, scope, ...(correlation !== undefined ? { correlation } : {}) });

  it("omfang `device`: kun den ene enheten nedgraderes; personens andre enheter, en annen persons enheter og samme person i en annen tenant er urørt", async () => {
    const s = await scene();
    const result = await svc.handle(signal(s.a.tenant, { kind: "device", device_id: s.pTrusted1 }));
    expect(result).toEqual({ downgraded: 1, unchanged: 0, skipped_revoked: 0 });
    expect(await h.state(s.pTrusted1)).toBe("limited");
    for (const untouched of [s.pTrusted2, s.qDevice1, s.qDevice2, s.uDevice]) expect(await h.state(untouched)).toBe("trusted");
    expect(await h.state(s.pLimited)).toBe("limited");
    expect(await h.state(s.pRevoked)).toBe("revoked");
  });

  it("omfang `person`: alle personens enheter i tenanten (trusted nedgraderes, limited uendret, revoked hoppes over); en annen person i samme tenant og samme person i en annen tenant er urørt", async () => {
    const s = await scene();
    const result = await svc.handle(signal(s.a.tenant, { kind: "person", person_id: s.p.person }, "stepup_anomaly", "corr-b2"));
    // `restated`: den allerede begrensede enheten (eier) fikk signalet registrert som en ny begrensende årsak (fiks-runde 1, A-M1)
    expect(result).toEqual({ downgraded: 2, unchanged: 1, skipped_revoked: 1, restated: 1 });
    expect(await h.state(s.pTrusted1)).toBe("limited");
    expect(await h.state(s.pTrusted2)).toBe("limited");
    expect(await h.state(s.pRevoked)).toBe("revoked");
    // Annen person i SAMME tenant: urørt (kjernen av MC-3-leksjonen om flere personer).
    expect(await h.state(s.qDevice1)).toBe("trusted");
    expect(await h.state(s.qDevice2)).toBe("trusted");
    // Samme person i en ANNEN tenant: urørt (signalet er avgrenset til tenanten det gjelder).
    expect(await h.state(s.uDevice)).toBe("trusted");
    expect(await h.expectConsistentChain(s.pTrusted1)).toHaveLength(1);
    expect((await h.events(s.pTrusted1))[0]).toMatchObject({ source: "signal", reason_code: "stepup_anomaly", actor_ref: "system:signal", correlation: "corr-b2" });
    // Den som allerede var `limited` (eier) er fortsatt limited; signalet er registrert som SISTE begrensende årsak (aldri tapt, så posture kan aldri løfte den), og historikken har både eierens og signalets hendelse.
    expect(await h.row(s.pLimited)).toMatchObject({ trust_state: "limited", trust_state_source: "signal", trust_reason_code: "stepup_anomaly", trust_changed_by: null });
    expect((await h.expectConsistentChain(s.pLimited)).map((e) => `${e.from_state}>${e.to_state} ${e.source}/${e.reason_code}`)).toEqual(["trusted>limited owner/owner_downgraded", "limited>limited signal/stepup_anomaly"]);
  });

  it("omfang `tenant`: alle enheter i tenanten (alle personer), men ingen i en annen tenant", async () => {
    const s = await scene();
    const result = await svc.handle(signal(s.a.tenant, { kind: "tenant" }, "org_tamper_suspected"));
    expect(result).toEqual({ downgraded: 4, unchanged: 1, skipped_revoked: 1, restated: 1 });
    for (const device of [s.pTrusted1, s.pTrusted2, s.qDevice1, s.qDevice2]) expect(await h.state(device)).toBe("limited");
    expect(await h.state(s.uDevice)).toBe("trusted");
    // En tenant uten enheter gir null overalt.
    const empty = await fx.addOrg(await fx.newCast(), { device: "none" });
    expect(await svc.handle(signal(empty.tenant, { kind: "tenant" }))).toEqual({ downgraded: 0, unchanged: 0, skipped_revoked: 0 });
  });

  it("hvert signal gir sin egen årsakskode (1:1), kilden `signal` og revisjonsraden device.trust_changed", async () => {
    for (const kind of DEVICE_TRUST_SIGNAL_KINDS) {
      const cast = await fx.newCast();
      const org = await fx.addOrg(cast);
      expect(await svc.handle(signal(org.tenant, { kind: "device", device_id: org.device }, kind))).toEqual({ downgraded: 1, unchanged: 0, skipped_revoked: 0 });
      expect(await h.row(org.device)).toMatchObject({ trust_state: "limited", trust_state_source: "signal", trust_reason_code: SIGNAL_REASON[kind], trust_changed_by: null });
      const audits = await h.audits(org.tenant, "device.trust_changed", org.device);
      expect(audits).toHaveLength(1);
      expect(audits[0]?.reason).toBe(SIGNAL_REASON[kind]);
    }
  });

  it("et signal gjenoppretter eller tilbakekaller aldri: en ny runde endrer ingen TILSTAND (hver begrenset enhet får signalet registrert, A-M1), og en `limited` enhet blir aldri `trusted`", async () => {
    const s = await scene();
    await svc.handle(signal(s.a.tenant, { kind: "tenant" }));
    const again = await svc.handle(signal(s.a.tenant, { kind: "tenant" }, "recovery_started"));
    expect(again).toEqual({ downgraded: 0, unchanged: 5, skipped_revoked: 1, restated: 5 });
    for (const device of [s.pTrusted1, s.pTrusted2, s.pLimited, s.qDevice1, s.qDevice2]) {
      expect(await h.state(device)).toBe("limited");
      expect(await h.row(device)).toMatchObject({ trust_state_source: "signal", trust_reason_code: "recovery_started" });
    }
    expect(await h.state(s.pRevoked)).toBe("revoked");
  });

  it("ugyldige signaler kaster DeviceTrustSignalInvalid og endrer ingenting", async () => {
    const s = await scene();
    const good = signal(s.a.tenant, { kind: "tenant" });
    const bad: unknown[] = [
      null, undefined, "tenant", 42, [], {},
      { ...good, kind: "unknown_kind" }, { ...good, extra: 1 }, { ...good, tenant_id: "" }, { ...good, tenant_id: `a${String.fromCharCode(0)}b` }, { ...good, tenant_id: 5 },
      { ...good, scope: undefined }, { ...good, scope: { kind: "everything" } }, { ...good, scope: { kind: "device" } }, { ...good, scope: { kind: "person", person_id: "" } },
      { ...good, scope: { kind: "tenant", extra: true } }, { ...good, scope: { kind: "device", device_id: "" } }, { ...good, correlation: "bad corr" }, { ...good, correlation: "x".repeat(65) }
    ];
    for (const raw of bad) {
      await expect(svc.handle(raw), JSON.stringify(raw)).rejects.toBeInstanceOf(DeviceTrustSignalInvalid);
    }
    for (const device of [s.pTrusted1, s.pTrusted2, s.qDevice1, s.qDevice2, s.uDevice]) expect(await h.state(device)).toBe("trusted");
  });

  it("låsrekkefølge: overlappende person- og tenant-signaler parallelt gir ingen vranglås og en ubrutt historikk", async () => {
    const s = await scene();
    const runs = await Promise.all(Array.from({ length: 10 }, (_unused, i) => svc.handle(
      i % 2 === 0 ? signal(s.a.tenant, { kind: "tenant" }) : signal(s.a.tenant, { kind: "person", person_id: i % 4 === 1 ? s.p.person : s.q.person })
    )));
    expect(runs).toHaveLength(10);
    // Fiks-runde 1 (A-M1): hvert signal som treffer en enhet registreres (en tilstandsendring, så fornyet begrensning): P sine enheter treffes av 5 tenant-signaler + 3 person-signaler (8 hendelser), Q sine av 5 + 2 (7). Historikken er ubrutt.
    for (const device of [s.pTrusted1, s.pTrusted2]) {
      expect(await h.state(device)).toBe("limited");
      expect(await h.expectConsistentChain(device)).toHaveLength(8);
    }
    for (const device of [s.qDevice1, s.qDevice2]) {
      expect(await h.state(device)).toBe("limited");
      expect(await h.expectConsistentChain(device)).toHaveLength(7);
    }
    expect(runs.reduce((sum, r) => sum + r.downgraded, 0)).toBe(4);
    // 2 x 7 (P) + 2 x 6 (Q) fornyelser etter første endring, pluss de 8 treffene på P sin allerede eier-begrensede enhet (`pLimited`: alle registrert)
    expect(runs.reduce((sum, r) => sum + (r.restated ?? 0), 0)).toBe(2 * 7 + 2 * 6 + 8);
  });

  it("signal mot en enhet som tilbakekalles samtidig: aldri en feil, og den tilbakekalte røres ikke", async () => {
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    for (let i = 0; i < 8; i += 1) {
      const device = await h.addDevice(cast, org);
      const [result] = await Promise.all([svc.handle(signal(org.tenant, { kind: "device", device_id: device })), h.revokeLegacy(device)]);
      expect(result.downgraded + result.skipped_revoked).toBe(1);
      expect(await h.state(device)).toBe("revoked");
      await h.expectConsistentChain(device);
    }
  });

  it("testsinken husker gyldige signaler i rekkefølge, avviser ugyldige og endrer ingen enhet", async () => {
    const sink = new RecordingDeviceTrustSignalSink({ downgraded: 2, unchanged: 0, skipped_revoked: 1 });
    const cast = await fx.newCast();
    const org = await fx.addOrg(cast);
    const first = signal(org.tenant, { kind: "person", person_id: cast.person }, "recovery_started", "corr-sink");
    expect(await sink.handle(first)).toEqual({ downgraded: 2, unchanged: 0, skipped_revoked: 1 });
    await expect(sink.handle({ ...first, kind: "nope" } as never)).rejects.toThrow("device_trust_signal_invalid");
    await sink.handle(signal(org.tenant, { kind: "tenant" }, "org_tamper_suspected"));
    expect(sink.count).toBe(2);
    expect(sink.signals.map((s) => s.kind)).toEqual(["recovery_started", "org_tamper_suspected"]);
    expect(await h.state(org.device)).toBe("trusted");
  });
});
