// Typer for ops/crm/crm-report.mjs (WP-JX4a). Verktøyet er ren node; filen finnes for lesbarhet og typekontroll, ikke for kjøretidsimport.
import type { Decision, Io, ReasonCode, Risk, Scanner, ToolError } from "./crm-common.mjs";
import type { GateVerdict } from "./crm-import-gate.mjs";
import type { Inventory } from "./crm-inventory.mjs";

export declare const MAPPING_FILE: "mapping.json";
export declare const REPORT_FILE: "report.md";
export declare const MAPPING_SCHEMA_VERSION: "1.0.0";

export interface MappingEntry {
  decision: Decision;
  target_component: string | null;
  reason_code: ReasonCode | null;
  risk: Risk | null;
  note: string;
  owner_approval: string;
}
export interface Mapping {
  schema_version: "1.0.0";
  inventory_content_hash: string;
  modules: Record<string, MappingEntry>;
}
export interface MappingRow extends MappingEntry {
  id: string;
  prefilled: boolean;
}

export declare class MappingError extends ToolError {
  constructor(message: string);
}
export declare function escapeMd(text: unknown): string;
export declare function unescapeMd(text: unknown): string;
export declare function loadComponentIds(repoRoot?: string): Set<string>;
export declare function emptyEntry(): MappingEntry;
export declare function initialMapping(inventory: unknown): Mapping;
export declare function assertMappingFreeOfSecrets(scanner: Scanner, raw: unknown): void;
export declare function applyMapping(inventory: unknown, raw: unknown, componentIds: ReadonlySet<string>): MappingRow[];
export declare function renderReport(input: { inventory: Inventory; rows: readonly MappingRow[]; verdict: GateVerdict; scanner: Scanner; mappingGiven: boolean }): string;

export declare const USAGE: string;
export declare function main(argv: readonly string[], io?: Io, deps?: { scanner?: Scanner | null; repoRoot?: string; componentIds?: ReadonlySet<string> }): Promise<number>;
