import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceEnrollmentService, DeviceService, SessionGrantService, createEnrollmentTicket, createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { OwnerControlsService } from "../src/service.ts";

/**
 * WP-MC4a fiks-runde 1 (A-H1): en enhet med en LANG `device_id` (innrullingen godtar enhver ikke-tom streng) kan tilbakekalles via ALLE tre veier: `DeviceService.revokeDeviceKeyOn` (eldre kode), `owner_controls.revoke_device` og «logg ut alle enheter»
 * (`revoke-all`). Før fiksen feilet alle tre mot en CHECK i hendelsesskriveren (`device_trust_events.device_id` maks 200 tegn): enheten forble levende og hele revoke-all-transaksjonen ble rullet tilbake (ingen andre enheter ble tilbakekalt). Invertert reviewer-probe F2b.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: OwnerControlsService;
let devices: DeviceService;
const OWNER = "p-fix1li-owner";
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix1li-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_fix1li_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_fix1li_rt");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix1li_rt", password: "pw2" });
  app.on("error", () => undefined);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  const authority = { owner_person_id: OWNER };
  const killSwitch = new KillSwitch(app, authority);
  const controls = new OwnerControls(killSwitch, app, authority);
  devices = new DeviceService(app);
  service = new OwnerControlsService(killSwitch, controls, { pool: app, grants: new SessionGrantService(app), devices, authority });
}, 300_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

async function newTenant(): Promise<string> {
  seq += 1;
  const t = `t-fix1li-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, t]);
  return t;
}
async function enroll(tenant: string, deviceId: string): Promise<unknown> {
  const enrollment = new DeviceEnrollmentService({ pool: app, devices, grants: new SessionGrantService(app), channelBindingMode: "observe" });
  const ticket = await createEnrollmentTicket(admin, { tenant_id: tenant, person_id: OWNER, device_kind: "iphone" });
  return enrollment.enroll({ tenant_id: tenant, person_id: OWNER, device: { device_id: deviceId, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
}
const live = async (deviceId: string): Promise<boolean> => (await admin.query("SELECT revoked_at IS NULL AS live FROM devices WHERE device_id = $1", [deviceId])).rows[0].live as boolean;
const chain = async (deviceId: string): Promise<Array<{ to_state: string; reason_code: string }>> => (await admin.query("SELECT to_state, reason_code FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [deviceId])).rows as Array<{ to_state: string; reason_code: string }>;

describe("A-H1: lang device_id kan tilbakekalles via alle tre veier", () => {
  for (const length of [200, 201, 5000, 10_000]) {
    it(`${length} tegn: ekte innrulling (billett) lykkes, og DeviceService.revokeDeviceKeyOn, revoke_device og revoke-all tilbakekaller (hver for sin enhet)`, async () => {
      const t = await newTenant();
      const ids = ["a", "b", "c"].map((p) => `${p}${"x".repeat(length - 1)}`);
      for (const id of ids) expect(await enroll(t, id), `${length}/${id.slice(0, 1)}`).toMatchObject({ ok: true });
      // 1) eldre kode (revokeDeviceKeyOn, som main)
      expect(await withTenantTransaction(app, t, (client) => devices.revokeDeviceKeyOn(client, { tenant_id: t, device_id: ids[0] as string }, "test"))).toBe(true);
      expect(await live(ids[0] as string)).toBe(false);
      expect(await chain(ids[0] as string)).toEqual([{ to_state: "revoked", reason_code: "key_revoked" }]);
      // 2) verktøyet owner_controls.revoke_device
      await service.revokeDevice(t, ids[1] as string, "test", OWNER);
      expect(await live(ids[1] as string)).toBe(false);
      // 3) logg ut alle enheter (scope person): den siste, og aldri en rullet tilbake operasjon
      const result = await service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "nødknapp", actor_person_id: OWNER });
      expect(result.totals).toMatchObject({ devices_revoked: 1, devices_already_revoked: 2 });
      expect(await live(ids[2] as string)).toBe(false);
      expect(await chain(ids[2] as string)).toEqual([{ to_state: "revoked", reason_code: "revoke_all" }]);
    });
  }

  it("revoke-all (person og tenant) feiler ALDRI for hele omfanget pga. én enhet med overlang id: alle enhetene i omfanget tilbakekalles (ingen rullet tilbake transaksjon)", async () => {
    for (const scope of ["person", "tenant"] as const) {
      const t = await newTenant();
      const ids = [`${scope}-g1-${"y".repeat(10)}`, `${scope}-g2-${"y".repeat(10)}`, `${scope}-long-${"z".repeat(9000)}`, `${scope}-m-${"y".repeat(150)}`];
      for (const id of ids) expect(await enroll(t, id)).toMatchObject({ ok: true });
      const out = await service.revokeAllDevices({ tenant_id: t, scope, ...(scope === "person" ? { person_id: OWNER } : {}), reason: "nødknapp", actor_person_id: OWNER });
      expect(out.totals.devices_revoked, scope).toBe(4);
      for (const id of ids) expect(await live(id), `${scope}:${id.slice(0, 8)}`).toBe(false);
    }
  });

  it("selve idempotensen holder: en ny kjøring gir nuller og ingen ny historikkrad", async () => {
    const t = await newTenant();
    const id = `q${"r".repeat(5000)}`;
    expect(await enroll(t, id)).toMatchObject({ ok: true });
    await service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "første", actor_person_id: OWNER });
    const again = await service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "andre", actor_person_id: OWNER });
    expect(again.totals).toMatchObject({ devices_revoked: 0, devices_already_revoked: 1 });
    expect(await chain(id)).toHaveLength(1);
  });
});
