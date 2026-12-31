import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../src/paths.ts";
import { DEFAULT_EVENT_TYPES } from "../../../../packages/contracts/src/event-types.ts";
import { CI_EVENT_TYPES } from "../../../../packages/contracts/src/learning-events.ts";
import { isCleanupOf, sqlStatements, sqlStrings, withoutComments } from "./sql-reads.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";
import type { RepoView } from "./wiring-graph.ts";

/**
 * WP-CRIT1 AC6: hver deklarert hendelsestype har en produsent og en konsument i KJØRENDE kode, ellers en waiver per side.
 *
 * Deklarert = hendelsestype-registeret (`DEFAULT_EVENT_TYPES`), læringslagets katalog (`CI_EVENT_TYPES`) og `events_out`/`events_in` i programindeksen.
 * PRODUSENT = en nådd fil som bruker `EventWriter` eller `appendEventV2` og nevner typen: en literal, eller en eksportert toppnivå-konstant med typen som verdi som filen IMPORTERER
 *   (et lokalt navn som tilfeldigvis heter det samme beviser ingenting).
 * KONSUMENT = en nådd fil som bruker `consumeEvents` eller leser `FROM events` (store SQL-nøkkelord, hele malen lest som én tekst) og nevner typen på samme måte. En ren opprydding (`DELETE FROM events` uten `RETURNING`) er ikke konsum.
 * GRENSE: navnebasert bevis. At typen faktisk når skriveren/leseren i kjøring bevises ikke her (det gjør flyttestene). En fil som både skriver og leser teller på begge sider.
 */

export type EventSide = "producer" | "consumer";

export interface EventWaiver extends WaiverRow {
  readonly id: string;
  readonly side: EventSide;
  readonly types: readonly string[];
}
export interface EventRegister {
  readonly schema_version: string;
  readonly waivers: readonly EventWaiver[];
}

export interface ComponentEvents {
  readonly events_out?: readonly unknown[];
  readonly events_in?: readonly unknown[];
}

export function componentEvents(root: string = REPO_ROOT): ComponentEvents[] {
  const dir = join(root, "config", "program", "components");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as ComponentEvents);
}

export function declaredEventTypes(components: readonly ComponentEvents[] = componentEvents()): string[] {
  const out = new Set<string>([...DEFAULT_EVENT_TYPES.map((t) => t.type), ...CI_EVENT_TYPES]);
  for (const component of components) {
    for (const event of [...(component.events_out ?? []), ...(component.events_in ?? [])]) {
      const type = typeof event === "string" ? event : (event as { type?: string }).type;
      if (type !== undefined) out.add(type);
    }
  }
  return [...out].sort();
}

interface FileFacts {
  readonly names: ReadonlySet<string>;
  readonly strings: ReadonlySet<string>;
  readonly readsEvents: boolean;
  /** Eksporterte toppnivå-konstanter med strengverdi (`export const X = "..."`), navn -> verdi. */
  readonly constants: ReadonlyMap<string, string>;
}

const facts = new WeakMap<object, FileFacts>();

const literalOf = (expression: ts.Expression | undefined): string | undefined => {
  let inner = expression;
  while (inner !== undefined && (ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner) || ts.isParenthesizedExpression(inner))) inner = inner.expression;
  return inner !== undefined && ts.isStringLiteralLike(inner) ? inner.text : undefined;
};

/** Leser denne SQL-teksten `events` (en ren opprydding, utkommentert SQL og prosa med små bokstaver teller ikke)? */
const consumesEvents = (text: string): boolean =>
  sqlStatements(withoutComments(text)).some((statement) => /\bFROM\s+(?:public\.)?events\b/.test(statement) && !isCleanupOf(statement, "events"));

function fileFacts(view: RepoView, rel: string): FileFacts {
  const info = view.module(rel);
  let found = facts.get(info);
  if (found !== undefined) return found;
  const sf = ts.createSourceFile(rel, view.read(rel), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const strings = new Set<string>();
  const constants = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    // Kun hele tekster: en del av en mal (`Type${x}`) er ikke typen.
    if (ts.isStringLiteralLike(node)) strings.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const readsEvents = sqlStrings(rel, view.read(rel)).some(consumesEvents);
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const value = ts.isIdentifier(declaration.name) ? literalOf(declaration.initializer) : undefined;
      if (value !== undefined && info.exports.has((declaration.name as ts.Identifier).text)) constants.set((declaration.name as ts.Identifier).text, value);
    }
  }
  found = { names, strings, readsEvents, constants };
  facts.set(info, found);
  return found;
}

/** Verdien konstanten `name` har når den importeres fra `rel`: egen eksport, eller gjennom re-eksport og `export *`. */
function constantOf(view: RepoView, rel: string, name: string, seen: Set<string>): string | undefined {
  const key = `${rel}#${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const own = fileFacts(view, rel).constants.get(name);
  if (own !== undefined) return own;
  const info = view.module(rel);
  const through = (spec: string, imported: string): string | undefined => {
    const next = view.resolve(rel, spec);
    return typeof next === "string" ? constantOf(view, next, imported, seen) : undefined;
  };
  const reexport = info.reexports.find((r) => r.exported === name);
  if (reexport !== undefined) return through(reexport.spec, reexport.imported);
  // Filen eksporterer selv navnet: enten videre fra en import (`import { X } from "./a"; export { X };`) eller noe annet enn en tekstkonstant.
  if (info.exports.has(name)) {
    const relayed = info.imports.find((i) => i.names.includes(name));
    return relayed === undefined ? undefined : through(relayed.spec, name);
  }
  for (const spec of info.starExports) {
    const value = through(spec, name);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Konstant-verdiene filen har IMPORTERT (navngitt import, eller `navnerom.KONSTANT`). */
function importedConstants(view: RepoView, rel: string): ReadonlySet<string> {
  const info = view.module(rel);
  const own = fileFacts(view, rel);
  const out = new Set<string>();
  for (const item of info.imports) {
    const target = view.resolve(rel, item.spec);
    if (typeof target !== "string" || item.sideEffect === true) continue;
    for (const name of item.whole ? own.names : item.names) {
      const value = constantOf(view, target, name, new Set());
      if (value !== undefined) out.add(value);
    }
  }
  return out;
}

export interface EventEvidence {
  readonly producers: ReadonlyMap<string, readonly string[]>;
  readonly consumers: ReadonlyMap<string, readonly string[]>;
}

/** Finner produsenter og konsumenter av hver deklarert type i de nådde filene. */
export function eventEvidence(view: RepoView, reached: ReadonlySet<string>, declared: readonly string[]): EventEvidence {
  const producers = new Map<string, string[]>();
  const consumers = new Map<string, string[]>();
  for (const file of view.files.filter((f) => reached.has(f))) {
    const f = fileFacts(view, file);
    const writes = f.names.has("EventWriter") || f.names.has("appendEventV2");
    const reads = f.readsEvents || f.names.has("consumeEvents");
    if (!writes && !reads) continue;
    const imported = importedConstants(view, file);
    for (const type of declared) {
      if (!f.strings.has(type) && !imported.has(type)) continue;
      if (writes) producers.set(type, [...(producers.get(type) ?? []), file]);
      if (reads) consumers.set(type, [...(consumers.get(type) ?? []), file]);
    }
  }
  return { producers, consumers };
}

export interface EventInput {
  readonly view: RepoView;
  readonly reached: ReadonlySet<string>;
  readonly declared: readonly string[];
  readonly register: EventRegister;
  readonly rules: WaiverRules;
}

export function eventViolations(input: EventInput): string[] {
  const out: string[] = [];
  const { register, declared, rules } = input;
  if (register.schema_version !== "1.0.0") out.push(`schema_version:${register.schema_version}`);
  const evidence = eventEvidence(input.view, input.reached, declared);
  const waived = new Set<string>();
  const ids = new Set<string>();
  for (const waiver of register.waivers) {
    if (ids.has(waiver.id)) out.push(`waiver_duplicate_id:${waiver.id}`);
    ids.add(waiver.id);
    out.push(...waiverRowViolations(waiver.id, waiver, rules));
    if (waiver.side !== "producer" && waiver.side !== "consumer") out.push(`waiver_bad_side:${waiver.id}`);
    if (!Array.isArray(waiver.types) || waiver.types.length === 0) {
      out.push(`waiver_empty:${waiver.id}`);
      continue;
    }
    for (const type of waiver.types) {
      const key = `${type}|${waiver.side}`;
      if (waived.has(key)) out.push(`waiver_duplicate_event:${type}:${waiver.side}`);
      waived.add(key);
      if (!declared.includes(type)) out.push(`waiver_unknown_event:${waiver.id}:${type}`);
      else if ((waiver.side === "producer" ? evidence.producers : evidence.consumers).has(type)) out.push(`event_waiver_stale:${type}:${waiver.side}`);
    }
  }
  for (const type of declared) {
    if (!evidence.producers.has(type) && !waived.has(`${type}|producer`)) out.push(`event_no_producer:${type}`);
    if (!evidence.consumers.has(type) && !waived.has(`${type}|consumer`)) out.push(`event_no_consumer:${type}`);
  }
  return out;
}

export const eventDigestLines = (register: EventRegister): string[] =>
  register.waivers.flatMap((w) => w.types.map((type) => `${type}|${w.side}|${w.owner_wp}|${w.expires}`));
