import { describe, expect, it } from "vitest";
import { migrationTables, readMigrations, tableDigestLines, tableUsage, tableViolations, type Migration, type TableInput, type TableRegister, type TableWaiver } from "../support/table-rules.ts";
import { unwiredFiles } from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, type RepoView } from "../support/wiring-graph.ts";

/**
 * WP-CRIT1 AC11: hver tabell har en skriver og en leser i kjørende kode, ellers en waiver per side i `config/system/tables.json`.
 * Hvert regelbrudd har et rødbevis mot en bevisst brutt kopi i minnet (TS-fil eller migrasjon).
 */
const PINNED = {
  waivedSides: 45,
  digest: "4b21ce7a2a9c896ac54bceebdcea4f8b7104adb463943677ecb85e5e544be919"
};

const register = readConfig<TableRegister>("tables.json");
const rules = { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() };
const base = repoView();
const reachedBase = unwiredFiles(base).reached;
const migrations = readMigrations();

function input(overrides: Partial<TableInput> = {}): TableInput {
  return { view: base, reached: reachedBase, migrations, register, rules, ...overrides };
}
const violations = (overrides: Partial<TableInput> = {}): string[] => tableViolations(input(overrides));
const patch = (id: string, change: Partial<TableWaiver>): TableRegister => ({ ...register, waivers: register.waivers.map((w) => (w.id === id ? { ...w, ...change } : w)) });
const migrated = (sql: string): Migration[] => [...migrations, { name: "999_zz_crit1.sql", sql }];
const broken = (overlay: Record<string, string>): { view: RepoView; reached: ReadonlySet<string> } => {
  const view = repoView(overlay);
  return { view, reached: unwiredFiles(view).reached };
};

const MAIN = "apps/api/src/main.ts";
/** En ny produksjonsfil som main.ts importerer (nådd) eller ikke (ukoblet). */
function withFile(body: string, wired: boolean): { view: RepoView; reached: ReadonlySet<string> } {
  const file = "modules/core/src/services/zz-crit1.ts";
  const overlay: Record<string, string> = { [file]: body };
  if (wired) overlay[MAIN] = `import { zz } from "../../../modules/core/src/services/zz-crit1.ts";\nvoid zz;\n${base.read(MAIN)}`;
  return broken(overlay);
}

const NEW_TABLE = "CREATE TABLE zz_orphan (id text PRIMARY KEY);";

describe("AC11: tabeller (ekte kilder)", () => {
  it("ingen brudd: hver tabell har skriver og leser eller en gyldig waiver", () => {
    expect(violations()).toEqual([]);
  });

  it("tabellene er de ekte (ingen tom kontroll), og skrivere ses både i TS og i migrasjonssåing", () => {
    const tables = migrationTables(migrations);
    expect(tables.length).toBeGreaterThanOrEqual(245);
    const use = tableUsage(input(), tables);
    expect([...(use.get("audit_chain_genesis")?.writers ?? [])]).toEqual(["seed"]);
    expect(use.get("audit_events")?.writers.size).toBeGreaterThan(0);
    expect([...(use.get("events")?.writers ?? [])]).toEqual(["modules/core/src/services/event-writer.ts"]);
  });

  it("antall og fingeravtrykk for waivede sider er pinnet (kan bare gå ned)", () => {
    expect(register.waivers.reduce((n, w) => n + w.tables.length, 0)).toBe(PINNED.waivedSides);
    expect(digestOf(tableDigestLines(register))).toBe(PINNED.digest);
  });
});

describe("AC11: rødbevis", () => {
  it("en ny tabell uten kode feller på begge sider", () => {
    expect(violations({ migrations: migrated(NEW_TABLE) })).toEqual(["table_no_writer:zz_orphan", "table_no_reader:zz_orphan"]);
  });

  it("SQL i en nådd fil teller; samme SQL i en ukoblet fil teller ikke", () => {
    const body = 'export const zz = ["INSERT INTO zz_orphan (id) VALUES ($1)", "SELECT id FROM zz_orphan"];\n';
    expect(violations({ ...withFile(body, true), migrations: migrated(NEW_TABLE) })).toEqual([]);
    expect(violations({ ...withFile(body, false), migrations: migrated(NEW_TABLE) })).toEqual(["table_no_writer:zz_orphan", "table_no_reader:zz_orphan"]);
  });

  it("prosa, DELETE og UPDATE er verken skriver eller leser", () => {
    const body = 'export const zz = ["slettet from zz_orphan", "DELETE FROM zz_orphan WHERE id = $1", "UPDATE zz_orphan SET id = $1", "insert into zz_orphan"];\n';
    expect(violations({ ...withFile(body, true), migrations: migrated(NEW_TABLE) })).toEqual(["table_no_writer:zz_orphan", "table_no_reader:zz_orphan"]);
  });

  it("en migrasjonsfunksjon teller kun når noe levende kaller den; en såing kaller den også", () => {
    const fn = `${NEW_TABLE}\nCREATE FUNCTION zz_write() RETURNS void LANGUAGE sql AS $$ INSERT INTO public.zz_orphan (id) SELECT id FROM public.zz_orphan $$;`;
    expect(violations({ migrations: migrated(fn) })).toEqual(["table_no_writer:zz_orphan", "table_no_reader:zz_orphan"]);
    const call = 'export const zz = "SELECT zz_write()";\n';
    expect(violations({ ...withFile(call, true), migrations: migrated(fn) })).toEqual([]);
    expect(violations({ migrations: migrated(`${fn}\nSELECT zz_write();`) })).toEqual(["table_no_reader:zz_orphan"]);
  });

  it("en trigger teller kun når tabellen den står på skrives", () => {
    const sql = [
      NEW_TABLE,
      "CREATE TABLE zz_log (id text);",
      "CREATE FUNCTION zz_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO zz_log (id) SELECT id FROM zz_log; RETURN NEW; END $$;",
      "CREATE TRIGGER zz_after AFTER INSERT ON zz_orphan FOR EACH ROW EXECUTE FUNCTION zz_trigger();"
    ].join("\n");
    expect(violations({ migrations: migrated(sql) })).toEqual(["table_no_writer:zz_log", "table_no_reader:zz_log", "table_no_writer:zz_orphan", "table_no_reader:zz_orphan"]);
    const write = 'export const zz = "INSERT INTO zz_orphan (id) VALUES ($1)";\n';
    expect(violations({ ...withFile(write, true), migrations: migrated(sql) })).toEqual(["table_no_reader:zz_orphan"]);
  });

  it("forsvinner den eneste skriveren, meldes tabellen uten skriver", () => {
    const file = "modules/core/src/services/event-writer.ts";
    expect(violations(broken({ [file]: base.read(file).replace("INSERT INTO events", "INSERT INTO events_v0") }))).toEqual(["table_no_writer:events"]);
  });

  it("får en waivet tabell en skriver, er waiveren foreldet", () => {
    const body = 'export const zz = "INSERT INTO projects (id) VALUES ($1)";\n';
    expect(violations(withFile(body, true))).toEqual(["table_waiver_stale:projects:writer"]);
  });

  it("uekte waiver-rader feller: ukjent tabell, dobbel, feil side, utløpt, ukjent eier og horisont", () => {
    expect(violations({ register: patch("events-log-reader", { tables: ["events", "zz_gone"] }) })).toEqual(["waiver_unknown_table:events-log-reader:zz_gone"]);
    expect(violations({ register: patch("events-log-reader", { tables: ["events", "events"] }) })).toEqual(["waiver_duplicate_table:events:reader"]);
    expect(violations({ register: patch("events-log-reader", { missing: "both" as never }) })).toContain("waiver_bad_side:events-log-reader");
    expect(violations({ register: patch("events-log-reader", { owner_wp: "WP-ZZ9" }) })).toEqual(["waiver_owner_unknown:events-log-reader:WP-ZZ9"]);
    expect(violations({ register: patch("events-log-reader", { expires: "2028-12-31" }) })).toEqual(["waiver_horizon:events-log-reader:2028-12-31"]);
    expect(violations({ rules: { ...rules, today: "2027-04-01" } })).toContain("waiver_expired:memory-graph-writer:2027-03-31");
    expect(violations({ register: { ...register, waivers: register.waivers.filter((w) => w.id !== "business-units-writer") } })).toEqual(["table_no_writer:business_units"]);
  });

  it("pinnen biter: en forlenget waiver gir et annet fingeravtrykk", () => {
    expect(digestOf(tableDigestLines(patch("memory-graph-writer", { expires: "2027-12-31" })))).not.toBe(PINNED.digest);
  });
});
