// WP-EV7: avhengighetsgrafen i pnpm-lockfilen (importører → snapshots), brukt av SBOM-en (hva shipper) og av installasjonsskript-porten (hva installeres på denne plattformen).
// Rene funksjoner; `parseLockfile` (ops/evolution/lockfile.ts) har allerede validert formen før disse brukes.
import { posix } from "node:path";
import { removeDepSuffix } from "../evolution/lockfile.ts";
import type { LockNode } from "../evolution/lockfile-yaml.ts";

export interface Edge {
  name: string;
  value: string;
  optional: boolean;
}

const SEMVER_CORE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const entries = (node: LockNode | undefined): [string, LockNode][] => (node instanceof Map ? [...node] : []);
const text = (node: LockNode | undefined): string => (typeof node === "string" ? node : "");

/** Importørsti → produksjonskanter (`dependencies`/`optionalDependencies`) og utviklingskanter. */
export function importerEdges(doc: Map<string, LockNode>): Map<string, { prod: Edge[]; dev: Edge[] }> {
  return new Map(entries(doc.get("importers")).map(([dir, node]) => {
    const section = (name: string, optional: boolean): Edge[] => entries(node instanceof Map ? node.get(name) : undefined).map(([dep, value]) => ({ name: dep, value: text(value instanceof Map ? value.get("version") : undefined), optional }));
    return [dir, { prod: [...section("dependencies", false), ...section("optionalDependencies", true)], dev: section("devDependencies", false) }];
  }));
}

export function snapshotEdges(doc: Map<string, LockNode>): Map<string, Edge[]> {
  return new Map(entries(doc.get("snapshots")).map(([key, node]) => {
    const section = (name: string, optional: boolean): Edge[] => entries(node instanceof Map ? node.get(name) : undefined).map(([dep, value]) => ({ name: dep, value: text(value), optional }));
    return [key, [...section("dependencies", false), ...section("optionalDependencies", true)]];
  }));
}

/** Hvor en kant peker: en snapshot-nøkkel (registerpakke/alias) eller en arbeidsområdemappe (`link:`/`file:`), ellers null. `base` = mappen en importørs lenke regnes fra. */
export function target(edge: Edge, base: string): { snapshot: string } | { workspace: string } | null {
  const protocol = /^(?:link|file):(.*)$/.exec(edge.value);
  if (protocol !== null) return { workspace: posix.normalize(posix.join(base, protocol[1] as string)).replace(/\/+$/, "") || "." };
  const core = removeDepSuffix(edge.value);
  if (SEMVER_CORE.test(core)) return { snapshot: `${edge.name}@${edge.value}` };
  return core.indexOf("@", 1) > 0 ? { snapshot: edge.value } : null;
}

/** Snapshot-nøklene som nås fra `roots` (kun kanter som oppfyller `follow`). */
export function reach(roots: readonly Edge[], snapshots: ReadonlyMap<string, readonly Edge[]>, follow: (edge: Edge) => boolean): Set<string> {
  const seen = new Set<string>();
  const queue: string[] = [];
  const push = (edge: Edge): void => {
    const t = follow(edge) ? target(edge, ".") : null;
    if (t !== null && "snapshot" in t && !seen.has(t.snapshot)) {
      seen.add(t.snapshot);
      queue.push(t.snapshot);
    }
  };
  roots.forEach(push);
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) for (const edge of snapshots.get(key) ?? []) push(edge);
  return seen;
}
