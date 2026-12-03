import { copyFile, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MEMBERSHIP_STATUSES, MEMBERSHIP_STATUS_PAIRS, ORG_LIFECYCLE_PAIRS, ORG_LIFECYCLE_STATES, ORG_OWNERSHIP_RELATIONS, ORG_ROLES
} from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K1/K2: migrasjon 160 (skjema, expand) og 161 (bakfylling) OPPOVER fra main-skjemaet (alle migrasjoner før 160) med EKSISTERENDE data.
 *  A. ingen eksisterende rad brytes; nye kolonner har trygge standarder; epoken er 1 etter bakfyllingen (bakfylling er ikke en endring).
 *  B. bakfyllingen: én profil per kind=business-tenant (aldri en personlig tenant), eier kun når nøyaktig én aktiv eier finnes, en eksisterende profilrad beholdes og får eier, én «historikk starter her»-hendelse per profil.
 *  C. IDEMPOTENS: bakfyllings-SQL-en kjørt to og tre ganger endrer INGENTING (full øyeblikksbilde-likhet), og tar med en tenant opprettet etter migreringen.
 *  D. vokabularet i CHECK-/trigger-listene i databasen er NØYAKTIG TS-listene i contracts (drift i begge retninger er rødt).
 *  E. eldre skrivemønstre virker uendret (INSERT uten de nye kolonnene, fritekst-rollene member/delegate).
 *  F. expand-regelen: migrasjonene inneholder ingen DROP/RENAME/TRUNCATE/DELETE.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const F160 = "160_org_profile_membership_v2.sql";
const F161 = "161_org_profile_backfill.sql";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let applied: string[] = [];
let legacyOrgBefore: Record<string, unknown>;
let legacyMembersBefore: Array<Record<string, unknown>>;

const T_PERSON = "t-mc2-person";
const T_A = "t-mc2-biz-a";
const T_B = "t-mc2-biz-b";
const T_C = "t-mc2-biz-c";
const T_D = "t-mc2-biz-d";
const P1 = "p-mc2-one";
const P2 = "p-mc2-two";
const P3 = "p-mc2-three";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-mig-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  // 1) «main-skjemaet»: alle migrasjoner FØR 160 (en midlertidig katalog med kopier; ingenting slettes).
  const before = await mkdtemp(join(tmpdir(), "jarvis-mig-before160-"));
  for (const file of (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < 160)) await copyFile(join(MIGRATIONS, file), join(before, file));
  const first = await runMigrations(admin, before);
  expect(first.some((f) => /^16\d_/.test(f))).toBe(false);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_PERSON}', 'Personlig', 'person'), ('${T_A}', 'Bedrift A', 'business'), ('${T_B}', 'Bedrift B', 'business'), ('${T_C}', 'Bedrift C', 'business'), ('${T_D}', 'Bedrift D', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${P1}', 'En'), ('${P2}', 'To'), ('${P3}', 'Tre');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${P1}', '${T_PERSON}');
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES
      ('${P1}', '${T_A}', 'owner'), ('${P2}', '${T_A}', 'delegate'),
      ('${P1}', '${T_B}', 'owner'), ('${P2}', '${T_B}', 'owner'),
      ('${P3}', '${T_C}', 'member'), ('${P2}', '${T_C}', 'delegate'),
      ('${P1}', '${T_D}', 'owner');
    INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-legacy-d', '${T_D}', 'Legacy D');
  `);
  legacyOrgBefore = (await admin.query("SELECT org_id, tenant_id, name, created_at FROM organizations")).rows[0] as Record<string, unknown>;
  legacyMembersBefore = (await admin.query("SELECT person_id, tenant_id, role FROM person_tenants ORDER BY tenant_id, person_id")).rows as Array<Record<string, unknown>>;
  // 2) oppover fra main-skjemaet: KUN 160 og 161 (og eventuelt senere) gjenstår
  applied = await runMigrations(admin);
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

const code = (sql: string): string => sql.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
async function snapshot(): Promise<string> {
  const orgs = (await admin.query("SELECT org_id, tenant_id, name, ownership_relation, lifecycle_state, owner_person_id, updated_at, lifecycle_changed_at FROM organizations ORDER BY tenant_id")).rows;
  const events = (await admin.query("SELECT event_id, tenant_id, from_state, to_state, actor_kind, reason, occurred_at, txid FROM org_lifecycle_events ORDER BY event_id")).rows;
  const members = (await admin.query("SELECT person_id, tenant_id, role, status, org_roles, limits, valid_from, valid_to, membership_epoch, updated_at, status_changed_at FROM person_tenants ORDER BY tenant_id, person_id")).rows;
  return JSON.stringify({ orgs, events, members });
}

describe("A: oppover fra main-skjemaet med eksisterende data", () => {
  it("160 og 161 ble anvendt (i den rekkefølgen) og en ny kjøring anvender ingenting", async () => {
    // KUN MC-2s egne to (160 og 161): 162 og senere er andre pakkers (WP-MC3 la til 162, WP-MC13a bruker 164, og resten av 163-169 er reservert) og skal ikke felle denne testen
    expect(applied.filter((f) => /^16[01]_/.test(f))).toEqual([F160, F161]);
    expect(await runMigrations(admin)).toEqual([]);
  });

  it("eksisterende person_tenants-rader er uendret i de gamle kolonnene, og antallet er det samme", async () => {
    const rows = (await admin.query("SELECT person_id, tenant_id, role FROM person_tenants ORDER BY tenant_id, person_id")).rows;
    expect(rows).toEqual(legacyMembersBefore);
    expect(rows).toHaveLength(8);
  });

  it("alle medlemskap fikk trygge standarder: active, epoke 1, ingen grenser, ubegrenset gyldighet, ingen årsak", async () => {
    const rows = (await admin.query("SELECT status, membership_epoch, limits, valid_from, valid_to, status_reason FROM person_tenants")).rows;
    expect(rows).toHaveLength(8);
    for (const r of rows as Array<Record<string, unknown>>) {
      expect(r).toEqual({ status: "active", membership_epoch: "1", limits: {}, valid_from: null, valid_to: null, status_reason: null });
    }
  });

  it("typede roller: legacy `owner` => {owner}; `member`/`delegate` => {} (minste privilegium); bakfyllingen økte IKKE epoken", async () => {
    const rows = (await admin.query("SELECT role, org_roles, membership_epoch FROM person_tenants ORDER BY role, tenant_id, person_id")).rows as Array<{ role: string; org_roles: string[]; membership_epoch: string }>;
    for (const r of rows) {
      expect(r.org_roles, r.role).toEqual(r.role === "owner" ? ["owner"] : []);
      expect(r.membership_epoch).toBe("1");
    }
    expect(rows.filter((r) => r.role === "owner")).toHaveLength(5);
  });

  it("den eldre organizations-raden er uendret i de gamle kolonnene og fikk nye standarder", async () => {
    const row = (await admin.query("SELECT org_id, tenant_id, name, created_at FROM organizations WHERE org_id = 'org-legacy-d'")).rows[0];
    expect(row).toEqual(legacyOrgBefore);
    const profile = (await admin.query("SELECT ownership_relation, lifecycle_state, legal_name, registration_id, jurisdiction, security_tier FROM organizations WHERE org_id = 'org-legacy-d'")).rows[0];
    expect(profile).toEqual({ ownership_relation: "owner_controlled", lifecycle_state: "active", legal_name: null, registration_id: null, jurisdiction: null, security_tier: null });
  });
});

describe("B: bakfyllingen", () => {
  it("nøyaktig én profil per kind=business-tenant (4), aldri for den personlige tenanten", async () => {
    const rows = (await admin.query("SELECT tenant_id, org_id FROM organizations ORDER BY tenant_id")).rows as Array<{ tenant_id: string; org_id: string }>;
    expect(rows.map((r) => r.tenant_id)).toEqual([T_A, T_B, T_C, T_D]);
    expect(rows.find((r) => r.tenant_id === T_PERSON)).toBeUndefined();
    expect(rows.find((r) => r.tenant_id === T_A)?.org_id).toBe(`org-${T_A}`);
    expect(rows.find((r) => r.tenant_id === T_D)?.org_id).toBe("org-legacy-d");
  });

  it("profilen arver navnet fra tenanten, er owner_controlled og active, og har ingen juridiske felt satt", async () => {
    const rows = (await admin.query("SELECT t.tenant_id, t.name AS tenant_name, o.name, o.ownership_relation, o.lifecycle_state, o.legal_name, o.registration_id, o.jurisdiction, o.security_tier FROM organizations o JOIN tenants t USING (tenant_id) WHERE t.tenant_id <> $1 ORDER BY 1", [T_D])).rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ name: r["tenant_name"], ownership_relation: "owner_controlled", lifecycle_state: "active", legal_name: null, registration_id: null, jurisdiction: null, security_tier: null });
  });

  it("eier settes KUN når nøyaktig én aktiv eier finnes: én eier => personen; to eiere eller ingen => NULL (uavklart, aldri gjettet); eksisterende profilrad fylles", async () => {
    const owners = Object.fromEntries(((await admin.query("SELECT tenant_id, owner_person_id FROM organizations")).rows as Array<{ tenant_id: string; owner_person_id: string | null }>).map((r) => [r.tenant_id, r.owner_person_id]));
    expect(owners).toEqual({ [T_A]: P1, [T_B]: null, [T_C]: null, [T_D]: P1 });
  });

  it("én «historikk starter her»-hendelse per profil (migration, fra NULL til active, ærlig tekst)", async () => {
    const rows = (await admin.query("SELECT tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, txid FROM org_lifecycle_events ORDER BY tenant_id")).rows as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["tenant_id"])).toEqual([T_A, T_B, T_C, T_D]);
    for (const r of rows) {
      expect(r).toMatchObject({ from_state: null, to_state: "active", actor_kind: "migration", actor_person_id: null, txid: "0" });
      expect(String(r["reason"])).toMatch(/historikk fra før/);
    }
  });
});

describe("C: bakfyllingen er idempotent (kjørt to og tre ganger)", () => {
  it("161-SQL-en kjørt på nytt endrer INGENTING (profiler, hendelser, medlemskap, tidsstempler, epoker)", async () => {
    const sql = await readFile(join(MIGRATIONS, F161), "utf8");
    const before = await snapshot();
    await admin.query(sql);
    expect(await snapshot()).toBe(before);
    await admin.query(sql);
    expect(await snapshot()).toBe(before);
  });

  it("en tenant opprettet ETTER migreringen (eldre kode uten profil) får profil og hendelse ved ny kjøring - uten å røre øvrige rader eller epoker", async () => {
    await admin.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc2-biz-e', 'Bedrift E', 'business');
      INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P1}', 't-mc2-biz-e', 'owner');`);
    expect((await admin.query("SELECT count(*)::int AS n FROM organizations WHERE tenant_id = 't-mc2-biz-e'")).rows[0]).toEqual({ n: 0 });
    const sql = await readFile(join(MIGRATIONS, F161), "utf8");
    const others = JSON.stringify((await admin.query("SELECT * FROM organizations WHERE tenant_id <> 't-mc2-biz-e' ORDER BY tenant_id")).rows);
    await admin.query(sql);
    const created = (await admin.query("SELECT org_id, owner_person_id, ownership_relation, lifecycle_state FROM organizations WHERE tenant_id = 't-mc2-biz-e'")).rows;
    expect(created).toEqual([{ org_id: "org-t-mc2-biz-e", owner_person_id: P1, ownership_relation: "owner_controlled", lifecycle_state: "active" }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM org_lifecycle_events WHERE tenant_id = 't-mc2-biz-e'")).rows[0]).toEqual({ n: 1 });
    expect(JSON.stringify((await admin.query("SELECT * FROM organizations WHERE tenant_id <> 't-mc2-biz-e' ORDER BY tenant_id")).rows)).toBe(others);
    expect((await admin.query("SELECT DISTINCT membership_epoch FROM person_tenants")).rows).toEqual([{ membership_epoch: "1" }]);
    // en ny kjøring etter dette er igjen en no-op
    const snap = await snapshot();
    await admin.query(sql);
    expect(await snapshot()).toBe(snap);
  });

  it("en eksisterende profil som mangler eier får den bare når nøyaktig én aktiv eier finnes, og en satt eier overskrives ALDRI", async () => {
    // T_B har to eiere: sett eieren manuelt, og kjør bakfyllingen på nytt - den manuelle verdien skal stå
    await admin.query(`UPDATE organizations SET owner_person_id = '${P2}' WHERE tenant_id = '${T_B}'`);
    const sql = await readFile(join(MIGRATIONS, F161), "utf8");
    await admin.query(sql);
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [T_B])).rows[0]).toEqual({ owner_person_id: P2 });
    // T_A: eieren er satt; en annen eier legges til senere (to eiere) - bakfyllingen endrer ikke den satte eieren
    await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P3}', '${T_A}', 'owner')`);
    await admin.query(sql);
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [T_A])).rows[0]).toEqual({ owner_person_id: P1 });
  });
});

describe("D: vokabularet i databasen er NØYAKTIG TS-listene (drift i begge retninger er rødt)", () => {
  const tokens = (def: string, filter: RegExp = /./): string[] => [...new Set([...def.matchAll(/'([^']*)'/g)].map((m) => m[1] as string).filter((t) => filter.test(t)))].sort();
  async function constraintTokens(table: string, name: string, filter?: RegExp): Promise<string[]> {
    const r = await admin.query("SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = $1::regclass AND c.conname = $2", [table, name]);
    expect(r.rows, `${table}.${name} finnes`).toHaveLength(1);
    return tokens((r.rows[0] as { def: string }).def, filter);
  }
  async function functionTokens(fn: string, filter: RegExp): Promise<string[]> {
    const r = await admin.query("SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'public'::regnamespace", [fn]);
    expect(r.rows, `${fn} finnes`).toHaveLength(1);
    return tokens((r.rows[0] as { def: string }).def, filter);
  }
  const sorted = (xs: readonly string[]): string[] => [...xs].sort();
  const PAIR = /^[a-z_]+>[a-z_]+$/;

  it("livssyklustilstandene: CHECK på organizations og org_lifecycle_events (fra og til)", async () => {
    expect(await constraintTokens("organizations", "organizations_lifecycle_state_ck")).toEqual(sorted(ORG_LIFECYCLE_STATES));
    const fromTo = await admin.query("SELECT pg_get_constraintdef(c.oid) AS def, c.conname FROM pg_constraint c WHERE c.conrelid = 'org_lifecycle_events'::regclass AND c.contype = 'c'");
    const states = (fromTo.rows as Array<{ def: string; conname: string }>).filter((r) => r.def.includes("'archived'") && !r.def.includes(">"));
    expect(states.length).toBeGreaterThanOrEqual(2); // from_state og to_state
    for (const s of states) expect(tokens(s.def), s.conname).toEqual(sorted(ORG_LIFECYCLE_STATES));
  });

  it("de lovlige livssyklusparene: trigger-funksjonen OG tabell-CHECK-en har nøyaktig TS-parene", async () => {
    expect(await functionTokens("jarvis_org_lifecycle_guard", PAIR)).toEqual(sorted(ORG_LIFECYCLE_PAIRS));
    const r = await admin.query("SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = 'org_lifecycle_events'::regclass AND c.contype = 'c'");
    const pairDef = (r.rows as Array<{ def: string }>).find((x) => x.def.includes("'active>suspended'"));
    expect(pairDef, "CHECK med lovlige par").toBeDefined();
    expect(tokens(pairDef!.def, PAIR)).toEqual(sorted(ORG_LIFECYCLE_PAIRS));
  });

  it("medlemskapsstatusene og de lovlige parene (trigger)", async () => {
    expect(await constraintTokens("person_tenants", "person_tenants_status_ck")).toEqual(sorted(MEMBERSHIP_STATUSES));
    expect(await functionTokens("jarvis_person_tenants_guard", PAIR)).toEqual(sorted(MEMBERSHIP_STATUS_PAIRS));
  });

  it("rollevokabularet: CHECK-en har nøyaktig de ni TS-rollene", async () => {
    expect(await constraintTokens("person_tenants", "person_tenants_org_roles_ck")).toEqual(sorted(ORG_ROLES));
  });

  it("eierskapsrelasjonene", async () => {
    expect(await constraintTokens("organizations", "organizations_relation_ck")).toEqual(sorted(ORG_OWNERSHIP_RELATIONS));
  });
});

describe("E: eldre skrivemønstre virker uendret", () => {
  it("INSERT i person_tenants uten de nye kolonnene (role default og fritekst-roller) og i organizations uten profilfeltene", async () => {
    await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mc2-legacy', 'Legacy', 'business')`);
    await admin.query(`INSERT INTO people (person_id, display_name) VALUES ('p-mc2-legacy-a', 'A'), ('p-mc2-legacy-b', 'B'), ('p-mc2-legacy-c', 'C')`);
    await admin.query(`INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-mc2-legacy-a', 't-mc2-legacy')`);
    await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('p-mc2-legacy-b', 't-mc2-legacy', 'member'), ('p-mc2-legacy-c', 't-mc2-legacy', 'delegate')`);
    await admin.query(`INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-mc2-legacy', 't-mc2-legacy', 'Legacy')`);
    const rows = (await admin.query("SELECT person_id, role, status, org_roles, membership_epoch FROM person_tenants WHERE tenant_id = 't-mc2-legacy' ORDER BY person_id")).rows;
    expect(rows).toEqual([
      { person_id: "p-mc2-legacy-a", role: "owner", status: "active", org_roles: [], membership_epoch: "1" },
      { person_id: "p-mc2-legacy-b", role: "member", status: "active", org_roles: [], membership_epoch: "1" },
      { person_id: "p-mc2-legacy-c", role: "delegate", status: "active", org_roles: [], membership_epoch: "1" }
    ]);
    expect((await admin.query("SELECT ownership_relation, lifecycle_state FROM organizations WHERE org_id = 'org-mc2-legacy'")).rows[0]).toEqual({ ownership_relation: "owner_controlled", lifecycle_state: "active" });
  });

  it("fritekst-rollen `role` er fortsatt fritekst (ingen CHECK på den eldre kolonnen)", async () => {
    await admin.query(`INSERT INTO people (person_id, display_name) VALUES ('p-mc2-free', 'F')`);
    await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('p-mc2-free', 't-mc2-legacy', 'hva-som-helst')`);
    expect((await admin.query("SELECT role FROM person_tenants WHERE person_id = 'p-mc2-free'")).rows).toEqual([{ role: "hva-som-helst" }]);
  });
});

describe("F: expand-regelen (append-only migrasjoner uten destruktive setninger)", () => {
  it("160 og 161 inneholder ingen DROP-, TRUNCATE-, DELETE FROM- eller RENAME-setninger (triggere på append-only-tabellen er ikke setninger som sletter)", async () => {
    for (const file of [F160, F161]) {
      const c = code(await readFile(join(MIGRATIONS, file), "utf8"));
      expect(c, file).not.toMatch(/^\s*(DROP|TRUNCATE|DELETE\s+FROM)\b/im);
      expect(c, file).not.toMatch(/\bDROP\s+(COLUMN|CONSTRAINT|NOT\s+NULL|DEFAULT|TABLE|INDEX|TRIGGER|FUNCTION)\b/i);
      expect(c, file).not.toMatch(/\bRENAME\b/i);
    }
  });

  it("161 er ren data (ingen DDL) og 160 oppretter nøyaktig to nye tabeller", async () => {
    const c161 = code(await readFile(join(MIGRATIONS, F161), "utf8"));
    expect(c161).not.toMatch(/\bCREATE\b|\bALTER\b|\bGRANT\b/i);
    const c160 = code(await readFile(join(MIGRATIONS, F160), "utf8"));
    expect([...c160.matchAll(/^CREATE TABLE (\w+)/gm)].map((m) => m[1])).toEqual(["org_lifecycle_events", "business_units"]);
  });
});
