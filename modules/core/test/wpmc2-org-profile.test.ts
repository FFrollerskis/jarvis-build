import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

  it("eier-valget teller KUN aktive eiere (fiks-runde 1, M50/M57): én SUSPENDERT eier gir uavklart eier (NULL) for en ny profil, og {aktiv A, suspendert B} gir A for en eksisterende profil uten eier", async () => {
    seq += 1;
    const solo = `t-mc2-op-solo-${seq}`;
    const soloPerson = `p-mc2-op-solo-${seq}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [solo]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [soloPerson]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason) VALUES ($1, $2, 'owner', 'suspended', 'x')", [soloPerson, solo]);
    const mixed = `t-mc2-op-mixed-${seq}`;
    const active = `p-mc2-op-act-${seq}`;
    const suspended = `p-mc2-op-susp-${seq}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [mixed]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ($2, $2)", [active, suspended]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [active, mixed]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason) VALUES ($1, $2, 'owner', 'suspended', 'x')", [suspended, mixed]);
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, $2)", [`org-${mixed}`, mixed]);
    await backfillOrgProfiles(admin);
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [solo])).rows).toEqual([{ owner_person_id: null }]);
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [mixed])).rows).toEqual([{ owner_person_id: active }]);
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

describe("D: runbookens kontrollspørringer (§8) virker mot ekte Postgres og er ikke vakuøse (fiks-runde 1, B-L7)", () => {
  /** Spørringene leses ORDRETT fra runbooken (første kodeblokk etter «Kontrollspørringer»): en feil i dokumentet feller testen. */
  const doc = readFileSync(resolve(import.meta.dirname, "../../../docs/runbooks/WPMC2_ORG_SCHEMA.md"), "utf8");
  const block = /Kontrollspørringer[\s\S]*?```\n([\s\S]*?)```/.exec(doc)?.[1] ?? "";
  const queries = block.split("\n").map((line) => line.replace(/\s+--.*$/, "").trim().replace(/;$/, "")).filter((line) => line.length > 0);

  it("runbooken har nøyaktig fire kontrollspørringer, og alle er lesing (SELECT)", () => {
    expect(queries).toHaveLength(4);
    for (const query of queries) expect(query).toMatch(/^SELECT /);
  });

  it("spørring 1 teller business-tenants uten profil, og spørring 3 finner en profil UTEN hendelse (og ikke en med) - begge finner et ekte avvik", async () => {
    const noProfile = await tenant("business");
    const withoutEvent = await tenant("business", { profile: {} });
    const withEvent = await tenant("business", { profile: {} });
    await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, NULL, 'active', 'system', 'test')", [`ev-${withEvent}`, withEvent]);
    const q1 = (await admin.query(queries[0] as string)).rows[0] as { count: string };
    expect(Number(q1.count)).toBeGreaterThanOrEqual(1);
    expect(Number(q1.count)).toBe(Number(((await admin.query("SELECT count(*) AS count FROM tenants t WHERE t.kind = 'business' AND t.tenant_id NOT IN (SELECT tenant_id FROM organizations)")).rows[0] as { count: string }).count));
    const q3 = (await admin.query(queries[2] as string)).rows as Array<{ tenant_id: string }>;
    expect(q3.map((r) => r.tenant_id)).toContain(withoutEvent);
    expect(q3.map((r) => r.tenant_id)).not.toContain(withEvent);
    expect(q3.map((r) => r.tenant_id)).not.toContain(noProfile);
    // spørring 2 og 4 kjører og viser profilene og medlemskapene
    expect(((await admin.query(queries[1] as string)).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id)).toContain(withEvent);
    expect(((await admin.query(queries[3] as string)).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id)).toContain(withEvent);
  });
});
