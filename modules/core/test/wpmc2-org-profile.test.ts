import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ExternalTenantInOwnerTenantsError } from "@jarvis/contracts";
import { assertOwnerTenantsNotExternal, backfillOrgProfiles, createPool, findBusinessTenantsWithoutOrgProfile, findExternalOwnerTenants, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K6/K7: org-profil-hjelperne mot EKTE Postgres.
 *  A. `backfillOrgProfiles` (kjører 161-SQL-en på nytt; kun admin): oppretter profil for tenants fra eldre kode, teller ærlig, er idempotent og avviser en RLS-bundet rolle.
 *  B. `findBusinessTenantsWithoutOrgProfile` (oppstartsvarsel): finner business-tenants uten profil, også som runtime-rolle.
 *  C. `findExternalOwnerTenants` / `assertOwnerTenantsNotExternal` (oppstartsvakten): leser per tenant-kontekst (runtime-rollen ser kun én tenant om gangen), feiler høyt på en ekstern tenant og aldri stille på en databasefeil.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-op-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_op LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_op");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_op", password: "pw2" });
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function tenant(kind: "business" | "person", opts: { profile?: { relation?: string; state?: string } | null; owner?: boolean } = {}): Promise<string> {
  seq += 1;
  const t = `t-mc2-op-${seq}`;
  const p = `p-mc2-op-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [t, kind]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
  if (opts.owner !== false) await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [p, t]);
  if (opts.profile) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${t}`, t, opts.profile.relation ?? "owner_controlled", opts.profile.state ?? "active"]);
  return t;
}

describe("A: backfillOrgProfiles", () => {
  it("oppretter profil + historikk-hendelse + eier for business-tenants uten profil, og rapporterer tallene ærlig", async () => {
    const before = (await admin.query("SELECT count(*)::int AS n FROM organizations")).rows[0] as { n: number };
    const a = await tenant("business");
    const b = await tenant("business");
    const personal = await tenant("person");
    const report = await backfillOrgProfiles(admin);
    expect(report).toEqual({ profiles_before: before.n, profiles_after: before.n + 2, profiles_created: 2, events_created: 2, owners_set: 2 });
    expect((await admin.query("SELECT tenant_id, owner_person_id IS NOT NULL AS has_owner FROM organizations WHERE tenant_id = ANY($1) ORDER BY tenant_id", [[a, b, personal]])).rows).toEqual([
      { tenant_id: a, has_owner: true }, { tenant_id: b, has_owner: true }
    ]);
  });

  it("IDEMPOTENT: en kjøring til (og enda en) oppretter og endrer ingenting", async () => {
    await tenant("business");
    await backfillOrgProfiles(admin);
    const second = await backfillOrgProfiles(admin);
    expect(second).toMatchObject({ profiles_created: 0, events_created: 0, owners_set: 0 });
    expect(second.profiles_before).toBe(second.profiles_after);
    expect(await backfillOrgProfiles(admin)).toMatchObject({ profiles_created: 0, events_created: 0, owners_set: 0 });
  });

  it("en RLS-bundet rolle (runtime) avvises tydelig FØR noe forsøkes: bakfyllingen krever admin", async () => {
    await expect(backfillOrgProfiles(app)).rejects.toThrow(/org_backfill_requires_admin/);
  });

  it("alt-eller-ingenting: feiler setningene, rulles alt tilbake (ingen halv bakfylling) - simulert med en pool som feiler midt i", async () => {
    const t = await tenant("business");
    const client = await admin.connect();
    const flaky = {
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          if (/INSERT INTO org_lifecycle_events/.test(sql)) throw new Error("simulert feil");
          return client.query(sql, params);
        },
        release: () => undefined
      })
    } as unknown as pg.Pool;
    await expect(backfillOrgProfiles(flaky)).rejects.toThrow(/simulert feil/);
    client.release();
    expect((await admin.query("SELECT count(*)::int AS n FROM organizations WHERE tenant_id = $1", [t])).rows[0]).toEqual({ n: 0 });
  });
});

describe("B: findBusinessTenantsWithoutOrgProfile", () => {
  it("lister kun business-tenants uten profil (aldri personlige), også som runtime-rolle", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const withProfile = await tenant("business", { profile: {} });
    const without = await tenant("business");
    const personal = await tenant("person");
    const missing = await findBusinessTenantsWithoutOrgProfile(app);
    expect(missing).toContain(without);
    expect(missing).not.toContain(withProfile);
    expect(missing).not.toContain(personal);
    expect(await findBusinessTenantsWithoutOrgProfile(admin)).toContain(without);
    vi.restoreAllMocks();
  });
});

describe("C: oppstartsvakten mot eksterne tenants i owner_tenants", () => {
  it("finner nøyaktig de eksterne tenantene (i owner_tenants-rekkefølge, uten duplikater) - også som runtime-rolle som kun ser én tenant om gangen", async () => {
    const own = await tenant("person");
    const ownerControlled = await tenant("business", { profile: { relation: "owner_controlled" } });
    const external = await tenant("business", { profile: { relation: "external" } });
    const external2 = await tenant("business", { profile: { relation: "external", state: "suspended" } });
    const noProfile = await tenant("business");
    expect(await findExternalOwnerTenants(app, [own, ownerControlled, external, noProfile, external2, external])).toEqual([external, external2]);
    expect(await findExternalOwnerTenants(app, [own, ownerControlled, noProfile])).toEqual([]);
    expect(await findExternalOwnerTenants(app, [])).toEqual([]);
    expect(await findExternalOwnerTenants(app, ["t-finnes-ikke"])).toEqual([]);
  });

  it("assert: kaster ExternalTenantInOwnerTenantsError med tydelig melding; ingenting kastes når listen er ren", async () => {
    const own = await tenant("person");
    const external = await tenant("business", { profile: { relation: "external" } });
    await expect(assertOwnerTenantsNotExternal(app, [own])).resolves.toBeUndefined();
    await expect(assertOwnerTenantsNotExternal(app, [own, external])).rejects.toBeInstanceOf(ExternalTenantInOwnerTenantsError);
    await expect(assertOwnerTenantsNotExternal(app, [own, external])).rejects.toThrow(new RegExp(`${external}.*JARVIS_OWNER_EXTRA_TENANTS|JARVIS_OWNER_EXTRA_TENANTS.*${external}`));
  });

  it("FEIL LUKKET: en databasefeil under kontrollen kastes videre (aldri tolket som «ingen eksterne»)", async () => {
    const broken = { connect: () => Promise.reject(new Error("db nede")) } as unknown as pg.Pool;
    await expect(findExternalOwnerTenants(broken, ["t-a"])).rejects.toThrow(/db nede/);
    await expect(assertOwnerTenantsNotExternal(broken, ["t-a"])).rejects.toThrow(/db nede/);
  });
});
