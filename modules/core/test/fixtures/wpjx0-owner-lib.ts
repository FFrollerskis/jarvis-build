import { readdirSync } from "node:fs";
import { join } from "node:path";
import { GATE_RE, ROOT, readJsonFile } from "./wpjx0-matrix-lib.ts";

/**
 * WP-JX0 (K4): TESTBIBLIOTEK for single-owner-porten. Rene funksjoner over programindeksens skjerver (lest som JSON, ikke via `src/program`) og `config/continuity/single-owner.json`.
 * JX UTVIDER: en `jx.*`-skjerv eier aldri samme tabell, tjeneste, kodesti, kontraktfil eller hendelse som en eierkomponent, og navngir ingen parallell kjerne (NTB-01..05).
 */
export interface Shard {
  component_id: string;
  kind: string;
  runtime_state: string;
  canonical_owner: { subsystem: string };
  contract: { files: string[] };
  code_paths: string[];
  state_store: { tables: string[]; planned_tables: string[]; runtime_tables: string[]; services: string[]; files: string[] };
  events_out: Array<{ type: string }>;
  dependencies: Array<{ component_id: string }>;
  risk: { max_action_class: string };
}

export interface FunctionEntry {
  id: string;
  label_no: string;
  plan_ref: string;
  owner_component: string | null;
  owner_gap: string | null;
  proposed_owner: string | null;
}
export interface Prohibition {
  id: string;
  label_no: string;
  plan_ref: string;
  table_regex: string;
  blocked_example: string;
  allowed_example: string;
}
export interface SingleOwner {
  schema_version: string;
  note_no: string;
  functions: FunctionEntry[];
  jx_bases: Record<string, string[]>;
  global_table_regex: string;
  jx_shape: { forbidden_kinds: string[]; forbid_compose_services: boolean; action_class_needs_activation_gates: string[] };
  prohibitions: Prohibition[];
}
export interface ActivationLike {
  phases: Record<string, { activation_requires: string[] }>;
}

export function loadShards(root: string = ROOT): Shard[] {
  const dir = join(root, "config/program/components");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJsonFile(join(dir, f)) as Shard);
}
export const loadSingleOwner = (root: string = ROOT): SingleOwner => readJsonFile(join(root, "config/continuity/single-owner.json")) as SingleOwner;

const SO_KEYS = ["schema_version", "note_no", "functions", "jx_bases", "global_table_regex", "jx_shape", "prohibitions"];
const FN_KEYS = ["id", "label_no", "plan_ref", "owner_component", "owner_gap", "proposed_owner"];
const PROHIBITION_KEYS = ["id", "label_no", "plan_ref", "table_regex", "blocked_example", "allowed_example"];
const SHAPE_KEYS = ["forbidden_kinds", "forbid_compose_services", "action_class_needs_activation_gates"];
/** Pinnet: de fjorten «ett av hvert»-funksjonene (planens åtte i G-02 pluss EV-1, EV-15, EX/EV, hendelsestransport og utfallslageret EV-11, PCF-2-04; minne og kunnskap er to eiere i repoet). */
export const PINNED_FUNCTIONS = [
  "policy_authority", "connections", "tenant_model", "memory", "knowledge", "situation_engine", "voice_gateway", "comms_hub", "admin_control_center", "self_model", "goal_hierarchy", "expert_regime", "event_transport", "outcome_evidence"
] as const;
export const PINNED_PROHIBITIONS = ["NTB-01", "NTB-02", "NTB-03", "NTB-04", "NTB-05"] as const;

const keysProblem = (obj: unknown, keys: readonly string[], where: string): string[] => {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return [`${where}: ikke et objekt`];
  const have = Object.keys(obj);
  return [...have.filter((k) => !keys.includes(k)).map((k) => `${where}: ukjent felt «${k}»`), ...keys.filter((k) => !have.includes(k)).map((k) => `${where}: mangler felt «${k}»`)];
};

/** Strengt skjema + «nøyaktig én eier per funksjon» + pinnet funksjonssett. */
export function singleOwnerProblems(so: SingleOwner, components: ReadonlySet<string>): string[] {
  const out: string[] = [...keysProblem(so, SO_KEYS, "single-owner.json")];
  if (out.length > 0) return out;
  if (so.schema_version !== "1.0.0") out.push("schema_version må være 1.0.0");
  const ids = so.functions.map((f) => f.id);
  if (JSON.stringify(ids) !== JSON.stringify([...PINNED_FUNCTIONS])) out.push(`funksjonene er pinnet til ${PINNED_FUNCTIONS.join(", ")}; fant ${ids.join(", ")}`);
  const owners: string[] = [];
  for (const f of so.functions) {
    out.push(...keysProblem(f, FN_KEYS, `funksjon ${f.id}`));
    const hasOwner = f.owner_component !== null;
    const hasGap = f.owner_gap !== null;
    if (hasOwner === hasGap) out.push(`${f.id}: nøyaktig én av owner_component og owner_gap er satt`);
    if (hasOwner) {
      if (!components.has(f.owner_component as string)) out.push(`${f.id}: eieren ${f.owner_component} finnes ikke i programindeksen`);
      if (f.proposed_owner !== null) out.push(`${f.id}: proposed_owner hører bare til funksjoner med owner_gap`);
      owners.push(f.owner_component as string);
    } else if (hasGap) {
      if (f.proposed_owner === null) out.push(`${f.id}: owner_gap krever proposed_owner (forslag til komponent-id)`);
      else if (components.has(f.proposed_owner)) out.push(`${f.id}: ${f.proposed_owner} finnes nå i indeksen: sett den som owner_component (hullet er foreldet)`);
    }
  }
  for (const o of new Set(owners)) if (owners.filter((x) => x === o).length > 1) out.push(`${o} er eier av flere funksjoner: hver funksjon har sin egen eier`);
  out.push(...keysProblem(so.jx_shape, SHAPE_KEYS, "jx_shape"));
  const pids = so.prohibitions.map((p) => p.id);
  if (JSON.stringify(pids) !== JSON.stringify([...PINNED_PROHIBITIONS])) out.push(`forbudene er pinnet til NTB-01..NTB-05; fant ${pids.join(", ")}`);
  for (const p of so.prohibitions) {
    out.push(...keysProblem(p, PROHIBITION_KEYS, `forbud ${p.id}`));
    let re: RegExp | null = null;
    try {
      re = new RegExp(p.table_regex);
    } catch {
      out.push(`${p.id}: table_regex er ikke et gyldig regulært uttrykk`);
    }
    if (re !== null) {
      if (!re.test(p.blocked_example)) out.push(`${p.id}: eksemplet ${p.blocked_example} skal felles av table_regex`);
      if (re.test(p.allowed_example)) out.push(`${p.id}: eksemplet ${p.allowed_example} skal IKKE felles av table_regex`);
    }
  }
  try {
    const g = new RegExp(so.global_table_regex);
    if (!g.test("dashboard_registry") || g.test("commitments_main")) out.push("global_table_regex skal felle dashboard_registry og slippe commitments_main");
  } catch {
    out.push("global_table_regex er ikke et gyldig regulært uttrykk");
  }
  return out;
}

const tablesOf = (s: Shard): string[] => [...s.state_store.tables, ...s.state_store.planned_tables, ...s.state_store.runtime_tables];
const nested = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** En jx.*-skjerv overlapper en eier på tabell, tjeneste, kodesti (lik eller nøstet), kontraktfil, autoritativ fil eller utgående hendelse. */
export function overlapViolations(shards: readonly Shard[], ownerIds: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const owners = shards.filter((s) => ownerIds.has(s.component_id));
  for (const jx of shards.filter((s) => s.component_id.startsWith("jx."))) {
    for (const o of owners) {
      if (o.component_id === jx.component_id) continue;
      const label = (what: string, v: string): string => `${jx.component_id} overlapper eieren ${o.component_id} på ${what} ${v}`;
      for (const t of tablesOf(jx)) if (tablesOf(o).includes(t)) out.push(label("tabellen", t));
      for (const s of jx.state_store.services) if (o.state_store.services.includes(s)) out.push(label("tjenesten", s));
      for (const p of jx.code_paths) for (const q of o.code_paths) if (nested(p, q)) out.push(label("kodestien", `${p} (eierens ${q})`));
      for (const f of jx.contract.files) if (o.contract.files.includes(f)) out.push(label("kontraktfilen", f));
      for (const f of jx.state_store.files) if (o.state_store.files.includes(f)) out.push(label("den autoritative filen", f));
      for (const e of jx.events_out) if (o.events_out.some((x) => x.type === e.type)) out.push(label("hendelsen", e.type));
    }
  }
  return out;
}

/** Navn (global regel + NTB-reglene), form (ingen app/service, ingen compose-tjeneste) og handlingsklasse (≥ B krever aktiveringsporter). */
export function jxRuleViolations(shards: readonly Shard[], so: SingleOwner, activation: ActivationLike): string[] {
  const out: string[] = [];
  const global = new RegExp(so.global_table_regex);
  for (const jx of shards.filter((s) => s.component_id.startsWith("jx."))) {
    for (const t of tablesOf(jx)) {
      if (global.test(t)) out.push(`${jx.component_id}: tabellen ${t} navngir en parallell kjerne (globalt forbudt mønster; JX utvider eksisterende komponenter)`);
      for (const p of so.prohibitions) if (new RegExp(p.table_regex).test(t)) out.push(`${jx.component_id}: tabellen ${t} bryter ${p.id} (${p.label_no})`);
    }
    if (so.jx_shape.forbidden_kinds.includes(jx.kind)) out.push(`${jx.component_id}: kind «${jx.kind}» er forbudt for en jx.*-skjerv (NTB-02: ingen nytt dashboard-system)`);
    if (so.jx_shape.forbid_compose_services && jx.state_store.services.length > 0) out.push(`${jx.component_id}: eier compose-tjenester (${jx.state_store.services.join(", ")}) (NTB-02)`);
    if (so.jx_shape.action_class_needs_activation_gates.includes(jx.risk.max_action_class)) {
      const phases = [...jx.canonical_owner.subsystem.matchAll(/JX-(\d)/g)].map((m) => `JX${m[1]}`);
      if (phases.length === 0) out.push(`${jx.component_id}: handlingsklasse ${jx.risk.max_action_class} uten kjent JX-fase i canonical_owner.subsystem`);
      for (const ph of phases) {
        const req = activation.phases[ph]?.activation_requires ?? [];
        if (req.length === 0) out.push(`${jx.component_id}: handlingsklasse ${jx.risk.max_action_class} krever aktiveringsporter (gates) for ${ph} i activation.json`);
        for (const g of req) if (!GATE_RE.test(g)) out.push(`${jx.component_id}: ugyldig port ${g} for ${ph}`);
      }
    }
  }
  return out;
}

/** Skannerens `*_multi_owner`-funn som nevner en av komponentene (eierne og jx.*). Meldingene lister eierne som «(a, b)»; vi splitter på tegnsetting. */
export function multiOwnerFindings(findings: ReadonlyArray<{ rule: string; message: string }>, involved: ReadonlySet<string>): string[] {
  return findings
    .filter((f) => /_multi_owner$/.test(f.rule) || f.rule === "runtime_table_conflict")
    .filter((f) => f.message.split(/[\s(),:]+/).some((tok) => involved.has(tok)))
    .map((f) => `${f.rule}: ${f.message}`);
}
