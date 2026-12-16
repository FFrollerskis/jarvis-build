import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MEMBERSHIP_STATUSES, ORG_LIFECYCLE_STATES, ORG_ROLES, membershipTransitionAllowed, orgLifecycleTransitionAllowed } from "@jarvis/contracts";
import { createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K2: skjemaet (migrasjon 160) mot EKTE Postgres, som superbruker (vaktene/CHECK) og som APP-ROLLE (RLS, grants).
 *  A. organisasjonsprofilen: 1:1 mot tenant, eier er medlem (sammensatt FK), CHECK-ene, standarder.
 *  B. medlemskap v2: CHECK-ene (status, årsak, roller, limits, gyldighet, epoke).
 *  C. epoke-vakten: nøyaktig +1 per endring, ingen no-op-økning, aldri direkte skriving, alle 16 statuspar mot TS, tilbakekalt er uforanderlig, samtidige endringer mister ingen epoke.
 *  D. livssyklus-vakten: alle 36 par mot TS, hendelsesrad i SAMME transaksjon (utsatt), relasjonen er uforanderlig uten eksplisitt escape og revideres.
 *  E. org_lifecycle_events: append-only for alle, CHECK-ene, FK-ene, txid.
 *  F. business_units: CHECK-ene, nøkkel per tenant.
 *  G. runtime-rollen: RLS, grants (ingen UPDATE/DELETE på profil/medlemskap, kun SELECT+INSERT på hendelser, kun SELECT på enheter).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;

const A = "t-sch-a";
const B = "t-sch-b";
const PA = "p-sch-a";
const PB = "p-sch-b";
const PC = "p-sch-c";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-sch-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_app LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_app");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_app", password: "pw2" });
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}', 'Sch A', 'business'), ('${B}', 'Sch B', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${PA}', 'A'), ('${PB}', 'B'), ('${PC}', 'C');
    INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ('${PA}', '${A}', 'owner', '{owner}'), ('${PB}', '${A}', 'member', '{}'), ('${PB}', '${B}', 'owner', '{owner}');
    INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ('org-sch-a', '${A}', 'Sch A', '${PA}'), ('org-sch-b', '${B}', 'Sch B', '${PB}');
  `);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const next = (prefix: string): string => `${prefix}-${(seq += 1)}`;
const pgError = (code: string, text?: RegExp) => ({ code, ...(text !== undefined ? { message: expect.stringMatching(text) } : {}) });

/** Ny tenant + person + (valgfri) profil: isolerer hver test fra de andre (ingen delt tilstand å forhåndsdefinere). */
async function freshTenant(kind: "business" | "person" = "business"): Promise<{ tenant: string; person: string }> {
  const tenant = next("t-sch-x");
  const person = next("p-sch-x");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, kind]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', '{owner}')", [person, tenant]);
  return { tenant, person };
}
async function freshOrg(opts: { state?: string; relation?: string } = {}): Promise<{ tenant: string; person: string }> {
  const t = await freshTenant();
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id, lifecycle_state, ownership_relation) VALUES ($1, $2, $2, $3, $4, $5)", [next("org-sch"), t.tenant, t.person, opts.state ?? "active", opts.relation ?? "owner_controlled"]);
  return t;
}
async function member(tenant: string, status = "active"): Promise<string> {
  const person = next("p-sch-m");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
  await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason) VALUES ($1, $2, 'member', $3, ${reason})`, [person, tenant, status]);
  return person;
}
const epochOf = async (person: string, tenant: string): Promise<number> => Number(((await admin.query("SELECT membership_epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [person, tenant])).rows[0] as { membership_epoch: string }).membership_epoch);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Simulerer at karensen i `delete_pending` er utløpt: `lifecycle_changed_at` kan aldri endres uten tilstandsendring, så kun superbruker i `replica`-modus (triggerne av) kan flytte det (som en restore). */
async function backdateLifecycle(tenant: string, interval: string): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica");
    await c.query(`UPDATE organizations SET lifecycle_changed_at = now() - interval '${interval}' WHERE tenant_id = $1`, [tenant]);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

describe("A: organisasjonsprofilen", () => {
  it("ÉN profil per tenant: en andre profilrad for samme tenant avvises (unik)", async () => {
    await expect(admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-sch-dup', $1, 'Dup')", [A])).rejects.toMatchObject(pgError("23505", /organizations_tenant_id_key/));
  });

  it("eieren må være MEDLEM av samme tenant (sammensatt FK): en ikke-medlem og et medlem av en ANNEN tenant avvises; et medlem og NULL godtas", async () => {
    const t = await freshTenant();
    await expect(admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, 'x', $3)", [next("org-sch"), t.tenant, PC])).rejects.toMatchObject(pgError("23503", /organizations_owner_member_fk/));
    await expect(admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, 'x', $3)", [next("org-sch"), t.tenant, PA])).rejects.toMatchObject(pgError("23503"));
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, 'x', $3)", [next("org-sch"), t.tenant, t.person]);
    const t2 = await freshTenant();
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, 'x')", [next("org-sch"), t2.tenant]);
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [t2.tenant])).rows[0]).toEqual({ owner_person_id: null });
  });

  it("CHECK-ene: relasjon, livssyklus, jurisdiksjon, registreringsnummer (krever jurisdiksjon), juridisk navn og sikkerhetsnivå", async () => {
    const bad: Array<[string, string, unknown[]]> = [
      ["ownership_relation", "'friend'", []], ["ownership_relation", "'OWNER_CONTROLLED'", []],
      ["lifecycle_state", "'paused'", []], ["lifecycle_state", "'Active'", []],
      ["jurisdiction", "'no'", []], ["jurisdiction", "'NOR'", []], ["jurisdiction", "'N'", []],
      ["legal_name", "''", []], ["legal_name", "'a<b'", []], ["legal_name", "'a>b'", []], ["legal_name", "$1", ["x".repeat(201)]], ["legal_name", "$1", ["a\nb"]],
      ["registration_id", "'123'", []], // uten jurisdiksjon
      ["security_tier", "'Tier1'", []], ["security_tier", "'1tier'", []], ["security_tier", "'a-b'", []], ["security_tier", "''", []], ["security_tier", "$1", ["a".repeat(33)]]
    ];
    for (const [column, expr, params] of bad) {
      const t = await freshTenant();
      await expect(admin.query(`INSERT INTO organizations (org_id, tenant_id, name, ${column}) VALUES ($${params.length + 1}, $${params.length + 2}, 'x', ${expr})`, [...params, next("org-sch"), t.tenant]), `${column}=${expr}`).rejects.toMatchObject(pgError("23514"));
    }
    const t = await freshTenant();
    await admin.query(
      "INSERT INTO organizations (org_id, tenant_id, name, legal_name, registration_id, jurisdiction, security_tier, ownership_relation) VALUES ($1, $2, 'x', 'Eksempel AS', '123 456 789', 'NO', 'elevated', 'external')",
      [next("org-sch"), t.tenant]
    );
    expect((await admin.query("SELECT legal_name, registration_id, jurisdiction, security_tier, ownership_relation FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ legal_name: "Eksempel AS", registration_id: "123 456 789", jurisdiction: "NO", security_tier: "elevated", ownership_relation: "external" });
  });

  it("HF3 MC-4 del b (migrasjon 168): sikkerhetsnivået har et LUKKET vokabular (standard/elevated/high, NULL = standard); et ellers velformet navn utenfor listen avvises, og alle tre godtas", async () => {
    // `tier_1` var gyldig FØR vokabularet ble lukket (kun formatsjekken); det er en bevisst kontraktsendring (migrasjon 168, NOT VALID + VALIDATE).
    for (const outside of ["tier_1", "tier1", "premium", "standard_plus", "highest"]) {
      const t = await freshTenant();
      await expect(admin.query("INSERT INTO organizations (org_id, tenant_id, name, security_tier) VALUES ($1, $2, 'x', $3)", [next("org-sch"), t.tenant, outside]), outside).rejects.toMatchObject(pgError("23514", /organizations_security_tier_vocab_ck/));
    }
    for (const tier of ["standard", "elevated", "high"]) {
      const t = await freshTenant();
      await admin.query("INSERT INTO organizations (org_id, tenant_id, name, security_tier) VALUES ($1, $2, 'x', $3)", [next("org-sch"), t.tenant, tier]);
      expect((await admin.query("SELECT security_tier FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ security_tier: tier });
    }
  });

  it("standarder: owner_controlled, active, ingen juridiske felt, sikkerhetsnivå NULL (nullable)", async () => {
    const t = await freshTenant();
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, 'x')", [next("org-sch"), t.tenant]);
    expect((await admin.query("SELECT ownership_relation, lifecycle_state, legal_name, registration_id, jurisdiction, security_tier, owner_person_id FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0])
      .toEqual({ ownership_relation: "owner_controlled", lifecycle_state: "active", legal_name: null, registration_id: null, jurisdiction: null, security_tier: null, owner_person_id: null });
  });

  it("tenant-først-indeksene finnes (MC8a-F4): unik på organizations(tenant_id) og btree på person_tenants(tenant_id)", async () => {
    const idx = (await admin.query("SELECT indexrelid::regclass::text AS name, indisunique FROM pg_index WHERE indrelid IN ('organizations'::regclass, 'person_tenants'::regclass) ORDER BY 1")).rows as Array<{ name: string; indisunique: boolean }>;
    expect(idx.find((i) => i.name === "organizations_tenant_id_key")).toMatchObject({ indisunique: true });
    expect(idx.find((i) => i.name === "person_tenants_tenant_idx")).toMatchObject({ indisunique: false });
  });
});

describe("B: medlemskap v2 - CHECK-ene", () => {
  it("status: kun de fire verdiene; suspendert/tilbakekalt krever en skriftlig årsak", async () => {
    const t = await freshTenant();
    for (const bad of ["Active", "pending", "", "deleted"]) {
      const p = next("p-sch-b");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await expect(admin.query("INSERT INTO person_tenants (person_id, tenant_id, status) VALUES ($1, $2, $3)", [p, t.tenant, bad]), bad).rejects.toMatchObject(pgError("23514"));
    }
    for (const status of ["suspended", "revoked"]) {
      const p = next("p-sch-b");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await expect(admin.query("INSERT INTO person_tenants (person_id, tenant_id, status) VALUES ($1, $2, $3)", [p, t.tenant, status]), `${status} uten årsak`).rejects.toMatchObject(pgError("23514", /status_reason_required/));
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, $3, 'grunn')", [p, t.tenant, status]);
    }
    const p = next("p-sch-b");
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
    await expect(admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, 'active', '')", [p, t.tenant])).rejects.toMatchObject(pgError("23514"));
    await expect(admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, 'active', $3)", [p, t.tenant, "x".repeat(501)])).rejects.toMatchObject(pgError("23514"));
    for (const status of ["invited", "active"]) {
      const q = next("p-sch-b");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [q]);
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id, status) VALUES ($1, $2, $3)", [q, t.tenant, status]);
    }
  });

  it("typede roller: alle ni godtas (hver for seg og samlet); ukjent rolle, feil casing og 10 elementer avvises", async () => {
    const t = await freshTenant();
    for (const role of ORG_ROLES) {
      const p = next("p-sch-r");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id, org_roles) VALUES ($1, $2, ARRAY[$3]::text[])", [p, t.tenant, role]);
    }
    const all = next("p-sch-r");
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [all]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, org_roles) VALUES ($1, $2, $3::text[])", [all, t.tenant, ORG_ROLES as unknown as string[]]);
    for (const bad of [["superuser"], ["Owner"], ["owner", "root"], [""], ["owner", "owner", "owner", "owner", "owner", "owner", "owner", "owner", "owner", "owner"]]) {
      const p = next("p-sch-r");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await expect(admin.query("INSERT INTO person_tenants (person_id, tenant_id, org_roles) VALUES ($1, $2, $3::text[])", [p, t.tenant, bad]), JSON.stringify(bad)).rejects.toMatchObject(pgError("23514"));
    }
  });

  it("limits: kun et JSON-objekt på maks 1024 byte", async () => {
    const t = await freshTenant();
    const ok = next("p-sch-l");
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [ok]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, limits) VALUES ($1, $2, $3::jsonb)", [ok, t.tenant, JSON.stringify({ approval_limit_minor: 1000, approval_currency: "NOK" })]);
    for (const bad of ["[]", '"x"', "5", "null", JSON.stringify({ k: "x".repeat(1100) })]) {
      const p = next("p-sch-l");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await expect(admin.query("INSERT INTO person_tenants (person_id, tenant_id, limits) VALUES ($1, $2, $3::jsonb)", [p, t.tenant, bad]), bad.slice(0, 30)).rejects.toMatchObject(pgError("23514"));
    }
  });

  it("gyldighetsvindu: valid_to må være etter valid_from; hver av grensene alene er lov; epoke under 1 avvises", async () => {
    const t = await freshTenant();
    const mk = async (cols: string, vals: unknown[]): Promise<void> => {
      const p = next("p-sch-v");
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, ${cols}) VALUES ($1, $2, ${vals.map((_, i) => `$${i + 3}`).join(", ")})`, [p, t.tenant, ...vals]);
    };
    await mk("valid_from, valid_to", ["2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"]);
    await mk("valid_from", ["2026-01-01T00:00:00Z"]);
    await mk("valid_to", ["2026-01-01T00:00:00Z"]);
    await expect(mk("valid_from, valid_to", ["2026-02-01T00:00:00Z", "2026-01-01T00:00:00Z"])).rejects.toMatchObject(pgError("23514"));
    await expect(mk("valid_from, valid_to", ["2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z"])).rejects.toMatchObject(pgError("23514"));
    await expect(mk("membership_epoch", [0])).rejects.toMatchObject(pgError("23514"));
    await expect(mk("membership_epoch", [-5])).rejects.toMatchObject(pgError("23514"));
  });
});

describe("C: epoke-vakten på person_tenants", () => {
  it("en statusendring øker epoken med nøyaktig 1 og setter status_changed_at og updated_at", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant);
    const before = (await admin.query("SELECT status_changed_at, updated_at FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant])).rows[0] as { status_changed_at: Date; updated_at: Date };
    await sleep(25);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
    const after = (await admin.query("SELECT status, membership_epoch, status_changed_at, updated_at FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant])).rows[0] as { status: string; membership_epoch: string; status_changed_at: Date; updated_at: Date };
    expect(after).toMatchObject({ status: "suspended", membership_epoch: "2" });
    expect(after.status_changed_at.getTime()).toBeGreaterThan(before.status_changed_at.getTime());
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
  });

  it("hver av de autoritetsrelevante kolonnene øker epoken med 1 (rolle, typede roller, grenser, valid_from, valid_to); en endring av flere kolonner samtidig gir fortsatt bare +1", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant);
    const where = [p, t.tenant];
    let expected = 1;
    const step = async (set: string, params: unknown[] = []): Promise<void> => {
      await admin.query(`UPDATE person_tenants SET ${set} WHERE person_id = $1 AND tenant_id = $2`, [...where, ...params]);
      expected += 1;
      expect(await epochOf(p, t.tenant), set).toBe(expected);
    };
    await step("role = 'delegate'");
    await step("org_roles = ARRAY['viewer_auditor']::text[]");
    await step("org_roles = ARRAY['owner','system']::text[]");
    await step("limits = $3::jsonb", [JSON.stringify({ approval_limit_minor: 5, approval_currency: "NOK" })]);
    await step("valid_from = $3::timestamptz", ["2026-01-01T00:00:00Z"]);
    await step("valid_to = $3::timestamptz", ["2027-01-01T00:00:00Z"]);
    await step("role = 'member', org_roles = ARRAY[]::text[], limits = '{}'::jsonb, valid_from = NULL, valid_to = NULL");
  });

  it("INGEN økning uten reell endring: en no-op-UPDATE, samme verdier og en ren årsaksendring beholder epoken", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant);
    await admin.query("UPDATE person_tenants SET role = role WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
    await admin.query("UPDATE person_tenants SET org_roles = '{}', limits = '{}'::jsonb, status = 'active' WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
    await admin.query("UPDATE person_tenants SET status_reason = 'bare en merknad' WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
    expect(await epochOf(p, t.tenant)).toBe(1);
  });

  it("epoken kan ALDRI skrives direkte (økning, reduksjon, nullstilling), heller ikke sammen med en reell endring", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant);
    for (const sql of [
      "UPDATE person_tenants SET membership_epoch = membership_epoch + 5",
      "UPDATE person_tenants SET membership_epoch = 1000",
      "UPDATE person_tenants SET membership_epoch = membership_epoch + 1, role = 'x'"
    ]) {
      await expect(admin.query(`${sql} WHERE person_id = $1 AND tenant_id = $2`, [p, t.tenant]), sql).rejects.toMatchObject(pgError("23514", /membership_epoch_not_writable/));
    }
    await admin.query("UPDATE person_tenants SET role = 'x' WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]); // epoke 2
    await expect(admin.query("UPDATE person_tenants SET membership_epoch = 1 WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant])).rejects.toMatchObject(pgError("23514", /membership_epoch_not_writable/));
    expect(await epochOf(p, t.tenant)).toBe(2);
  });

  it("alle 16 statuspar: databasen tillater nøyaktig de parene TS-maskinen tillater og avviser resten med en egen feilkode (samme status på nytt er en no-op, ikke en overgang)", async () => {
    const t = await freshOrg();
    for (const from of MEMBERSHIP_STATUSES) {
      for (const to of MEMBERSHIP_STATUSES) {
        const p = await member(t.tenant, from);
        const reason = to === "suspended" || to === "revoked" ? "'grunn'" : "NULL";
        const run = admin.query(`UPDATE person_tenants SET status = $3, status_reason = ${reason} WHERE person_id = $1 AND tenant_id = $2`, [p, t.tenant, to]);
        if (from === to) {
          await run;
          expect(await epochOf(p, t.tenant), `${from}=${to} (no-op)`).toBe(1);
        } else if (membershipTransitionAllowed(from, to)) {
          await run;
          expect(await epochOf(p, t.tenant), `${from}>${to}`).toBe(2);
          expect((await admin.query("SELECT status FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant])).rows[0], `${from}>${to}`).toEqual({ status: to });
        } else {
          await expect(run, `${from}>${to}`).rejects.toMatchObject(pgError("23514", /membership_status_transition_illegal/));
          expect(await epochOf(p, t.tenant)).toBe(1);
        }
      }
    }
  });

  it("et TILBAKEKALT medlemskap er uforanderlig (rolle, typede roller, grenser, vindu) - men kan inviteres på nytt med nye verdier i samme UPDATE", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant, "revoked");
    for (const set of ["role = 'x'", "org_roles = ARRAY['owner']::text[]", "limits = '{\"approval_limit_minor\":1,\"approval_currency\":\"NOK\"}'::jsonb", "valid_from = now()", "valid_to = now() + interval '1 day'"]) {
      await expect(admin.query(`UPDATE person_tenants SET ${set} WHERE person_id = $1 AND tenant_id = $2`, [p, t.tenant]), set).rejects.toMatchObject(pgError("23514", /membership_revoked_is_immutable/));
    }
    await admin.query("UPDATE person_tenants SET status = 'invited', status_reason = NULL, org_roles = ARRAY['viewer_auditor']::text[], role = 'viewer' WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
    expect((await admin.query("SELECT status, org_roles, role, membership_epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant])).rows[0]).toEqual({ status: "invited", org_roles: ["viewer_auditor"], role: "viewer", membership_epoch: "2" });
  });

  it("samtidige endringer av samme rad mister ingen epoke (den andre venter på radlåsen og gir +2 til sammen)", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant);
    const c1 = await admin.connect();
    const c2 = await admin.connect();
    try {
      await c1.query("BEGIN");
      await c1.query("UPDATE person_tenants SET org_roles = ARRAY['owner']::text[] WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
      let secondDone = false;
      const second = c2.query("UPDATE person_tenants SET limits = $3::jsonb WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant, JSON.stringify({ approval_limit_minor: 9, approval_currency: "EUR" })]).then(() => { secondDone = true; });
      await sleep(300);
      expect(secondDone, "den andre endringen venter på radlåsen").toBe(false);
      await c1.query("COMMIT");
      await second;
    } finally {
      await c1.query("ROLLBACK").catch(() => undefined);
      await c2.query("ROLLBACK").catch(() => undefined);
      c1.release();
      c2.release();
    }
    expect((await admin.query("SELECT membership_epoch, org_roles, limits FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant])).rows[0]).toEqual({ membership_epoch: "3", org_roles: ["owner"], limits: { approval_limit_minor: 9, approval_currency: "EUR" } });
  });

  it("legacy-rollen `role` er fortsatt fritekst: en endring av den teller som en autoritetsendring (epoke +1) uten å bryte noe", async () => {
    const t = await freshOrg();
    const p = await member(t.tenant);
    await admin.query("UPDATE person_tenants SET role = 'delegate' WHERE person_id = $1 AND tenant_id = $2", [p, t.tenant]);
    expect(await epochOf(p, t.tenant)).toBe(2);
  });
});

describe("D: livssyklus-vakten på organizations", () => {
  async function transition(tenant: string, to: string, opts: { event?: boolean; eventTo?: string; txSplit?: boolean } = {}): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      const cur = (await c.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [tenant])).rows[0] as { lifecycle_state: string };
      await c.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [tenant, to]);
      if (opts.event !== false) {
        await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, $3, $4, 'system', 'test')", [next("ev"), tenant, cur.lifecycle_state, opts.eventTo ?? to]);
      }
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  it("alle 36 par: databasen tillater nøyaktig de parene TS-maskinen tillater; et ulovlig par feiler UMIDDELBART med egen feilkode", async () => {
    for (const from of ORG_LIFECYCLE_STATES) {
      for (const to of ORG_LIFECYCLE_STATES) {
        const t = await freshOrg({ state: from });
        // delete_pending -> deleted er lovlig KUN etter karensen (databasevakten, fiks-runde 1): parets lovlighet testes her med utløpt karens; avslaget FØR karensen testes i wpmc2-fix1-schema
        if (from === "delete_pending" && to === "deleted") await backdateLifecycle(t.tenant, "31 days");
        const run = transition(t.tenant, to);
        if (orgLifecycleTransitionAllowed(from, to)) {
          await run;
          expect((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0], `${from}>${to}`).toEqual({ lifecycle_state: to });
        } else {
          await expect(run, `${from}>${to}`).rejects.toMatchObject(pgError("23514", from === to ? undefined : /org_lifecycle_transition_illegal/));
          expect((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ lifecycle_state: from });
        }
      }
    }
  }, 120_000);

  it("en lovlig endring UTEN hendelsesrad avvises ved commit (utsatt constraint-trigger), og tilstanden forblir uendret", async () => {
    const t = await freshOrg();
    await expect(transition(t.tenant, "suspended", { event: false })).rejects.toMatchObject(pgError("23514", /org_lifecycle_change_without_event/));
    expect((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ lifecycle_state: "active" });
  });

  it("hendelsen må gjelde NØYAKTIG overgangen i SAMME transaksjon: feil til-tilstand, en hendelse fra en tidligere transaksjon og en hendelse for en annen tenant teller ikke", async () => {
    const t = await freshOrg();
    await expect(transition(t.tenant, "suspended", { eventTo: "offboarding" })).rejects.toMatchObject(pgError("23514"));
    // hendelse i en tidligere transaksjon (annen txid)
    await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, 'active', 'suspended', 'system', 'tidligere')", [next("ev"), t.tenant]);
    await expect(transition(t.tenant, "suspended", { event: false })).rejects.toMatchObject(pgError("23514", /org_lifecycle_change_without_event/));
    // en hendelse for en ANNEN tenant i samme transaksjon dekker ikke denne
    const other = await freshOrg();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE organizations SET lifecycle_state = 'suspended' WHERE tenant_id = $1", [t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, 'active', 'suspended', 'system', 'feil tenant')", [next("ev"), other.tenant]);
      await expect(c.query("COMMIT")).rejects.toMatchObject(pgError("23514", /org_lifecycle_change_without_event/));
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    expect((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ lifecycle_state: "active" });
  });

  it("to hopp i samme transaksjon med to hendelser er lov (active -> suspended -> active); lifecycle_changed_at og updated_at settes av databasen", async () => {
    const t = await freshOrg();
    const before = (await admin.query("SELECT lifecycle_changed_at, updated_at FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0] as { lifecycle_changed_at: Date; updated_at: Date };
    await sleep(25);
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE organizations SET lifecycle_state = 'suspended' WHERE tenant_id = $1", [t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, 'active', 'suspended', 'system', 'a')", [next("ev"), t.tenant]);
      await c.query("UPDATE organizations SET lifecycle_state = 'active' WHERE tenant_id = $1", [t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, 'suspended', 'active', 'system', 'b')", [next("ev"), t.tenant]);
      await c.query("COMMIT");
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    const after = (await admin.query("SELECT lifecycle_state, lifecycle_changed_at, updated_at FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0] as { lifecycle_state: string; lifecycle_changed_at: Date; updated_at: Date };
    expect(after.lifecycle_state).toBe("active");
    expect(after.lifecycle_changed_at.getTime()).toBeGreaterThan(before.lifecycle_changed_at.getTime());
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
  });

  it("en endring som IKKE rører livssyklusen krever ingen hendelse, og lar lifecycle_changed_at stå", async () => {
    const t = await freshOrg();
    const before = (await admin.query("SELECT lifecycle_changed_at FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0] as { lifecycle_changed_at: Date };
    await sleep(25);
    await admin.query("UPDATE organizations SET legal_name = 'Nytt Navn AS', jurisdiction = 'NO', registration_id = '1 2 3' WHERE tenant_id = $1", [t.tenant]);
    expect((await admin.query("SELECT lifecycle_changed_at, lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ lifecycle_changed_at: before.lifecycle_changed_at, lifecycle_state: "active" });
  });

  it("eierskapsrelasjonen er UFORANDERLIG uten eksplisitt escape (begge retninger); med escape endres den og HVER endring revideres", async () => {
    const t = await freshOrg({ relation: "external" });
    await expect(admin.query("UPDATE organizations SET ownership_relation = 'owner_controlled' WHERE tenant_id = $1", [t.tenant])).rejects.toMatchObject(pgError("23514", /org_relation_change_not_authorized/));
    const t2 = await freshOrg({ relation: "owner_controlled" });
    await expect(admin.query("UPDATE organizations SET ownership_relation = 'external' WHERE tenant_id = $1", [t2.tenant])).rejects.toMatchObject(pgError("23514", /org_relation_change_not_authorized/));
    // en variabel med feil verdi er ikke nok
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL jarvis.org_relation_change = 'yes'");
      await expect(c.query("UPDATE organizations SET ownership_relation = 'owner_controlled' WHERE tenant_id = $1", [t.tenant])).rejects.toMatchObject(pgError("23514", /org_relation_change_not_authorized/));
      await c.query("ROLLBACK");
      await c.query("BEGIN");
      await c.query("SET LOCAL jarvis.org_relation_change = 'on'");
      await c.query("UPDATE organizations SET ownership_relation = 'owner_controlled' WHERE tenant_id = $1", [t.tenant]);
      await c.query("COMMIT");
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    expect((await admin.query("SELECT ownership_relation FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ ownership_relation: "owner_controlled" });
    const audit = (await admin.query("SELECT type, decision, payload FROM audit_events WHERE tenant_id = $1 AND type = 'org.relation_changed'", [t.tenant])).rows;
    expect(audit).toEqual([{ type: "org.relation_changed", decision: "ALLOW", payload: { from: "external", to: "owner_controlled" } }]);
  });
});

describe("E: org_lifecycle_events", () => {
  async function insertEvent(over: Record<string, unknown>): Promise<unknown> {
    const t = (over["tenant"] as string | undefined) ?? (await freshOrg()).tenant;
    const row = { event_id: next("ev"), tenant_id: t, from_state: "active", to_state: "suspended", actor_kind: "system", actor_person_id: null, reason: "grunn", evidence_ref: null, facts: "{}", ...over };
    delete (row as Record<string, unknown>)["tenant"];
    return admin.query(
      "INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, evidence_ref, facts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)",
      [row.event_id, row.tenant_id, row.from_state, row.to_state, row.actor_kind, row.actor_person_id, row.reason, row.evidence_ref, row.facts]
    );
  }

  it("er append-only for ALLE (også superbruker): UPDATE, DELETE og TRUNCATE avvises", async () => {
    const t = await freshOrg();
    await insertEvent({ tenant: t.tenant, event_id: "ev-append" });
    await expect(admin.query("UPDATE org_lifecycle_events SET reason = 'endret' WHERE tenant_id = $1", [t.tenant])).rejects.toThrow(/append_only_table/);
    await expect(admin.query("DELETE FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rejects.toThrow(/append_only_table/);
    await expect(admin.query("TRUNCATE org_lifecycle_events")).rejects.toThrow(/append_only_table/);
    expect((await admin.query("SELECT reason FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rows).toEqual([{ reason: "grunn" }]);
  });

  it("CHECK: eier-hendelse bærer en person, andre aktører aldri; selv-overgang, ulovlig par, tom/for lang årsak og ugyldig faktaform avvises", async () => {
    const t = await freshOrg();
    const person = t.person;
    await insertEvent({ tenant: t.tenant, actor_kind: "owner", actor_person_id: person });
    await expect(insertEvent({ tenant: t.tenant, actor_kind: "owner", actor_person_id: null })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, actor_kind: "system", actor_person_id: person })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, actor_kind: "migration", actor_person_id: person })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, from_state: "active", to_state: "active" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, from_state: "active", to_state: "archived" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, from_state: "deleted", to_state: "active" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, reason: "" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, reason: "x".repeat(501) })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, evidence_ref: "" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, evidence_ref: "x".repeat(201) })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, facts: "[]" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, facts: JSON.stringify({ k: "x".repeat(2100) }) })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, to_state: "paused" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, from_state: "paused" })).rejects.toMatchObject(pgError("23514"));
    await expect(insertEvent({ tenant: t.tenant, actor_kind: "robot" })).rejects.toMatchObject(pgError("23514"));
  });

  it("CHECK mot ALLE 36 (fra, til)-par (håndskrevet fasit, uavhengig av TS-listen): kun de 10 lovlige tas imot av hendelsestabellen - en lovlig-ser-ut-par som archived>active slipper aldri inn", async () => {
    const states = ["active", "suspended", "offboarding", "archived", "delete_pending", "deleted"];
    const legal = new Set(["active>suspended", "active>offboarding", "suspended>active", "suspended>offboarding", "offboarding>suspended", "offboarding>archived", "archived>suspended", "archived>delete_pending", "delete_pending>archived", "delete_pending>deleted"]);
    const t = await freshOrg();
    let accepted = 0;
    for (const from of states) {
      for (const to of states) {
        const attempt = insertEvent({ tenant: t.tenant, from_state: from, to_state: to });
        if (legal.has(`${from}>${to}`)) {
          await attempt;
          accepted += 1;
        } else {
          await expect(attempt, `${from}>${to}`).rejects.toMatchObject(pgError("23514"));
        }
      }
    }
    expect(accepted).toBe(10);
    expect(((await admin.query("SELECT count(*)::int AS n FROM org_lifecycle_events WHERE tenant_id = $1 AND from_state IS NOT NULL", [t.tenant])).rows[0] as { n: number }).n).toBe(10);
  });

  it("første rad (fra-tilstand NULL): `active` av enhver aktør, en annen til-tilstand kun for migration/system (bakfylling), aldri for en eier", async () => {
    const t = await freshOrg();
    await insertEvent({ tenant: t.tenant, event_id: "ev-first-a", from_state: null, to_state: "active", actor_kind: "owner", actor_person_id: t.person });
    await insertEvent({ tenant: t.tenant, event_id: "ev-first-b", from_state: null, to_state: "suspended", actor_kind: "migration" });
    await insertEvent({ tenant: t.tenant, event_id: "ev-first-c", from_state: null, to_state: "archived", actor_kind: "system" });
    await expect(insertEvent({ tenant: t.tenant, event_id: "ev-first-d", from_state: null, to_state: "suspended", actor_kind: "owner", actor_person_id: t.person })).rejects.toMatchObject(pgError("23514"));
  });

  it("FK: ukjent tenant og ukjent person avvises; nøkkelen er (tenant_id, event_id) - samme id i to tenants er lov, to ganger i samme tenant er det ikke", async () => {
    await expect(insertEvent({ tenant: "t-finnes-ikke" })).rejects.toMatchObject(pgError("23503"));
    const t1 = await freshOrg();
    const t2 = await freshOrg();
    await expect(insertEvent({ tenant: t1.tenant, actor_kind: "owner", actor_person_id: "p-finnes-ikke" })).rejects.toMatchObject(pgError("23503"));
    await insertEvent({ tenant: t1.tenant, event_id: "ev-samme" });
    await insertEvent({ tenant: t2.tenant, event_id: "ev-samme" });
    await expect(insertEvent({ tenant: t1.tenant, event_id: "ev-samme" })).rejects.toMatchObject(pgError("23505"));
  });

  it("txid settes av databasen til transaksjonens egen id, og occurred_at har standard now()", async () => {
    const t = await freshOrg();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      const tx = (await c.query("SELECT txid_current()::text AS t")).rows[0] as { t: string };
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ('ev-txid', $1, 'active', 'suspended', 'system', 'x')", [t.tenant]);
      await c.query("COMMIT");
      expect((await c.query("SELECT txid::text AS t FROM org_lifecycle_events WHERE tenant_id = $1 AND event_id = 'ev-txid'", [t.tenant])).rows[0]).toEqual({ t: tx.t });
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    const row = (await admin.query("SELECT occurred_at FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rows[0] as { occurred_at: Date };
    expect(Math.abs(Date.now() - row.occurred_at.getTime())).toBeLessThan(60_000);
  });
});

describe("F: business_units", () => {
  const ins = (tenant: string, id: string, name: string, extra = ""): Promise<unknown> => admin.query(`INSERT INTO business_units (business_unit_id, tenant_id, name ${extra ? ", " + extra.split("=")[0] : ""}) VALUES ($1, $2, $3 ${extra ? ", " + extra.split("=")[1] : ""})`, [id, tenant, name]);

  it("standarder, CHECK-er og unik (tenant, navn); samme business_unit_id i to tenants er lov", async () => {
    const t1 = await freshOrg();
    const t2 = await freshOrg();
    await ins(t1.tenant, "bu-1", "Produkt");
    await ins(t2.tenant, "bu-1", "Produkt");
    expect((await admin.query("SELECT status, budget_profile FROM business_units WHERE tenant_id = $1", [t1.tenant])).rows[0]).toEqual({ status: "active", budget_profile: null });
    await expect(ins(t1.tenant, "bu-2", "Produkt")).rejects.toMatchObject(pgError("23505"));
    await expect(ins(t1.tenant, "bu-1", "Annet")).rejects.toMatchObject(pgError("23505"));
    await expect(ins(t1.tenant, "bu-3", "")).rejects.toMatchObject(pgError("23514"));
    await expect(ins(t1.tenant, "bu-4", "x".repeat(121))).rejects.toMatchObject(pgError("23514"));
    await expect(ins(t1.tenant, "bu-5", "ok", "status='gone'")).rejects.toMatchObject(pgError("23514"));
    await expect(ins(t1.tenant, "bu-6", "ok2", "budget_profile=''")).rejects.toMatchObject(pgError("23514"));
    await expect(ins("t-finnes-ikke", "bu-7", "ok3")).rejects.toMatchObject(pgError("23503"));
    await ins(t1.tenant, "bu-8", "arkivert", "status='archived'");
  });
});

describe("G: runtime-rollen (RLS og minste privilegium)", () => {
  it("INSERT med de nye kolonnene virker i EGEN tenant-kontekst (provisjonerings-banen) og avvises (RLS) for en annen tenant", async () => {
    const t = await freshTenant();
    await withTenantTransaction(app, t.tenant, async (client) => {
      await client.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, owner_person_id, legal_name, jurisdiction) VALUES ($1, $2, 'x', 'owner_controlled', $3, 'Eksempel AS', 'NO')", [next("org-sch"), t.tenant, t.person]);
      await client.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, NULL, 'active', 'owner', $3, 'opprettet')", [next("ev"), t.tenant, t.person]);
      const p = next("p-sch-g");
      await client.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
      await client.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles, status, limits) VALUES ($1, $2, 'member', '{viewer_auditor}', 'invited', '{}'::jsonb)", [p, t.tenant]);
    });
    await expect(withTenantTransaction(app, t.tenant, (client) => client.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-evil', $1, 'x')", [A]))).rejects.toThrow(/row-level security/);
    await expect(withTenantTransaction(app, t.tenant, (client) => client.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, to_state, actor_kind, reason) VALUES ('ev-evil', $1, 'active', 'system', 'x')", [A]))).rejects.toThrow(/row-level security/);
  });

  it("lesing: kun egen tenant (profil, medlemskap, hendelser, enheter); en annen tenants rader er usynlige og en kontekstløs spørring ser ingenting", async () => {
    await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ('ev-vis-a', $1, 'active', 'suspended', 'system', 'x') ON CONFLICT DO NOTHING", [A]);
    await admin.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('bu-vis-a', $1, 'A-enhet') ON CONFLICT DO NOTHING", [A]);
    for (const table of ["organizations", "person_tenants", "org_lifecycle_events", "business_units"]) {
      const own = await withTenantTransaction(app, A, async (c) => (await c.query(`SELECT DISTINCT tenant_id FROM ${table}`)).rows);
      expect(own, table).toEqual([{ tenant_id: A }]);
      const foreign = await withTenantTransaction(app, B, async (c) => (await c.query(`SELECT tenant_id FROM ${table} WHERE tenant_id = $1`, [A])).rows);
      expect(foreign, table).toEqual([]);
      expect((await app.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0], `${table} uten kontekst`).toEqual({ n: 0 });
    }
  });

  it("ingen UPDATE/DELETE/TRUNCATE på profil og medlemskap, ingen UPDATE/DELETE/TRUNCATE på hendelser, kun SELECT på enheter (permission denied)", async () => {
    const denied = /permission denied/;
    await withTenantTransaction(app, A, async (c) => {
      for (const sql of [
        "UPDATE organizations SET lifecycle_state = 'suspended'", "DELETE FROM organizations", "TRUNCATE organizations",
        "UPDATE person_tenants SET status = 'suspended', status_reason = 'x'", "UPDATE person_tenants SET membership_epoch = 99", "DELETE FROM person_tenants", "TRUNCATE person_tenants",
        "UPDATE org_lifecycle_events SET reason = 'x'", "DELETE FROM org_lifecycle_events", "TRUNCATE org_lifecycle_events",
        "INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('bu-x', 'x', 'x')", "UPDATE business_units SET name = 'x'", "DELETE FROM business_units"
      ]) {
        await c.query("SAVEPOINT s");
        await expect(c.query(sql), sql).rejects.toThrow(denied);
        await c.query("ROLLBACK TO SAVEPOINT s");
      }
    });
  });

  it("privilegiene er EKSAKT: organizations/person_tenants SELECT+INSERT (uendret fra main), org_lifecycle_events SELECT+INSERT, business_units SELECT - ingen REFERENCES/TRIGGER/TRUNCATE", async () => {
    const rows = (await admin.query(
      `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs
         FROM information_schema.role_table_grants
        WHERE grantee = 'jarvis_app' AND table_schema = 'public' AND table_name IN ('organizations', 'person_tenants', 'org_lifecycle_events', 'business_units')
        GROUP BY table_name ORDER BY table_name`
    )).rows;
    expect(rows).toEqual([
      { table_name: "business_units", privs: "SELECT" },
      { table_name: "org_lifecycle_events", privs: "INSERT,SELECT" },
      { table_name: "organizations", privs: "INSERT,SELECT" },
      { table_name: "person_tenants", privs: "INSERT,SELECT" }
    ]);
  });

  it("alle fire tabellene har FORCE RLS og én policy som strengt avgrenser på tenant_id (USING og WITH CHECK)", async () => {
    const rows = (await admin.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
         FROM pg_class c WHERE c.relname IN ('organizations', 'person_tenants', 'org_lifecycle_events', 'business_units') AND c.relnamespace = 'public'::regnamespace ORDER BY 1`
    )).rows;
    expect(rows).toEqual([
      { relname: "business_units", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      { relname: "org_lifecycle_events", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      { relname: "organizations", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      { relname: "person_tenants", relrowsecurity: true, relforcerowsecurity: true, policies: 1 }
    ]);
  });
});
