import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@jarvis/core";
import { seedBusiness, startTierDb, type TierDb } from "./support/db.ts";
import { seedHome, seedSession, type SeededSession } from "./support/empire-fixtures.ts";

/**
 * WP-MCE2: migrasjon 192 mot ekte Postgres (alle migrasjoner). Vaktene under gjelder uansett kode: epoken for sammensetningen, historikken (rader slettes aldri), engangsposten for et grant (kun forbruk/tilbakekall én gang),
 * minste privilegium og RLS i hjemtenanten.
 */
const HOME = "t-mce2-home";
const OTHER = "t-mce2-other";
const ENT = "t-mce2-ent";
const ENT2 = "t-mce2-ent2";
const OWNER = "person-mce2-owner";
const STRANGER = "person-mce2-other";
const TABLES = ["empires", "empire_entities", "empire_sessions"] as const;

let db: TierDb;
let session: SeededSession;
let otherSession: SeededSession;

beforeAll(async () => {
  db = await startTierDb();
  await seedHome(db.adminPool, HOME, OWNER);
  await seedHome(db.adminPool, OTHER, STRANGER);
  await seedBusiness(db.adminPool, ENT, OWNER);
  await seedBusiness(db.adminPool, ENT2, OWNER);
  session = await seedSession(db.adminPool, { home: HOME, person: OWNER, device: "dev-mce2-schema" });
  otherSession = await seedSession(db.adminPool, { home: OTHER, person: STRANGER, device: "dev-mce2-schema-other" });
}, 300_000);

afterAll(async () => {
  await db?.stop();
});

const inTenant = <T,>(tenant: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(db.appPool, tenant, fn);
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.adminPool.query(sql, params)).rows as T[];
const hex = (seed: string): string => Buffer.from(seed.padEnd(32, "x")).toString("hex").slice(0, 64);

const createEmpire = (id: string, tenant = HOME, person = OWNER): Promise<unknown> =>
  inTenant(tenant, (c) => c.query("INSERT INTO empires (empire_id, tenant_id, person_id, source) VALUES ($1, $2, $3, 'api')", [id, tenant, person]));
const addEntry = (entry: string, empire: string, entity: string, tenant = HOME): Promise<unknown> =>
  inTenant(tenant, (c) => c.query("INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, source) VALUES ($1, $2, $3, $4, $5, 'api')", [entry, tenant, empire, entity, OWNER]));
const removeEntry = (entry: string, tenant = HOME): Promise<pg.QueryResult> =>
  inTenant(tenant, (c) => c.query("UPDATE empire_entities SET removed_at = now(), removed_by = $2 WHERE entry_id = $1 AND removed_at IS NULL", [entry, OWNER]));
const epoch = async (empire: string): Promise<number> => Number((await rows<{ composition_epoch: string }>("SELECT composition_epoch FROM empires WHERE empire_id = $1", [empire]))[0]?.composition_epoch);

const grantRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  jti: `jti-${randomBytes(12).toString("hex")}`,
  tenant_id: HOME,
  person_id: OWNER,
  empire_id: "emp-schema",
  session_grant_id: session.session_grant_id,
  device_id: "dev-mce2-schema",
  device_key_fingerprint: session.keys.fingerprint,
  entity_set_hash: hex("set"),
  tier: "T2",
  membership_epoch: 1,
  policy_epoch: 0,
  tier_epoch: 1,
  empire_epoch: 1,
  source: "api",
  issued_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  ...overrides
});
const insertGrant = (overrides: Record<string, unknown> = {}, tenant = HOME): Promise<string> => {
  const row = grantRow(overrides);
  const names = Object.keys(row);
  return inTenant(tenant, async (c) => {
    await c.query(`INSERT INTO empire_sessions (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`, names.map((n) => row[n]));
    return row["jti"] as string;
  });
};
const updateGrant = (jti: string, set: string, params: unknown[] = []): Promise<pg.QueryResult> => inTenant(HOME, (c) => c.query(`UPDATE empire_sessions SET ${set} WHERE jti = $1`, [jti, ...params]));

describe("192: tabeller, RLS og minste privilegium", () => {
  it("alle tre har FORCE RLS med tenant-policy, runtime har verken DELETE eller TRUNCATE og kan kun oppdatere de navngitte kolonnene", async () => {
    for (const table of TABLES) {
      const meta = await rows<{ rls: boolean; forced: boolean }>("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass", [table]);
      expect(meta[0], table).toEqual({ rls: true, forced: true });
      for (const privilege of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect((await rows<{ ok: boolean }>("SELECT has_table_privilege('jarvis_app', $1, $2) AS ok", [table, privilege]))[0]?.ok, `${table} ${privilege}`).toBe(false);
      }
      expect((await rows<{ ok: boolean }>("SELECT has_table_privilege('jarvis_app', $1, 'UPDATE') AS ok", [table]))[0]?.ok, `${table} tabell-UPDATE`).toBe(false);
      expect((await rows<{ ok: boolean }>("SELECT has_table_privilege('jarvis_definer', $1, 'SELECT') AS ok", [table]))[0]?.ok, `${table} definer`).toBe(false);
      expect((await rows<{ ok: boolean }>("SELECT has_table_privilege('public', $1, 'SELECT') AS ok", [table]))[0]?.ok, `${table} public`).toBe(false);
    }
    const updatable = async (table: string): Promise<string[]> =>
      (await rows<{ column_name: string }>(
        "SELECT column_name::text AS column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1::text AND has_column_privilege('jarvis_app', $1::text, column_name::text, 'UPDATE') ORDER BY 1",
        [table]
      )).map((r) => r.column_name);
    expect(await updatable("empires")).toEqual(["composition_epoch"]);
    expect(await updatable("empire_entities")).toEqual(["removed_at", "removed_by", "removed_session_id"]);
    expect(await updatable("empire_sessions")).toEqual(["consumed_at", "revoked_at", "revoked_by"]);
  });

  it("ingen ny SECURITY DEFINER-funksjon, og empire-triggerfunksjonene har låst search_path", async () => {
    const functions = await rows<{ proname: string; prosecdef: boolean; proconfig: string[] | null }>(
      "SELECT proname, prosecdef, proconfig FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'jarvis_empire%' ORDER BY 1"
    );
    expect(functions.length).toBeGreaterThanOrEqual(8);
    for (const f of functions) {
      expect(f.prosecdef, f.proname).toBe(false);
      expect(f.proconfig, f.proname).toContain("search_path=pg_catalog, public, pg_temp");
    }
  });
});

describe("192: sammensetningen og epoken", () => {
  it("epoken øker med nøyaktig 1 i SAMME transaksjon ved innmelding og fjerning; ny innmelding er en ny rad", async () => {
    await createEmpire("emp-schema");
    expect(await epoch("emp-schema")).toBe(0);
    await addEntry("entry-1", "emp-schema", ENT);
    expect(await epoch("emp-schema")).toBe(1);
    await expect(addEntry("entry-dup", "emp-schema", ENT)).rejects.toThrow(/empire_entities_active_uk|duplicate key/);
    expect(await epoch("emp-schema")).toBe(1);
    expect((await removeEntry("entry-1")).rowCount).toBe(1);
    expect(await epoch("emp-schema")).toBe(2);
    await addEntry("entry-2", "emp-schema", ENT);
    expect(await epoch("emp-schema")).toBe(3);
    expect((await rows("SELECT entry_id FROM empire_entities WHERE empire_id = 'emp-schema' ORDER BY added_at"))).toHaveLength(2);
  });

  it("historikken: uforanderlig, ingen gjenåpning, ingen ferdig fjernet rad, ingen endring av proveniens", async () => {
    await expect(inTenant(HOME, (c) => c.query("UPDATE empire_entities SET removed_at = NULL, removed_by = NULL WHERE entry_id = 'entry-1'"))).rejects.toThrow(/empire_entry_already_removed|empire_entry_update_not_a_removal/);
    await expect(db.adminPool.query("UPDATE empire_entities SET entity_tenant_id = $1 WHERE entry_id = 'entry-2'", [ENT2])).rejects.toThrow(/empire_entry_immutable/);
    await expect(db.adminPool.query("UPDATE empire_entities SET added_by = 'x' WHERE entry_id = 'entry-2'")).rejects.toThrow(/empire_entry_immutable/);
    await expect(db.adminPool.query("UPDATE empire_entities SET removed_at = now() WHERE entry_id = 'entry-1'")).rejects.toThrow(/empire_entry_already_removed/);
    await expect(db.adminPool.query("UPDATE empire_entities SET removed_session_id = 'x' WHERE entry_id = 'entry-2'")).rejects.toThrow(/empire_entry_update_not_a_removal/);
    await expect(
      inTenant(HOME, (c) => c.query("INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, removed_by, removed_at, source) VALUES ('entry-pre', $1, 'emp-schema', $2, 'p', 'p', now(), 'api')", [HOME, ENT2]))
    ).rejects.toThrow(/empire_entry_inserted_removed/);
    expect(await epoch("emp-schema")).toBe(3);
  });

  it("CHECK-en alene (triggerne av, som ved gjenoppretting) krever at fjerningsfeltene hører sammen", async () => {
    const client = await db.adminPool.connect();
    const insert = (id: string, removedAt: string, removedBy: string, removedSession: string) =>
      client.query(
        `INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, source, removed_at, removed_by, removed_session_id)
         VALUES ($1, $2, 'emp-schema', $3, 'p', 'api', ${removedAt}, ${removedBy}, ${removedSession})`,
        [id, HOME, ENT2]
      );
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      for (const [id, at, by, session] of [["entry-ck-1", "now()", "NULL", "NULL"], ["entry-ck-2", "NULL", "'p'", "NULL"], ["entry-ck-3", "NULL", "NULL", "'s'"]] as const) {
        await client.query("SAVEPOINT before_insert");
        await expect(insert(id, at, by, session), id).rejects.toThrow(/empire_entities_removal_ck/);
        await client.query("ROLLBACK TO SAVEPOINT before_insert");
      }
      expect((await insert("entry-ck-ok", "now()", "'p'", "'s'")).rowCount).toBe(1);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("ingen sletting eller tømming, heller ikke som admin utenom en erasure-transaksjon", async () => {
    await expect(db.adminPool.query("DELETE FROM empire_entities WHERE entry_id = 'entry-1'")).rejects.toThrow(/empire_delete_forbidden/);
    await expect(db.adminPool.query("DELETE FROM empires WHERE empire_id = 'emp-schema'")).rejects.toThrow(/empire_delete_forbidden/);
    await expect(db.adminPool.query("TRUNCATE empire_entities")).rejects.toThrow(/empire_delete_forbidden/);
    await expect(db.adminPool.query("TRUNCATE empires CASCADE")).rejects.toThrow(/empire_delete_forbidden/);
    // ENABLE ALWAYS: vakten virker også under replica-modus.
    const client = await db.adminPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await expect(client.query("DELETE FROM empire_entities WHERE entry_id = 'entry-1'")).rejects.toThrow(/empire_delete_forbidden/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const erasure = await db.adminPool.connect();
    try {
      await erasure.query("BEGIN");
      await erasure.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      expect((await erasure.query("DELETE FROM empire_entities WHERE entry_id = 'entry-1'")).rowCount).toBe(1);
    } finally {
      await erasure.query("ROLLBACK");
      erasure.release();
    }
  });

  it("empires: identitet og proveniens uforanderlig, epoken kan verken hoppe eller synke, én empire per eier", async () => {
    await expect(db.adminPool.query("UPDATE empires SET composition_epoch = composition_epoch + 2 WHERE empire_id = 'emp-schema'")).rejects.toThrow(/empire_composition_epoch_invalid/);
    await expect(db.adminPool.query("UPDATE empires SET composition_epoch = composition_epoch - 1 WHERE empire_id = 'emp-schema'")).rejects.toThrow(/empire_composition_epoch_invalid/);
    await expect(db.adminPool.query("UPDATE empires SET person_id = $1 WHERE empire_id = 'emp-schema'", [STRANGER])).rejects.toThrow(/empire_identity_immutable/);
    await expect(db.adminPool.query("UPDATE empires SET source = 'cli' WHERE empire_id = 'emp-schema'")).rejects.toThrow(/empire_identity_immutable/);
    await expect(createEmpire("emp-second")).rejects.toThrow(/empires_one_per_owner/);
    await expect(
      inTenant(HOME, (c) => c.query("INSERT INTO empires (empire_id, tenant_id, person_id, composition_epoch, source) VALUES ('emp-x', $1, $2, 5, 'api')", [HOME, OWNER]))
    ).rejects.toThrow(/empire_composition_epoch_initial_invalid|empires_one_per_owner/);
    await expect(db.adminPool.query("INSERT INTO empires (empire_id, tenant_id, person_id, composition_epoch, source) VALUES ('emp-y', $1, $2, 5, 'api')", [ENT2, OWNER])).rejects.toThrow(/empire_composition_epoch_initial_invalid/);
  });

  it("RLS: sammensetningen er usynlig og uskrivbar fra en annen tenant og uten kontekst", async () => {
    for (const table of TABLES) {
      expect((await db.appPool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0], `${table} uten kontekst`).toEqual({ n: 0 });
      expect((await inTenant(OTHER, (c) => c.query(`SELECT count(*)::int AS n FROM ${table}`))).rows[0], `${table} annen tenant`).toEqual({ n: 0 });
    }
    await expect(inTenant(OTHER, (c) => c.query("INSERT INTO empires (empire_id, tenant_id, person_id, source) VALUES ('emp-steal', $1, $2, 'api')", [HOME, OWNER]))).rejects.toThrow(/row-level security/);
    await expect(addEntry("entry-cross", "emp-schema", ENT2, OTHER)).rejects.toThrow(/violates foreign key|row-level security|empire_composition_bump_failed/);
    expect((await inTenant(OTHER, (c) => c.query("UPDATE empire_entities SET removed_at = now(), removed_by = 'x' WHERE entry_id = 'entry-2'"))).rowCount).toBe(0);
    expect(await epoch("emp-schema")).toBe(3);
  });
});

describe("192: Company Lock-nivåets revisjonsteller", () => {
  const revision = async (): Promise<number> => Number((await rows<{ value: string }>("SELECT security_tier_revision AS value FROM organizations WHERE tenant_id = $1", [ENT]))[0]?.value);
  const write = (set: string): Promise<pg.QueryResult> => db.adminPool.query(`UPDATE organizations SET ${set} WHERE tenant_id = $1`, [ENT]);

  it("øker med 1 kun når nivået endres, og kan aldri skrives direkte (heller ikke av admin); runtime kan ikke oppdatere organisasjonen", async () => {
    expect(await revision()).toBe(0);
    await write("security_tier = 'high'");
    await write("security_tier = 'high'");
    await write("name = name");
    expect(await revision()).toBe(1);
    await write("security_tier = NULL");
    expect(await revision()).toBe(2);
    for (const set of ["security_tier_revision = 0", "security_tier = 'elevated', security_tier_revision = 9"]) {
      await expect(write(set), set).rejects.toThrow(/security_tier_revision_not_writable/);
    }
    expect(await revision()).toBe(2);
    expect((await rows<{ ok: boolean }>("SELECT has_column_privilege('jarvis_app', 'organizations', 'security_tier_revision', 'UPDATE') AS ok"))[0]?.ok).toBe(false);
  });
});

describe("192: engangsposten for et grant", () => {
  it("kun forbruk og tilbakekall, hver én gang; alle andre felt uforanderlige", async () => {
    const jti = await insertGrant();
    expect((await updateGrant(jti, "consumed_at = now()")).rowCount).toBe(1);
    await expect(updateGrant(jti, "consumed_at = now() + interval '1 second'")).rejects.toThrow(/empire_session_consumption_immutable/);
    await expect(updateGrant(jti, "consumed_at = NULL")).rejects.toThrow(/empire_session_consumption_immutable/);
    expect((await updateGrant(jti, "revoked_at = now(), revoked_by = $2", [OWNER])).rowCount).toBe(1);
    await expect(updateGrant(jti, "revoked_at = NULL, revoked_by = NULL")).rejects.toThrow(/empire_session_revocation_immutable/);
    for (const [column, value] of [["tier", "T3"], ["entity_set_hash", hex("other")], ["expires_at", new Date(Date.now() + 120_000).toISOString()], ["empire_epoch", 9], ["person_id", STRANGER]] as const) {
      await expect(db.adminPool.query(`UPDATE empire_sessions SET ${column} = $2 WHERE jti = $1`, [jti, value]), column).rejects.toThrow(/empire_session_immutable/);
    }
  });

  it("et tilbakekalt grant kan ikke forbrukes, og en rad kan ikke settes inn som allerede brukt eller tilbakekalt", async () => {
    const jti = await insertGrant();
    await updateGrant(jti, "revoked_at = now(), revoked_by = $2", [OWNER]);
    await expect(updateGrant(jti, "consumed_at = now()")).rejects.toThrow(/empire_session_revoked/);
    await expect(insertGrant({ consumed_at: new Date().toISOString() })).rejects.toThrow(/empire_session_inserted_used/);
    await expect(insertGrant({ revoked_at: new Date().toISOString(), revoked_by: OWNER })).rejects.toThrow(/empire_session_inserted_used/);
  });

  it("T4, levetid over fem minutter, feil jti-form og en annen tenants sesjonsgrant/enhet avvises", async () => {
    await expect(insertGrant({ tier: "T4" })).rejects.toThrow(/empire_sessions_tier_check|violates check constraint/);
    const now = Date.now();
    await expect(insertGrant({ issued_at: new Date(now).toISOString(), expires_at: new Date(now + 5 * 60_000 + 1).toISOString() })).rejects.toThrow(/empire_sessions_ttl_ck/);
    await expect(insertGrant({ issued_at: new Date(now).toISOString(), expires_at: new Date(now).toISOString() })).rejects.toThrow(/empire_sessions_ttl_ck/);
    await expect(insertGrant({ jti: "short" })).rejects.toThrow(/violates check constraint/);
    await expect(insertGrant({ session_grant_id: otherSession.session_grant_id })).rejects.toThrow(/violates foreign key/);
    await expect(insertGrant({ device_id: "dev-mce2-schema-other" })).rejects.toThrow(/violates foreign key/);
    await expect(insertGrant({ empire_id: "emp-missing" })).rejects.toThrow(/violates foreign key/);
  });

  it("raden følger sesjonsgrantet: oppryddingen av utløpte sesjonsgrant (D-395) fjerner den", async () => {
    const short = await seedSession(db.adminPool, { home: HOME, person: OWNER, device: "dev-mce2-schema", keys: session.keys });
    const jti = await insertGrant({ session_grant_id: short.session_grant_id });
    await db.adminPool.query("UPDATE session_grants SET expires_at = now() - interval '40 days' WHERE grant_id = $1", [short.session_grant_id]);
    await db.appPool.query("SELECT * FROM prune_operational_data()");
    expect((await rows("SELECT 1 FROM session_grants WHERE grant_id = $1", [short.session_grant_id]))).toHaveLength(0);
    expect((await rows("SELECT 1 FROM empire_sessions WHERE jti = $1", [jti]))).toHaveLength(0);
  });
});
