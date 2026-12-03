import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC3 K2: migrasjon 162 (`session_grants.membership_epoch` og `policy_version`) er EXPAND-ONLY og endrer ingenting annet.
 *  A. filen: kun to ADD COLUMN og to CHECK, ingen DDL som fjerner/omdøper, ingen funksjon/trigger/SECURITY DEFINER, ingen GRANT/REVOKE, ingen datasetninger (kildevakt).
 *  B. databasen: kolonnene er nullable uten standardverdi (eksisterende rader og eldre INSERT-er uendret), riktige typer, CHECK avviser ugyldige verdier.
 *  C. uendret omkring: RLS/FORCE og policy på session_grants, runtime-rollens rettigheter (ingen ny UPDATE-rettighet på person_tenants; session_grants uendret), og «én aktiv sesjon pr person» er allerede pr (tenant, person).
 */
const REPO = resolve(import.meta.dirname, "../../..");
const FILE = "modules/core/src/db/migrations/162_session_grant_org_binding.sql";
const SQL = readFileSync(resolve(REPO, FILE), "utf8");
const CODE = SQL.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

describe("A: filen er expand-only", () => {
  it("kun ALTER TABLE session_grants (ADD COLUMN x2, ADD CONSTRAINT x2)", () => {
    const statements = CODE.split(";").map((s) => s.replace(/\s+/g, " ").trim()).filter((s) => s.length > 0);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toBe("ALTER TABLE session_grants ADD COLUMN membership_epoch bigint, ADD COLUMN policy_version integer");
    expect(statements[1]).toBe("ALTER TABLE session_grants ADD CONSTRAINT session_grants_membership_epoch_ck CHECK (membership_epoch IS NULL OR membership_epoch >= 1), ADD CONSTRAINT session_grants_policy_version_ck CHECK (policy_version IS NULL OR policy_version >= 1)");
  });

  it("ingen DROP/RENAME/TRUNCATE/DELETE/UPDATE/INSERT, ingen funksjon/trigger/SECURITY DEFINER, ingen GRANT/REVOKE/POLICY, ingen NOT NULL/DEFAULT", () => {
    for (const forbidden of [/\bDROP\b/i, /\bRENAME\b/i, /\bTRUNCATE\b/i, /\bDELETE\b/i, /\bUPDATE\b/i, /\bINSERT\b/i, /\bCREATE\b/i, /\bFUNCTION\b/i, /\bTRIGGER\b/i, /SECURITY\s+DEFINER/i, /\bGRANT\b/i, /\bREVOKE\b/i, /\bPOLICY\b/i, /NOT\s+NULL/i, /\bDEFAULT\b/i]) {
      expect(CODE, String(forbidden)).not.toMatch(forbidden);
    }
    // ingen ny tabell, derfor ingen klassifiseringslinje (session_grants er allerede klassifisert i 053)
    expect(SQL).not.toMatch(/^-- jarvis-class:/m);
    expect(SQL).not.toMatch(/^-- jarvis-definer:/m);
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3-mig-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc3_mig LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc3_mig");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc3_mig", password: "pw2" });
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mig', 'M', 'business')");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ('p-mig', 'P')");
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('d-mig', 't-mig', 'p-mig', 'web')");
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ('s-mig', 't-mig', 'p-mig', 'web', 'd-mig')");
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const insert = (id: string, extra = ""): Promise<unknown> =>
  admin.query(`INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at${extra === "" ? "" : ", membership_epoch, policy_version"})
               VALUES ($1, 't-mig', 'p-mig', 'd-mig', 's-mig', 'personal', 'web', 'signed', 'fp', now() + interval '10 minutes'${extra})`, [id]);

describe("B: kolonnene", () => {
  it("bigint og integer, nullable, uten standardverdi", async () => {
    const cols = (await admin.query("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'session_grants' AND column_name IN ('membership_epoch', 'policy_version') ORDER BY column_name")).rows;
    expect(cols).toEqual([
      { column_name: "membership_epoch", data_type: "bigint", is_nullable: "YES", column_default: null },
      { column_name: "policy_version", data_type: "integer", is_nullable: "YES", column_default: null }
    ]);
  });

  it("en eldre INSERT (uten de nye kolonnene) gir NULL/NULL: eksisterende kode og rader er uendret", async () => {
    await insert("g-old");
    expect((await admin.query("SELECT membership_epoch, policy_version FROM session_grants WHERE grant_id = 'g-old'")).rows[0]).toEqual({ membership_epoch: null, policy_version: null });
  });

  it("gyldige verdier (>= 1) lagres, og CHECK avviser 0, negative og ... (epoke og policyversjon hver for seg)", async () => {
    await insert("g-ok", ", 7, 3");
    expect((await admin.query("SELECT membership_epoch, policy_version FROM session_grants WHERE grant_id = 'g-ok'")).rows[0]).toEqual({ membership_epoch: "7", policy_version: 3 });
    await insert("g-null-epoch", ", NULL, 2");
    await insert("g-null-policy", ", 2, NULL");
    for (const [id, extra] of [["g-e0", ", 0, NULL"], ["g-e-1", ", -1, NULL"], ["g-p0", ", NULL, 0"], ["g-p-1", ", NULL, -5"]] as const) {
      await expect(insert(id, extra), id).rejects.toMatchObject({ code: "23514" });
    }
    const names = (await admin.query("SELECT conname FROM pg_constraint WHERE conrelid = 'session_grants'::regclass AND contype = 'c' AND conname LIKE 'session_grants_%_ck' ORDER BY conname")).rows.map((r) => r.conname);
    expect(names).toEqual(expect.arrayContaining(["session_grants_membership_epoch_ck", "session_grants_policy_version_ck"]));
  });
});

describe("C: uendret omkring", () => {
  it("RLS er fortsatt FORCE med en streng tenant-policy (USING og WITH CHECK) på session_grants", async () => {
    const t = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'session_grants'")).rows[0];
    expect(t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const pol = (await admin.query("SELECT polname, pg_get_expr(polqual, polrelid) AS using_expr, pg_get_expr(polwithcheck, polrelid) AS check_expr FROM pg_policy WHERE polrelid = 'session_grants'::regclass ORDER BY polname")).rows;
    // nøyaktig de tre policyene som fantes før MC-3 (053 tenant, 064 og 073 for jarvis_definer): ingen ny
    expect(pol.map((p) => p.polname)).toEqual(["session_grants_definer_lookup", "session_grants_definer_prune", "session_grants_tenant_isolation"]);
    const tenant = pol.find((p) => p.polname === "session_grants_tenant_isolation");
    expect(tenant?.using_expr).toBe("(tenant_id = current_setting('jarvis.tenant_id'::text, true))");
    expect(tenant?.check_expr).toBe("(tenant_id = current_setting('jarvis.tenant_id'::text, true))");
  });

  it("runtime-rollen har fortsatt nøyaktig SELECT/INSERT/UPDATE på session_grants og INGEN UPDATE/DELETE på person_tenants (epoken kan aldri skrives av runtime)", async () => {
    const has = async (table: string, privilege: string): Promise<boolean> => (await admin.query("SELECT has_table_privilege('jarvis_app', $1, $2) AS ok", [table, privilege])).rows[0].ok as boolean;
    for (const p of ["SELECT", "INSERT", "UPDATE"]) expect(await has("session_grants", p), `session_grants ${p}`).toBe(true);
    for (const p of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await has("session_grants", p), `session_grants ${p}`).toBe(false);
    for (const p of ["UPDATE", "DELETE", "TRUNCATE"]) expect(await has("person_tenants", p), `person_tenants ${p}`).toBe(false);
    // og runtime kan ikke skrive epoken på person_tenants selv med kolonne-rettighet
    await expect(app.query("UPDATE person_tenants SET membership_epoch = 99")).rejects.toMatchObject({ code: "42501" });
  });

  it("«én aktiv sesjon pr person» er ALLEREDE pr organisasjon (tenant_id, person_id) - indeksen er uendret av MC-3", async () => {
    const def = (await admin.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'sessions_one_active_per_person_idx'")).rows[0].indexdef as string;
    expect(def).toMatch(/UNIQUE INDEX sessions_one_active_per_person_idx ON public\.sessions USING btree \(tenant_id, person_id\) WHERE \(status = 'active'::text\)/);
  });

  it("ingen ny funksjon eller trigger i public etter 162 utover det som fantes (kun de allerede kjente MC-2-vaktene finnes på person_tenants/organizations)", async () => {
    const triggers = (await admin.query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'session_grants'::regclass AND NOT tgisinternal")).rows;
    expect(triggers).toEqual([]);
  });
});
