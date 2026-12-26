import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signApproval } from "@jarvis/contracts";
import {
  ConfirmationStore, DeviceService, IdentityService, PgDeviceRegistry, SessionGrantService, SessionService, authorizeProvenDevice, createPool, fingerprintPem, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControlUnauthorizedError, OwnerControls, verifyApproval } from "@jarvis/policy";
import { OwnerControlsService } from "../src/service.ts";
import { PersonNotFoundError, RevokeAllInvalidRequest, type RevokeAllDevicesRequest } from "../src/revoke-all.ts";

/**
 * WP-MC4a K6: «logg ut alle enheter» mot EKTE Postgres som runtime-rolle (RLS, databasevakt fra migrasjon 163).
 *  A. omfang `person`: nøkler, grants (også andre enheters, MC-3 I2), bekreftelser og billetter, hver kategori talt; en ANNEN person i samme tenant og andre tenants er uberørt.
 *  B. idempotens (nuller) · C. `person_all_orgs` (same-key-oppdagelse, kun eierens egen person, en annen tenant uten nøkkelen er uberørt) · D. omfang `tenant`.
 *  E. autoritet og validering (ingenting endres ved avslag) · F. nonce/godkjenning kan ikke brukes etterpå · G. samtidighet (autorisasjon og innrulling mot tilbakekalling) · H. revisjon og historikk uten PII.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: OwnerControlsService;
let nobody: OwnerControlsService;

const OWNER = "p-oc4a-owner";
const OTHER = "p-oc4a-other";
const OUTSIDER = "p-oc4a-outsider";
const authority = { owner_person_id: OWNER };
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-oc4a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_oc4a_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_oc4a_rt");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_oc4a_rt", password: "pw2" });
  app.on("error", () => undefined);
  for (const p of [OWNER, OTHER, OUTSIDER]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
  const killSwitch = new KillSwitch(app, authority);
  const controls = new OwnerControls(killSwitch, app, authority);
  const deps = { pool: app, grants: new SessionGrantService(app), devices: new DeviceService(app), authority };
  service = new OwnerControlsService(killSwitch, controls, deps);
  nobody = new OwnerControlsService(killSwitch, controls);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface World {
  t1: string; t2: string; t3: string; t4: string;
  keys: Record<"k1" | "k2" | "k3" | "k9" | "k5", { pem: string; privateKey: KeyObject }>;
  d: { d1: string; d2: string; d3keyless: string; q1: string; p2: string; p2b: string; q2: string; p3: string; r1: string };
}

let worlds = 0;
/** En frisk, selvstendig verden: fire tenants, tre personer, enheter/grants/bekreftelser/billetter i alle kategorier. Alt via admin (RLS-fritt), ingenting delt mellom tester. */
async function world(): Promise<World> {
  worlds += 1;
  const n = worlds;
  const [t1, t2, t3, t4] = [1, 2, 3, 4].map((i) => `t-oc4a-${n}-${i}`) as [string, string, string, string];
  const gen = () => { const k = generateKeyPairSync("ed25519"); return { pem: pemOf(k), privateKey: k.privateKey }; };
  const keys = { k1: gen(), k2: gen(), k3: gen(), k9: gen(), k5: gen() };
  for (const t of [t1, t2, t3, t4]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  const members: Array<[string, string, string]> = [[OWNER, t1, "owner"], [OWNER, t2, "member"], [OWNER, t3, "member"], [OTHER, t1, "member"], [OTHER, t2, "member"], [OUTSIDER, t4, "member"]];
  for (const [p, t, role] of members) {
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [p, t, role]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', 'seed')", [`s-${t}-${p}`, t, p]);
  }
  const d = {
    d1: `d-${n}-d1`, d2: `d-${n}-d2`, d3keyless: `d-${n}-d3`, q1: `d-${n}-q1`, p2: `d-${n}-p2`, p2b: `d-${n}-p2b`, q2: `d-${n}-q2`, p3: `d-${n}-p3`, r1: `d-${n}-r1`
  };
  const devs: Array<[string, string, string, string | null]> = [
    [d.d1, t1, OWNER, keys.k1.pem], [d.d2, t1, OWNER, keys.k2.pem], [d.d3keyless, t1, OWNER, null], [d.q1, t1, OTHER, keys.k3.pem],
    [d.p2, t2, OWNER, keys.k1.pem], [d.p2b, t2, OWNER, keys.k9.pem], [d.q2, t2, OTHER, keys.k1.pem],
    [d.p3, t3, OWNER, keys.k5.pem], [d.r1, t4, OUTSIDER, keys.k1.pem]
  ];
  for (const [id, t, p, pem] of devs) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, t, p, pem]);
    if (pem !== null) await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'signed', 'fp', now() + interval '1 hour')", [`g-${id}`, t, p, id, `s-${t}-${p}`]);
  }
  // Et ekstra grant for OWNER i t1 på d1 (to grants på samme enhet) og et «avvikende» grant: OWNER sitt grant på en enhet som i dag står på en ANNEN person (q1; f.eks. etter en omregistrering). Enhetsløkken finner det ikke (q1 er ikke OWNER sin);
  // kun sveipen over personens grants (MC-3 I2: andre enheters grants for samme (tenant, person)) tar det.
  await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'passive', 'fp', now() + interval '1 hour')", [`g-${d.d1}-2`, t1, OWNER, d.d1, `s-${t1}-${OWNER}`]);
  await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'active', 'fp', now() + interval '1 hour')", [`g-${n}-orphan`, t1, OWNER, d.q1, `s-${t1}-${OWNER}`]);
  const conf = async (id: string, person: string, device: string | null, status: string, via: string | null = null, consumed = false): Promise<void> => {
    await admin.query(
      `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, device_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, status, expires_at, decided_via_device_id, consumed_at)
       VALUES ($1, $2, $3, $4, 'tool', 'act', 'fp', 'bh', $5, '{}'::jsonb, $6, now() + interval '1 hour', $7, ${consumed ? "now()" : "NULL"})`,
      [`${id}-${n}`, t1, person, device, `nonce-${id}-${n}`, status, via]
    );
  };
  await conf("c-p-pending", OWNER, d.d1, "pending");
  await conf("c-p-approved", OWNER, d.d2, "approved", d.d2);
  await conf("c-p-consumed", OWNER, d.d1, "consumed", d.d1, true);
  await conf("c-q-pending", OTHER, d.q1, "pending");
  await conf("c-q-approved-via-p", OTHER, d.q1, "approved", d.d1);
  await conf("c-q-approved", OTHER, d.q1, "approved", d.q1);
  const ticket = async (id: string, tenant: string, person: string, expiresSql: string, consumed = false): Promise<void> => {
    await admin.query(`INSERT INTO device_enrollment_tickets (ticket_id, tenant_id, person_id, expires_at, consumed_at) VALUES ($1, $2, $3, ${expiresSql}, ${consumed ? "now()" : "NULL"})`, [`${id}-${n}`, tenant, person]);
  };
  await ticket("tk-p-live", t1, OWNER, "now() + interval '1 hour'");
  await ticket("tk-p-expired", t1, OWNER, "now() - interval '1 hour'");
  await ticket("tk-p-used", t1, OWNER, "now() + interval '1 hour'", true);
  await ticket("tk-q-live", t1, OTHER, "now() + interval '1 hour'");
  await ticket("tk-p-live-t2", t2, OWNER, "now() + interval '1 hour'");
  return { t1, t2, t3, t4, keys, d };
}

const request = (w: World, patch: Partial<RevokeAllDevicesRequest> = {}): RevokeAllDevicesRequest => ({ tenant_id: w.t1, scope: "person", person_id: OWNER, reason: "mistenkt kompromittering", actor_person_id: OWNER, ...patch });
const tenantRequest = (w: World): RevokeAllDevicesRequest => ({ tenant_id: w.t1, scope: "tenant", reason: "hele tenanten er kompromittert", actor_person_id: OWNER });

const revokedAt = async (id: string): Promise<boolean> => (await admin.query("SELECT revoked_at IS NOT NULL AS r FROM devices WHERE device_id = $1", [id])).rows[0].r as boolean;
const trustState = async (id: string): Promise<string> => (await admin.query("SELECT trust_state FROM devices WHERE device_id = $1", [id])).rows[0].trust_state as string;
const grantRevoked = async (id: string): Promise<boolean> => (await admin.query("SELECT revoked_at IS NOT NULL AS r FROM session_grants WHERE grant_id = $1", [id])).rows[0].r as boolean;
const confStatus = async (id: string, n: number): Promise<string> => (await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [`${id}-${n}`])).rows[0].status as string;
const ticketUsed = async (id: string, n: number): Promise<boolean> => (await admin.query("SELECT consumed_at IS NOT NULL AS c FROM device_enrollment_tickets WHERE ticket_id = $1", [`${id}-${n}`])).rows[0].c as boolean;
const numberOf = (w: World): number => Number(w.t1.split("-")[2]);

async function fingerprintAll(tenants: string[]): Promise<string> {
  const rows = await admin.query(
    `SELECT 'd' AS k, device_id AS id, (revoked_at IS NOT NULL)::text AS v, trust_state AS w FROM devices WHERE tenant_id = ANY($1)
     UNION ALL SELECT 'g', grant_id, (revoked_at IS NOT NULL)::text, '' FROM session_grants WHERE tenant_id = ANY($1)
     UNION ALL SELECT 'c', confirmation_id, status, '' FROM action_confirmations WHERE tenant_id = ANY($1)
     UNION ALL SELECT 't', ticket_id, (consumed_at IS NOT NULL)::text, '' FROM device_enrollment_tickets WHERE tenant_id = ANY($1)
     UNION ALL SELECT 'a', type, count(*)::text, '' FROM audit_events WHERE tenant_id = ANY($1) AND type IN ('owner_controls.devices_revoked_all', 'device.trust_changed') GROUP BY type
     ORDER BY 1, 2`, [tenants]
  );
  return JSON.stringify(rows.rows);
}

describe("A: omfang person (én tenant)", () => {
  it("hver kategori er talt: nøkler (keyless røres ikke), grants inkl. foreldreløse, bekreftelser og billetter; ANDRE personer og andre tenants er uberørt", async () => {
    const w = await world();
    const n = numberOf(w);
    const before = await fingerprintAll([w.t2, w.t3, w.t4]);
    const result = await service.revokeAllDevices(request(w));
    expect(result.scope).toBe("person");
    expect(result.failed_tenants).toEqual([]);
    expect(result.tenants).toEqual([{ tenant_id: w.t1, devices_revoked: 2, devices_already_revoked: 0, devices_keyless_skipped: 1, grants_revoked: 4, confirmations_expired: 3, enrollment_tickets_invalidated: 1 }]);
    expect(result.totals).toEqual({ devices_revoked: 2, devices_already_revoked: 0, devices_keyless_skipped: 1, grants_revoked: 4, confirmations_expired: 3, enrollment_tickets_invalidated: 1 });

    // nøkler: d1 og d2 revoked (nøkkelen borte), keyless d3 røres ikke, Q sin enhet røres ikke
    for (const id of [w.d.d1, w.d.d2]) {
      expect(await revokedAt(id), id).toBe(true);
      expect(await trustState(id), id).toBe("revoked");
      expect((await admin.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [id])).rows[0].public_key_pem).toBeNull();
    }
    expect(await revokedAt(w.d.d3keyless)).toBe(false);
    expect(await revokedAt(w.d.q1)).toBe(false);
    expect(await trustState(w.d.q1)).toBe("trusted");
    // grants: begge d1-grantene, d2-grantet og det foreldreløse (sveip); Q sitt grant lever
    for (const id of [`g-${w.d.d1}`, `g-${w.d.d1}-2`, `g-${w.d.d2}`, `g-${n}-orphan`]) expect(await grantRevoked(id), id).toBe(true);
    expect(await grantRevoked(`g-${w.d.q1}`)).toBe(false);
    // bekreftelser: P sin pending/approved + Q sin som P sin enhet godkjente (via d1) er `expired`; forbrukt og Q sine egne er uberørt
    expect(await confStatus("c-p-pending", n)).toBe("expired");
    expect(await confStatus("c-p-approved", n)).toBe("expired");
    expect(await confStatus("c-q-approved-via-p", n)).toBe("expired");
    expect(await confStatus("c-p-consumed", n)).toBe("consumed");
    expect(await confStatus("c-q-pending", n)).toBe("pending");
    expect(await confStatus("c-q-approved", n)).toBe("approved");
    // billetter: P sin levende er brukt; utløpt, allerede brukt, Q sin og P sin i t2 er uberørt
    expect(await ticketUsed("tk-p-live", n)).toBe(true);
    expect(await ticketUsed("tk-q-live", n)).toBe(false);
    expect(await ticketUsed("tk-p-live-t2", n)).toBe(false);
    // andre tenants: bit-for-bit lik
    expect(await fingerprintAll([w.t2, w.t3, w.t4])).toBe(before);
  });

  it("eierens grants i ANDRE enheter i samme (tenant, person) dør også (MC-3 I2): et grant som peker på en lukket sesjon virker ikke ut levetiden", async () => {
    const w = await world();
    // d2 sitt grant blir liggende på en «lukket» sesjon etter et segmentbytte; revoke-all tar det likevel.
    await admin.query("UPDATE sessions SET status = 'closed' WHERE session_id = $1", [`s-${w.t1}-${OWNER}`]);
    const result = await service.revokeAllDevices(request(w));
    expect(result.totals.grants_revoked).toBe(4);
    expect(await grantRevoked(`g-${w.d.d2}`)).toBe(true);
  });

  it("invariant: INGEN levende grant står igjen på en tilbakekalt enhet, selv et grant med en annen person-id (kun per-enhet-primitiven tar det), og en allerede forbrukt bekreftelse røres aldri (mutantene RA02/RA05)", async () => {
    const w = await world();
    const n = numberOf(w);
    // Et grant for OWNER sin enhet d1 som bærer en ANNEN person (OTHER): sveipet over personens grants finner det ikke, kun `revokeForDeviceOn` per enhet.
    await admin.query("INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at) VALUES ($1, $2, $3, $4, $5, 'business', 'web', 'passive', 'fp', now() + interval '1 hour')", [`g-${n}-xperson`, w.t1, OTHER, w.d.d1, `s-${w.t1}-${OTHER}`]);
    // En inkonsistent, defensiv rad: godkjent men allerede forbrukt (consumed_at satt). Den er historikk og skal aldri skrives om.
    await admin.query(
      `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, device_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, status, expires_at, decided_via_device_id, consumed_at)
       VALUES ($1, $2, $3, $4, 'tool', 'act', 'fp', 'bh', $5, '{}'::jsonb, 'approved', now() + interval '1 hour', $6, now())`,
      [`c-defensive-${n}`, w.t1, OWNER, w.d.d1, `nonce-c-defensive-${n}`, w.d.d1]
    );
    const result = await service.revokeAllDevices(request(w));
    expect(result.totals).toMatchObject({ devices_revoked: 2, grants_revoked: 5, confirmations_expired: 3 });
    expect(await grantRevoked(`g-${n}-xperson`)).toBe(true);
    expect(await confStatus("c-defensive", n)).toBe("approved");
    const live = await admin.query(
      "SELECT g.grant_id FROM session_grants g JOIN devices d ON d.tenant_id = g.tenant_id AND d.device_id = g.device_id WHERE g.tenant_id = $1 AND d.revoked_at IS NOT NULL AND g.revoked_at IS NULL",
      [w.t1]
    );
    expect(live.rows).toEqual([]);
  });

  it("revisjon: ÉN owner_controls.devices_revoked_all-rad med tellinger og korrelasjon, device.trust_changed per enhet med årsak revoke_all, hvem og korrelasjon, og ingen nøkkel/token/PII", async () => {
    const w = await world();
    const result = await service.revokeAllDevices(request(w, { correlation: "corr-oc4a-1" }));
    expect(result.correlation).toBe("corr-oc4a-1");
    const audit = (await admin.query("SELECT person_id, decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'owner_controls.devices_revoked_all'", [w.t1])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ person_id: OWNER, decision: "ALLOW", reason: "mistenkt kompromittering" });
    expect(audit[0].payload).toEqual({ scope: "person", correlation: "corr-oc4a-1", devices_revoked: 2, devices_already_revoked: 0, devices_keyless_skipped: 1, grants_revoked: 4, confirmations_expired: 3, enrollment_tickets_invalidated: 1 });
    const changed = (await admin.query("SELECT device_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'device.trust_changed' ORDER BY device_id", [w.t1])).rows;
    expect(changed.map((r) => r.device_id)).toEqual([w.d.d1, w.d.d2]);
    for (const row of changed) expect(row.payload).toEqual({ from: "trusted", to: "revoked", source: "revocation", reason_code: "revoke_all", correlation: "corr-oc4a-1" });
    const events = (await admin.query("SELECT device_id, from_state, to_state, source, reason_code, actor_ref, correlation FROM device_trust_events WHERE tenant_id = $1 ORDER BY device_id", [w.t1])).rows;
    expect(events).toHaveLength(2);
    for (const e of events) expect(e).toMatchObject({ from_state: "trusted", to_state: "revoked", source: "revocation", reason_code: "revoke_all", actor_ref: `person:${OWNER}`, correlation: "corr-oc4a-1" });
    expect((await admin.query("SELECT trust_changed_by FROM devices WHERE device_id = $1", [w.d.d1])).rows[0].trust_changed_by).toBe(`person:${OWNER}`);
    const text = JSON.stringify([audit, changed, events]);
    expect(text).not.toMatch(/BEGIN PUBLIC|PRIVATE KEY|grt_|-----/);
    expect(text).not.toContain(w.keys.k1.pem.slice(30, 60));
  });

  it("en begrunnelse med hemmelighet renses og kuttes (clipRedacted) før den lagres på enheten og i revisjonen", async () => {
    const w = await world();
    await service.revokeAllDevices(request(w, { reason: `kompromittert ${"x".repeat(300)} Bearer abcdef0123456789abcdef0123456789` }));
    const stored = (await admin.query("SELECT revoked_reason FROM devices WHERE device_id = $1", [w.d.d1])).rows[0].revoked_reason as string;
    expect(stored.length).toBeLessThanOrEqual(200);
    const audit = (await admin.query("SELECT reason FROM audit_events WHERE tenant_id = $1 AND type = 'owner_controls.devices_revoked_all'", [w.t1])).rows[0].reason as string;
    expect(audit.length).toBeLessThanOrEqual(200);
    expect(`${stored} ${audit}`).not.toContain("abcdef0123456789abcdef0123456789");
  });
});

describe("B: idempotens", () => {
  it("en ny kjøring gir nuller (enhetene er allerede tilbakekalt), endrer ingen rader og lager ingen ny historikk", async () => {
    const w = await world();
    await service.revokeAllDevices(request(w));
    const events = (await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE tenant_id = $1", [w.t1])).rows[0].n as number;
    const state = await fingerprintAll([w.t1]);
    const again = await service.revokeAllDevices(request(w));
    expect(again.totals).toEqual({ devices_revoked: 0, devices_already_revoked: 2, devices_keyless_skipped: 1, grants_revoked: 0, confirmations_expired: 0, enrollment_tickets_invalidated: 0 });
    expect((await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE tenant_id = $1", [w.t1])).rows[0].n).toBe(events);
    // Den eneste forskjellen er revisjonsraden for selve kallet (en operasjon som ikke gjorde noe er likevel revidert).
    const after = JSON.parse(await fingerprintAll([w.t1])) as Array<{ k: string; id: string; v: string }>;
    const beforeRows = JSON.parse(state) as Array<{ k: string; id: string; v: string }>;
    expect(after.filter((r) => r.k !== "a")).toEqual(beforeRows.filter((r) => r.k !== "a"));
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'owner_controls.devices_revoked_all'", [w.t1])).rows[0].n).toBe(2);
  });
});

describe("C: person_all_orgs (eierens egen person i alle organisasjoner med samme nøkkel)", () => {
  it("t1 + t2 (samme nøkkel k1 er innrullert) tilbakekalles for ALLE eierens enheter der; t3 (annen nøkkel) og t4 (annen person med samme nøkkel) er uberørt; en annen persons enhet i t2 med samme nøkkel røres ikke", async () => {
    const w = await world();
    const n = numberOf(w);
    const untouchedBefore = await fingerprintAll([w.t3, w.t4]);
    const result = await service.revokeAllDevices(request(w, { scope: "person_all_orgs" }));
    expect(result.failed_tenants).toEqual([]);
    expect(result.tenants.map((t) => t.tenant_id).sort()).toEqual([w.t1, w.t2].sort());
    const t2 = result.tenants.find((t) => t.tenant_id === w.t2);
    expect(t2).toMatchObject({ devices_revoked: 2, devices_already_revoked: 0, devices_keyless_skipped: 0, grants_revoked: 2, enrollment_tickets_invalidated: 1 });
    expect(await revokedAt(w.d.p2)).toBe(true);
    expect(await revokedAt(w.d.p2b)).toBe(true);
    expect(await revokedAt(w.d.q2)).toBe(false);
    expect(await grantRevoked(`g-${w.d.q2}`)).toBe(false);
    expect(await ticketUsed("tk-p-live-t2", n)).toBe(true);
    expect(await fingerprintAll([w.t3, w.t4])).toBe(untouchedBefore);
    // revisjon i HVER berørt tenant (og ikke i de andre), uten noe som røper en annen organisasjon
    for (const t of [w.t1, w.t2]) expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'owner_controls.devices_revoked_all'", [t])).rows[0].n, t).toBe(1);
    for (const t of [w.t3, w.t4]) expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type IN ('owner_controls.devices_revoked_all', 'device.trust_changed')", [t])).rows[0].n, t).toBe(0);
    const t2Audit = JSON.stringify((await admin.query("SELECT payload, reason, person_id FROM audit_events WHERE tenant_id = $1 AND type = 'owner_controls.devices_revoked_all'", [w.t2])).rows);
    expect(t2Audit).not.toContain(w.t1);
    // alle fire tilbakekalte enheter har SAMME korrelasjon i historikken (én operasjon)
    const correlations = new Set((await admin.query("SELECT DISTINCT correlation FROM device_trust_events WHERE tenant_id = ANY($1) AND to_state = 'revoked'", [[w.t1, w.t2]])).rows.map((r) => r.correlation));
    expect(correlations).toEqual(new Set([result.correlation]));
  });

  it("kun eierens EGEN person: å be om person_all_orgs for en annen person avvises (RevokeAllInvalidRequest) og ingenting endres", async () => {
    const w = await world();
    const before = await fingerprintAll([w.t1, w.t2, w.t3, w.t4]);
    await expect(service.revokeAllDevices(request(w, { scope: "person_all_orgs", person_id: OTHER }))).rejects.toMatchObject({ code: "all_orgs_only_for_own_person" });
    expect(await fingerprintAll([w.t1, w.t2, w.t3, w.t4])).toBe(before);
  });

  it("allerede tilbakekalte nøkler finner fortsatt organisasjonene (revoked_key_fingerprint): en ny kjøring etter delvis tilbakekalling tar resten", async () => {
    const w = await world();
    // Tilbakekall d1 (k1) i t1 med den eldre `revoke_device`-veien; p2 i t2 har fortsatt k1.
    await service.revokeDevice(w.t1, w.d.d1, "test", OWNER);
    expect(await revokedAt(w.d.p2)).toBe(false);
    const result = await service.revokeAllDevices(request(w, { scope: "person_all_orgs" }));
    expect(result.tenants.map((t) => t.tenant_id).sort()).toEqual([w.t1, w.t2].sort());
    expect(await revokedAt(w.d.p2)).toBe(true);
  });
});

describe("D: omfang tenant", () => {
  it("ALLE enheter, grants, ventende bekreftelser og ubrukte billetter i tenanten (alle personer); en annen tenant er uberørt", async () => {
    const w = await world();
    const n = numberOf(w);
    const before = await fingerprintAll([w.t2, w.t3, w.t4]);
    const result = await service.revokeAllDevices(tenantRequest(w));
    expect(result.tenants).toEqual([{ tenant_id: w.t1, devices_revoked: 3, devices_already_revoked: 0, devices_keyless_skipped: 1, grants_revoked: 5, confirmations_expired: 5, enrollment_tickets_invalidated: 2 }]);
    for (const id of [w.d.d1, w.d.d2, w.d.q1]) expect(await revokedAt(id), id).toBe(true);
    expect(await confStatus("c-q-pending", n)).toBe("expired");
    expect(await confStatus("c-q-approved", n)).toBe("expired");
    expect(await confStatus("c-p-consumed", n)).toBe("consumed");
    expect(await ticketUsed("tk-q-live", n)).toBe(true);
    expect(await fingerprintAll([w.t2, w.t3, w.t4])).toBe(before);
  });

  it("omfang tenant tar ikke imot en person (forbudt kombinasjon)", async () => {
    const w = await world();
    await expect(service.revokeAllDevices(request(w, { scope: "tenant" }))).rejects.toMatchObject({ code: "person_not_allowed_for_tenant_scope" });
    expect(await revokedAt(w.d.d1)).toBe(false);
  });
});

describe("E: autoritet og validering (ingenting endres ved avslag)", () => {
  it("en annen enn den konfigurerte eieren nektes (OwnerControlUnauthorizedError), og uten device-avhengigheter feiler tjenesten lukket", async () => {
    const w = await world();
    const before = await fingerprintAll([w.t1, w.t2]);
    await expect(service.revokeAllDevices(request(w, { actor_person_id: OTHER, person_id: OTHER }))).rejects.toBeInstanceOf(OwnerControlUnauthorizedError);
    await expect(service.revokeAllDevices(request(w, { actor_person_id: OUTSIDER }))).rejects.toBeInstanceOf(OwnerControlUnauthorizedError);
    await expect(nobody.revokeAllDevices(request(w))).rejects.toThrow("owner_controls_device_revocation_not_configured");
    expect(await fingerprintAll([w.t1, w.t2])).toBe(before);
  });

  it("ugyldige forespørsler gir faste koder: omfang, person, begrunnelse, id-former, korrelasjon", async () => {
    const w = await world();
    const before = await fingerprintAll([w.t1, w.t2, w.t3, w.t4]);
    const bad: Array<[Partial<RevokeAllDevicesRequest>, string]> = [
      [{ scope: "everything" as never }, "scope_invalid"], [{ scope: undefined as never }, "scope_invalid"],
      // Fiks-runde 1 (A-M2): MÅL-personen slås opp som innrullingen godtar den (ikke-tom, uten NUL); en id med mellomrom eller tegnsetting er et gyldig oppslag (PersonNotFoundError under hvis den ikke finnes), ikke en ugyldig forespørsel.
      [{ person_id: undefined as never }, "person_invalid"], [{ person_id: "" }, "person_invalid"], [{ person_id: `a${String.fromCharCode(0)}b` }, "person_invalid"],
      [{ reason: "" }, "reason_missing"], [{ reason: "   " }, "reason_missing"], [{ reason: undefined as never }, "reason_missing"], [{ reason: 5 as never }, "reason_missing"],
      [{ tenant_id: "" }, "tenant_missing"], [{ tenant_id: undefined as never }, "tenant_missing"],
      [{ correlation: "bad corr" }, "correlation_invalid"], [{ correlation: "x".repeat(65) }, "correlation_invalid"], [{ correlation: "" }, "correlation_invalid"]
    ];
    for (const [patch, code] of bad) {
      // `actor_person_id` er eieren (autoritet OK): feilen er kun forespørselen.
      await expect(service.revokeAllDevices(request(w, patch)), JSON.stringify(patch)).rejects.toMatchObject({ code });
    }
    await expect(service.revokeAllDevices(request(w, { actor_person_id: "x y" }))).rejects.toBeInstanceOf(OwnerControlUnauthorizedError);
    for (const person_id of ["a b", "x;drop", "æøå", "x".repeat(300)]) await expect(service.revokeAllDevices(request(w, { person_id })), person_id.slice(0, 10)).rejects.toBeInstanceOf(PersonNotFoundError);
    expect(await fingerprintAll([w.t1, w.t2, w.t3, w.t4])).toBe(before);
    expect(new RevokeAllInvalidRequest("x").name).toBe("RevokeAllInvalidRequest");
  });

  it("en person som verken er medlem eller har enheter i tenanten gir PersonNotFoundError (ingen stille nuller), også for en person i en ANNEN tenant", async () => {
    const w = await world();
    const before = await fingerprintAll([w.t1, w.t4]);
    await expect(service.revokeAllDevices(request(w, { person_id: "p-finnes-ikke" }))).rejects.toBeInstanceOf(PersonNotFoundError);
    await expect(service.revokeAllDevices(request(w, { person_id: OUTSIDER }))).rejects.toBeInstanceOf(PersonNotFoundError);
    expect(await fingerprintAll([w.t1, w.t4])).toBe(before);
  });
});

describe("F: nonce og godkjenning kan ikke brukes etterpå", () => {
  it("en ventende og en godkjent (ubrukt) bekreftelse kan hverken godkjennes/utføres eller forbrukes etter revoke-all", async () => {
    const w = await world();
    const store = new ConfirmationStore(app);
    const who = { tenant_id: w.t1, person_id: OWNER, device_id: w.d.d1 };
    const callA = { tool_id: "tool-a", action: "act", parameters: { x: 1 } };
    const callB = { tool_id: "tool-b", action: "act", parameters: { x: 2 } };
    const a = await store.propose(callA, who, ["untrusted_content"]);
    const b = await store.propose(callB, who, ["untrusted_content"]);
    if (!a.ok || !b.ok) throw new Error("setup");
    expect(await store.decide({ tenant_id: w.t1, person_id: OWNER, device_id: w.d.d1 }, b.confirmation_id, "approve")).toBe(true);
    await service.revokeAllDevices(request(w));
    expect(await store.approveAndTake({ tenant_id: w.t1, person_id: OWNER, device_id: w.d.d1 }, a.confirmation_id)).toBeNull();
    const consumed = await store.checkAndConsume(callB, who, ["untrusted_content"]);
    expect(consumed.ok).toBe(false);
    expect((await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = ANY($1)", [[a.confirmation_id, b.confirmation_id]])).rows.map((r) => r.status)).toEqual(["expired", "expired"]);
  });

  for (const scope of ["person", "tenant"] as const) {
    it(`WP-MC7b (${scope}): et kort under behandling (tatt, ikke utført) utløper også og kan aldri gjenopplives; utført og utløpt kort røres ikke`, async () => {
      const w = await world();
      const store = new ConfirmationStore(app);
      // en nøkkelløs enhet tilbakekalles ikke, så kun sveipet (ikke enhetskontrollen i gjenopprettingen) kan stoppe kortet
      const who = { tenant_id: w.t1, person_id: OWNER, device_id: w.d.d3keyless };
      const other = { tenant_id: w.t1, person_id: OTHER, device_id: w.d.q1 };
      const take = async (x: number, card = who, decider = card): Promise<string> => {
        const created = await store.requestPending({ tool_id: "tool-a", action: "act", parameters: { x } }, card, ["wpmc7b"]);
        expect(await store.approveAndTake(decider, created.confirmation_id)).not.toBeNull();
        return created.confirmation_id;
      };
      const inFlight = await take(10);
      const executed = await take(11);
      await store.recordResult(who, executed, { ok: true });
      const expired = await take(12);
      await admin.query("UPDATE action_confirmations SET expires_at = now() - interval '1 second' WHERE confirmation_id = $1", [expired]);
      // en annen persons kort under behandling: på egen enhet (utenfor omfang person), og besluttet via en av eierens enheter (som tilbakekalles)
      const othersOwn = await take(13, other);
      const viaRevoked = await take(14, other, { ...other, device_id: w.d.d1 });
      const result = await service.revokeAllDevices(scope === "person" ? request(w) : tenantRequest(w));
      expect(result.totals.confirmations_expired).toBe(scope === "person" ? 3 + 2 : 5 + 3);
      const statusOf = async (id: string) => (await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;
      expect([await statusOf(inFlight), await statusOf(executed), await statusOf(expired), await statusOf(othersOwn), await statusOf(viaRevoked)]).toEqual(["expired", "consumed", "consumed", scope === "person" ? "consumed" : "expired", "expired"]);
      expect(await store.restoreUnexecuted(who, inFlight)).toBe(false);
      // kortet utenfor omfanget er fortsatt under behandling og kan settes tilbake
      expect(await store.restoreUnexecuted(other, othersOwn)).toBe(scope === "person");
      // et sveipet kort telles ikke på nytt, og et senere nei rører det ikke
      expect((await service.revokeAllDevices(scope === "person" ? request(w) : tenantRequest(w))).totals.confirmations_expired).toBe(0);
      expect(await store.decide(who, inFlight, "reject")).toBe(false);
    });
  }

  it("et signert klasse D-godkjenningsobjekt fra en tilbakekalt enhet er dødt (approverFor gir ingen godkjenner), og noncen er aldri forbrukt", async () => {
    const w = await world();
    const registry = new PgDeviceRegistry(app);
    const params = { reason: "test" };
    const approval = signApproval(w.keys.k1.privateKey, {
      tool_id: "owner_controls", action: "deactivate_kill_switch", parameters: params, tenant_id: w.t1, person_id: OWNER, approver_person_id: OWNER, approving_device_id: w.d.d1, nonce: `nonce-oc4a-${worlds}-0123456789`
    });
    const expected = { tool_id: "owner_controls", action: "deactivate_kill_switch", parameters: params, tenant_id: w.t1, person_id: OWNER };
    expect((await verifyApproval(approval, expected, registry, new Date())).valid).toBe(true);
    await service.revokeAllDevices(request(w));
    expect(await verifyApproval(approval, expected, registry, new Date())).toEqual({ valid: false, reason: "unknown_device" });
    expect((await admin.query("SELECT count(*)::int AS n FROM approvals WHERE nonce = $1", [approval.nonce])).rows[0].n).toBe(0);
  });
});

describe("G: samtidighet", () => {
  it("autorisasjon (nytt grant) mot revoke-all: etterpå finnes ingen levende grant for personen i tenanten, uansett rekkefølge", async () => {
    const w = await world();
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business') ON CONFLICT DO NOTHING", [`ms-${w.t1}`, w.t1]);
    const sessions = new SessionService(app);
    const identity = new IdentityService(app);
    const grants = new SessionGrantService(app);
    const devices = new DeviceService(app);
    const deps = { pool: app, sessions, identity, grants, devices };
    for (let i = 0; i < 6; i += 1) {
      const key = generateKeyPairSync("ed25519");
      const pem = pemOf(key);
      const id = `d-race-${worlds}-${i}`;
      await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, w.t1, OWNER, pem]);
      const [revoke, authorize] = await Promise.all([
        service.revokeAllDevices(request(w)),
        authorizeProvenDevice(deps, { person_id: OWNER, tenant_id: w.t1, device_id: id, memory_space: "business", channel: "web", auth_strength: "signed", proven_key_fingerprint: fingerprintPem(pem) })
      ]);
      expect(revoke.failed_tenants).toEqual([]);
      const live = (await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND person_id = $2 AND revoked_at IS NULL", [w.t1, OWNER])).rows[0].n as number;
      expect(live, `iterasjon ${i}: ${authorize.ok ? "grant utstedt og tilbakekalt" : "autorisasjon nektet"}`).toBe(0);
      expect(await revokedAt(id)).toBe(true);
    }
  });

  it("innrulling som har brukt en billett før revoke-all (radlås): den nye enheten blir med i tilbakekallingen; billetten er brukt først (rekkefølgen billetter -> enheter)", async () => {
    const w = await world();
    const n = numberOf(w);
    const holder = await admin.connect();
    const newDevice = `d-enroll-${n}`;
    try {
      // «Innrullingen»: bruker billetten OG setter inn enheten i SAMME transaksjon, og holder radlåsen på billetten.
      await holder.query("BEGIN");
      await holder.query("UPDATE device_enrollment_tickets SET consumed_at = now() WHERE ticket_id = $1 AND consumed_at IS NULL", [`tk-p-live-${n}`]);
      await holder.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [newDevice, w.t1, OWNER, pemOf(generateKeyPairSync("ed25519"))]);
      let settled = false;
      const revoke = service.revokeAllDevices(request(w)).then((r) => { settled = true; return r; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled, "revoke-all MÅ vente på billettens radlås (billetter behandles før enhetene)").toBe(false);
      await holder.query("COMMIT");
      const result = await revoke;
      expect(result.tenants[0]?.devices_revoked).toBe(3);
      expect(await revokedAt(newDevice)).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("to samtidige revoke-all for samme person gir samme sluttilstand som én (idempotent), uten vranglås", async () => {
    const w = await world();
    const results = await Promise.all([service.revokeAllDevices(request(w)), service.revokeAllDevices(request(w)), service.revokeAllDevices(request(w))]);
    expect(results.reduce((s, r) => s + r.totals.devices_revoked, 0)).toBe(2);
    expect(results.reduce((s, r) => s + r.totals.devices_already_revoked, 0)).toBe(4);
    for (const id of [w.d.d1, w.d.d2]) expect(await trustState(id)).toBe("revoked");
    expect((await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE tenant_id = $1 AND to_state = 'revoked'", [w.t1])).rows[0].n).toBe(2);
  });
});

describe("I: dry-run (NAS-CLI): alt utføres og rulles tilbake", () => {
  it("tallene er NØYAKTIG de samme som den ekte kjøringen, og ingenting blir værende (heller ikke revisjon, historikk eller billetter) - for alle tre omfang, også på tvers av organisasjoner", async () => {
    for (const patch of [{}, { scope: "person_all_orgs" as const }]) {
      const w = await world();
      const everything = [w.t1, w.t2, w.t3, w.t4];
      const before = await fingerprintAll(everything);
      const eventsBefore = (await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE tenant_id = ANY($1)", [everything])).rows[0].n as number;
      const dry = await service.revokeAllDevices(request(w, { ...patch, dry_run: true }));
      expect(dry.dry_run).toBe(true);
      expect(await fingerprintAll(everything), JSON.stringify(patch)).toBe(before);
      expect((await admin.query("SELECT count(*)::int AS n FROM device_trust_events WHERE tenant_id = ANY($1)", [everything])).rows[0].n).toBe(eventsBefore);
      const real = await service.revokeAllDevices(request(w, patch));
      expect(real.dry_run).toBe(false);
      expect(real.totals, JSON.stringify(patch)).toEqual(dry.totals);
      expect(real.tenants, JSON.stringify(patch)).toEqual(dry.tenants);
    }
    const w = await world();
    const before = await fingerprintAll([w.t1, w.t2]);
    const dryTenant = await service.revokeAllDevices({ ...tenantRequest(w), dry_run: true });
    expect(dryTenant.totals.devices_revoked).toBe(3);
    expect(await fingerprintAll([w.t1, w.t2])).toBe(before);
  });

  it("en dry-run for en ukjent person feiler som den ekte (PersonNotFoundError), en ugyldig dry_run-verdi avvises, og autoriteten kreves også for en dry-run", async () => {
    const w = await world();
    await expect(service.revokeAllDevices(request(w, { person_id: "p-finnes-ikke", dry_run: true }))).rejects.toBeInstanceOf(PersonNotFoundError);
    await expect(service.revokeAllDevices(request(w, { dry_run: "ja" as never }))).rejects.toMatchObject({ code: "dry_run_invalid" });
    await expect(service.revokeAllDevices(request(w, { actor_person_id: OTHER, person_id: OTHER, dry_run: true }))).rejects.toBeInstanceOf(OwnerControlUnauthorizedError);
  });
});

describe("H: begrenset blast radius og flagg-uavhengig tilbakekalling", () => {
  it("scope person i t1 rører aldri t2/t3/t4, og revoked_at er synkronisert med trust_state for alle berørte enheter (DB-vakten, ikke bare koden)", async () => {
    const w = await world();
    await service.revokeAllDevices(request(w));
    const rows = (await admin.query("SELECT device_id, (revoked_at IS NOT NULL) AS r, trust_state FROM devices WHERE tenant_id = ANY($1)", [[w.t1, w.t2, w.t3, w.t4]])).rows as Array<{ device_id: string; r: boolean; trust_state: string }>;
    for (const row of rows) expect(row.r, row.device_id).toBe(row.trust_state === "revoked");
    expect(rows.filter((r) => r.r).map((r) => r.device_id).sort()).toEqual([w.d.d1, w.d.d2].sort());
  });
});
