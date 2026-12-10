import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_ID_MAX_LENGTH } from "@jarvis/contracts";
import { DeviceEnrollmentService, DeviceService, SessionGrantService, createEnrollmentTicket, createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { OwnerControlsService } from "../src/service.ts";

/**
 * WP-MC4a fiks-runde 1 (A-H1) og fiks-runde 2 (N-H1): en enhet med en LANG `device_id` kan tilbakekalles via ALLE tre veier: `DeviceService.revokeDeviceKeyOn` (eldre kode), `owner_controls.revoke_device` og «logg ut alle enheter» (`revoke-all`). Før fiks-runde 1 feilet alle tre mot en
 * CHECK i hendelsesskriveren (`device_trust_events.device_id` maks 200 tegn): enheten forble levende og hele revoke-all-transaksjonen ble rullet tilbake. Fiks-runde 2: byggerens id-er var `x`-gjentakelser, som komprimeres i indekstuppelen og aldri nådde btree-radgrensen (ca. 2704 byte); en
 * INKOMPRESSIBEL id på ca. 2669-2676 tegn kunne innrulles men aldri tilbakekalles. Nå er en NY id begrenset til 512 tegn (`DEVICE_ID_MAX_LENGTH`), og ALLE id-er her er inkompressible (SHA-256-blokker i base64url, og kinesiske tegn à tre byte), deterministiske.
 *  A. maks lengde (og rundt): ekte innrulling lykkes, og alle tre tilbakekallingsveiene virker; B. over taket kommer ingen id inn; C. revoke-all velter aldri for hele omfanget pga. én enhet med lang id (også en ELDRE id utover taket, rå SQL); D. idempotens.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: OwnerControlsService;
let devices: DeviceService;
const OWNER = "p-fix1li-owner";
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
let seq = 0;

/** Deterministisk, INKOMPRESSIBEL tekst (SHA-256-blokker i base64url): en `x`-gjentakelse komprimeres i indekstuppelen og når aldri btree-radgrensen. */
function incompressible(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  return out.slice(0, length);
}
/** Inkompressible kinesiske tegn: ÉN UTF-16-enhet og TRE byte i UTF-8 pr tegn. */
function incompressibleWide(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) {
    const digest = createHash("sha256").update(`${seed}:${i}`).digest();
    for (let j = 0; j + 1 < digest.length && out.length < length; j += 2) out += String.fromCharCode(0x4e00 + ((((digest[j] as number) << 8) | (digest[j + 1] as number)) % 20_000));
  }
  return out;
}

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
/** En eldre enhet (opprettet FØR taket): rå SQL, som eldre kode skrev den. */
async function legacyDevice(tenant: string, deviceId: string): Promise<void> {
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [deviceId, tenant, OWNER, pemOf(generateKeyPairSync("ed25519"))]);
}
const live = async (deviceId: string): Promise<boolean> => (await admin.query("SELECT revoked_at IS NULL AS live FROM devices WHERE device_id = $1", [deviceId])).rows[0].live as boolean;
const chain = async (deviceId: string): Promise<Array<{ to_state: string; reason_code: string }>> => (await admin.query("SELECT to_state, reason_code FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [deviceId])).rows as Array<{ to_state: string; reason_code: string }>;

describe("A: en id på (nær) maks lengde kan tilbakekalles via alle tre veier (inkompressible id-er, ekte innrulling)", () => {
  const SHAPES: Array<[string, (seed: string) => string]> = [
    ["200 ASCII-tegn", (seed) => incompressible(200, seed)],
    ["201 ASCII-tegn (over den gamle CHECK-grensen)", (seed) => incompressible(201, seed)],
    ["511 ASCII-tegn", (seed) => incompressible(DEVICE_ID_MAX_LENGTH - 1, seed)],
    ["512 ASCII-tegn (taket)", (seed) => incompressible(DEVICE_ID_MAX_LENGTH, seed)],
    ["512 tegn à tre byte (1536 byte)", (seed) => incompressibleWide(DEVICE_ID_MAX_LENGTH, seed)]
  ];
  for (const [label, make] of SHAPES) {
    it(`${label}: ekte innrulling (billett) lykkes, og DeviceService.revokeDeviceKeyOn, revoke_device og revoke-all tilbakekaller (hver for sin enhet)`, async () => {
      const t = await newTenant();
      const ids = ["a", "b", "c"].map((p) => `${p}${make(`${label}-${p}`).slice(1)}`);
      for (const id of ids) expect(await enroll(t, id), `${label}/${id.slice(0, 1)}`).toMatchObject({ ok: true });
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
});

describe("B: over taket kommer ingen id inn (N-H1): innrullingen avvises før noe skrives, så ingen enhet kan opprettes som nødknappen ikke kan tilbakekalle", () => {
  it("513 og btree-vinduet (2669-2676) og alt over avvises som malformed_request: ingen enhet finnes, og revoke-all mot tenanten er en ren nullkjøring", async () => {
    const t = await newTenant();
    for (const length of [DEVICE_ID_MAX_LENGTH + 1, 600, 2669, 2672, 2676, 2712, 5000, 10_000]) {
      expect(await enroll(t, incompressible(length, `over-${length}`)), `${length}`).toEqual({ ok: false, reason: "malformed_request" });
    }
    expect(await enroll(t, incompressibleWide(DEVICE_ID_MAX_LENGTH + 1, "over-wide"))).toEqual({ ok: false, reason: "malformed_request" });
    expect((await admin.query("SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1", [t])).rows[0].n).toBe(0);
    const out = await service.revokeAllDevices({ tenant_id: t, scope: "tenant", reason: "tom", actor_person_id: OWNER });
    expect(out.totals).toMatchObject({ devices_revoked: 0, devices_already_revoked: 0, devices_keyless_skipped: 0 });
  });
});

describe("C: revoke-all (person og tenant) feiler ALDRI for hele omfanget pga. én enhet med lang id", () => {
  it("blanding av korte id-er, 300, 512 og en ELDRE id på 2000 inkompressible tegn (rå SQL, utover taket): alle enhetene i omfanget tilbakekalles (ingen rullet tilbake transaksjon)", async () => {
    for (const scope of ["person", "tenant"] as const) {
      const t = await newTenant();
      const viaEnrollment = [`${scope}-g1`, `${scope}-g2`, incompressible(300, `${scope}-m`), incompressible(DEVICE_ID_MAX_LENGTH, `${scope}-max`), incompressibleWide(DEVICE_ID_MAX_LENGTH, `${scope}-wide`)];
      for (const id of viaEnrollment) expect(await enroll(t, id)).toMatchObject({ ok: true });
      const legacy = incompressible(2000, `${scope}-legacy`);
      await legacyDevice(t, legacy);
      const all = [...viaEnrollment, legacy];
      const out = await service.revokeAllDevices({ tenant_id: t, scope, ...(scope === "person" ? { person_id: OWNER } : {}), reason: "nødknapp", actor_person_id: OWNER });
      expect(out.totals.devices_revoked, scope).toBe(all.length);
      for (const id of all) expect(await live(id), `${scope}:${id.slice(0, 8)}`).toBe(false);
    }
  });

  it("verktøyet revoke_device tilbakekaller også en ELDRE enhet utover taket (2000 inkompressible tegn): oppslag har ingen øvre grense", async () => {
    const t = await newTenant();
    const legacy = incompressible(2000, "tool-legacy");
    await legacyDevice(t, legacy);
    await service.revokeDevice(t, legacy, "test", OWNER);
    expect(await live(legacy)).toBe(false);
    expect(await chain(legacy)).toEqual([{ to_state: "revoked", reason_code: "key_revoked" }]);
  });
});

describe("D: idempotensen holder", () => {
  it("en ny kjøring gir nuller og ingen ny historikkrad (512 inkompressible tegn)", async () => {
    const t = await newTenant();
    const id = `q${incompressible(DEVICE_ID_MAX_LENGTH - 1, "idem")}`;
    expect(await enroll(t, id)).toMatchObject({ ok: true });
    await service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "første", actor_person_id: OWNER });
    const again = await service.revokeAllDevices({ tenant_id: t, scope: "person", person_id: OWNER, reason: "andre", actor_person_id: OWNER });
    expect(again.totals).toMatchObject({ devices_revoked: 0, devices_already_revoked: 1 });
    expect(await chain(id)).toHaveLength(1);
  });
});
