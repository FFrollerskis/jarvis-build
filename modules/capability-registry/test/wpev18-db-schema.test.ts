import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRaw, specOf } from "./support/raw.ts";
import { inTenantTx, seedTenants, startRegistryDb, tryQuery, type RegistryDb } from "./support/db.ts";

/**
 * WP-EV18 K4: skjemaet i migrasjon 284 mot EKTE Postgres 16 som runtime-rollen (NOSUPERUSER/NOBYPASSRLS, medlem av `jarvis_app`):
 *  (a) de fire tabellene, RLS FORCE og én tenant-policy med USING og WITH CHECK per tabell,
 *  (b) minste privilegium: kun SELECT + INSERT, aldri UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER,
 *  (c) hver funksjon har fast search_path (pg_catalog først, pg_temp sist), ingen SECURITY DEFINER og ingen PUBLIC-EXECUTE (WP-SHADOW1),
 *  (d) append-only: UPDATE/DELETE/TRUNCATE avvises også for en administrator (trigger),
 *  (e) tenant-isolasjon i begge retninger, og ingen kontekst gir ingen rader.
 */
const TABLES = ["capability_registry_skills", "capability_registry_versions", "capability_registry_transitions", "capability_registry_review_requests"] as const;
const CANONICAL_PATH = "search_path=pg_catalog, public, pg_temp";
const FUNCTIONS = [
  "capability_registry_at_text", "capability_registry_edge_rule", "capability_registry_entry_hash", "capability_registry_forbid_mutation", "capability_registry_lock", "capability_registry_skill_needs_version",
  "capability_registry_transitions_before_insert", "capability_registry_verify", "capability_registry_version_needs_creation", "capability_registry_versions_before_insert"
];
const TENANT_A = "ev18-schema-a";
const TENANT_B = "ev18-schema-b";

let db: RegistryDb;

beforeAll(async () => {
  db = await startRegistryDb("ev18s");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: "p-ev18-a" }, { tenant_id: TENANT_B, person_id: "p-ev18-b" }]);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("(a) tabeller, RLS og policyer", () => {
  it("de fire tabellene finnes, alle er ORG_OWNED (tenant_id NOT NULL med FK til tenants), og ingen andre relasjoner (visning, partisjon) bærer navnet", async () => {
    const rel = await db.adminPool.query(
      `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname LIKE 'capability\\_registry\\_%' AND c.relkind IN ('r', 'v', 'm', 'p', 'f') ORDER BY 1`
    );
    expect(rel.rows).toEqual(TABLES.map((relname) => ({ relname, relkind: "r" })).sort((a, b) => (a.relname < b.relname ? -1 : 1)));
    for (const table of TABLES) {
      const col = await db.adminPool.query(`SELECT is_nullable FROM information_schema.columns WHERE table_name = $1 AND column_name = 'tenant_id'`, [table]);
      expect(col.rows, table).toEqual([{ is_nullable: "NO" }]);
      const fk = await db.adminPool.query(
        `SELECT 1 FROM pg_constraint c WHERE c.conrelid = $1::regclass AND c.contype = 'f' AND c.confrelid = 'tenants'::regclass AND (SELECT array_agg(a.attname::text) FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k) = ARRAY['tenant_id']`,
        [table]
      );
      expect(fk.rowCount, `${table}: FK til tenants`).toBe(1);
    }
  });

  it("RLS er aktivert OG tvunget (FORCE) på alle fire, og hver har nøyaktig ÉN tillatende policy for alle kommandoer med USING og WITH CHECK strengt bundet til tenant-konteksten", async () => {
    for (const table of TABLES) {
      const rls = await db.adminPool.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass", [table]);
      expect(rls.rows[0], table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const pol = await db.adminPool.query(
        "SELECT polname, polcmd, polpermissive, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS wc FROM pg_policy WHERE polrelid = $1::regclass",
        [table]
      );
      expect(pol.rows, table).toEqual([
        {
          polname: `${table}_tenant`, polcmd: "*", polpermissive: true,
          qual: "(tenant_id = current_setting('jarvis.tenant_id'::text, true))", wc: "(tenant_id = current_setting('jarvis.tenant_id'::text, true))"
        }
      ]);
    }
  });
});

describe("(b) minste privilegium", () => {
  it("runtime-rollen har SELECT og INSERT, og ALDRI UPDATE, DELETE, TRUNCATE, REFERENCES eller TRIGGER (heller ikke på kolonnenivå)", async () => {
    for (const table of TABLES) {
      const p = await db.adminPool.query(
        `SELECT has_table_privilege('jarvis_app', $1, 'SELECT') AS sel, has_table_privilege('jarvis_app', $1, 'INSERT') AS ins, has_table_privilege('jarvis_app', $1, 'UPDATE') AS upd,
                has_table_privilege('jarvis_app', $1, 'DELETE') AS del, has_table_privilege('jarvis_app', $1, 'TRUNCATE') AS trunc, has_table_privilege('jarvis_app', $1, 'REFERENCES') AS refs,
                has_table_privilege('jarvis_app', $1, 'TRIGGER') AS trig,
                (SELECT count(*) FROM information_schema.column_privileges cp WHERE cp.table_name = $1 AND cp.grantee = 'jarvis_app' AND cp.privilege_type IN ('UPDATE', 'REFERENCES')) AS col_priv`,
        [table]
      );
      expect(p.rows[0], table).toEqual({ sel: true, ins: true, upd: false, del: false, trunc: false, refs: false, trig: false, col_priv: "0" });
    }
  });

  it("PUBLIC har ingen tilgang til tabellene", async () => {
    for (const table of TABLES) {
      const r = await db.adminPool.query(`SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE table_name = $1 AND grantee = 'PUBLIC'`, [table]);
      expect((r.rows[0] as { n: number }).n, table).toBe(0);
    }
  });

  it("selve runtime-innloggingen (NOSUPERUSER, NOBYPASSRLS) kan lese og sette inn, men UPDATE/DELETE/TRUNCATE gir `permission denied`", async () => {
    const app = await db.connect("app");
    try {
      const role = await app.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
      expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
      await app.query("BEGIN");
      for (const table of TABLES) {
        for (const sql of [`UPDATE ${table} SET tenant_id = tenant_id`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
          const failure = await tryQuery(app, sql);
          expect(failure?.code, `${table}: ${sql}`).toBe("42501");
          expect(failure?.message).toMatch(/permission denied/);
        }
      }
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
  });
});

describe("(c) funksjonene (WP-SHADOW1)", () => {
  it("nøyaktig ti capability_registry_*-funksjoner finnes, hver med fast search_path (pg_catalog først, pg_temp SIST), uten SECURITY DEFINER og uten PUBLIC-EXECUTE", async () => {
    const r = await db.adminPool.query(
      `SELECT p.proname, p.prosecdef, (SELECT c FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%' LIMIT 1) AS search_path,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 'capability\\_registry\\_%' ORDER BY p.proname`
    );
    expect(r.rows.map((x: { proname: string }) => x.proname)).toEqual(FUNCTIONS);
    for (const row of r.rows as Array<{ proname: string; prosecdef: boolean; search_path: string; public_exec: boolean }>) {
      expect(row.prosecdef, row.proname).toBe(false);
      expect(row.search_path, row.proname).toBe(CANONICAL_PATH);
      expect(row.public_exec, row.proname).toBe(false);
    }
  });

  it("runtime-rollen kan kalle hjelpefunksjonene som tjenestelaget bruker (lås, kantregel, hash, verifisering), men ingen trigger-funksjon kan kalles direkte", async () => {
    for (const fn of ["capability_registry_lock(text)", "capability_registry_verify(text)", "capability_registry_edge_rule(text, text, text, text, text)", "capability_registry_at_text(timestamptz)"]) {
      const r = await db.adminPool.query("SELECT has_function_privilege('jarvis_app', $1, 'EXECUTE') AS ok", [fn]);
      expect((r.rows[0] as { ok: boolean }).ok, fn).toBe(true);
    }
    const app = await db.connect("app");
    try {
      await app.query("BEGIN");
      const failure = await tryQuery(app, "SELECT capability_registry_forbid_mutation()");
      expect(failure?.code).toBe("42501");
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
  });
});

describe("(d) append-only: også for en administrator", () => {
  it("UPDATE, DELETE og TRUNCATE avvises av triggeren på alle fire tabeller, selv som superbruker (må først deaktivere triggerne)", async () => {
    const admin = await db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
      await createRaw(admin, TENANT_A, { id: "cap_00000000000000000000d001", slug: "append.only", target: "DISCOVERED" });
      await admin.query("INSERT INTO capability_registry_review_requests (tenant_id, request_id, ev_capability_id, requested_by_kind, requested_by_ref, reason_code, source, idempotency_key) VALUES ($1, '11111111-1111-4111-8111-111111111111', 'cap_00000000000000000000d001', 'learning_projection', 'service:learn-1', 'validated_evidence', 'ci.test', 'rr.append.1')", [TENANT_A]);
      await admin.query("COMMIT");
      await admin.query("BEGIN");
      for (const table of TABLES) {
        for (const sql of [`UPDATE ${table} SET tenant_id = tenant_id`, `DELETE FROM ${table}`]) {
          const failure = await tryQuery(admin, sql);
          expect(failure?.message, `${table}: ${sql}`).toMatch(new RegExp(`append_only_table: ${table} tillater ikke (UPDATE|DELETE)`));
        }
        // TRUNCATE av en tabell som andre tabeller refererer stoppes først av Postgres selv (FK); med CASCADE (alle fire berøres) er det triggerne som avviser.
        const truncate = await tryQuery(admin, `TRUNCATE ${table} CASCADE`);
        expect(truncate?.message, `${table}: TRUNCATE`).toMatch(/append_only_table: capability_registry_\w+ tillater ikke TRUNCATE/);
      }
      await admin.query("ROLLBACK");
    } finally {
      await admin.end();
    }
  });
});

describe("(e) tenant-isolasjon i begge retninger", () => {
  it("A ser kun A og B kun B i alle fire tabeller; uten kontekst (eller med tom) er ingenting synlig", async () => {
    const app = await db.connect("app");
    try {
      await inTenantTx(app, TENANT_A, async () => {
        await createRaw(app, TENANT_A, { id: "cap_00000000000000000000e00a", slug: "iso.a", target: "SANDBOX" });
        await app.query("INSERT INTO capability_registry_review_requests (tenant_id, request_id, ev_capability_id, requested_by_kind, requested_by_ref, reason_code, source, idempotency_key) VALUES ($1, '22222222-2222-4222-8222-222222222222', 'cap_00000000000000000000e00a', 'discovery', 'service:disc-1', 'tool_missing', 'ci.test', 'rr.iso.a')", [TENANT_A]);
      });
      await inTenantTx(app, TENANT_B, async () => {
        await createRaw(app, TENANT_B, { id: "cap_00000000000000000000e00b", slug: "iso.b", target: "DISCOVERED" });
        await app.query("INSERT INTO capability_registry_review_requests (tenant_id, request_id, ev_capability_id, requested_by_kind, requested_by_ref, reason_code, source, idempotency_key) VALUES ($1, '33333333-3333-4333-8333-333333333333', 'cap_00000000000000000000e00b', 'discovery', 'service:disc-1', 'tool_missing', 'ci.test', 'rr.iso.b')", [TENANT_B]);
      });
      for (const [seen, other] of [[TENANT_A, TENANT_B], [TENANT_B, TENANT_A]] as const) {
        await inTenantTx(app, seen, async () => {
          for (const table of TABLES) {
            const mine = await app.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [seen]);
            const theirs = await app.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [other]);
            const all = await app.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id IN ($1, $2)`, [seen, other]);
            expect((mine.rows[0] as { n: number }).n, `${seen} ser sine egne i ${table}`).toBeGreaterThan(0);
            expect((theirs.rows[0] as { n: number }).n, `${seen} ser IKKE ${other} i ${table}`).toBe(0);
            expect((all.rows[0] as { n: number }).n).toBe((mine.rows[0] as { n: number }).n);
          }
        });
      }
      await inTenantTx(app, null, async () => {
        for (const table of TABLES) expect(((await app.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number }).n, `${table} uten kontekst`).toBe(0);
      });
    } finally {
      await app.end();
    }
  });

  it("en rad for en annen tenant avvises av RLS (WITH CHECK), og en innsetting uten eller med tom kontekst avvises", async () => {
    const app = await db.connect("app");
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT_A]);
      const wrong = await tryQuery(app, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, 'cap_00000000000000000000e0ff', 'iso.cross', 'discovered')", [TENANT_B]);
      expect(wrong?.code).toBe("42501");
      expect(wrong?.message).toMatch(/row-level security/);
      const ok = await tryQuery(app, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, 'cap_00000000000000000000e0fe', 'iso.own', 'discovered')", [TENANT_A]);
      expect(ok).toBeNull();
      await app.query("ROLLBACK");

      await app.query("BEGIN");
      const noCtx = await tryQuery(app, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, 'cap_00000000000000000000e0fd', 'iso.none', 'discovered')", [TENANT_A]);
      expect(noCtx?.code).toBe("42501");
      await app.query("SELECT set_config('jarvis.tenant_id', '', true)");
      const empty = await tryQuery(app, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, 'cap_00000000000000000000e0fc', 'iso.empty', 'discovered')", [TENANT_A]);
      expect(empty?.code).toBe("42501");
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
  });

  it("specOf() er gyldig mot kolonnene (sanity for fixturene: hash og eval-par stemmer)", () => {
    expect(specOf().eval_suite_ref).toEqual({ suite_id: "golden-suite", digest: "a".repeat(64) });
  });
});
