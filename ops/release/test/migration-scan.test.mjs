/**
 * WP-EV8 del b: skanneren for migrasjonskompatibilitet (brytende setninger siden siste kjente gode utgivelse). Den er en TILLATELISTE: alt den ikke kjenner igjen som additivt er brytende. Testene bruker
 * også alle migrasjonene i repoet, så en ny setningsform som ikke tokeniseres blir synlig her.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanMigrations, splitStatements, tokenizeSql, SqlScanError } from "../lib/migration-scan.mjs";

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "modules", "core", "src", "db", "migrations");
const repoMigrations = () => readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort().map((name) => ({ name, sql: readFileSync(join(MIGRATIONS, name), "utf8") }));

/** Gammel tilstand: to tabeller, en funksjon og et view som de nye setningene kan treffe. */
const OLD = [
  {
    name: "001_base.sql",
    sql: `CREATE TABLE tenants (tenant_id text PRIMARY KEY);
CREATE TABLE items (item_id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants (tenant_id), title text, status text);
CREATE FUNCTION items_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE VIEW items_open AS SELECT * FROM items;`
  }
];

const scan = (sql, oldFiles = OLD) => scanMigrations({ newFiles: [{ name: "900_new.sql", sql }], oldFiles });
const kinds = (sql) => scan(sql).breaking.map((b) => b.kind);

describe("additive setninger godtas", () => {
  const safe = [
    ["ny tabell med alt av sitt eget", `CREATE TABLE widgets (id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants (tenant_id), owner text REFERENCES people (person_id), kind text CHECK (kind IN ('a')), UNIQUE (tenant_id, kind));
ALTER TABLE widgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE widgets FORCE ROW LEVEL SECURITY;
CREATE POLICY widgets_t ON widgets AS RESTRICTIVE USING (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE UNIQUE INDEX widgets_u ON widgets (kind);
CREATE TRIGGER widgets_trg BEFORE UPDATE ON widgets FOR EACH ROW EXECUTE FUNCTION widgets_fn();
REVOKE ALL ON TABLE widgets FROM PUBLIC;
GRANT SELECT, INSERT ON widgets TO jarvis_app;
ALTER TABLE widgets ADD CONSTRAINT widgets_ck CHECK (kind <> '');
INSERT INTO widgets (id, tenant_id) VALUES ('x', 't');`],
    ["ikke-unik indeks på eksisterende tabell", "CREATE INDEX IF NOT EXISTS items_title_idx ON items (title);"],
    ["ny kolonne som kan være NULL", "ALTER TABLE items ADD COLUMN note text;"],
    ["ny kolonne NOT NULL med DEFAULT", "ALTER TABLE items ADD COLUMN IF NOT EXISTS flag boolean NOT NULL DEFAULT false, ADD extra jsonb;"],
    ["ny kolonne med FK til rottabell uten DEFAULT", "ALTER TABLE items ADD COLUMN t2 text REFERENCES tenants (tenant_id);"],
    ["identitetskolonne", "ALTER TABLE items ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;"],
    ["kommentar, GRANT, LOCK og tidsgrenser", "COMMENT ON COLUMN items.title IS 'tittel';\nGRANT UPDATE (title) ON items TO jarvis_app;\nLOCK TABLE items IN SHARE MODE;\nSET LOCAL lock_timeout = '5s';\nSET statement_timeout TO 60000;"],
    ["ny funksjon, ny type og nytt view", "CREATE FUNCTION fresh_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';\nCREATE OR REPLACE FUNCTION fresh_fn() RETURNS int LANGUAGE sql AS 'SELECT 2';\nREVOKE ALL ON FUNCTION fresh_fn() FROM PUBLIC;\nALTER FUNCTION fresh_fn() SET search_path = pg_catalog;\nCREATE TYPE mood AS ENUM ('ok');\nCREATE VIEW fresh_view AS SELECT 1;\nCREATE SEQUENCE fresh_seq;\nCREATE SCHEMA fresh_schema;"],
    ["permissiv policy på eksisterende tabell", "CREATE POLICY items_extra ON items FOR SELECT USING (true);"],
    ["tekst, kommentar og funksjonskropp skjuler ingenting og utløser ingenting", "-- DROP TABLE items;\n/* TRUNCATE items; /* nøstet */ DELETE FROM items; */\nCOMMENT ON TABLE items IS 'DROP TABLE items; -- TRUNCATE';\nCREATE FUNCTION other_fn() RETURNS trigger LANGUAGE plpgsql AS $body$ BEGIN DELETE FROM items; RETURN NEW; END $body$;"],
    ["E-streng med escape", "COMMENT ON TABLE items IS E'a\\'; DROP TABLE items; --';"],
    ["anførselstegn-identifikator med semikolon", 'CREATE TABLE "merkelig;navn" (id text);'],
    ["store bokstaver og public-prefiks", "Create Table public.NYTT (id text); ALTER TABLE nytt ADD CONSTRAINT k CHECK (id <> '');"]
  ];
  for (const [label, sql] of safe) {
    it(label, () => {
      const result = scan(sql);
      expect(result.breaking).toEqual([]);
      expect(result.compatible).toBe(true);
    });
  }
});

describe("brytende setninger avvises", () => {
  const breaking = [
    ["DROP TABLE", "DROP TABLE items;", "drop"],
    ["DROP selv på ny tabell", "CREATE TABLE w (id text); DROP TABLE w;", "drop"],
    ["DROP INDEX", "DROP INDEX items_title_idx;", "drop"],
    ["DROP COLUMN", "ALTER TABLE items DROP COLUMN title;", "drop"],
    ["DROP CONSTRAINT", "ALTER TABLE items DROP CONSTRAINT IF EXISTS items_ck;", "drop"],
    ["RENAME tabell", "ALTER TABLE items RENAME TO things;", "rename"],
    ["RENAME kolonne", "ALTER TABLE items RENAME COLUMN title TO name;", "rename"],
    ["typeendring", "ALTER TABLE items ALTER COLUMN title TYPE varchar(10);", "type_change"],
    ["typeendring via SET DATA TYPE", "ALTER TABLE items ALTER title SET DATA TYPE text USING title;", "type_change"],
    ["SET NOT NULL", "ALTER TABLE items ALTER COLUMN title SET NOT NULL;", "not_null_added"],
    ["DROP NOT NULL", "ALTER TABLE items ALTER COLUMN tenant_id DROP NOT NULL;", "nullability_dropped"],
    ["endret DEFAULT", "ALTER TABLE items ALTER COLUMN title SET DEFAULT 'x';", "default_changed"],
    ["TRUNCATE", "TRUNCATE items;", "truncate"],
    ["NOT NULL uten DEFAULT", "ALTER TABLE items ADD COLUMN must text NOT NULL;", "not_null_without_default"],
    ["NOT NULL DEFAULT NULL", "ALTER TABLE items ADD COLUMN must text NOT NULL DEFAULT NULL;", "not_null_without_default"],
    ["NOT NULL DEFAULT (NULL::text)", "ALTER TABLE items ADD COLUMN must text DEFAULT (NULL::text) NOT NULL;", "not_null_without_default"],
    ["ny kolonne med DEFAULT og FK til rottabell", "ALTER TABLE items ADD COLUMN t2 text DEFAULT 'x' REFERENCES tenants (tenant_id);", "fk_to_existing_table"],
    ["CHECK på ny kolonne", "ALTER TABLE items ADD COLUMN k text CHECK (k IS NOT NULL);", "constraint_on_existing_table"],
    ["UNIQUE på ny kolonne", "ALTER TABLE items ADD COLUMN k text NOT NULL DEFAULT 'x' UNIQUE;", "constraint_on_existing_table"],
    ["generert kolonne", "ALTER TABLE items ADD COLUMN k int GENERATED ALWAYS AS (1 / 0) STORED;", "generated_column"],
    ["ADD CONSTRAINT", "ALTER TABLE items ADD CONSTRAINT items_ck CHECK (status <> 'x');", "constraint_added"],
    ["ADD CHECK uten navn", "ALTER TABLE items ADD CHECK (status <> 'x');", "constraint_added"],
    ["ADD FOREIGN KEY", "ALTER TABLE items ADD FOREIGN KEY (title) REFERENCES tenants (tenant_id);", "constraint_added"],
    ["ADD UNIQUE", "ALTER TABLE items ADD UNIQUE (title);", "constraint_added"],
    ["ADD EXCLUDE", "ALTER TABLE items ADD EXCLUDE USING gist (title WITH =);", "constraint_added"],
    ["ATTACH PARTITION av eksisterende tabell til ny tabell", "CREATE TABLE w (x int) PARTITION BY LIST (x);\nALTER TABLE w ATTACH PARTITION items FOR VALUES IN (1);", "unknown_alter"],
    ["SET SCHEMA på ny tabell", "CREATE TABLE w (x int);\nALTER TABLE w SET SCHEMA annet;", "unknown_alter"],
    ["unik indeks på eksisterende tabell", "CREATE UNIQUE INDEX u ON items (title);", "unique_index_on_existing_table"],
    ["trigger på eksisterende tabell", "CREATE TRIGGER t BEFORE INSERT ON items FOR EACH ROW EXECUTE FUNCTION fresh();", "trigger_on_existing_table"],
    ["constraint-trigger på eksisterende tabell", "CREATE CONSTRAINT TRIGGER t AFTER INSERT ON items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fresh();", "trigger_on_existing_table"],
    ["restriktiv policy på eksisterende tabell", "CREATE POLICY p ON items AS RESTRICTIVE USING (false);", "restrictive_policy"],
    ["RLS på eksisterende tabell", "ALTER TABLE items ENABLE ROW LEVEL SECURITY;", "row_level_security"],
    ["REVOKE på eksisterende tabell", "REVOKE INSERT ON items FROM jarvis_app;", "revoke"],
    ["REVOKE på kolonne", "REVOKE UPDATE (title) ON items FROM jarvis_app;", "revoke"],
    ["REVOKE på ny og gammel tabell sammen", "CREATE TABLE w (id text); REVOKE ALL ON TABLE w, items FROM PUBLIC;", "revoke"],
    ["REVOKE på alle tabeller i skjemaet", "REVOKE ALL ON ALL TABLES IN SCHEMA public FROM jarvis_app;", "revoke"],
    ["REVOKE av rollemedlemskap", "REVOKE jarvis_definer FROM jarvis_app;", "revoke"],
    ["redefinert funksjon", "CREATE OR REPLACE FUNCTION items_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'nei'; END $$;", "function_redefined"],
    ["ny overlasting av gammel funksjon (kan gjøre gamle kall tvetydige)", "CREATE FUNCTION items_guard(a int DEFAULT 1) RETURNS int LANGUAGE sql AS 'SELECT 1';", "function_redefined"],
    ["ALTER FUNCTION på gammel funksjon", "ALTER FUNCTION items_guard() SECURITY DEFINER;", "function_altered"],
    ["redefinert view", "CREATE OR REPLACE VIEW items_open AS SELECT item_id FROM items;", "view_redefined"],
    ["enum-verdi", "ALTER TYPE mood ADD VALUE 'sad';", "enum_value_added"],
    ["datainnsetting i eksisterende tabell", "INSERT INTO items (item_id, tenant_id) VALUES ('x','y');", "data_change"],
    ["UPDATE", "UPDATE items SET title = '';", "data_change"],
    ["DELETE", "DELETE FROM items;", "data_change"],
    ["WITH ... DELETE", "WITH x AS (DELETE FROM items RETURNING *) SELECT 1;", "data_or_function_call"],
    ["SELECT av funksjon", "SELECT items_guard();", "data_or_function_call"],
    ["DO-blokk er ugjennomsiktig", "DO $$ BEGIN EXECUTE 'DROP TABLE items'; END $$;", "do_block"],
    ["FK fra ny tabell til eksisterende tabell uten CASCADE", "CREATE TABLE w (id text, item text REFERENCES items (item_id));", "fk_to_existing_table"],
    ["FK fra ny kolonne til eksisterende tabell", "ALTER TABLE items ADD COLUMN other text REFERENCES items (item_id);", "fk_to_existing_table"],
    ["tabellnivå-FK til eksisterende tabell", "CREATE TABLE w (id text, FOREIGN KEY (id) REFERENCES public.items (item_id) ON DELETE RESTRICT);", "fk_to_existing_table"],
    ["PARTITION OF eksisterende", "CREATE TABLE w PARTITION OF items FOR VALUES IN ('x');", "partition_or_inherit"],
    ["INHERITS fra eksisterende", "CREATE TABLE w () INHERITS (items);", "partition_or_inherit"],
    ["regel på eksisterende tabell", "CREATE RULE r AS ON INSERT TO items DO INSTEAD NOTHING;", "unknown_statement"],
    ["ukjent setning", "VACUUM FULL items;", "unknown_statement"],
    ["ukjent ALTER", "ALTER TABLE items SET (fillfactor = 70);", "unknown_alter"],
    ["ALTER SEQUENCE", "ALTER SEQUENCE s RESTART;", "unknown_statement"],
    ["EXTENSION", "CREATE EXTENSION IF NOT EXISTS pgcrypto;", "unknown_statement"],
    ["transaksjonskontroll", "COMMIT;", "transaction_control"],
    ["SET ROLE", "SET ROLE jarvis_definer;", "session_setting"],
    ["BEGIN ATOMIC-kropp deles og avvises", "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;", "transaction_control"]
  ];
  for (const [label, sql, kind] of breaking) {
    it(label, () => {
      expect(kinds(sql)).toContain(kind);
      expect(scan(sql).compatible).toBe(false);
    });
  }

  it("flere handlinger i én ALTER TABLE: én brytende handling gjør setningen brytende", () => {
    expect(kinds("ALTER TABLE items ADD COLUMN a text, DROP COLUMN title;")).toEqual(["drop"]);
    expect(kinds("ALTER TABLE items ADD COLUMN a numeric(10, 2) DEFAULT 0, ADD COLUMN b text;")).toEqual([]);
  });

  it("CREATE TABLE IF NOT EXISTS på en eksisterende tabell gjør den ikke ny", () => {
    expect(kinds("CREATE TABLE IF NOT EXISTS items (id text); ALTER TABLE items ADD CONSTRAINT c CHECK (true);")).toEqual(["constraint_added"]);
  });

  it("en funksjon som gamle migrasjoner bare lager dynamisk (i en DO-streng) regnes likevel som gammel", () => {
    const old = [...OLD, { name: "002_dyn.sql", sql: "DO $$ BEGIN EXECUTE 'CREATE FUNCTION dyn_guard() RETURNS int LANGUAGE sql AS $f$SELECT 1$f$'; END $$;" }];
    expect(scan("CREATE OR REPLACE FUNCTION dyn_guard() RETURNS int LANGUAGE sql AS 'SELECT 2';", old).breaking.map((b) => b.kind)).toEqual(["function_redefined"]);
  });

  it("rapporterer fil og linje, og ingen SQL-tekst utover setningstype og objektnavn", () => {
    const result = scan("-- x\n\n  DROP TABLE items;\nCOMMENT ON TABLE items IS 'hemmelig-verdi';");
    expect(result.breaking).toEqual([{ file: "900_new.sql", line: 3, kind: "drop", object: "items" }]);
    expect(JSON.stringify(result)).not.toContain("hemmelig-verdi");
  });

  it("en uavsluttet streng, kommentar eller dollarblokk er brytende (aldri godtatt)", () => {
    for (const sql of ["SELECT 'uavsluttet", "/* aldri lukket", "DO $$ BEGIN", 'CREATE TABLE "x']) {
      expect(() => tokenizeSql(sql), sql).toThrow(SqlScanError);
      expect(kinds(sql), sql).toEqual(["unparseable"]);
    }
  });

  it("NUL-tegn gjør fila uleselig (brytende)", () => {
    expect(kinds("CREATE TABLE a (id text);\u0000DROP TABLE items;")).toEqual(["unparseable"]);
  });
});

/** Det migrasjonen KJØRER (ikke bare det den skriver) må være lesbart: kode som skanneren ikke ser, kan slette eller endre data. */
const FN = "CREATE FUNCTION run_me() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;\n";
/** En funksjon av én radtype: PostgreSQL kaller den også som `(uttrykk).run_row` og `tabell.run_row`. */
const ROW_FN = "CREATE FUNCTION run_row(items) RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;\n";
const ROW_VALUE = "ROW('a','t','x','y')::items";

describe("linjeskift, identifikatorer og kode som kjøres under migreringen", () => {
  const breaking = [
    ["bart vognretur avslutter en linjekommentar", "-- merknad\rDROP TABLE items;", "drop"],
    ["bart vognretur midt i en ALTER", "ALTER TABLE items ADD COLUMN n text -- merknad\r, DROP COLUMN title;", "drop"],
    ["bart vognretur foran en dataendring", "CREATE TABLE t (x int); -- merknad\rDELETE FROM items;", "data_change"],
    ["U&-identifikator kan ikke leses", 'CREATE TABLE IF NOT EXISTS U&"items" (x int);\nDELETE FROM U&"items";', "unparseable"],
    ["CTAS med dataendrende CTE", "CREATE TABLE p AS WITH d AS (DELETE FROM items RETURNING item_id) SELECT item_id FROM d;", "data_or_function_call"],
    ["CTAS med funksjonskall", `${FN}CREATE TABLE r AS SELECT run_me();`, "data_or_function_call"],
    ["CTAS fra eksisterende tabell", "CREATE TABLE c AS SELECT * FROM items;", "data_or_function_call"],
    ["CTAS med kolonneliste", "CREATE TABLE c (a, b) AS SELECT 1, 2;", "data_or_function_call"],
    ["materialisert view kjører spørringen", `${FN}CREATE MATERIALIZED VIEW m AS SELECT run_me();`, "data_or_function_call"],
    ["INSERT ... SELECT i ny tabell", `${FN}CREATE TABLE l (x int);\nINSERT INTO l SELECT run_me();`, "data_or_function_call"],
    ["INSERT ... VALUES med funksjonskall", `${FN}CREATE TABLE l (x int);\nINSERT INTO l VALUES (run_me());`, "data_or_function_call"],
    ["INSERT med delspørring", "CREATE TABLE l (x int);\nINSERT INTO l VALUES ((SELECT count(*) FROM items));", "data_or_function_call"],
    ["INSERT med dataendrende CTE i parentes", "CREATE TABLE l (x text);\nINSERT INTO l (WITH d AS (DELETE FROM items RETURNING item_id) SELECT item_id FROM d);", "data_or_function_call"],
    ["INSERT med RETURNING", "CREATE TABLE l (x int);\nINSERT INTO l VALUES (1) RETURNING x;", "data_or_function_call"],
    ["INSERT med ON CONFLICT DO UPDATE", "CREATE TABLE l (x int PRIMARY KEY);\nINSERT INTO l VALUES (1) ON CONFLICT (x) DO UPDATE SET x = 2;", "data_or_function_call"],
    ["INSERT i et nytt view skriver i en eksisterende tabell", "CREATE VIEW items_w AS SELECT * FROM items;\nINSERT INTO items_w (item_id, tenant_id) VALUES ('x', 't');", "data_change"],
    ["INSERT i ny tabell med egen standardfunksjon", `${FN}CREATE TABLE l (x int DEFAULT run_me());\nINSERT INTO l DEFAULT VALUES;`, "data_or_function_call"],
    ["INSERT i ny tabell med CHECK som kaller en funksjon", `${FN}CREATE TABLE l (x int CHECK (run_me() > x));\nINSERT INTO l VALUES (1);`, "data_or_function_call"],
    ["INSERT i ny tabell med INSERT-trigger", "CREATE TABLE l (x int);\nCREATE TRIGGER l_trg BEFORE INSERT ON l FOR EACH ROW EXECUTE FUNCTION fresh_fn();\nINSERT INTO l VALUES (1);", "data_or_function_call"],
    ["UPDATE på ny tabell", `${FN}CREATE TABLE l (x int);\nUPDATE l SET x = run_me();`, "data_change"],
    ["DELETE på ny tabell", "CREATE TABLE l (x int);\nDELETE FROM l;", "data_change"],
    ["ny kolonne med egen standardfunksjon", `${FN}ALTER TABLE items ADD COLUMN extra int DEFAULT run_me();`, "function_call_during_migration"],
    ["ny kolonne med nextval på en eksisterende sekvens", "ALTER TABLE items ADD COLUMN n bigint DEFAULT nextval('items_seq');", "function_call_during_migration"],
    ["ny kolonne med funksjon som kaster en innebygd til side", "CREATE FUNCTION lower(int) RETURNS text LANGUAGE sql AS 'SELECT 1::text';\nALTER TABLE items ADD COLUMN k text DEFAULT lower(1);", "function_call_during_migration"],
    ["ny kolonne med funksjon i et annet skjema", "ALTER TABLE items ADD COLUMN k timestamptz DEFAULT public.now();", "function_call_during_migration"],
    ["indeks på eksisterende tabell med egen funksjon", `${FN}CREATE INDEX items_f ON items ((run_me()));`, "function_call_during_migration"],
    ["CHECK lagt til på ny tabell etter innsetting", `${FN}CREATE TABLE l (x int);\nINSERT INTO l VALUES (1);\nALTER TABLE l ADD CONSTRAINT l_c CHECK (run_me() > x);`, "function_call_during_migration"],
    ["domene med funksjon i CHECK", `${FN}CREATE DOMAIN d AS int CHECK (run_me() > VALUE);`, "function_call_during_migration"],
    ["øvre grense i et array-utsnitt er ikke ::type, funksjonen kjøres ved innsetting", `${FN}CREATE TABLE z (x int[]);\nINSERT INTO z VALUES ((ARRAY[1,2])[1:run_me()]);`, "data_or_function_call"],
    ["øvre grense i et array-utsnitt i en standardverdi på eksisterende tabell", `${FN}ALTER TABLE items ADD COLUMN x int[] DEFAULT ((ARRAY[1,2])[1:run_me()]);`, "function_call_during_migration"],
    ["utsnitt uten nedre grense", `${FN}ALTER TABLE items ADD COLUMN x int[] DEFAULT ((ARRAY[1,2])[:run_me()]);`, "function_call_during_migration"],
    ["attributtnotasjon på et uttrykk i INSERT", `${ROW_FN}CREATE TABLE l (x int);\nINSERT INTO l VALUES ((${ROW_VALUE}).run_row);`, "data_or_function_call"],
    ["attributtnotasjon i en standardverdi på eksisterende tabell", `${ROW_FN}ALTER TABLE items ADD COLUMN x int DEFAULT ((${ROW_VALUE}).run_row);`, "function_call_during_migration"],
    ["attributtnotasjon i SET DEFAULT på ny tabell", `${ROW_FN}CREATE TABLE m (x int);\nALTER TABLE m ALTER COLUMN x SET DEFAULT (${ROW_VALUE}).run_row;`, "function_call_during_migration"],
    ["attributtnotasjon etter et array-element", `${ROW_FN}ALTER TABLE items ADD COLUMN x int DEFAULT ((ARRAY[${ROW_VALUE}])[1].run_row);`, "function_call_during_migration"],
    ["tabell.funksjon i en indeks på eksisterende tabell", `${ROW_FN}CREATE INDEX items_r ON items ((items.run_row));`, "function_call_during_migration"],
    ["egen funksjon med navn som et syntaksord er et kall", "CREATE FUNCTION filter() RETURNS int LANGUAGE sql AS 'SELECT 1';\nALTER TABLE items ADD COLUMN k int DEFAULT filter();", "function_call_during_migration"],
    ["INSERT med delspørring uten funksjonskall", "CREATE TABLE l (x text);\nINSERT INTO l VALUES ((SELECT item_id FROM items));", "data_or_function_call"]
  ];
  for (const [label, sql, kind] of breaking) {
    it(label, () => {
      expect(kinds(sql)).toContain(kind);
      expect(scan(sql).compatible).toBe(false);
    });
  }

  const safe = [
    ["kjente, bivirkningsfrie innebygde funksjoner og typemodifikatorer", "ALTER TABLE items ADD COLUMN made timestamptz NOT NULL DEFAULT now(), ADD COLUMN u uuid DEFAULT gen_random_uuid(), ADD COLUMN amount numeric(10, 2) DEFAULT 0::numeric(10, 2), ADD COLUMN code varchar(12) DEFAULT 'x'::character varying(12);"],
    ["ny tabell med standardverdier, CHECK og innsetting av literaler", "CREATE TABLE s (id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), tx xid8 DEFAULT pg_current_xact_id(), q varchar(10) CHECK (length(q) > 0), n numeric(6, 2), UNIQUE (id, q), FOREIGN KEY (id) REFERENCES tenants (tenant_id));\nINSERT INTO s (id, q) VALUES ('a', 'b'), ('c', 'd') ON CONFLICT (id) DO NOTHING;"],
    ["indeks på uttrykk av innebygde funksjoner og egen tilgangsmetode", "CREATE INDEX items_l ON items (lower(title)) WHERE coalesce(status, '') <> 'x';\nCREATE TABLE v (e vector(768));\nCREATE INDEX v_e ON v USING hnsw (e vector_cosine_ops);"],
    ["funksjon og trigger uten at noe settes inn", `${FN}CREATE TABLE l (x int DEFAULT run_me());\nCREATE TRIGGER l_trg BEFORE INSERT ON l FOR EACH ROW EXECUTE FUNCTION run_me();`],
    ["trigger ved UPDATE hindrer ikke innsetting", "CREATE TABLE l (x int);\nCREATE TRIGGER l_trg BEFORE UPDATE ON l FOR EACH ROW EXECUTE FUNCTION fresh_fn();\nINSERT INTO l VALUES (1);"],
    ["ON DELETE SET NULL med kolonneliste og generert kolonne uten egne funksjoner", "CREATE TABLE s (a text, b text, w tsvector GENERATED ALWAYS AS (array_to_tsvector(string_to_array(a, ' '))) STORED);\nALTER TABLE s ADD CONSTRAINT s_fk FOREIGN KEY (a) REFERENCES tenants (tenant_id) ON DELETE SET NULL (a);"],
    ["utsnitt, casts og feltoppslag uten kall", "ALTER TABLE items ADD COLUMN a int[] DEFAULT (ARRAY[1,2,3])[1:2], ADD COLUMN n numeric(10, 2) DEFAULT (0)::numeric(10, 2), ADD COLUMN m text DEFAULT (ROW('a','t','x','y')::items).title;"],
    ["et typenavn etter :: eller AS er ikke attributtnotasjon, selv om en funksjon heter det samme", `${FN}ALTER TABLE items ADD COLUMN x text DEFAULT 'a'::public.run_me, ADD COLUMN y text DEFAULT CAST('a' AS public.run_me);`]
  ];
  for (const [label, sql] of safe) {
    it(label, () => {
      expect(scan(sql).breaking).toEqual([]);
    });
  }
});

describe("alle migrasjonene i repoet", () => {
  it("tokeniseres og deles uten feil, og ingen setning forsvinner stille", () => {
    const files = repoMigrations();
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      const statements = splitStatements(tokenizeSql(file.sql));
      expect(statements.length, file.name).toBeGreaterThan(0);
    }
  });

  it("den første migrasjonen er additiv mot ingenting, og registerfila 288 er additiv mot alt før den", () => {
    const files = repoMigrations();
    expect(scanMigrations({ newFiles: files.slice(0, 1), oldFiles: [] }).breaking).toEqual([]);
    const release = files.findIndex((f) => f.name.startsWith("288_"));
    const result = scanMigrations({ newFiles: [files[release]], oldFiles: files.slice(0, release) });
    expect(result.breaking).toEqual([]);
  });

  it("en kjent innstramming i repoet fanges (318 legger CHECK på den eksisterende meldingstabellen)", () => {
    const files = repoMigrations();
    const index = files.findIndex((f) => f.name.startsWith("318_"));
    const result = scanMigrations({ newFiles: [files[index]], oldFiles: files.slice(0, index) });
    expect(result.breaking.map((b) => b.kind)).toContain("constraint_added");
    expect(result.compatible).toBe(false);
  });
});
