import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceService, IdentityService, SessionGrantService, SessionService, createPool, fingerprintPem, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { startOrgSessions } from "../src/org-sessions-wiring.ts";

/**
 * WP-MC3 fiks-runde 1: oppstarten (miljø -> `OrgSessionService`) gir tjenesten de valgene som faktisk skjerper atferden. Før disse testene kunne en regresjon i wiring (step-up-modus eller kanalbinding-modus som aldri nådde tjenesten) skje uten at noen test feilet:
 * eldre tester sjekket kun loggfeltet, ikke effekten.
 *  - `JARVIS_MC_SWITCH_STEPUP=always` når tjenesten (en `active` kilde nektes selv mot eierens egen organisasjon uten tier; standard hadde sluppet den videre).
 *  - kanalbinding-modusen (`enforce`) fra autoritetene når switch-tjenesten (en klokke-enhet i måltenanten tillater ikke kanalen web); i `observe` nektes ingenting.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;
const ON = { JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true" };
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3-fix1w-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_fix1w LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_fix1w");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_fix1w", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface W { person: string; home: string; target: string; fingerprint: string }

async function world(deviceKind?: string): Promise<W> {
  seq += 1;
  const person = `p-fix1w-${seq}`;
  const home = `t-fix1w-home-${seq}`;
  const target = `t-fix1w-target-${seq}`;
  const pem = pemOf(generateKeyPairSync("ed25519"));
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  for (const t of [home, target]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, t]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${t}`, t]);
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ($1, $2, $2, 'owner_controlled')", [`org-${t}`, t]);
  }
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [`d-${home}`, home, person, pem]);
  const kindColumns = deviceKind === undefined ? "" : ", device_kind, device_kind_source";
  const kindValues = deviceKind === undefined ? "" : ", $5, 'trusted_provisioning'";
  await admin.query(`INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem${kindColumns}) VALUES ($1, $2, $3, 'web', $4${kindValues})`, [`d-${target}`, target, person, pem, ...(deviceKind === undefined ? [] : [deviceKind])]);
  return { person, home, target, fingerprint: fingerprintPem(pem) };
}

const grantOf = (w: W, strength: "active" | "signed") => ({ tenant_id: w.home, person_id: w.person, device_id: `d-${w.home}`, session_id: "s-x", memory_space: "business", channel: "web", auth_strength: strength, expires_at_ms: Date.now() + 600_000, device_key_fingerprint: w.fingerprint }) as never;
const identityOf = (w: W, strength: "active" | "signed") => ({ person_id: w.person, tenant_id: w.home, memory_space_id: "business", session_id: "s-x", device_id: `d-${w.home}`, channel: "web", auth_strength: strength }) as never;
const identity = () => new IdentityService(app, { membershipV2: true });

describe("JARVIS_MC_SWITCH_STEPUP når tjenesten", () => {
  it("always: en active kilde nektes (step_up_required) selv mot eierens egen organisasjon uten tier; standard slipper den videre", async () => {
    const w = await world();
    const rt = await startOrgSessions({ pool: app, env: { ...ON, JARVIS_MC_SWITCH_STEPUP: "always" }, log: () => undefined });
    const service = rt.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: identity(), grants: new SessionGrantService(app, rt.grants) }).orgSessions?.service;
    expect(service).toBeDefined();
    expect(await service?.switchOrg({ identity: identityOf(w, "active"), grant: grantOf(w, "active"), target_tenant_id: w.target })).toEqual({ ok: false, code: "step_up_required" });
    // kontroll: uten `always` (standard) går samme switch forbi step-up-steget og lykkes
    const rtDefault = await startOrgSessions({ pool: app, env: ON, log: () => undefined });
    const serviceDefault = rtDefault.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: identity(), grants: new SessionGrantService(app, rtDefault.grants) }).orgSessions?.service;
    const out = await serviceDefault?.switchOrg({ identity: identityOf(w, "active"), grant: grantOf(w, "active"), target_tenant_id: w.target });
    expect(out?.ok).toBe(true);
    // `default` skrevet eksplisitt er standard
    const rtExplicit = await startOrgSessions({ pool: app, env: { ...ON, JARVIS_MC_SWITCH_STEPUP: "default" }, log: () => undefined });
    expect(rtExplicit.enabled).toBe(true);
  });

  it("always: også en signert kilde krever step-up-oppfyllelse via ownerStepUpDenial (web-kanal fra en eier-flate oppfyller den; kontroll av at den virkelige regelen brukes)", async () => {
    const w = await world();
    const rt = await startOrgSessions({ pool: app, env: { ...ON, JARVIS_MC_SWITCH_STEPUP: "always" }, log: () => undefined });
    const service = rt.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: identity(), grants: new SessionGrantService(app, rt.grants) }).orgSessions?.service;
    // kanalen «system» hører ikke til eierflatene, så step-up er ikke oppfylt selv med et signert bevis (den virkelige regelen i verktøyporten brukes, ikke en forenkling)
    const nonOwner = { ...(identityOf(w, "signed") as Record<string, unknown>), channel: "system" } as never;
    const grant = { ...(grantOf(w, "signed") as Record<string, unknown>), channel: "system" } as never;
    expect(await service?.switchOrg({ identity: nonOwner, grant, target_tenant_id: w.target })).toEqual({ ok: false, code: "step_up_required" });
    // en signert eier-kanal (web) oppfyller den
    const ok = await service?.switchOrg({ identity: identityOf(w, "signed"), grant: grantOf(w, "signed"), target_tenant_id: w.target });
    expect(ok?.ok).toBe(true);
  });
});

describe("kanalbinding-modusen når switch-tjenesten", () => {
  it("enforce: en klokke-enhet i måltenanten tillater ikke kanalen web (target_authorization_failed); observe nekter ingenting", async () => {
    const w = await world("watch");
    const rt = await startOrgSessions({ pool: app, env: ON, log: () => undefined });
    const grants = new SessionGrantService(app, rt.grants);
    const enforcing = rt.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: identity(), grants, channelBindingMode: "enforce" }).orgSessions?.service;
    expect(await enforcing?.switchOrg({ identity: identityOf(w, "signed"), grant: grantOf(w, "signed"), target_tenant_id: w.target })).toEqual({ ok: false, code: "target_authorization_failed" });
    // kontroll: i observe (standard) nektes ingenting
    const observing = rt.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: identity(), grants, channelBindingMode: "observe" }).orgSessions?.service;
    const out = await observing?.switchOrg({ identity: identityOf(w, "signed"), grant: grantOf(w, "signed"), target_tenant_id: w.target });
    expect(out?.ok).toBe(true);
    // uten verdi er den også observe
    const unset = rt.api({ devices: new DeviceService(app), sessions: new SessionService(app), identity: identity(), grants }).orgSessions?.service;
    const w2 = await world("watch");
    expect((await unset?.switchOrg({ identity: identityOf(w2, "signed"), grant: grantOf(w2, "signed"), target_tenant_id: w2.target }))?.ok).toBe(true);
  });
});
