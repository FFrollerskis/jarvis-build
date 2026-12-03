import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OrgLifecycleService, createPool, listBusinessTenantIds, provisionBusinessTenant, runMigrations, setBusinessTenantCatalogFilter, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 fiks-runde 2 (delta-review A D1/D2/D3 og B N1/N3, overlevende mutanter), mot EKTE Postgres:
 *  A. `pg_temp`-skygging: en kompromittert runtime kan ikke skjule `pg_roles`, `organizations`, `org_lifecycle_events` og `tenants` med temp-tabeller og slippe forbi INSERT-vaktene (fast `search_path`, pg_temp sist).
 *  B. rolledeteksjon i vaktene: en rolle med BYPASSRLS uten SUPERUSER er fritatt, en superbruker-ØKT som bytter til runtime-rollen (SET ROLE) er vaktet, og en NOSUPERUSER-admin kan gjøre flere overganger (egne transaksjoner og samme transaksjon).
 *  C. tidslinjen: `occurred_at` er innsettingsøyeblikket (`clock_timestamp()`), så den følger radlåsens rekkefølge også når to overganger overlapper.
 *  D. en 23514 fra de strengere jurisdiksjons-/registreringsnummer-CHECK-ene blir den typede `legal_identity_invalid` (uten rester).
 *  E. en gjentatt standard provisjonering mot en profil uten eier (bakfylling) er en lovlig gjentakelse.
 *  F. tenant-katalogen uten filter (flagg AV) avkortes ikke ved 100; filteret logger feil separat og varsler når det tømmer katalogen.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let nonSuperAdmin: pg.Pool;
let bypassAdmin: pg.Pool;
let port = 0;
let seq = 0;
const OWNER_T = "tenant-f2g-owner";
const OWNER_P = "person-f2g-owner";
const owner = { owner_person_id: OWNER_P, owner_tenant_id: OWNER_T };
const ON = { via: "cli" as const, membershipV2: true };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-fix2g-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  // runtime-rollen (NOSUPERUSER, NOBYPASSRLS), en «admin» uten SUPERUSER (kan oppdatere profilen, men er vaktet) og en admin med BYPASSRLS uten SUPERUSER
  await admin.query("CREATE ROLE jarvis_wpmc2_f2a LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_f2a");
  await admin.query("CREATE ROLE jarvis_wpmc2_f2n LOGIN PASSWORD 'pw3' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_f2n");
  await admin.query("GRANT UPDATE ON organizations TO jarvis_wpmc2_f2n");
  await admin.query("CREATE ROLE jarvis_wpmc2_f2b LOGIN PASSWORD 'pw4' NOSUPERUSER BYPASSRLS");
  await admin.query("GRANT USAGE ON SCHEMA public TO jarvis_wpmc2_f2b");
  await admin.query("GRANT ALL ON ALL TABLES IN SCHEMA public TO jarvis_wpmc2_f2b");
  app = createPool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_wpmc2_f2a", password: "pw2" });
  nonSuperAdmin = createPool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_wpmc2_f2n", password: "pw3" });
  bypassAdmin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_wpmc2_f2b", password: "pw4" });
  bypassAdmin.on("error", () => undefined);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${OWNER_T}', 'Eier', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER_P}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER_P}', '${OWNER_T}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-f2g-owner', '${OWNER_T}', 'personal');
  `);
}, 300_000);

afterAll(async () => {
  setBusinessTenantCatalogFilter(undefined);
  await bypassAdmin?.end();
  await nonSuperAdmin?.end();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

afterEach(() => {
  setBusinessTenantCatalogFilter(undefined);
  vi.restoreAllMocks();
});

const next = (prefix: string): string => `${prefix}-${(seq += 1)}`;
const errorOf = async (promise: Promise<unknown>): Promise<{ code?: string; message: string } | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return { ...((error as { code?: string }).code !== undefined ? { code: (error as { code: string }).code } : {}), message: (error as Error).message };
  }
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Forretningstenant med en eier-person (admin-vei), uten profil. */
async function tenantOnly(): Promise<{ tenant: string; person: string }> {
  const tenant = next("t-f2g");
  const person = next("p-f2g");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', '{owner}')", [person, tenant]);
  return { tenant, person };
}
/** Tenant med aktiv profil og opprettelseshendelse (admin-vei). */
async function activeOrg(): Promise<{ tenant: string; person: string }> {
  const t = await tenantOnly();
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, $2, $3)", [next("org-f2g"), t.tenant, t.person]);
  await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, NULL, 'active', 'system', 'start')", [next("ev-f2g"), t.tenant]);
  return t;
}

describe("A: pg_temp-skygging av vaktenes tabellreferanser (delta-review A D1)", () => {
  it("begge INSERT-vaktene har fast search_path med pg_temp sist (pinner fiksen mot at den fjernes)", async () => {
    const rows = (await admin.query<{ proname: string; proconfig: string[] | null; prosecdef: boolean }>(
      "SELECT proname, proconfig, prosecdef FROM pg_proc WHERE proname IN ('jarvis_org_insert_guard', 'jarvis_org_lifecycle_events_insert_guard') ORDER BY proname"
    )).rows;
    expect(rows.map((r) => r.proname)).toEqual(["jarvis_org_insert_guard", "jarvis_org_lifecycle_events_insert_guard"]);
    for (const row of rows) {
      expect(row.proconfig, row.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      expect(row.prosecdef, `${row.proname} er INVOKER (ingen ny SECURITY DEFINER)`).toBe(false);
    }
  });

  /** Kjører angrepet i en egen runtime-forbindelse; temp-tabellene dør med transaksjonen og poolen (påvirker aldri andre tester). */
  async function attack(kind: "pg_roles_org" | "pg_roles_events" | "shadow_tables_events"): Promise<{ result: { code?: string; message: string } | null; stored: Array<Record<string, unknown>> }> {
    const t = await activeOrg();
    const other = await tenantOnly();
    const pool = createPool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_wpmc2_f2a", password: "pw2" });
    const client = await pool.connect();
    let result: { code?: string; message: string } | null = null;
    let target = t.tenant;
    try {
      await client.query("BEGIN");
      if (kind === "pg_roles_org") {
        target = (await tenantOnly()).tenant;
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [target]);
        await client.query("CREATE TEMP TABLE pg_roles (rolname name, rolsuper boolean, rolbypassrls boolean) ON COMMIT DROP");
        await client.query("INSERT INTO pg_roles VALUES (current_user, true, true)");
        result = await errorOf(client.query("INSERT INTO public.organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', 'deleted')", [next("org-f2g"), target]));
      } else {
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t.tenant]);
        if (kind === "pg_roles_events") {
          await client.query("CREATE TEMP TABLE pg_roles (rolname name, rolsuper boolean, rolbypassrls boolean) ON COMMIT DROP");
          await client.query("INSERT INTO pg_roles VALUES (current_user, true, true)");
        } else {
          await client.query("CREATE TEMP TABLE organizations (tenant_id text, lifecycle_state text) ON COMMIT DROP");
          await client.query("INSERT INTO pg_temp.organizations VALUES ($1, 'delete_pending')", [t.tenant]);
          await client.query("CREATE TEMP TABLE org_lifecycle_events (tenant_id text, to_state text, occurred_at timestamptz, event_id text) ON COMMIT DROP");
          await client.query("INSERT INTO pg_temp.org_lifecycle_events VALUES ($1, 'archived', now(), 'fake-prev')", [t.tenant]);
          await client.query("CREATE TEMP TABLE tenants (tenant_id text) ON COMMIT DROP");
          await client.query("INSERT INTO pg_temp.tenants VALUES ($1)", [t.tenant]);
        }
        result = await errorOf(client.query(
          "INSERT INTO public.org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, occurred_at, txid) VALUES ($1, $2, 'archived', 'delete_pending', 'owner', $3, 'forged', now() - interval '400 days', 7)",
          [next("ev-f2g"), t.tenant, other.person]
        ));
      }
      await client.query(result === null ? "COMMIT" : "ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
    }
    const stored = kind === "pg_roles_org"
      ? (await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [target])).rows
      : (await admin.query("SELECT from_state, to_state, actor_kind, actor_person_id, txid = 7 AS fake_txid FROM org_lifecycle_events WHERE tenant_id = $1 AND reason = 'forged'", [t.tenant])).rows;
    return { result, stored };
  }

  it("angrep 1: temp-tabell `pg_roles` som sier at runtime er superbruker slipper IKKE en `deleted`-profil forbi organizations-vakten", async () => {
    const a = await attack("pg_roles_org");
    expect(a.result?.code).toBe("23514");
    expect(a.result?.message).toMatch(/org_insert_not_active/);
    expect(a.stored).toEqual([]);
  });

  it("angrep 2: temp-tabell `pg_roles` slipper IKKE en forfalsket, bakdatert hendelse (falsk txid, fremmed aktør) forbi hendelsesvakten", async () => {
    const b = await attack("pg_roles_events");
    expect(b.result?.code).toBe("23514");
    expect(b.result?.message).toMatch(/org_event_state_mismatch|org_event_chain_broken/);
    expect(b.stored).toEqual([]);
  });

  it("angrep 3: temp-tabeller som skygger `organizations`, `org_lifecycle_events` og `tenants` («forrige hendelse» og «profilens tilstand») slipper IKKE forfalskningen forbi vakten", async () => {
    const c = await attack("shadow_tables_events");
    expect(c.result?.code).toBe("23514");
    expect(c.result?.message).toMatch(/org_event_state_mismatch|org_event_chain_broken/);
    expect(c.stored).toEqual([]);
  });

  it("de legitime banene virker fortsatt: runtime oppretter aktiv profil + første hendelse, og en superbruker kan sette inn en arkivert profil (restore/bakfylling)", async () => {
    const t = await tenantOnly();
    const legit = await errorOf(withTenantTransaction(app, t.tenant, async (c) => {
      await c.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, 'x')", [next("org-f2g"), t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, NULL, 'active', 'owner', $3, 'start')", [next("ev-f2g"), t.tenant, t.person]);
    }));
    expect(legit).toBeNull();
    const t2 = await tenantOnly();
    expect(await errorOf(admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', 'archived')", [next("org-f2g"), t2.tenant]))).toBeNull();
  });
});

describe("B: rolledeteksjon i INSERT-vaktene (delta-review A D2: D03/D04/D06/D09, B S01/S02)", () => {
  it("en rolle med BYPASSRLS men uten SUPERUSER er fritatt fra BEGGE vaktene (dokumentert: admin-banen); runtime-rollen er det ikke", async () => {
    const t = await tenantOnly();
    expect(await errorOf(bypassAdmin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', 'archived')", [next("org-f2g"), t.tenant]))).toBeNull();
    expect(await errorOf(bypassAdmin.query(
      "INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason, occurred_at, txid) VALUES ($1, $2, NULL, 'active', 'migration', 'bakfylt', '2020-01-01T00:00:00Z', 7)",
      [next("ev-f2g"), t.tenant]
    ))).toBeNull();
    const row = (await admin.query<{ occurred_at: Date; txid: string }>("SELECT occurred_at, txid::text AS txid FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rows[0];
    expect(row?.txid).toBe("7");
    expect(row?.occurred_at.getUTCFullYear()).toBe(2020);
    // runtime-rollen (uten BYPASSRLS) er vaktet i samme situasjon
    const t2 = await tenantOnly();
    const blocked = await errorOf(withTenantTransaction(app, t2.tenant, (c) => c.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', 'archived')", [next("org-f2g"), t2.tenant])));
    expect(blocked?.code).toBe("23514");
  });

  it("SET ROLE: en superbruker-ØKT som bytter til runtime-rollen er vaktet (current_user, ikke session_user); begge vaktene", async () => {
    const t = await activeOrg();
    const bare = await tenantOnly();
    const c = await admin.connect();
    let orgBlocked: { code?: string; message: string } | null = null;
    let eventBlocked: { code?: string; message: string } | null = null;
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE jarvis_wpmc2_f2a");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [bare.tenant]);
      await c.query("SAVEPOINT s1");
      orgBlocked = await errorOf(c.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', 'archived')", [next("org-f2g"), bare.tenant]));
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t.tenant]);
      eventBlocked = await errorOf(c.query(
        "INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, occurred_at, txid) VALUES ($1, $2, 'active', 'suspended', 'owner', $3, 'forged', now() - interval '400 days', 7)",
        [next("ev-f2g"), t.tenant, t.person]
      ));
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    expect(orgBlocked?.code).toBe("23514");
    expect(orgBlocked?.message).toMatch(/org_insert_not_active/);
    expect(eventBlocked?.code).toBe("23514");
    expect(eventBlocked?.message).toMatch(/org_event_state_mismatch/);
  });

  it("NOSUPERUSER-admin: tre SEKVENSIELLE overganger (egne transaksjoner) med synkende event_id lykkes: forrige hendelse velges etter tid, ikke etter id", async () => {
    const t = await activeOrg();
    const hops: Array<[string, string, string]> = [["active", "suspended", "z1"], ["suspended", "offboarding", "m1"], ["offboarding", "archived", "a1"]];
    for (const [from, to, id] of hops) {
      const c = await nonSuperAdmin.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t.tenant]);
        await c.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [t.tenant, to]);
        await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, $3, $4, 'owner', $5, 'hopp')", [`${id}-${t.tenant}`, t.tenant, from, to, t.person]);
        await c.query("COMMIT");
      } catch (error) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    }
    expect((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ lifecycle_state: "archived" });
  });

  it("NOSUPERUSER-admin: tre overganger i ÉN transaksjon får stigende tidsstempel (clock_timestamp), så kjeden aldri feilvurderes som brutt", async () => {
    const t = await activeOrg();
    const hops: Array<[string, string, string]> = [["active", "suspended", "z1"], ["suspended", "offboarding", "m1"], ["offboarding", "archived", "a1"]];
    const c = await nonSuperAdmin.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t.tenant]);
      for (const [from, to, id] of hops) {
        await c.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [t.tenant, to]);
        await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, $3, $4, 'owner', $5, 'hopp')", [`${id}-${t.tenant}`, t.tenant, from, to, t.person]);
      }
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
    const ordered = (await admin.query<{ event_id: string }>("SELECT event_id FROM org_lifecycle_events WHERE tenant_id = $1 AND reason = 'hopp' ORDER BY occurred_at, event_id", [t.tenant])).rows.map((r) => r.event_id);
    expect(ordered).toEqual([`z1-${t.tenant}`, `m1-${t.tenant}`, `a1-${t.tenant}`]);
  });
});

describe("C: tidslinjen følger radlåsens rekkefølge (delta-review B N1)", () => {
  it("en transaksjon som STARTER først men tar låsen sist får det seneste tidsstempelet: `ORDER BY occurred_at` gir den sanne kjeden", async () => {
    const slug = next("f2g-tl");
    const tenant = `tenant-${slug}`;
    await provisionBusinessTenant(app, owner, { name: `Std ${slug}`, slug }, ON);
    const late = await admin.connect();
    try {
      await late.query("BEGIN"); // transaksjonsstart (now()) fastsettes her, FØR den andre overgangen
      await late.query("SELECT 1");
      await sleep(30);
      const first = await new OrgLifecycleService(admin).transition({ tenant_id: tenant, to: "suspended", reason: "A", actor_person_id: OWNER_P });
      expect(first.ok).toBe(true);
      await late.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
      const current = (await late.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1 FOR UPDATE", [tenant])).rows[0] as { lifecycle_state: string };
      expect(current.lifecycle_state).toBe("suspended");
      await late.query("UPDATE organizations SET lifecycle_state = 'offboarding' WHERE tenant_id = $1", [tenant]);
      await late.query(
        "INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, facts) VALUES ($1, $2, 'suspended', 'offboarding', 'owner', $3, 'B', '{\"owner_confirmed\":true}')",
        [`orgev-f2g-b-${slug}`, tenant, OWNER_P]
      );
      await late.query("COMMIT");
    } finally {
      await late.query("ROLLBACK").catch(() => undefined);
      late.release();
    }
    const byTime = (await admin.query<{ from_state: string | null; to_state: string }>("SELECT from_state, to_state FROM org_lifecycle_events WHERE tenant_id = $1 ORDER BY occurred_at, event_id", [tenant])).rows.map((r) => `${r.from_state}>${r.to_state}`);
    expect(byTime).toEqual(["null>active", "active>suspended", "suspended>offboarding"]);
  });
});

describe("D: DB-CHECK for jurisdiksjon og registreringsnummer mappes til legal_identity_invalid (delta-review A D37, B Q06)", () => {
  const ORIGINAL = {
    organizations_jurisdiction_ck: "CHECK (jurisdiction IS NULL OR jurisdiction ~ '^[A-Z]{2}$')",
    organizations_registration_id_ck: "CHECK (registration_id IS NULL OR (registration_id ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$' AND jurisdiction IS NOT NULL))"
  } as const;
  async function withStricterCheck(name: keyof typeof ORIGINAL, strict: string, run: () => Promise<void>): Promise<void> {
    await admin.query(`ALTER TABLE organizations DROP CONSTRAINT ${name}`);
    await admin.query(`ALTER TABLE organizations ADD CONSTRAINT ${name} ${strict} NOT VALID`);
    try {
      await run();
    } finally {
      await admin.query(`ALTER TABLE organizations DROP CONSTRAINT ${name}`);
      await admin.query(`ALTER TABLE organizations ADD CONSTRAINT ${name} ${ORIGINAL[name]}`);
    }
  }
  async function provisionExpectingLegalError(slug: string, legal: Record<string, string>): Promise<void> {
    let caught: { code?: string } | null = null;
    try {
      await provisionBusinessTenant(app, owner, { name: `Drift ${slug}`, slug, legal }, ON);
    } catch (error) {
      caught = error as { code?: string };
    }
    expect(caught?.code).toBe("legal_identity_invalid");
    expect((await admin.query("SELECT count(*)::int AS n FROM tenants WHERE tenant_id = $1", [`tenant-${slug}`])).rows[0]).toEqual({ n: 0 });
  }

  /** Positiv kontroll: samme juridiske identitet lykkes mot de URØRTE CHECK-ene, så avvisningen under beviselig kommer fra databasen (ikke fra kontrakten). */
  async function control(slug: string, legal: Record<string, string>): Promise<void> {
    const result = await provisionBusinessTenant(app, owner, { name: `Kontroll ${slug}`, slug: `${slug}-ctl`, legal }, ON);
    expect(result.idempotent_replay).toBe(false);
  }

  it("organizations_jurisdiction_ck (DB strengere enn kontrakten): typet feil og ingen rester", async () => {
    const legal = { legal_name: "Testselskap", jurisdiction: "NO" };
    await control("f2g-jur", legal);
    await withStricterCheck("organizations_jurisdiction_ck", "CHECK (jurisdiction IS NULL OR (jurisdiction ~ '^[A-Z]{2}$' AND jurisdiction <> 'NO'))", async () => {
      await provisionExpectingLegalError("f2g-jur", legal);
    });
  });

  it("organizations_registration_id_ck (DB strengere enn kontrakten): typet feil og ingen rester", async () => {
    const legal = { legal_name: "Testselskap", jurisdiction: "SE", registration_id: "987654321" };
    await control("f2g-reg", legal);
    await withStricterCheck("organizations_registration_id_ck", "CHECK (registration_id IS NULL OR (registration_id ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$' AND jurisdiction IS NOT NULL AND registration_id <> '987654321'))", async () => {
      await provisionExpectingLegalError("f2g-reg", legal);
    });
  });
});

describe("E: gjentatt standard provisjonering mot en profil uten eier (bakfylling) er en lovlig gjentakelse (delta-review B Q09)", () => {
  it("ingen feil, `idempotent_replay`, ingen ny profil", async () => {
    const slug = next("f2g-nullowner");
    const tenant = `tenant-${slug}`;
    await provisionBusinessTenant(app, owner, { name: `Std ${slug}`, slug }, ON);
    await admin.query("UPDATE organizations SET owner_person_id = NULL WHERE tenant_id = $1", [tenant]);
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [tenant])).rows[0]).toEqual({ owner_person_id: null });
    const replay = await provisionBusinessTenant(app, owner, { name: `Std ${slug}`, slug }, ON);
    expect(replay.idempotent_replay).toBe(true);
    expect((await admin.query("SELECT count(*)::int AS n FROM organizations WHERE tenant_id = $1", [tenant])).rows[0]).toEqual({ n: 1 });
  });
});

describe("F: tenant-katalogen (delta-review B R06/R03/R04/N3)", () => {
  it("uten filter (flagg AV) avkortes katalogen IKKE ved 100: 150 business-tenanter kommer alle med", async () => {
    const bulk: string[] = [];
    for (let i = 0; i < 150; i += 1) bulk.push(`tenant-f2g-bulk-${String(i).padStart(3, "0")}`);
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT t, t, 'business' FROM unnest($1::text[]) AS t", [bulk]);
    const ids = await listBusinessTenantIds(app, 200);
    expect(ids.length).toBeGreaterThanOrEqual(150);
    const present = new Set(ids);
    expect(bulk.filter((id) => !present.has(id))).toEqual([]);
  });

  it("filteret: antall utelatt/igjen og `filter_errors` logges (aldri tenant-ID eller feiltekst); et filter som tømmer katalogen gir varselet", async () => {
    const all = await listBusinessTenantIds(app, 200);
    expect(all.length).toBeGreaterThanOrEqual(5);
    const throwing = new Set(all.slice(0, 2));
    const rejected = new Set(all.slice(2, 5));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const parsed = (spy: typeof log): Array<Record<string, unknown>> => spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
    setBusinessTenantCatalogFilter(async (tenantId) => {
      if (throwing.has(tenantId)) throw new Error(`boom ${tenantId}`);
      return !rejected.has(tenantId);
    });
    const kept = await listBusinessTenantIds(app, 200);
    expect(kept).toEqual(all.filter((id) => !throwing.has(id) && !rejected.has(id)));
    expect(parsed(log).find((e) => e["msg"] === "business_tenants_excluded_by_org_lifecycle")).toEqual({
      msg: "business_tenants_excluded_by_org_lifecycle",
      excluded: 5,
      remaining: all.length - 5,
      filter_errors: 2
    });
    expect(parsed(warn).find((e) => e["msg"] === "business_sweeps_no_active_business_tenants")).toBeUndefined();
    for (const call of [...log.mock.calls, ...warn.mock.calls]) {
      const text = String(call[0]);
      expect(text).not.toContain("boom");
      for (const id of [...throwing, ...rejected]) expect(text).not.toContain(id);
    }
    // et filter som feiler for ALLE tenanter tømmer katalogen (feiler lukket) og gir et eget varsel med antall
    log.mockClear();
    warn.mockClear();
    setBusinessTenantCatalogFilter(async () => {
      throw new Error("down");
    });
    expect(await listBusinessTenantIds(app, 200)).toEqual([]);
    expect(parsed(warn).find((e) => e["msg"] === "business_sweeps_no_active_business_tenants")).toMatchObject({ excluded: all.length, filter_errors: all.length });
    expect(JSON.stringify(parsed(warn))).not.toContain("down");
  });
});
