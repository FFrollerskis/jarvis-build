import { generateKeyPairSync } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateMembershipUsability, orgLifecycleCapabilities, ORG_LIFECYCLE_STATES, MEMBERSHIP_STATUSES } from "@jarvis/contracts";
import {
  DeviceService, IdentityService, SessionGrantService, SessionService, authorizeProvenDevice, createPool, runMigrations, withTenantTransaction, type DeviceAuthorityDeps
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K3: `IdentityService.checkAuthorizationOn` bak JARVIS_MC_MEMBERSHIP_V2 (flagget gis som konstruktørvalg `membershipV2`).
 *  A. flagg AV = main: NØYAKTIG de samme tre SQL-setningene (ordrett), og status/gyldighet/livssyklus leses ALDRI (en suspendert, utløpt eller arkivert person slipper fortsatt inn, som i dag).
 *  B. flagg PÅ: kun aktivt, gyldig medlemskap i en organisasjon som tar imot sesjoner; hele matrisen status x vindu x livssyklus mot de rene funksjonene (differensial TS <-> SQL).
 *  C. avslaget bruker SAMME reason (`unknown_membership`) som i dag (ingen ny kontraktverdi) - detaljen står kun i revisjonen.
 *  D. rekkefølgen er uendret (medlemskap, så enhet, så minnerom) og en tenant UTEN profil er upåvirket (personlige tenants).
 *  E. veien via authorizeProvenDevice: avslag før noen sesjon/grant skrives, med detalj i revisjonen.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let off: IdentityService;
let on: IdentityService;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-id-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_id LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_id");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_id", password: "pw2" });
  off = new IdentityService(app);
  on = new IdentityService(app, { membershipV2: true });
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface World { tenant: string; person: string; device: string }

/** En tenant med et medlem (status/vindu/livssyklus som oppgitt), en gyldig enhet og et personlig minnerom: alt annet enn det som testes er i orden. */
async function world(opts: { status?: string; validFrom?: string; validTo?: string; lifecycle?: string | null; kind?: "business" | "person" } = {}): Promise<World> {
  seq += 1;
  const tenant = `t-mc2-id-${seq}`;
  const person = `p-mc2-id-${seq}`;
  const device = `d-mc2-id-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, opts.kind ?? "business"]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  const status = opts.status ?? "active";
  const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
  await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, status, status_reason, valid_from, valid_to) VALUES ($1, $2, $3, ${reason}, ${opts.validFrom ?? "NULL"}, ${opts.validTo ?? "NULL"})`, [person, tenant, status]);
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${tenant}`, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [device, tenant, person]);
  if (opts.lifecycle !== null && opts.lifecycle !== undefined) {
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, opts.lifecycle]);
  }
  return { tenant, person, device };
}

const input = (w: World): { person_id: string; tenant_id: string; memory_space: "personal"; device_id: string } => ({ person_id: w.person, tenant_id: w.tenant, memory_space: "personal", device_id: w.device });
const check = (service: IdentityService, w: World): Promise<unknown> => withTenantTransaction(app, w.tenant, (client) => service.checkAuthorizationOn(client, input(w)));

describe("A: flagg AV er main (ordrett SQL, ingen lesing av status/gyldighet/livssyklus)", () => {
  const MAIN_SQL = [
    "SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2",
    "SELECT 1 FROM devices WHERE device_id = $1 AND tenant_id = $2 AND person_id = $3 AND revoked_at IS NULL",
    "SELECT memory_space_id FROM memory_spaces WHERE tenant_id = $1 AND space = $2"
  ];

  async function recorded(service: IdentityService, w: World): Promise<{ result: unknown; sql: string[] }> {
    const sql: string[] = [];
    const result = await withTenantTransaction(app, w.tenant, async (client) => {
      const spy = new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === "query") return (text: unknown, ...rest: unknown[]) => { sql.push(String(typeof text === "string" ? text : (text as { text: string }).text)); return (target.query as (...a: unknown[]) => unknown)(text, ...rest); };
          return Reflect.get(target, prop, receiver);
        }
      });
      return service.checkAuthorizationOn(spy as pg.PoolClient, input(w));
    });
    return { result, sql };
  }

  it("gyldig sak: nøyaktig de tre main-setningene i main-rekkefølgen (medlemskap, enhet, minnerom)", async () => {
    const w = await world();
    expect(await recorded(off, w)).toEqual({ result: { ok: true }, sql: MAIN_SQL });
  });

  it("uten flagg i konstruktøren, med {} og med membershipV2: false/undefined er resultatet og setningene de samme", async () => {
    const w = await world();
    for (const service of [new IdentityService(app), new IdentityService(app, {}), new IdentityService(app, { membershipV2: false }), new IdentityService(app, { membershipV2: undefined })]) {
      expect(await recorded(service, w)).toEqual({ result: { ok: true }, sql: MAIN_SQL });
    }
  });

  it("ukjent medlemskap stopper etter den ENE medlemskapssetningen (som main), enhet/minnerom følger kun når foregående er i orden", async () => {
    const w = await world();
    const stranger = { ...w, person: "p-finnes-ikke" };
    expect(await recorded(off, stranger)).toEqual({ result: { ok: false, reason: "unknown_membership" }, sql: [MAIN_SQL[0]] });
    expect(await recorded(off, { ...w, device: "d-finnes-ikke" })).toEqual({ result: { ok: false, reason: "unknown_device" }, sql: MAIN_SQL.slice(0, 2) });
  });

  it("flagg AV leser ALDRI status, gyldighet eller livssyklus: suspendert, tilbakekalt, utløpt, ikke startet og arkivert organisasjon slipper fortsatt inn (som i dag)", async () => {
    const cases: Array<Parameters<typeof world>[0]> = [
      { status: "suspended" }, { status: "revoked" }, { status: "invited" },
      { validTo: "now() - interval '1 hour'" }, { validFrom: "now() + interval '1 hour'" },
      { lifecycle: "archived" }, { lifecycle: "deleted" }, { lifecycle: "delete_pending" }, { lifecycle: "suspended" }, { lifecycle: "offboarding" }
    ];
    for (const c of cases) {
      const w = await world(c);
      expect(await check(off, w), JSON.stringify(c)).toEqual({ ok: true });
    }
  });

  it("flagg AV: avslaget fra resolveIdentity skriver samme audit-rad som main (ingen detalj i payload)", async () => {
    const w = await world();
    const r = await off.resolveIdentity({ ...input(w), person_id: "p-finnes-ikke", memory_space: "personal", session_id: "s-off", channel: "web", auth_strength: "active" });
    expect(r).toEqual({ ok: false, reason: "unknown_membership" });
    const row = (await admin.query("SELECT type, decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND session_id = 's-off'", [w.tenant])).rows;
    expect(row).toEqual([{ type: "identity.denied", decision: "DENY", reason: "unknown_membership", payload: {} }]);
  });
});

describe("B: flagg PÅ - kun aktivt, gyldig medlemskap i en organisasjon som tar imot sesjoner", () => {
  it("aktivt medlemskap uten profil (personlig/ikke org-styrt tenant) og med aktiv profil slipper inn", async () => {
    expect(await check(on, await world({ kind: "person" }))).toEqual({ ok: true });
    expect(await check(on, await world({ lifecycle: null }))).toEqual({ ok: true });
    expect(await check(on, await world({ lifecycle: "active" }))).toEqual({ ok: true });
    expect(await check(on, await world({ validFrom: "now() - interval '1 hour'", validTo: "now() + interval '1 hour'", lifecycle: "active" }))).toEqual({ ok: true });
  });

  it("hver ikke-aktive status nektes med reason unknown_membership (invited, suspended, revoked)", async () => {
    for (const status of ["invited", "suspended", "revoked"]) {
      expect(await check(on, await world({ status })), status).toEqual({ ok: false, reason: "unknown_membership", detail: `membership_${status}` });
    }
  });

  it("utløpt og ikke-startet vindu nektes; åpen i begge ender slipper inn", async () => {
    expect(await check(on, await world({ validTo: "now() - interval '1 second'" }))).toEqual({ ok: false, reason: "unknown_membership", detail: "membership_expired" });
    expect(await check(on, await world({ validFrom: "now() + interval '1 hour'" }))).toEqual({ ok: false, reason: "unknown_membership", detail: "membership_not_started" });
    expect(await check(on, await world({ validFrom: "now() - interval '1 hour'" }))).toEqual({ ok: true });
    expect(await check(on, await world({ validTo: "now() + interval '1 hour'" }))).toEqual({ ok: true });
  });

  it("grensene: valid_from er INKLUSIV og valid_to er EKSKLUSIV (samme transaksjonstid i databasen)", async () => {
    const w = await world();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE person_tenants SET valid_from = now() WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      expect(await on.checkAuthorizationOn(c, input(w)), "valid_from = nå er startet").toEqual({ ok: true });
      await c.query("UPDATE person_tenants SET valid_from = NULL, valid_to = now() WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
      expect(await on.checkAuthorizationOn(c, input(w)), "valid_to = nå er utløpt").toEqual({ ok: false, reason: "unknown_membership", detail: "membership_expired" });
    } finally {
      await c.query("ROLLBACK").catch(() => undefined); // aldri la en åpen transaksjon lekke tilbake til poolen (selv når en påstand feiler)
      c.release();
    }
  });

  it("organisasjonens livssyklus: active/suspended/offboarding tar imot sesjoner; archived/delete_pending/deleted gjør ikke", async () => {
    for (const state of ORG_LIFECYCLE_STATES) {
      const w = await world({ lifecycle: state });
      const expected = orgLifecycleCapabilities(state).sessions_allowed ? { ok: true } : { ok: false, reason: "unknown_membership", detail: `org_${state}` };
      expect(await check(on, w), state).toEqual(expected);
    }
  });

  it("DIFFERENSIAL: hele matrisen status x vindu x livssyklus gir NØYAKTIG det de rene TS-funksjonene sier (databasen er klokken)", async () => {
    const windows: Array<{ label: string; from: string | undefined; to: string | undefined; fromDate: (now: Date) => Date | null; toDate: (now: Date) => Date | null }> = [
      { label: "åpen", from: undefined, to: undefined, fromDate: () => null, toDate: () => null },
      { label: "pågår", from: "now() - interval '2 hours'", to: "now() + interval '2 hours'", fromDate: (n) => new Date(n.getTime() - 7_200_000), toDate: (n) => new Date(n.getTime() + 7_200_000) },
      { label: "utløpt", from: "now() - interval '2 hours'", to: "now() - interval '1 hour'", fromDate: (n) => new Date(n.getTime() - 7_200_000), toDate: (n) => new Date(n.getTime() - 3_600_000) },
      { label: "ikke startet", from: "now() + interval '1 hour'", to: "now() + interval '2 hours'", fromDate: (n) => new Date(n.getTime() + 3_600_000), toDate: (n) => new Date(n.getTime() + 7_200_000) },
      { label: "kun slutt i fremtid", from: undefined, to: "now() + interval '1 hour'", fromDate: () => null, toDate: (n) => new Date(n.getTime() + 3_600_000) },
      { label: "kun start i fortid", from: "now() - interval '1 hour'", to: undefined, fromDate: (n) => new Date(n.getTime() - 3_600_000), toDate: () => null }
    ];
    let compared = 0;
    for (const status of MEMBERSHIP_STATUSES) {
      for (const win of windows) {
        for (const lifecycle of [null, ...ORG_LIFECYCLE_STATES]) {
          const w = await world({ status, ...(win.from !== undefined ? { validFrom: win.from } : {}), ...(win.to !== undefined ? { validTo: win.to } : {}), lifecycle });
          const now = new Date();
          const usability = evaluateMembershipUsability({ status, valid_from: win.fromDate(now), valid_to: win.toDate(now) }, now);
          const sessionsOk = lifecycle === null || orgLifecycleCapabilities(lifecycle).sessions_allowed;
          const expected = !usability.usable ? { ok: false, reason: "unknown_membership", detail: usability.detail } : !sessionsOk ? { ok: false, reason: "unknown_membership", detail: `org_${lifecycle}` } : { ok: true };
          expect(await check(on, w), `${status}/${win.label}/${lifecycle}`).toEqual(expected);
          compared += 1;
        }
      }
    }
    expect(compared).toBe(4 * 6 * 7);
  }, 180_000);

  it("medlemskap er sjekket FØR enhet og minnerom (samme rekkefølge som main): suspendert + ukjent enhet gir unknown_membership; gyldig medlem + ukjent enhet gir unknown_device", async () => {
    const w = await world({ status: "suspended" });
    expect(await check(on, { ...w, device: "d-finnes-ikke" })).toMatchObject({ ok: false, reason: "unknown_membership" });
    const v = await world();
    expect(await check(on, { ...v, device: "d-finnes-ikke" })).toEqual({ ok: false, reason: "unknown_device" });
    await admin.query("UPDATE devices SET revoked_at = now(), revoked_reason = 'test' WHERE device_id = $1", [v.device]);
    expect(await check(on, v)).toEqual({ ok: false, reason: "unknown_device" });
    const noSpace = await world();
    await admin.query("DELETE FROM memory_spaces WHERE tenant_id = $1", [noSpace.tenant]);
    expect(await check(on, noSpace)).toEqual({ ok: false, reason: "unknown_memory_space" });
  });

  it("en ANNEN tenants profil/medlemskap påvirker ikke avgjørelsen (RLS: kun egen tenant leses)", async () => {
    const good = await world();
    const bad = await world({ lifecycle: "archived", status: "suspended" });
    expect(await check(on, good)).toEqual({ ok: true });
    expect(await check(on, bad)).toMatchObject({ ok: false });
    // en person som er suspendert i den ene tenanten er fortsatt gyldig medlem i en annen
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc2-id-multi', 'm', 'business')");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, 't-mc2-id-multi')", [bad.person]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-multi', 't-mc2-id-multi', 'personal')");
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('d-multi', 't-mc2-id-multi', $1, 'web')", [bad.person]);
    expect(await withTenantTransaction(app, "t-mc2-id-multi", (c) => on.checkAuthorizationOn(c, { person_id: bad.person, tenant_id: "t-mc2-id-multi", memory_space: "personal", device_id: "d-multi" }))).toEqual({ ok: true });
  });
});

describe("C: revisjonen bærer detaljen, kontrakten gjør det ikke", () => {
  it("resolveIdentity (flagg PÅ): avslag gir identity.denied med reason unknown_membership og payload.detail; godkjenning gir identity.resolved uten detalj", async () => {
    const w = await world({ status: "suspended" });
    const denied = await on.resolveIdentity({ ...input(w), session_id: "s-on-denied", channel: "web", auth_strength: "active" });
    expect(denied).toEqual({ ok: false, reason: "unknown_membership" });
    expect((await admin.query("SELECT type, decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND session_id = 's-on-denied'", [w.tenant])).rows)
      .toEqual([{ type: "identity.denied", decision: "DENY", reason: "unknown_membership", payload: { detail: "membership_suspended" } }]);
    const org = await world({ lifecycle: "archived" });
    await on.resolveIdentity({ ...input(org), session_id: "s-on-org", channel: "web", auth_strength: "active" });
    expect((await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND session_id = 's-on-org'", [org.tenant])).rows).toEqual([{ payload: { detail: "org_archived" } }]);
    const ok = await world();
    const allowed = await on.resolveIdentity({ ...input(ok), session_id: "s-on-ok", channel: "web", auth_strength: "active" });
    expect(allowed).toMatchObject({ ok: true });
    expect((await admin.query("SELECT type, decision, payload FROM audit_events WHERE tenant_id = $1 AND session_id = 's-on-ok'", [ok.tenant])).rows).toEqual([{ type: "identity.resolved", decision: "ALLOW", payload: {} }]);
  });

  it("detaljen er aldri en del av kontrakten: resultatet fra resolveIdentity har kun ok og reason", async () => {
    const w = await world({ status: "revoked" });
    const r = await on.resolveIdentity({ ...input(w), session_id: "s-on-shape", channel: "web", auth_strength: "active" });
    expect(Object.keys(r).sort()).toEqual(["ok", "reason"]);
  });
});

describe("F: manglende medlemskapsrad er fail-closed OGSÅ når enhet og minnerom finnes (fiks-runde 1, M60)", () => {
  it("en person med registrert enhet og minnerom men UTEN medlemskapsrad nektes med unknown_membership, både med flagg PÅ og AV (medlemskapet leses først; ingen rad slipper aldri videre til enhets-/minnerom-sjekken)", async () => {
    const w = await world();
    expect(await check(on, w)).toEqual({ ok: true });
    expect(await check(off, w)).toEqual({ ok: true });
    // medlemskapet fjernes (erasure/admin-opprydding); enhet og minnerom blir stående
    await admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [w.person, w.tenant]);
    expect((await admin.query("SELECT 1 FROM devices WHERE device_id = $1", [w.device])).rowCount).toBe(1);
    expect((await admin.query("SELECT 1 FROM memory_spaces WHERE tenant_id = $1", [w.tenant])).rowCount).toBe(1);
    expect(await check(on, w)).toEqual({ ok: false, reason: "unknown_membership" });
    expect(await check(off, w)).toEqual({ ok: false, reason: "unknown_membership" });
  });
});

describe("E: authorizeProvenDevice med flagg PÅ", () => {
  it("suspendert medlem: avslag FØR noen sesjon/grant skrives; revisjonen bærer detaljen; flagg AV (main) går videre til nøkkelkontrollen", async () => {
    const w = await world({ status: "suspended" });
    const deps = (identity: IdentityService): DeviceAuthorityDeps => ({ pool: app, sessions: new SessionService(app), identity, grants: new SessionGrantService(app), devices: new DeviceService(app) });
    const request = { person_id: w.person, tenant_id: w.tenant, device_id: w.device, memory_space: "personal" as const, channel: "web" as const, auth_strength: "signed" as const, proven_key_fingerprint: "fp" };
    const outcome = await authorizeProvenDevice(deps(on), request);
    expect(outcome).toEqual({ ok: false, reason: "unknown_membership" });
    expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [w.tenant])).rows[0]).toEqual({ n: 0 });
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.tenant])).rows[0]).toEqual({ n: 0 });
    expect((await admin.query("SELECT type, decision, reason, payload FROM audit_events WHERE tenant_id = $1", [w.tenant])).rows)
      .toEqual([{ type: "identity.denied", decision: "DENY", reason: "unknown_membership", payload: { detail: "membership_suspended" } }]);
    // flagg AV: membership passerer (main) og avslaget kommer først fra nøkkelkontrollen (enheten har ingen nøkkel)
    const offOutcome = await authorizeProvenDevice(deps(off), request);
    expect(offOutcome).toEqual({ ok: false, reason: "device_authority_revoked" });
  });

  it("aktivt medlem: veien er uendret (en enhet uten registrert nøkkel gir device_authority_revoked, som i dag), også med flagg PÅ", async () => {
    const w = await world();
    const keys = generateKeyPairSync("ed25519");
    expect(keys.publicKey.type).toBe("public");
    const outcome = await authorizeProvenDevice({ pool: app, sessions: new SessionService(app), identity: on, grants: new SessionGrantService(app), devices: new DeviceService(app) },
      { person_id: w.person, tenant_id: w.tenant, device_id: w.device, memory_space: "personal", channel: "web", auth_strength: "signed", proven_key_fingerprint: "fp" });
    expect(outcome).toEqual({ ok: false, reason: "device_authority_revoked" });
  });
});
