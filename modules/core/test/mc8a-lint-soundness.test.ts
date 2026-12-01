import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import {
  extractCatalog,
  formatFailures,
  hasQuotedIdentifier,
  isTenantScoped,
  loadManifest,
  readMigrationFiles,
  runSchemaClassChecks,
  startLeasedEmbeddedPostgres,
  type Catalog,
  type MigrationFile,
  type Violation
} from "@jarvis/core/testing";

/**
 * WP-MC8a fiks-runde 2 (lint-soliditet): hullene den uavhengige delta-reviewen fant i selve linten, som varige tester mot en ekte migrert Postgres.
 *  - N3 (LOW): tokenizeren kjente ikke sitert identifikator (`"a'"`): `isTenantScoped` godkjente et uttrykk som er `true` for alle rader der kolonnen er NULL. Feil lukket nå.
 *  - N2 (LOW): en policy rettet mot en FORELDER til `jarvis_definer` var usynlig for `definer_access` (kun policyer som lister jarvis_definer selv ble samlet).
 *  - N1 (LOW): ALLE medlemmer av `jarvis_app` ble regnet som runtime-identitet (admin-medlemskap uten arve-/bytte-rett og SUPERUSER-medlemmer ga falske positiver).
 * Hvert tilfelle kjøres i en transaksjon som alltid rulles tilbake (DDL, inkl. roller og medlemskap, er transaksjonell i Postgres). Syntetiske migrasjoner bruker prefikset 900.
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const FILES = readMigrationFiles(MIGRATIONS_DIR);
const MANIFEST = loadManifest();
const TENANT = "tenant_id = current_setting('jarvis.tenant_id', true)";
const PERSON = "person_id = current_setting('jarvis.person_id', true)";

let stop: (() => Promise<void>) | undefined;
let port = 0;
let admin: pg.Pool;

const open = (database: string): pg.Pool => {
  const pool = new pg.Pool({ host: "127.0.0.1", port, database, user: "postgres", password: "pw" });
  pool.on("error", () => undefined);
  return pool;
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc8a-sound-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_sound");
  admin = open("jarvis_sound");
  await runMigrations(admin);
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

/** Kjør `fn` i en transaksjon som alltid rulles tilbake (DDL inkl. roller er transaksjonell). */
async function inTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    c.release();
  }
}

/** `sql` (kjørt som superbruker) + hele linten mot det migrerte skjemaet; `extra` er syntetiske nye migrasjonsfiler (prefiks 900). */
async function lintAfter(sql: string, extra: readonly MigrationFile[] = []): Promise<{ failures: readonly Violation[]; catalog: Catalog }> {
  return inTx(async (c) => {
    if (sql !== "") await c.query(sql);
    const result = await runSchemaClassChecks({ files: [...FILES, ...extra], manifest: MANIFEST, db: c });
    return { failures: result.failures, catalog: result.catalog as Catalog };
  });
}

/** `regel:detalj` for alle brudd, sortert: sammenlignes eksakt (ikke bare «minst ett brudd»). */
const pairs = (failures: readonly Violation[]): string[] => failures.map((f) => `${f.rule}:${f.table ?? ""}:${f.detail}`).sort();

describe("kontroll: det umuterte, migrerte skjemaet er grønt (utgangspunktet for alle tilfellene under)", () => {
  it("ingen brudd, ingen medlemmer, ingen foreldre", async () => {
    const { failures, catalog } = await lintAfter("");
    expect(formatFailures(failures)).toBe("(ingen)");
    expect(catalog.runtimeMembers).toEqual([]);
    expect(catalog.runtimeParents).toEqual([]);
  });
});

describe("N3: sitert identifikator i en policy (tokenizeren veksler på `'` også inni `\"...\"`): feil lukket", () => {
  const file = (sql: string): MigrationFile => ({ name: "900_n3.sql", sql });
  const TABLE = (name: string, using: string, check: string, cls: "ORG_OWNED" | "USER_OWNED" = "ORG_OWNED"): string => `-- jarvis-class: ${name} ${cls}
CREATE TABLE ${name} (
  id text PRIMARY KEY,
  ${cls === "ORG_OWNED" ? "tenant_id text NOT NULL REFERENCES tenants (tenant_id)," : "person_id text NOT NULL,"}
  "a'" text,
  "b(" integer,
  "Order" integer
);
${cls === "ORG_OWNED" ? `CREATE INDEX ${name}_tenant_idx ON ${name} (tenant_id);\n` : ""}ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${name} FORCE ROW LEVEL SECURITY;
CREATE POLICY ${name}_p ON ${name} USING (${using}) WITH CHECK (${check});
GRANT SELECT, INSERT, UPDATE, DELETE ON ${name} TO jarvis_app;
`;
  const REVIEWER = (setting: string): string => `("a'" IS NULL) OR (("a'" IS NULL) AND (${setting}) AND ("b(" = 2))`;
  const run = (sql: string): Promise<{ failures: readonly Violation[] }> => lintAfter(sql, [file(sql)]);

  it("kontroll: den kanoniske ORG_OWNED-tabellen med de samme sitert-navn-kolonnene (ingen sitert identifikator i policyen) er grønn", async () => {
    const { failures } = await run(TABLE("n3_ok", TENANT, TENANT));
    expect(formatFailures(failures)).toBe("(ingen)");
  });

  it("reviewerens N3-policy på en ORG_OWNED-tabell gir `policy_scope` på USING - og lekkasjen er EKTE (en annen tenants rader er synlige under tenant-kontekst A)", async () => {
    const sql = TABLE("n3_leak", REVIEWER(TENANT), TENANT);
    const { failures } = await run(sql);
    expect(pairs(failures)).toEqual(["policy_scope:n3_leak:n3_leak_p:using"]);
    // Beviset for at bruddet er ekte: med runtime-rollen under tenant A ser vi B-radene (kolonnen «a'» er NULL).
    const seen = await inTx(async (c) => {
      await c.query(sql);
      await c.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('n3-a', 'A', 'business'), ('n3-b', 'B', 'business')");
      await c.query("INSERT INTO n3_leak (id, tenant_id) VALUES ('r-a', 'n3-a'), ('r-b', 'n3-b')");
      await c.query("SET LOCAL ROLE jarvis_app");
      await c.query("SELECT set_config('jarvis.tenant_id', 'n3-a', true)");
      return (await c.query("SELECT tenant_id FROM n3_leak ORDER BY tenant_id")).rows.map((r) => String(r["tenant_id"]));
    });
    expect(seen, "policyen lekker B-raden til tenant A").toEqual(["n3-a", "n3-b"]);
  });

  it("samme uttrykk i WITH CHECK (en annen tenants rad kan settes inn) gir `policy_scope` på :check", async () => {
    const { failures } = await run(TABLE("n3_check", TENANT, REVIEWER(TENANT)));
    expect(pairs(failures)).toEqual(["policy_scope:n3_check:n3_check_p:check"]);
  });

  it("USER_OWNED: reviewerens form med person-innstillingen gir `user_policy_context` (isPersonScoped har samme vakt)", async () => {
    const { failures } = await run(TABLE("n3_user", REVIEWER(PERSON), PERSON, "USER_OWNED"));
    expect(pairs(failures)).toEqual(["user_policy_context:n3_user:n3_user_p:using"]);
  });

  it("FEIL LUKKET (bevisst): en policy som ER trygg, men bruker en sitert kolonne (`\"Order\"`), avvises også; skrevet om uten sitert identifikator er den grønn", async () => {
    const quoted = await run(TABLE("n3_fc", `(${TENANT}) AND ("Order" > 1)`, TENANT));
    expect(pairs(quoted.failures)).toEqual(["policy_scope:n3_fc:n3_fc_p:using"]);
    const rewritten = await run(TABLE("n3_fc2", TENANT, TENANT));
    expect(formatFailures(rewritten.failures)).toBe("(ingen)");
  });

  it("ingen ekte policy i det migrerte skjemaet bruker sitert identifikator: vakten endrer ikke klassifiseringen av noen eksisterende policy (kontroll mot den ekte katalogen)", async () => {
    const catalog = await extractCatalog(admin);
    expect(catalog.policies.length).toBeGreaterThan(300);
    const quoted = catalog.policies.filter((p) => [p.using, p.withCheck].some((e) => e !== null && /"/.test(e.replace(/'(?:[^']|'')*'/g, "''"))));
    expect(quoted.map((p) => `${p.table}.${p.name}`)).toEqual([]);
  });

  it("linten leser pg_get_expr-teksten, ikke migrasjonsteksten: Postgres siterer `\"a'\"` og `\"b(\"` i policyen, så vakten ser dem", async () => {
    const out = await inTx(async (c) => {
      await c.query(TABLE("n3_deparse", REVIEWER(TENANT), TENANT));
      return (await c.query("SELECT pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polname = 'n3_deparse_p'")).rows[0]?.["q"];
    });
    expect(String(out)).toContain(`"a'"`);
    expect(String(out)).toContain(`"b("`);
  });

  it("pg_get_expr skriver aldri E'..' eller dollar-siterte konstanter, og bakstrek/linjeskift/apostrof i strenger endrer ikke klassifiseringen: tokenizeren leser dem riktig", async () => {
    const out = await inTx(async (c) => {
      await c.query("CREATE TABLE n3_const (id text PRIMARY KEY, note text, tenant_id text)");
      const forms = [`note = E'it\\'s' AND ${TENANT}`, `note = $$a'b$$ AND ${TENANT}`, `note = 'back\\slash' AND ${TENANT}`, `note = E'x\\\\y\\nz' AND ${TENANT}`, `note = 'a\nb' AND ${TENANT}`, `note = 'say "hi" it''s' AND ${TENANT}`];
      const texts: string[] = [];
      let n = 0;
      for (const form of forms) {
        n += 1;
        await c.query(`CREATE POLICY n3_const_${n} ON n3_const USING (${form})`);
        texts.push(String((await c.query("SELECT pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polname = $1", [`n3_const_${n}`])).rows[0]?.["q"]));
      }
      return texts;
    });
    expect(out).toHaveLength(6);
    for (const text of out) {
      expect(text, text).not.toMatch(/\bE'/);
      expect(text, text).not.toContain("$$");
      expect(hasQuotedIdentifier(text), text).toBe(false);
      expect(isTenantScoped(text), text).toBe(true);
    }
  });
});
