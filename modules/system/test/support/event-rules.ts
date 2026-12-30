import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../src/paths.ts";
import { DEFAULT_EVENT_TYPES } from "../../../../packages/contracts/src/event-types.ts";
import { CI_EVENT_TYPES } from "../../../../packages/contracts/src/learning-events.ts";
import { waiverRowViolations, type WaiverRow, type WaiverRules } from "./waivers.ts";
import type { RepoView } from "./wiring-graph.ts";

/**
 * WP-CRIT1 AC6: hver deklarert hendelsestype har en produsent og en konsument i KJØRENDE kode, ellers en waiver per side.
 *
 * Deklarert = hendelsestype-registeret (`DEFAULT_EVENT_TYPES`), læringslagets katalog (`CI_EVENT_TYPES`) og `events_out`/`events_in` i programindeksen.
 * PRODUSENT = en nådd fil som bruker `EventWriter` eller `appendEventV2` og nevner typen (literal, eller en eksportert strengkonstant med typen som verdi).
 * KONSUMENT = en nådd fil som bruker `consumeEvents` eller leser `FROM events` og nevner typen.
 * GRENSE: navnebasert bevis. At typen faktisk når skriveren/leseren i kjøring bevises ikke her (det gjør flyttestene).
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
  readonly constants: ReadonlyMap<string, string>;
}

const facts = new WeakMap<object, FileFacts>();

function fileFacts(view: RepoView, rel: string): FileFacts {
  const info = view.module(rel);
  let found = facts.get(info);
  if (found !== undefined) return found;
  const sf = ts.createSourceFile(rel, view.read(rel), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const strings = new Set<string>();
  const constants = new Map<string, string>();
  let readsEvents = false;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      strings.add(node.text);
      if (/\bFROM\s+events\b/i.test(node.text)) readsEvents = true;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && ts.isStringLiteralLike(node.initializer)) constants.set(node.name.text, node.initializer.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  found = { names, strings, readsEvents, constants };
  facts.set(info, found);
  return found;
}

export interface EventEvidence {
  readonly producers: ReadonlyMap<string, readonly string[]>;
  readonly consumers: ReadonlyMap<string, readonly string[]>;
}

/** Finner produsenter og konsumenter av hver deklarert type i de nådde filene. */
export function eventEvidence(view: RepoView, reached: ReadonlySet<string>, declared: readonly string[]): EventEvidence {
  const files = view.files.filter((f) => reached.has(f)).map((file) => ({ file, facts: fileFacts(view, file) }));
  const constants = new Map<string, string>();
  for (const { facts: f } of files) for (const [name, value] of f.constants) if (declared.includes(value)) constants.set(name, value);
  const producers = new Map<string, string[]>();
  const consumers = new Map<string, string[]>();
  for (const { file, facts: f } of files) {
    const writes = f.names.has("EventWriter") || f.names.has("appendEventV2");
    const reads = f.readsEvents || f.names.has("consumeEvents");
    if (!writes && !reads) continue;
    for (const type of declared) {
      const mentions = f.strings.has(type) || [...constants].some(([name, value]) => value === type && f.names.has(name));
      if (!mentions) continue;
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
