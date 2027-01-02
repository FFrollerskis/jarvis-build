import { describe, expect, it } from "vitest";
import { migrationTables, readMigrations, tableDigestLines, tableUsage, tableViolations, type TableInput, type TableRegister, type TableWaiver } from "../support/table-rules.ts";
import { unwiredFiles } from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, syntheticView } from "../support/wiring-graph.ts";
import { SYNTHETIC_RULES, syntheticWaiver } from "../support/synthetic.ts";

/**
 * WP-CRIT1 AC11: hver tabell har en skriver og en leser i kjørende kode, ellers en waiver per side i `config/system/tables.json`.
 * Hvert regelbrudd har et rødbevis mot SYNTETISKE migrasjoner og TS-filer i minnet, så rødbevisene avhenger verken av dagens rader, av datoen eller av hvilke tabeller som finnes i dag.
 */
const PINNED = {
  // WP-JX6a: context_observations leses nå (selvdiagnosens tilstedeværelse, bak JARVIS_PRESENCE): 41 -> 40.
  // WP-WIRE1a: policy_decisions leses nå av Autoritet-senteret (bak JARVIS_CONTROL_POLICY_JOURNAL): 40 -> 39.
  // WP-CI1b: utboksfilen er nå nådd fra kjørende kode, så de to `event_consumer_cursors`-unntakene er foreldet: 39 -> 37. Vakten er filgranulær: markørfunksjonene har fortsatt ingen kaller i drift.
  // WP-MCE2: de tre empire-tabellene har skriver og leser først når del c kobler tjenesten: 37 -> 43.
  // WP-MCE2 (navnebytte): grant-registeret `empire_grants` heter `empire_sessions` (konstitusjonsvakten for identitetsmodeller). Samme 43 sider, kun navnet i fingeravtrykket.
  waivedSides: 43,
  digest: "9555ea3440793e15fc46da94d471f1437fd4815f7c9962a42fa1e884390bca75"
};

const register = readConfig<TableRegister>("tables.json");

describe("AC11: tabeller (ekte kilder)", () => {
  it("ingen brudd: hver tabell har skriver og leser eller en gyldig waiver", () => {
    const view = repoView();
    const violations = tableViolations({ view, reached: unwiredFiles(view).reached, migrations: readMigrations(), register, rules: { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() } });
    expect(violations).toEqual([]);
  });

  it("tabellene er de ekte (ingen tom kontroll), og skrivere ses både i TS og i migrasjonssåing", () => {
    const view = repoView();
    const migrations = readMigrations();
    const tables = migrationTables(migrations);
    expect(tables.length).toBeGreaterThanOrEqual(240);
    const use = tableUsage({ view, reached: unwiredFiles(view).reached, migrations }, tables);
    expect([...(use.get("audit_chain_genesis")?.writers ?? [])]).toContain("seed");
    expect(use.get("audit_events")?.writers.size).toBeGreaterThan(0);
    expect([...(use.get("events")?.writers ?? [])]).toContain("modules/core/src/services/event-writer.ts");
  });

  it("antall og fingeravtrykk for waivede sider er pinnet (kan bare gå ned)", () => {
    expect(register.waivers.reduce((n, w) => n + w.tables.length, 0)).toBe(PINNED.waivedSides);
    expect(digestOf(tableDigestLines(register))).toBe(PINNED.digest);
  });
});

const SQL = "modules/zz/src/sql.ts";
const TABLE = "CREATE TABLE zz_a (id text);";
const MISSING = ["table_no_writer:zz_a", "table_no_reader:zz_a"];
const NO_READER = ["table_no_reader:zz_a"];
const WRITE = "INSERT INTO zz_a (id) VALUES ($1)";
const READ = "SELECT id FROM zz_a";
const code = (...statements: string[]): string => `export const zz = ${JSON.stringify(statements)};\n`;
const rows = (...waivers: TableWaiver[]): TableRegister => ({ schema_version: "1.0.0", waivers });
const waive = (missing: TableWaiver["missing"], change: Partial<TableWaiver> = {}): TableWaiver => ({ id: `zz-${missing}`, missing, tables: ["zz_a"], ...syntheticWaiver(), ...change });
function run(migration: string, source?: string, extra: Partial<TableInput> = {}): string[] {
  const view = syntheticView(source === undefined ? {} : { [SQL]: source });
  return tableViolations({ view, reached: new Set(view.files), migrations: [{ name: "001_zz.sql", sql: migration }], register: rows(), rules: SYNTHETIC_RULES, ...extra });
}

describe("AC11: rødbevis: hva som teller som skriver og leser", () => {
  it("en ny tabell uten kode feller på begge sider; skriver og leser i en nådd fil dekker dem, i en ukoblet fil ikke", () => {
    expect(run(TABLE)).toEqual(MISSING);
    expect(run(TABLE, code(WRITE, READ))).toEqual([]);
    expect(run(TABLE, code(WRITE, READ), { reached: new Set<string>() })).toEqual(MISSING);
    // SQL som står inne i en mal-innsetting leses også.
    expect(run(TABLE, `export const zz = (f: boolean) => [${JSON.stringify(WRITE)}, \`SELECT id \${f ? "FROM zz_a" : ""}\`];\n`)).toEqual([]);
  });

  it("prosa, DELETE, UPDATE, små bokstaver og tabellnavn satt inn dynamisk er verken skriver eller leser", () => {
    expect(run(TABLE, code("slettet from zz_a", "DELETE FROM zz_a WHERE id = $1", "UPDATE zz_a SET id = $1", "insert into zz_a"))).toEqual(MISSING);
    expect(run("CREATE TABLE zz_ax (id text);", "export const zz = (k: string) => [\"INSERT INTO zz_ax (id) VALUES ($1)\", `SELECT id FROM zz_a${k}x`];\n")).toEqual(["table_no_reader:zz_ax"]);
  });

  it("utkommentert SQL og en ren opprydding er ikke lesing; å få radene tilbake fra UPDATE eller DELETE er det", () => {
    for (const statements of [[WRITE, "SELECT 1 -- FROM zz_a"], [WRITE, "SELECT /* FROM zz_a */ 1"], [WRITE, "DELETE FROM zz_a WHERE id IN (SELECT id FROM zz_a WHERE old)"], [WRITE, "WITH d AS (SELECT id FROM zz_a) DELETE FROM zz_a USING d"], [WRITE, "DELETE FROM zz_a WHERE id = $1 RETURNING 1"], [WRITE, "UPDATE zz_b SET id = $1 RETURNING id; DELETE FROM zz_a WHERE id = $1"]]) {
      expect(run(TABLE, code(...statements)), statements[1]).toEqual(NO_READER);
    }
    for (const statement of ["UPDATE zz_a SET id = $2 WHERE id = $1 RETURNING id", "DELETE FROM zz_a WHERE id = $1 RETURNING id", "DELETE FROM zz_a WHERE id IN (SELECT id FROM zz_a) RETURNING id", "DELETE FROM zz_b WHERE id IN (SELECT id FROM zz_a)", "DELETE FROM zz_a WHERE old; SELECT id FROM zz_a"]) {
      expect(run(TABLE, code(WRITE, statement)), statement).toEqual([]);
    }
  });

  it("en oppryddingsfunksjon i migrasjonene teller ikke som leser, selv når koden kaller den", () => {
    const prune = `${TABLE}\nCREATE FUNCTION zz_prune() RETURNS void LANGUAGE sql AS $$ WITH d AS (SELECT id FROM public.zz_a) DELETE FROM public.zz_a p USING d WHERE p.id = d.id $$;`;
    expect(run(prune, code(WRITE, "SELECT zz_prune()"))).toEqual(NO_READER);
  });

  it("en migrasjonsfunksjon teller kun når noe levende kaller den; en såing kaller den også; en såing skriver, en toppnivå-UPDATE ikke", () => {
    const fn = `${TABLE}\nCREATE FUNCTION zz_write() RETURNS void LANGUAGE sql AS $$ INSERT INTO public.zz_a (id) SELECT id FROM public.zz_a $$;`;
    expect(run(fn)).toEqual(MISSING);
    expect(run(fn, code("SELECT zz_write()"))).toEqual([]);
    expect(run(`${fn}\nSELECT zz_write();`)).toEqual(NO_READER);
    expect(run(`${TABLE}\nINSERT INTO zz_a (id) VALUES ('x');`)).toEqual(NO_READER);
    expect(run(`${TABLE}\nUPDATE zz_a SET id = 'x';`)).toEqual(MISSING);
  });

  it("en trigger teller kun når tabellen den står på skrives", () => {
    const sql = [TABLE, "CREATE TABLE zz_log (id text);",
      "CREATE FUNCTION zz_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO zz_log (id) SELECT id FROM zz_log; RETURN NEW; END $$;",
      "CREATE TRIGGER zz_after AFTER INSERT ON zz_a FOR EACH ROW EXECUTE FUNCTION zz_trigger();"].join("\n");
    expect(run(sql)).toEqual(["table_no_writer:zz_a", "table_no_reader:zz_a", "table_no_writer:zz_log", "table_no_reader:zz_log"]);
    expect(run(sql, code(WRITE))).toEqual(NO_READER);
  });

  it("en visning leser kun når den leses, en policy kun når tabellen brukes, en CHECK/standardverdi kun når tabellen skrives", () => {
    const view = `${TABLE}\nCREATE VIEW zz_v AS SELECT id FROM zz_a;`;
    expect(run(view, code(WRITE, "SELECT id FROM zz_v"))).toEqual([]);
    expect(run(view, code(WRITE))).toEqual(NO_READER);
    const policy = `${TABLE}\nCREATE TABLE zz_b (id text);\nCREATE POLICY zz_p ON zz_b USING (EXISTS (SELECT 1 FROM zz_a));`;
    expect(run(policy, code(WRITE))).toEqual(["table_no_reader:zz_a", "table_no_writer:zz_b", "table_no_reader:zz_b"]);
    expect(run(policy, code(WRITE, "SELECT id FROM zz_b"))).toEqual(["table_no_writer:zz_b"]);
    const check = `${TABLE}\nCREATE FUNCTION zz_check() RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS (SELECT 1 FROM zz_a) $$;\nCREATE TABLE zz_b (id text CHECK (zz_check()));`;
    expect(run(check, code(WRITE))).toEqual(["table_no_reader:zz_a", "table_no_writer:zz_b", "table_no_reader:zz_b"]);
    expect(run(check, code(WRITE, "INSERT INTO zz_b (id) VALUES ($1)"))).toEqual(["table_no_reader:zz_b"]);
  });
});

describe("AC11: rødbevis: waivere", () => {
  it("en waiver dekker en manglende side, og blir foreldet når tabellen får en skriver eller leser", () => {
    expect(run(TABLE, undefined, { register: rows(waive("writer"), waive("reader")) })).toEqual([]);
    expect(run(TABLE, code(WRITE), { register: rows(waive("writer"), waive("reader")) })).toEqual(["table_waiver_stale:zz_a:writer"]);
    expect(run(TABLE, code(WRITE, READ), { register: rows(waive("writer"), waive("reader")) })).toEqual(["table_waiver_stale:zz_a:writer", "table_waiver_stale:zz_a:reader"]);
  });

  it("uekte rader feller: ukjent tabell, dobbel, feil side, tom, utløpt, ukjent eier, horisont og skjema", () => {
    const violations = (...waivers: TableWaiver[]): string[] => run(TABLE, code(WRITE), { register: rows(...waivers) });
    expect(violations(waive("reader", { tables: ["zz_a", "zz_gone"] }))).toEqual(["waiver_unknown_table:zz-reader:zz_gone"]);
    expect(violations(waive("reader", { tables: ["zz_a", "zz_a"] }))).toEqual(["waiver_duplicate_table:zz_a:reader"]);
    expect(violations(waive("reader"), waive("reader", { tables: ["zz_a"] }))).toEqual(["waiver_duplicate_id:zz-reader", "waiver_duplicate_table:zz_a:reader"]);
    expect(violations(waive("reader"), waive("writer", { id: "rar", missing: "both" as never, tables: [] }))).toEqual(["waiver_bad_side:rar", "waiver_empty:rar"]);
    expect(violations(waive("reader", { expires: "2026-06-14" }))).toEqual(["waiver_expired:zz-reader:2026-06-14"]);
    expect(violations(waive("reader", { owner_wp: "WP-ZZ9" }))).toEqual(["waiver_owner_unknown:zz-reader:WP-ZZ9"]);
    expect(violations(waive("reader", { expires: "2028-12-31" }))).toEqual(["waiver_horizon:zz-reader:2028-12-31"]);
    expect(run(TABLE, code(WRITE), { register: { ...rows(waive("reader")), schema_version: "9" } })).toEqual(["schema_version:9"]);
  });

  it("pinnen biter: en forlenget, ny eller byttet rad gir et annet fingeravtrykk", () => {
    const base = digestOf(tableDigestLines(rows(waive("reader"))));
    for (const change of [{ expires: "2027-01-01" }, { missing: "writer" as const }, { tables: ["zz_a", "zz_b"] }, { owner_wp: "UNASSIGNED" }]) {
      expect(digestOf(tableDigestLines(rows(waive("reader", change)))), JSON.stringify(change)).not.toBe(base);
    }
  });
});
