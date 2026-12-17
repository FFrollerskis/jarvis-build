import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deviceKeyDigestFromPem, signDeviceProof } from "@jarvis/contracts";
import { DeviceEnrollmentService, DeviceService, SessionGrantService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { OwnerControlsService } from "../src/service.ts";
import { PersonNotFoundError, TenantNotFoundError, revokeAllDevices } from "../src/revoke-all.ts";

/**
 * WP-MC4a fiks-runde 1 (B-M1, testhull B: R04/R05/R07/R15/R23, B-L3). «Logg ut alle enheter» mot EKTE Postgres som runtime-rolle:
 *  A. samtidighet: en `device_proof`-innrulling som committer mens nødknappen VENTER på radlåsen tas med (to låseomganger + union; reviewer B sin RA-1 invertert), og en ekte innrulling mot nødknappen etterlater aldri en levende nøkkel.
 *  B. låsrekkefølgen er stigende `device_id` (ingen vranglås mot en stigende lås som holder den minste raden først): dreper «FOR UPDATE fjernet» (R04) og «DESC» (R05).
 *  C. tenant-omfanget sveiper ALLE grants i tenanten (R07), personen kan være kjent kun via en enhet (R23), feilede tenants meldes (R15), og en ukjent tenant er en feil (B-L3).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: OwnerControlsService;
let devices: DeviceService;
let grants: SessionGrantService;
const OWNER = "p-fix1ra-owner";
const B = "p-fix1ra-b";
const authority = { owner_person_id: OWNER };
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix1ra-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 10 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_fix1ra_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_fix1ra_rt");
  // sekvensiell skanning for runtime-rollen: ellers kan en indeksskanning tilfeldigvis gi stigende rekkefølge og skjule en feil låsrekkefølge
  for (const setting of ["enable_indexscan", "enable_bitmapscan", "enable_indexonlyscan"]) await admin.query(`ALTER ROLE jarvis_fix1ra_rt SET ${setting} = off`);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix1ra_rt", password: "pw2" });
  app.on("error", () => undefined);
  for (const p of [OWNER, B]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
  const killSwitch = new KillSwitch(app, authority);
  const controls = new OwnerControls(killSwitch, app, authority);
  devices = new DeviceService(app);
  grants = new SessionGrantService(app);
  service = new OwnerControlsService(killSwitch, controls, { pool: app, grants, devices, authority });
}, 300_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

interface Dev { id: string; key: { pem: string; privateKey: KeyObject } }
/** En tenant med de gitte personene (rolle) og EN enhet pr person (verifisert iphone, med et signert grant). */
async function tenantWith(persons: Array<[string, string]>): Promise<{ t: string; devs: Record<string, Dev> }> {
  seq += 1;
  const t = `t-fix1ra-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  const devs: Record<string, Dev> = {};
  for (const [person, role] of persons) {
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [person, t, role]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', 'seed')", [`s-${t}-${person}`, t, person]);
    const k = generateKeyPairSync("ed25519");
    const id = `d-${t}-${person}`;
    devs[person] = { id, key: { pem: pemOf(k), privateKey: k.privateKey } };
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'iphone', 'trusted_provisioning')", [id, t, person, devs[person]?.key.pem]);
    await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'signed', 'fp', now() + interval '1 hour')", [`g-${id}`, t, person, id, `s-${t}-${person}`]);
  }
  return { t, devs };
}

async function waitForBlockedBackend(timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const r = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'jarvis_test' AND wait_event_type = 'Lock'");
    if ((r.rows[0].n as number) > 0) return;
    if (Date.now() - start > timeoutMs) throw new Error("no_blocked_backend");
    await sleep(50);
  }
}
const liveKeyed = async (tenant: string, person?: string): Promise<string[]> => (await admin.query(
  "SELECT device_id FROM devices WHERE tenant_id = $1 AND revoked_at IS NULL AND public_key_pem IS NOT NULL AND ($2::text IS NULL OR person_id = $2) ORDER BY device_id", [tenant, person ?? null]
)).rows.map((r) => r.device_id as string);

describe("A: samtidighet (B-M1): en device_proof-innrulling som committer mens nødknappen venter blir tilbakekalt (RA-1 invertert)", () => {
  it("omfang person: en enhet som committer mens revoke-all venter på radlåsen til den autoriserende enheten er tilbakekalt etterpå (devices_revoked = 2), og ingen levende nøkkel står igjen", async () => {
    const { t, devs } = await tenantWith([[OWNER, "owner"]]);
    const a = devs[OWNER] as Dev;
    const newId = `d-${t}-new`;
    // c1 etterligner DeviceEnrollmentService.enroll (device_proof): låser den autoriserende raden (`lockDeviceRowsOn`: FOR UPDATE), setter inn den nye enheten (`registerDeviceOn`) og committer.
    const c1 = await admin.connect();
    try {
      await c1.query("BEGIN");
      await c1.query("SELECT device_id FROM devices WHERE tenant_id = $1 AND person_id = $2 AND device_id = ANY($3::text[]) ORDER BY device_id FOR UPDATE", [t, OWNER, [a.id, newId]]);
      const revokeAll = service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "race-probe", actor_person_id: OWNER });
      await waitForBlockedBackend();
      await c1.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [newId, t, OWNER, pemOf(generateKeyPairSync("ed25519"))]);
      await c1.query("COMMIT");
      const result = await revokeAll;
      expect(result.totals.devices_revoked).toBe(2);
      expect(await liveKeyed(t, OWNER)).toEqual([]);
      expect((await admin.query("SELECT (revoked_at IS NOT NULL) AS r FROM devices WHERE device_id = $1", [newId])).rows[0]).toEqual({ r: true });
    } finally {
      await c1.query("ROLLBACK").catch(() => undefined);
      c1.release();
    }
  });

  it("omfang tenant: samme for en ny enhet hos en ANNEN person i tenanten", async () => {
    const { t, devs } = await tenantWith([[OWNER, "owner"], [B, "member"]]);
    const a = devs[OWNER] as Dev;
    const newId = `d-${t}-new`;
    const c1 = await admin.connect();
    try {
      await c1.query("BEGIN");
      await c1.query("SELECT device_id FROM devices WHERE tenant_id = $1 AND device_id = $2 FOR UPDATE", [t, a.id]);
      const revokeAll = service.revokeAllDevices({ tenant_id: t, scope: "tenant", reason: "race-probe", actor_person_id: OWNER });
      await waitForBlockedBackend();
      await c1.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [newId, t, B, pemOf(generateKeyPairSync("ed25519"))]);
      await c1.query("COMMIT");
      const result = await revokeAll;
      expect(result.totals.devices_revoked).toBe(3);
      expect(await liveKeyed(t)).toEqual([]);
    } finally {
      await c1.query("ROLLBACK").catch(() => undefined);
      c1.release();
    }
  });

  it("ekte DeviceEnrollmentService (device_proof) mot nødknappen i kappløp, 12 ganger: etterpå står ALDRI en levende nøkkel igjen for personen (enten ble innrullingen tatt med, eller den feilet fordi nøkkelen var borte)", async () => {
    const enrollment = new DeviceEnrollmentService({ pool: app, devices, grants, channelBindingMode: "observe" });
    const outcomes = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const { t, devs } = await tenantWith([[OWNER, "owner"]]);
      const a = devs[OWNER] as Dev;
      // WP-SECFIX2 (F1-5): innrullingsbeviset er bundet til formålet `enroll` og til nøkkelen som innrulleres.
      const newPem = pemOf(generateKeyPairSync("ed25519"));
      const challenge = devices.issueChallenge(a.id, "enroll");
      const signature = signDeviceProof(a.key.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(newPem) });
      const newId = `d-${t}-rt`;
      const [enrolled] = await Promise.all([
        enrollment.enroll({ tenant_id: t, person_id: OWNER, device: { device_id: newId, public_key_pem: newPem }, enrollment: { kind: "device_proof", authorizing_device_id: a.id, challenge, signature } }),
        service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "kappløp", actor_person_id: OWNER })
      ]);
      outcomes.add(enrolled.ok ? "enrolled_then_revoked" : "enrollment_failed");
      expect(await liveKeyed(t, OWNER), `runde ${i} (${enrolled.ok ? "innrullet" : "avvist"})`).toEqual([]);
      if (enrolled.ok) expect((await admin.query("SELECT (revoked_at IS NOT NULL) AS r FROM devices WHERE device_id = $1", [newId])).rows[0]).toEqual({ r: true });
    }
    expect(outcomes.size).toBeGreaterThanOrEqual(1);
  });
});

describe("B: låsrekkefølgen er stigende device_id (dreper R04 «FOR UPDATE fjernet» og R05 «DESC»)", () => {
  for (const scope of ["person", "tenant"] as const) {
    it(`omfang ${scope}: enhetsradene ligger fysisk z, m, a og en stigende lås holder den minste raden først: ingen vranglås, og alle tre tilbakekalles`, async () => {
      seq += 1;
      const t = `t-fix1ra-lo-${scope}-${seq}`;
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, t]);
      const ids = ["z", "m", "a"].map((p) => `d-${t}-${p}`);
      for (const id of ids) await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, t, OWNER, pemOf(generateKeyPairSync("ed25519"))]);
      const c1 = await admin.connect();
      let error = "";
      try {
        await c1.query("BEGIN");
        await c1.query("SELECT device_id FROM devices WHERE tenant_id = $1 AND device_id = $2 FOR UPDATE", [t, `d-${t}-a`]);
        const revokeAll = service.revokeAllDevices({ tenant_id: t, scope, ...(scope === "person" ? { person_id: OWNER } : {}), reason: "lock-order", actor_person_id: OWNER }).then(() => "", (e: Error) => String(e.message));
        await waitForBlockedBackend();
        await sleep(300);
        try {
          await c1.query("SELECT device_id FROM devices WHERE tenant_id = $1 AND device_id = ANY($2::text[]) ORDER BY device_id FOR UPDATE", [t, ids]);
          await c1.query("COMMIT");
        } catch (e) { error = String((e as Error).message); await c1.query("ROLLBACK").catch(() => undefined); }
        const revokeError = await revokeAll;
        if (error === "") error = revokeError;
        else if (revokeError !== "") error += ` | revoke-all: ${revokeError}`;
      } finally { c1.release(); }
      expect(error).toBe("");
      expect(await liveKeyed(t)).toEqual([]);
    }, 60_000);
  }
});

describe("C: tenant-sveipen, person kjent kun via enhet, feilede tenants, ukjent tenant", () => {
  it("R07: omfang tenant lar INGEN levende grant stå igjen i tenanten (alle personer, alle enheter, flere grants pr enhet), og en annen tenants grants er urørt. (tenant, enhet)-FK-en gjør at ingen grant kan høre til en enhet utenfor tenanten; at sveipen likevel trengs, bevises av kappløpstesten under", async () => {
    const { t } = await tenantWith([[OWNER, "owner"], [B, "member"]]);
    const other = await tenantWith([[B, "owner"]]);
    await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'active', 'fp', now() + interval '1 hour')", [`g-extra-${seq}`, t, OWNER, `d-${t}-${OWNER}`, `s-${t}-${OWNER}`]);
    // FK-en som gjør tenant-sveipen redundant: et grant for en enhet i en ANNEN tenant kan ikke opprettes
    await expect(admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'active', 'fp', now() + interval '1 hour')", [`g-stray-${seq}`, t, OWNER, (other.devs[B] as Dev).id, `s-${t}-${OWNER}`])).rejects.toThrow(/session_grants_tenant_device_fkey/);
    const result = await service.revokeAllDevices({ tenant_id: t, scope: "tenant", reason: "sveip", actor_person_id: OWNER });
    expect(result.totals.grants_revoked).toBe(3);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND revoked_at IS NULL", [t])).rows[0].n).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND revoked_at IS NULL", [other.t])).rows[0].n).toBe(1);
  });

  it("R07 (kappløp): en enhet og et levende grant som committer ETTER begge låseomgangene og enhetsløkken men FØR tenant-sveipen får grantet tilbakekalt av sveipen; en ny kjøring tar enheten (idempotent). Uten sveipen ville grantet stått levende", async () => {
    const { t } = await tenantWith([[OWNER, "owner"]]);
    const lateDevice = `d-${t}-late`;
    let injected = false;
    // Kappløpet settes opp deterministisk i den injiserte grants-tjenesten: rett etter den FØRSTE enhetens grants er tilbakekalt (alle låsene er tatt for lengst), committer en annen forbindelse en ny enhet med et levende grant. Låseomgangene og enhetsløkken kan ikke kjenne den;
    // bare den avsluttende tenant-sveipen (ferskt øyeblikksbilde) ser grantet.
    const racing = new Proxy(grants, {
      get(target, prop, receiver): unknown {
        if (prop !== "revokeForDeviceOn") return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<SessionGrantService["revokeForDeviceOn"]>): Promise<number> => {
          const revoked = await target.revokeForDeviceOn(...args);
          if (!injected) {
            injected = true;
            await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [lateDevice, t, OWNER, pemOf(generateKeyPairSync("ed25519"))]);
            await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'signed', 'fp', now() + interval '1 hour')", [`g-${lateDevice}`, t, OWNER, lateDevice, `s-${t}-${OWNER}`]);
          }
          return revoked;
        };
      }
    });
    const first = await revokeAllDevices({ pool: app, grants: racing, devices, authority }, { tenant_id: t, scope: "tenant", reason: "kappløp", actor_person_id: OWNER });
    expect(injected).toBe(true);
    expect(first.totals.devices_revoked).toBe(1);
    expect(first.totals.grants_revoked).toBe(2);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND revoked_at IS NULL", [t])).rows[0].n).toBe(0);
    // den sene enheten ble ikke sett av låseomgangene: den står igjen til en ny kjøring (operasjonen er idempotent og konvergerer)
    expect(await liveKeyed(t)).toEqual([lateDevice]);
    const second = await revokeAllDevices({ pool: app, grants, devices, authority }, { tenant_id: t, scope: "tenant", reason: "på nytt", actor_person_id: OWNER });
    expect(second.totals.devices_revoked).toBe(1);
    expect(await liveKeyed(t)).toEqual([]);
  });

  it("R23: en person som kun er kjent via en enhet i tenanten (ingen medlemskapsrad) kan fortsatt tilbakekalles; en person uten både medlemskap og enheter gir PersonNotFoundError", async () => {
    const { t } = await tenantWith([[OWNER, "owner"]]);
    const ghostDevice = `d-${t}-ghost`;
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [ghostDevice, t, B, pemOf(generateKeyPairSync("ed25519"))]);
    expect((await admin.query("SELECT count(*)::int AS n FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [t, B])).rows[0].n).toBe(0);
    const out = await service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: B, reason: "via enhet", actor_person_id: OWNER });
    expect(out.totals.devices_revoked).toBe(1);
    expect(await liveKeyed(t, B)).toEqual([]);
    await expect(service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: "p-fix1ra-ukjent", reason: "x", actor_person_id: OWNER })).rejects.toBeInstanceOf(PersonNotFoundError);
  });

  it("R15: en feil i en ANNEN tenant gir failed_tenants (identitets-tenanten står ferdig, den feilede er rullet tilbake helt), og en ny kjøring tar den (idempotent)", async () => {
    const pem = pemOf(generateKeyPairSync("ed25519"));
    seq += 1;
    const [t1, t2] = [`t-fix1ra-pa1-${seq}`, `t-fix1ra-pa2-${seq}`];
    for (const t of [t1, t2]) {
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [OWNER, t]);
      await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`d-${t}`, t, OWNER, pem]);
    }
    await admin.query(`CREATE OR REPLACE FUNCTION zz_fix1ra_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${t2}' THEN RAISE EXCEPTION 'zz_fix1ra_failure'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER zz_fix1ra_fail_trg BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'owner_controls.devices_revoked_all') EXECUTE FUNCTION zz_fix1ra_fail()");
    try {
      const first = await service.revokeAllDevices({ tenant_id: t1, scope: "person_all_orgs", person_id: OWNER, reason: "delvis", actor_person_id: OWNER });
      expect(first.failed_tenants).toEqual([t2]);
      expect(first.totals.devices_revoked).toBe(1);
      expect(first.catalog_truncated).toBe(false);
      expect((await admin.query("SELECT (revoked_at IS NOT NULL) AS r FROM devices WHERE device_id = $1", [`d-${t2}`])).rows[0]).toEqual({ r: false });
    } finally {
      await admin.query("DROP TRIGGER zz_fix1ra_fail_trg ON audit_events");
    }
    const second = await service.revokeAllDevices({ tenant_id: t1, scope: "person_all_orgs", person_id: OWNER, reason: "på nytt", actor_person_id: OWNER });
    expect(second.failed_tenants).toEqual([]);
    expect(second.tenants.find((x) => x.tenant_id === t1)?.devices_revoked).toBe(0);
    expect(second.tenants.find((x) => x.tenant_id === t2)?.devices_revoked).toBe(1);
  });

  it("B-L3: omfang tenant mot en tenant som ikke finnes er en feil (TenantNotFoundError), og etterlater ingen revisjonsrad; dry-run likeså", async () => {
    const ghost = "t-fix1ra-finnes-ikke";
    for (const dry_run of [false, true]) {
      await expect(service.revokeAllDevices({ tenant_id: ghost, scope: "tenant", reason: "x", actor_person_id: OWNER, dry_run }), `dry_run=${dry_run}`).rejects.toBeInstanceOf(TenantNotFoundError);
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [ghost])).rows[0].n).toBe(0);
    // en eksisterende tenant uten enheter er IKKE en feil: nuller (og en revisjonsrad)
    seq += 1;
    const empty = `t-fix1ra-tom-${seq}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [empty]);
    const out = await service.revokeAllDevices({ tenant_id: empty, scope: "tenant", reason: "tom", actor_person_id: OWNER });
    expect(out.totals).toEqual({ devices_revoked: 0, devices_already_revoked: 0, devices_keyless_skipped: 0, grants_revoked: 0, confirmations_expired: 0, enrollment_tickets_invalidated: 0 });
    expect(out.catalog_truncated).toBe(false);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'owner_controls.devices_revoked_all'", [empty])).rows[0].n).toBe(1);
  });
});
