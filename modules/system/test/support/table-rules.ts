import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../src/paths.ts";
import { blankSqlNoise, parseMigrationSet } from "../../../../packages/contracts/src/program/sql-schema.ts";
import { isCleanupOf, returnsRows, sqlStatements, withoutComments } from "./sql-reads.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";
import type { RepoView } from "./wiring-graph.ts";

/**
 * WP-CRIT1 AC11: hver tabell har en skriver og en leser i kjørende kode, ellers en waiver per side (`config/system/tables.json`).
 *
 * KILDER: (1) strenger i nådde TS-filer, med STORE SQL-nøkkelord (slik repoet skriver SQL; norsk prosa med «from» teller ikke); (2) SQL i migrasjonene som faktisk kan kjøre: en funksjon når den kalles fra noe levende,
 * en trigger når tabellen den står på skrives, en policy/standardverdi når tabellen brukes, en visning når den leses. Såing (`INSERT` utenfor funksjoner) teller som skriver.
 * SKRIVER = `INSERT INTO`, `COPY ... FROM`, `MERGE INTO` (UPDATE/DELETE skaper ingen rader). LESER = `FROM`/`JOIN`/`USING <tabell>` eller `UPDATE`/`DELETE ... RETURNING` (ikke `DELETE FROM` alene,
 * ikke en ren opprydding av samme tabell, ikke i kommentarer).
 * GRENSER: tabellnavn satt inn dynamisk (`${"`"}${"$"}{tabell}${"`"}`) ses ikke; en «leser» beviser ikke at verdiene brukes.
 */

export type TableSide = "writer" | "reader";

export interface TableWaiver extends WaiverRow {
  readonly id: string;
  readonly missing: TableSide;
  readonly tables: readonly string[];
}
export interface TableRegister {
  readonly schema_version: string;
  readonly waivers: readonly TableWaiver[];
}

export interface Migration {
  readonly name: string;
  readonly sql: string;
}

const MIGRATION_DIR = join(REPO_ROOT, "modules", "core", "src", "db", "migrations");

export function readMigrations(): Migration[] {
  return readdirSync(MIGRATION_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATION_DIR, name), "utf8") }));
}

export const migrationTables = (migrations: readonly Migration[]): string[] => [...parseMigrationSet([...migrations]).tables.keys()].sort();

interface MigrationSql {
  readonly functions: ReadonlyMap<string, string>;
  readonly views: ReadonlyMap<string, string>;
  readonly triggers: readonly { readonly table: string; readonly fn: string }[];
  readonly policies: readonly { readonly table: string; readonly body: string }[];
  /** Tabelldefinisjoner (standardverdier og CHECK kan kalle funksjoner). */
  readonly definitions: readonly { readonly table: string; readonly body: string }[];
  /** SQL utenfor funksjoner (såing og engangsoppdateringer). */
  readonly topLevel: readonly string[];
}

const NAME = "(?:public\\.)?\"?([A-Za-z_][A-Za-z0-9_]*)\"?";

// Mellomlagre: samme innhold parses én gang, også når rødbevisene kjører vakten på nytt mot muterte kopier.
const blanked = new Map<string, string>();
const blank = (sql: string): string => {
  let found = blanked.get(sql);
  if (found === undefined) blanked.set(sql, (found = blankSqlNoise(sql, { keepStrings: true })));
  return found;
};

export function parseSql(migrations: readonly Migration[]): MigrationSql {
  const functions = new Map<string, string>();
  const views = new Map<string, string>();
  const triggers: { table: string; fn: string }[] = [];
  const policies: { table: string; body: string }[] = [];
  const definitions: { table: string; body: string }[] = [];
  const topLevel: string[] = [];
  for (const { sql } of migrations) {
    const code = blank(sql);
    // Funksjonskroppene tas ut først (dollar-sitert), så toppnivået aldri ser innholdet.
    let rest = "";
    let at = 0;
    const functionRe = new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${NAME}\\s*\\(`, "gi");
    for (let m = functionRe.exec(code); m !== null; m = functionRe.exec(code)) {
      if (m.index < at) continue;
      const open = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/g;
      open.lastIndex = m.index;
      const tag = open.exec(code);
      if (tag === null) continue;
      const close = code.indexOf(tag[0], tag.index + tag[0].length);
      if (close === -1) continue;
      functions.set((m[1] as string).toLowerCase(), code.slice(tag.index + tag[0].length, close));
      rest += code.slice(at, m.index);
      at = close + tag[0].length;
    }
    rest += code.slice(at);
    for (const m of rest.matchAll(new RegExp(`\\bDROP\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?${NAME}`, "gi"))) if (!new RegExp(`FUNCTION\\s+${m[1]}\\s*\\(`, "i").test(rest.slice(m.index + m[0].length))) functions.delete((m[1] as string).toLowerCase());
    for (const m of rest.matchAll(new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${NAME}[\\s\\S]*?;`, "gi"))) views.set((m[1] as string).toLowerCase(), m[0]);
    for (const m of rest.matchAll(new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:CONSTRAINT\\s+)?TRIGGER\\s+[A-Za-z0-9_]+[\\s\\S]*?\\bON\\s+${NAME}[\\s\\S]*?EXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+${NAME}`, "gi"))) triggers.push({ table: (m[1] as string).toLowerCase(), fn: (m[2] as string).toLowerCase() });
    for (const m of rest.matchAll(new RegExp(`\\bCREATE\\s+POLICY\\s+[A-Za-z0-9_"]+\\s+ON\\s+${NAME}([\\s\\S]*?);`, "gi"))) policies.push({ table: (m[1] as string).toLowerCase(), body: m[2] as string });
    for (const m of rest.matchAll(new RegExp(`\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${NAME}\\s*\\(([\\s\\S]*?)\\)\\s*;`, "gi"))) definitions.push({ table: (m[1] as string).toLowerCase(), body: m[2] as string });
    topLevel.push(rest.replace(/\bCREATE\s+POLICY[\s\S]*?;/gi, " ").replace(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW[\s\S]*?;/gi, " "));
  }
  return { functions, views, triggers, policies, definitions, topLevel };
}

/** Alle strenger og maldeler i en TS-fil; `${...}` blir ` ? ` så tabellnavn satt inn dynamisk ikke gjettes. */
export function sqlStrings(rel: string, text: string): string[] {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      out.push(node.head.text + node.templateSpans.map((s) => ` ? ${s.literal.text}`).join(""));
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const stringCache = new WeakMap<object, readonly string[]>();
function cachedStrings(view: RepoView, rel: string): readonly string[] {
  const info = view.module(rel);
  let found = stringCache.get(info);
  if (found === undefined) stringCache.set(info, (found = sqlStrings(rel, view.read(rel)).map(withoutComments)));
  return found;
}

export interface TableUse {
  readonly writers: ReadonlySet<string>;
  readonly readers: ReadonlySet<string>;
}

interface Access {
  readonly writes: string[];
  readonly reads: string[];
  readonly updates: string[];
  /** Alle navn etterfulgt av «(»: kandidater til funksjonskall. */
  readonly calls: string[];
}

const accessCache = new Map<string, Access>();
/** Tabellbruken i én SQL-tekst. `flags` = "g" for TS (store nøkkelord), "gi" for migrasjoner. */
function accessOf(sql: string, flags: "g" | "gi"): Access {
  const key = `${flags}:${sql}`;
  let found = accessCache.get(key);
  if (found === undefined) accessCache.set(key, (found = scanAccess(sql, flags)));
  return found;
}

function scanAccess(sql: string, flags: "g" | "gi"): Access {
  const text = sql.replace(/\s+/g, " ");
  const take = (pattern: string): string[] => [...text.matchAll(new RegExp(pattern, flags))].map((m) => (m[1] as string).toLowerCase());
  return {
    writes: [
      ...take(`\\bINSERT INTO (?:ONLY )?${NAME}`),
      ...take(`\\bCOPY ${NAME} ?(?:\\([^)]*\\) )?FROM`),
      ...take(`\\bMERGE INTO ${NAME}`)
    ],
    reads: sqlStatements(text).flatMap((statement) => {
      const found = (pattern: string): string[] => [...statement.matchAll(new RegExp(pattern, flags))].map((m) => (m[1] as string).toLowerCase());
      const taken = returnsRows(statement) ? [...found(`\\bUPDATE (?:ONLY )?${NAME}(?: (?:AS )?[a-z_]+)? SET\\b`), ...found(`\\bDELETE FROM (?:ONLY )?${NAME}`)] : [];
      return [...found(`\\b(?:FROM|JOIN) (?:ONLY )?${NAME}`), ...found(`\\bUSING ${NAME}`), ...taken].filter((table) => !isCleanupOf(statement, table));
    }),
    updates: [...take(`\\bUPDATE (?:ONLY )?${NAME}(?: (?:AS )?[a-z_]+)? SET\\b`), ...take(`\\bDELETE FROM (?:ONLY )?${NAME}`)],
    calls: [...new Set([...text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((m) => (m[1] as string).toLowerCase()))]
  };
}

export interface UsageInput {
  readonly view: RepoView;
  readonly reached: ReadonlySet<string>;
  readonly migrations: readonly Migration[];
}

interface Unit {
  readonly sql: string;
  readonly from: string;
  readonly flags: "g" | "gi";
}

/** Fikspunkt: levende SQL-enheter -> tabellbruk -> nye levende funksjoner, triggere, policyer og visninger. */
export function tableUsage(input: UsageInput, tables: readonly string[]): Map<string, TableUse> {
  const known = new Set(tables);
  const sql = parseSql(input.migrations);
  const use = new Map(tables.map((t) => [t, { writers: new Set<string>(), readers: new Set<string>() }]));
  const touched = new Set<string>();
  const written = new Set<string>();
  const queue: Unit[] = [];
  const live = new Set<string>();
  const enqueue = (key: string, sqlText: string, from: string): void => {
    if (live.has(key)) return;
    live.add(key);
    queue.push({ sql: sqlText, from, flags: "gi" });
  };
  for (const file of input.view.files) {
    if (!input.reached.has(file)) continue;
    for (const s of cachedStrings(input.view, file)) queue.push({ sql: s, from: file, flags: "g" });
  }
  // Såing: rader migrasjonen selv setter inn, direkte eller via en funksjon den kaller (`SELECT fn(...)`/`PERFORM fn(...)`). Lesing under migrering teller ikke.
  const seeded = new Set<string>();
  const seed = (text: string): void => {
    for (const t of accessOf(text, "gi").writes) if (known.has(t)) {
      (use.get(t) as { writers: Set<string> }).writers.add("seed");
      written.add(t);
      touched.add(t);
    }
    for (const m of text.matchAll(/\b(?:SELECT|PERFORM)\s+(?:public\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi)) {
      const fn = (m[1] as string).toLowerCase();
      const body = sql.functions.get(fn);
      if (body === undefined || seeded.has(fn)) continue;
      seeded.add(fn);
      seed(body);
    }
  };
  for (const s of sql.topLevel) seed(s);

  const scan = (unit: Unit): void => {
    const access = accessOf(unit.sql, unit.flags);
    for (const fn of access.calls) {
      const body = sql.functions.get(fn);
      if (body !== undefined) enqueue(`fn:${fn}`, body, `db:${fn}`);
    }
    for (const t of access.reads) {
      if (sql.views.has(t)) enqueue(`view:${t}`, sql.views.get(t) as string, `db:${t}`);
      if (!known.has(t)) continue;
      (use.get(t) as { readers: Set<string> }).readers.add(unit.from);
      touched.add(t);
    }
    for (const t of access.writes) {
      if (!known.has(t)) continue;
      (use.get(t) as { writers: Set<string> }).writers.add(unit.from);
      written.add(t);
      touched.add(t);
    }
    for (const t of access.updates) if (known.has(t)) {
      written.add(t);
      touched.add(t);
    }
  };

  // Køen leses med en peker (ikke `shift`): titusenvis av strenger.
  let next = 0;
  let done = false;
  while (!done) {
    while (next < queue.length) scan(queue[next++] as Unit);
    const before = live.size;
    for (const [i, trigger] of sql.triggers.entries()) if (written.has(trigger.table)) enqueue(`trigger:${i}`, `${trigger.fn}()`, `db:trigger`);
    for (const [i, policy] of sql.policies.entries()) if (touched.has(policy.table)) enqueue(`policy:${i}`, policy.body, `db:policy:${policy.table}`);
    for (const [i, definition] of sql.definitions.entries()) if (written.has(definition.table)) enqueue(`definition:${i}`, definition.body, `db:definition:${definition.table}`);
    done = live.size === before;
  }
  return use;
}

export interface TableInput extends UsageInput {
  readonly register: TableRegister;
  readonly rules: WaiverRules;
}

export function tableViolations(input: TableInput): string[] {
  const out: string[] = [];
  const { register, rules } = input;
  if (register.schema_version !== "1.0.0") out.push(`schema_version:${register.schema_version}`);
  const tables = migrationTables(input.migrations);
  const use = tableUsage(input, tables);
  const lacks = (table: string, side: TableSide): boolean => (side === "writer" ? use.get(table)?.writers.size : use.get(table)?.readers.size) === 0;
  const waived = new Set<string>();
  const ids = new Set<string>();
  for (const waiver of register.waivers) {
    if (ids.has(waiver.id)) out.push(`waiver_duplicate_id:${waiver.id}`);
    ids.add(waiver.id);
    out.push(...waiverRowViolations(waiver.id, waiver, rules));
    if (waiver.missing !== "writer" && waiver.missing !== "reader") out.push(`waiver_bad_side:${waiver.id}`);
    if (!Array.isArray(waiver.tables) || waiver.tables.length === 0) {
      out.push(`waiver_empty:${waiver.id}`);
      continue;
    }
    for (const table of waiver.tables) {
      const key = `${table}|${waiver.missing}`;
      if (waived.has(key)) out.push(`waiver_duplicate_table:${table}:${waiver.missing}`);
      waived.add(key);
      if (!use.has(table)) out.push(`waiver_unknown_table:${waiver.id}:${table}`);
      else if (!lacks(table, waiver.missing)) out.push(`table_waiver_stale:${table}:${waiver.missing}`);
    }
  }
  for (const table of tables) for (const side of ["writer", "reader"] as const) if (lacks(table, side) && !waived.has(`${table}|${side}`)) out.push(`table_no_${side}:${table}`);
  return out;
}

export const tableDigestLines = (register: TableRegister): string[] =>
  register.waivers.flatMap((w) => w.tables.map((table) => `${table}|${w.missing}|${w.owner_wp}|${w.expires}`));
