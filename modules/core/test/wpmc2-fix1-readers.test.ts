import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MEMBERSHIP_STATUSES, ORG_LIFECYCLE_STATES, evaluateMembershipUsability, orgLifecycleCapabilities, signApproval } from "@jarvis/contracts";
import {
  DeviceEnrollmentService, DeviceService, IdentityService, PgDeviceRegistry, SessionGrantService, USABLE_MEMBERSHIP_SQL, createEnrollmentTicket, createOrgWriteGate, createPool, listBusinessTenantIds, runMigrations,
  setBusinessTenantCatalogFilter, withTenantTransaction
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { verifyApproval } from "@jarvis/policy";

/**
 * WP-MC2 fiks-runde 1 (M1/F1 og M2b): ALLE lesere av medlemskap som avgjør tilgang følger medlemskap v2 (flagg PÅ), og flagg AV er nøyaktig main.
 *  A. flagg AV = main: klasse D-godkjenneren (`PgDeviceRegistry.approverFor`) og enhetsregistreringen kjører ORDRETT main-SQL og slipper fortsatt inn et suspendert/tilbakekalt/utløpt medlem og en arkivert organisasjon.
 *  B. flagg PÅ: samme to steder nekter (`unknown_device` / `unknown_membership`) for hvert ikke-brukbart medlemskap og hver organisasjon uten sesjoner; brukbare varianter virker som før.
 *  C. det DELTE SQL-fragmentet (`USABLE_MEMBERSHIP_SQL`) har nøyaktig samme grenser som `IdentityService.checkAuthorizationOn` (hele matrisen status x vindu x livssyklus, differensial).
 *  D. tenant-katalogen (`listBusinessTenantIds`) utelater (kun med et installert filter = flagg PÅ) organisasjoner som ikke har skrivetilgang; uten filter er den uendret; en feil i filteret utelater tenanten (fail closed).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-fix1r-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_f1r LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_f1r");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_f1r", password: "pw2" });
}, 300_000);

afterEach(() => {
  setBusinessTenantCatalogFilter(undefined);
});

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const squash = (sql: string): string => sql.replace(/\s+/g, " ").trim();

interface World { tenant: string; owner: string; requester: string; device: string; key: ReturnType<typeof generateKeyPairSync> }
interface WorldOptions {
  status?: string;
  validFrom?: string;
  validTo?: string;
  /** `undefined` = aktiv profil, `null` = ingen profil (ikke org-styrt), ellers livssyklus-tilstanden profilen opprettes i. */
  org?: string | null;
}

/** En business-tenant med en eier (status/vindu som oppgitt) som har en registrert enhet, en delegat som forespørrer, minnerom og (valgfritt) organisasjonsprofil i en gitt tilstand. */
async function world(opts: WorldOptions = {}): Promise<World> {
  seq += 1;
  const tenant = `t-f1r-${seq}`;
  const owner = `p-f1r-owner-${seq}`;
  const requester = `p-f1r-req-${seq}`;
  const device = `d-f1r-${seq}`;
  const key = generateKeyPairSync("ed25519");
  const status = opts.status ?? "active";
  const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ($2, $2)", [owner, requester]);
  await admin.query(
    `INSERT INTO person_tenants (person_id, tenant_id, role, org_roles, status, status_reason, valid_from, valid_to)
     VALUES ($1, $3, 'owner', '{owner}', $4, ${reason}, ${opts.validFrom ?? "NULL"}, ${opts.validTo ?? "NULL"}), ($2, $3, 'delegate', '{}', 'active', NULL, NULL, NULL)`,
    [owner, requester, tenant, status]
  );
  if (opts.org !== null) {
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${tenant}`, tenant, owner, opts.org ?? "active"]);
  }
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [device, tenant, owner, pem(key)]);
  return { tenant, owner, requester, device, key };
}

/** Håndskrevet fasit (uavhengig av TS-funksjonene): er eier-medlemskapet brukbart for en godkjenner/enhetsregistrering når flagget er PÅ? Kun aktiv status, innenfor vinduet, i en organisasjon som tar imot sesjoner (eller uten profil). */
const VARIANTS: ReadonlyArray<{ name: string; opts: WorldOptions; usable: boolean }> = [
  { name: "aktiv, uten vindu", opts: {}, usable: true },
  { name: "aktiv, innenfor vinduet", opts: { validFrom: "now() - interval '1 day'", validTo: "now() + interval '1 day'" }, usable: true },
  { name: "invited", opts: { status: "invited" }, usable: false },
  { name: "suspended", opts: { status: "suspended" }, usable: false },
  { name: "revoked", opts: { status: "revoked" }, usable: false },
  { name: "vinduet er utløpt", opts: { validFrom: "now() - interval '2 days'", validTo: "now() - interval '1 day'" }, usable: false },
  { name: "vinduet har ikke startet", opts: { validFrom: "now() + interval '1 day'" }, usable: false },
  { name: "organisasjonen er suspended (sesjoner tillatt)", opts: { org: "suspended" }, usable: true },
  { name: "organisasjonen er offboarding (sesjoner tillatt)", opts: { org: "offboarding" }, usable: true },
  { name: "organisasjonen er archived", opts: { org: "archived" }, usable: false },
  { name: "organisasjonen er delete_pending", opts: { org: "delete_pending" }, usable: false },
  { name: "organisasjonen er deleted", opts: { org: "deleted" }, usable: false },
  { name: "tenant uten profil (ikke org-styrt)", opts: { org: null }, usable: true }
];

async function approval(w: World, registry: PgDeviceRegistry): Promise<Awaited<ReturnType<typeof verifyApproval>>> {
  const parameters = { door: "front" };
  const signed = signApproval(w.key.privateKey, {
    tool_id: "tool-x", action: "do", parameters, tenant_id: w.tenant, person_id: w.requester, approver_person_id: w.owner, approving_device_id: w.device, nonce: "n".repeat(20), ttl_ms: 60_000
  });
  return verifyApproval(signed, { tool_id: "tool-x", action: "do", parameters, tenant_id: w.tenant, person_id: w.requester }, registry, new Date());
}

/** Registrerer SQL-en som kjøres mot en pool (alle klienter), uten å endre hva som kjøres. */
function recording(pool: pg.Pool): { pool: pg.Pool; sql: string[] } {
  const sql: string[] = [];
  const wrapClient = (client: pg.PoolClient): pg.PoolClient => new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "query") return (text: unknown, ...rest: unknown[]) => { sql.push(String(typeof text === "string" ? text : (text as { text: string }).text)); return (target.query as (...a: unknown[]) => unknown)(text, ...rest); };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const proxy = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "connect") return async () => wrapClient(await target.connect());
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  return { pool: proxy, sql };
}

const MAIN_APPROVER_SQL = squash(`SELECT d.public_key_pem, d.tenant_id, d.person_id, (pt.role = 'owner') AS is_owner
           FROM devices d
           JOIN person_tenants pt ON pt.person_id = d.person_id AND pt.tenant_id = d.tenant_id
          WHERE d.device_id = $1 AND d.tenant_id = $2 AND d.revoked_at IS NULL AND d.public_key_pem IS NOT NULL`);
const MAIN_ENROLL_MEMBERSHIP_SQL = "SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2";

async function enroll(w: World, membershipV2: boolean | undefined, pool: pg.Pool = app): Promise<Awaited<ReturnType<DeviceEnrollmentService["enroll"]>> & { new_device: string }> {
  const service = new DeviceEnrollmentService({ pool, devices: new DeviceService(app), grants: new SessionGrantService(app), ...(membershipV2 === undefined ? {} : { membershipV2 }) });
  const ticket = await createEnrollmentTicket(admin, { tenant_id: w.tenant, person_id: w.owner });
  const fresh = generateKeyPairSync("ed25519");
  const newDevice = `d-f1r-new-${(seq += 1)}`;
  const result = await service.enroll({ tenant_id: w.tenant, person_id: w.owner, device: { device_id: newDevice, public_key_pem: pem(fresh) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
  return { ...result, new_device: newDevice };
}

describe("A: flagg AV er main (ordrett SQL; ingen nye lesinger; atferden er uendret)", () => {
  it("approverFor kjører nøyaktig main-setningen (ingen status/vindu/livssyklus) og returnerer godkjenneren", async () => {
    const w = await world();
    const rec = recording(app);
    const approver = await new PgDeviceRegistry(rec.pool, w.tenant).approverFor(w.device, w.tenant);
    expect(approver).toMatchObject({ person_id: w.owner, tenant_id: w.tenant, is_owner: true });
    expect(rec.sql.map(squash).filter((s) => /FROM devices/.test(s))).toEqual([MAIN_APPROVER_SQL]);
    // et uttrykkelig `{}` (flagg AV fra main.ts) er det samme som ingen opsjon
    const rec2 = recording(app);
    await new PgDeviceRegistry(rec2.pool, w.tenant, {}).approverFor(w.device, w.tenant);
    expect(rec2.sql.map(squash).filter((s) => /FROM devices/.test(s))).toEqual([MAIN_APPROVER_SQL]);
  });

  it("hver variant (suspendert, tilbakekalt, utløpt, arkivert ...) er fortsatt en gyldig godkjenner: dette er main-atferden flagget bevarer", async () => {
    for (const variant of VARIANTS) {
      const w = await world(variant.opts);
      expect(await approval(w, new PgDeviceRegistry(app, w.tenant)), variant.name).toMatchObject({ valid: true });
    }
  });

  it("enhetsregistreringen leser kun medlemskapets eksistens (ordrett main-setning) og lykkes også for et suspendert, tilbakekalt og utløpt medlem og en arkivert organisasjon", async () => {
    const w0 = await world();
    const rec = recording(app);
    const first = await enroll(w0, undefined, rec.pool);
    expect(first).toMatchObject({ ok: true });
    expect(rec.sql.map(squash).filter((s) => /FROM person_tenants/.test(s))).toEqual([MAIN_ENROLL_MEMBERSHIP_SQL]);
    for (const name of ["suspended", "revoked", "vinduet er utløpt", "organisasjonen er archived"]) {
      const variant = VARIANTS.find((v) => v.name === name);
      if (variant === undefined) throw new Error(`mangler variant ${name}`);
      const w = await world(variant.opts);
      expect(await enroll(w, undefined), name).toMatchObject({ ok: true });
      expect(await enroll(await world(variant.opts), false), `${name} (membershipV2: false)`).toMatchObject({ ok: true });
    }
  });
});

describe("B: flagg PÅ - godkjenner og enhetsregistrering følger medlemskap v2", () => {
  it("approverFor/verifyApproval: ikke-brukbart medlemskap eller organisasjon uten sesjoner gir unknown_device; brukbare varianter er gyldige", async () => {
    for (const variant of VARIANTS) {
      const w = await world(variant.opts);
      const registry = new PgDeviceRegistry(app, w.tenant, { membershipV2: true });
      const outcome = await approval(w, registry);
      if (variant.usable) expect(outcome, variant.name).toMatchObject({ valid: true });
      else expect(outcome, variant.name).toEqual({ valid: false, reason: "unknown_device" });
      const direct = await registry.approverFor(w.device, w.tenant);
      expect(direct === undefined, `${variant.name}: approverFor`).toBe(!variant.usable);
    }
  });

  it("approverFor med PÅ legger det DELTE fragmentet til setningen (og kun det): ellers uendret", async () => {
    const w = await world();
    const rec = recording(app);
    await new PgDeviceRegistry(rec.pool, w.tenant, { membershipV2: true }).approverFor(w.device, w.tenant);
    const statements = rec.sql.map(squash).filter((s) => /FROM devices/.test(s));
    expect(statements).toHaveLength(1);
    expect(statements[0]).toBe(`${MAIN_APPROVER_SQL} AND ${squash(USABLE_MEMBERSHIP_SQL)}`);
  });

  it("enhetsregistrering: ikke-brukbart medlem nektes (unknown_membership) FØR noe skrives (ingen enhet, billetten er uforbrukt); brukbare varianter lykkes", async () => {
    for (const variant of VARIANTS) {
      const w = await world(variant.opts);
      const outcome = await enroll(w, true);
      if (variant.usable) {
        expect(outcome, variant.name).toMatchObject({ ok: true });
      } else {
        expect(outcome, variant.name).toMatchObject({ ok: false, reason: "unknown_membership" });
        expect((await admin.query("SELECT 1 FROM devices WHERE device_id = $1", [outcome.new_device])).rowCount, `${variant.name}: ingen enhet skrevet`).toBe(0);
        expect((await admin.query("SELECT 1 FROM device_enrollment_tickets WHERE tenant_id = $1 AND consumed_at IS NOT NULL", [w.tenant])).rowCount, `${variant.name}: billetten er uforbrukt`).toBe(0);
      }
    }
  });

  it("enhetsregistrering med PÅ kjører medlemsspørringen med det delte fragmentet", async () => {
    const w = await world();
    const rec = recording(app);
    await enroll(w, true, rec.pool);
    expect(rec.sql.map(squash).filter((s) => /FROM person_tenants/.test(s))).toEqual([`SELECT 1 FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${squash(USABLE_MEMBERSHIP_SQL)}`]);
  });
});

describe("C: det delte fragmentet har samme grenser som checkAuthorizationOn", () => {
  it("fragmentet er nøyaktig de fire betingelsene (håndskrevet): aktiv status, startet, ikke utløpt (eksklusiv øvre grense), og ingen organisasjon som ikke tar imot sesjoner", () => {
    const sql = squash(USABLE_MEMBERSHIP_SQL);
    expect(sql).toContain("pt.status = 'active'");
    expect(sql).toContain("(pt.valid_from IS NULL OR pt.valid_from <= now())");
    expect(sql).toContain("(pt.valid_to IS NULL OR pt.valid_to > now())");
    expect(sql).toContain("NOT EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = pt.tenant_id AND o.lifecycle_state NOT IN ('active', 'suspended', 'offboarding'))");
    expect(sql.split(" AND ").length).toBeGreaterThanOrEqual(4);
  });

  it("grensene er EKSAKTE: valid_from lik transaksjonstidspunktet er brukbart (<=), valid_to lik transaksjonstidspunktet er utløpt (øvre grense eksklusiv) - fragmentet og checkAuthorizationOn er enige", async () => {
    const identity = new IdentityService(app, { membershipV2: true });
    seq += 1;
    const tenant = `t-f1x-${seq}`;
    const starts = `p-f1x-from-${seq}`;
    const ends = `p-f1x-to-${seq}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
    for (const person of [starts, ends]) {
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
      await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [`d-${person}`, tenant, person]);
    }
    const out = await withTenantTransaction(app, tenant, async (c) => {
      // runtime-rollen har INSERT på person_tenants; `now()` er det SAMME tidspunktet i hele transaksjonen, så likhet er den eksakte grensen
      await c.query("INSERT INTO person_tenants (person_id, tenant_id, valid_from) VALUES ($1, $2, now())", [starts, tenant]);
      await c.query("INSERT INTO person_tenants (person_id, tenant_id, valid_to) VALUES ($1, $2, now())", [ends, tenant]);
      const viaFragment = async (person: string): Promise<boolean> => (await c.query(`SELECT 1 FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${USABLE_MEMBERSHIP_SQL}`, [person, tenant])).rowCount === 1;
      const viaIdentity = async (person: string): Promise<boolean> => ((await identity.checkAuthorizationOn(c, { person_id: person, tenant_id: tenant, memory_space: "business", device_id: `d-${person}` })) as { ok: boolean }).ok;
      return { fromFragment: await viaFragment(starts), toFragment: await viaFragment(ends), fromIdentity: await viaIdentity(starts), toIdentity: await viaIdentity(ends) };
    });
    expect(out).toEqual({ fromFragment: true, toFragment: false, fromIdentity: true, toIdentity: false });
  });

  it("hele matrisen status x vindu x livssyklus (4 x 4 x 7): fragmentet og checkAuthorizationOn (PÅ) avgjør likt, og begge samsvarer med de rene funksjonene", async () => {
    const identity = new IdentityService(app, { membershipV2: true });
    const windows: Array<[string, string, string]> = [
      ["ingen", "NULL", "NULL"],
      ["ikke startet", "now() + interval '1 day'", "NULL"],
      ["utløpt", "now() - interval '2 days'", "now() - interval '1 day'"],
      ["innenfor", "now() - interval '1 day'", "now() + interval '1 day'"]
    ];
    let cells = 0;
    for (const lifecycle of [null, ...ORG_LIFECYCLE_STATES]) {
      seq += 1;
      const tenant = `t-f1m-${seq}`;
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
      await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
      if (lifecycle !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, lifecycle]);
      for (const status of MEMBERSHIP_STATUSES) {
        for (const [windowName, from, to] of windows) {
          seq += 1;
          const person = `p-f1m-${seq}`;
          const device = `d-f1m-${seq}`;
          const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
          await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
          await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, status, status_reason, valid_from, valid_to) VALUES ($1, $2, $3, ${reason}, ${from}, ${to})`, [person, tenant, status]);
          await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [device, tenant, person]);
          const viaFragment = (await withTenantTransaction(app, tenant, (c) => c.query(`SELECT 1 FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${USABLE_MEMBERSHIP_SQL}`, [person, tenant]))).rowCount === 1;
          const viaIdentity = (await withTenantTransaction(app, tenant, (c) => identity.checkAuthorizationOn(c, { person_id: person, tenant_id: tenant, memory_space: "business", device_id: device }))) as { ok: boolean };
          const row = (await admin.query("SELECT valid_from, valid_to, now() AS db_now FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [person, tenant])).rows[0] as { valid_from: Date | null; valid_to: Date | null; db_now: Date };
          const pure = evaluateMembershipUsability({ status, valid_from: row.valid_from, valid_to: row.valid_to }, row.db_now).usable && (lifecycle === null || orgLifecycleCapabilities(lifecycle).sessions_allowed);
          const cell = `${lifecycle ?? "ingen profil"} / ${status} / ${windowName}`;
          expect(viaFragment, `${cell}: fragment`).toBe(viaIdentity.ok);
          expect(viaFragment, `${cell}: ren funksjon`).toBe(pure);
          cells += 1;
        }
      }
    }
    expect(cells).toBe(4 * 4 * 7);
  });
});

describe("D: tenant-katalogen filtrerer på livssyklus kun når et filter er installert (flagg PÅ)", () => {
  async function orgTenants(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const state of [...ORG_LIFECYCLE_STATES, "uten-profil"]) {
      const w = await world({ org: state === "uten-profil" ? null : state });
      out[state] = w.tenant;
    }
    return out;
  }
  const mine = (ids: string[], tenants: Record<string, string>): string[] => ids.filter((id) => Object.values(tenants).includes(id)).sort();

  it("uten filter (flagg AV): alle business-tenants, uansett livssyklus (main)", async () => {
    const tenants = await orgTenants();
    const ids = await listBusinessTenantIds(app, 1000);
    expect(mine(ids, tenants)).toEqual(Object.values(tenants).sort());
  });

  it("med skriveportens filter (flagg PÅ): suspended, offboarding, archived, delete_pending og deleted utelates; active og tenant uten profil tas med", async () => {
    const tenants = await orgTenants();
    const gate = createOrgWriteGate(app);
    setBusinessTenantCatalogFilter(async (tenantId) => !(await gate(tenantId)).denied);
    const ids = await listBusinessTenantIds(app, 1000);
    expect(mine(ids, tenants)).toEqual([tenants["active"], tenants["uten-profil"]].sort());
    // åpnes organisasjonen igjen, tas den med igjen (ingen cache)
    setBusinessTenantCatalogFilter(undefined);
    expect(mine(await listBusinessTenantIds(app, 1000), tenants)).toEqual(Object.values(tenants).sort());
  });

  it("filteret leses ferskt ved hvert kall, og en feil i filteret utelater tenanten (fail closed) uten å velte kallet", async () => {
    const tenants = await orgTenants();
    const calls: string[] = [];
    setBusinessTenantCatalogFilter(async (tenantId) => {
      calls.push(tenantId);
      if (tenantId === tenants["active"]) throw new Error("filteret feilet");
      return true;
    });
    const ids = await listBusinessTenantIds(app, 1000);
    expect(ids).not.toContain(tenants["active"]);
    expect(mine(ids, tenants)).toEqual(Object.values(tenants).filter((t) => t !== tenants["active"]).sort());
    expect(calls).toContain(tenants["active"]);
  });

  it("filteret endrer verken rekkefølge eller grense-semantikk for tenants som tas med (samme `ORDER BY tenant_id`)", async () => {
    const tenants = await orgTenants();
    setBusinessTenantCatalogFilter(async () => true);
    const filtered = await listBusinessTenantIds(app, 1000);
    setBusinessTenantCatalogFilter(undefined);
    const plain = await listBusinessTenantIds(app, 1000);
    expect(filtered).toEqual(plain);
    expect(mine(plain, tenants).length).toBe(Object.keys(tenants).length);
  });
});
