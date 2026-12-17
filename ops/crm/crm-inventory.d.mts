// Typer for ops/crm/crm-inventory.mjs (WP-JX4a). Verktøyet er ren node; filen finnes for lesbarhet og typekontroll, ikke for kjøretidsimport.
import type { Category, ContentClass, FileFlag, Framework, Io, Language, LicenceStatus, Limits, NotAnalysed, PruneKind, Scanner, SpecialKind, SymlinkClass, ToolError, TruncationReason, UnreadableKind } from "./crm-common.mjs";

export interface InventoryFile {
  path: string;
  size: number;
  sha256: string | null;
  category: Category;
  content: ContentClass;
  module: string;
  flags: FileFlag[];
}
export interface InventoryModule {
  id: string;
  files: number;
  bytes: number;
  languages: Partial<Record<Language, number>>;
  frameworks: Framework[];
  manifests: { name: string; count: number }[];
  lockfiles: { name: string; count: number }[];
  licence_files: string[];
  licence_fields: { manifest: string; value: string }[];
  licence_status: LicenceStatus;
  table_candidates: { name: string; path: string; line: number }[];
  api_definition_files: string[];
  route_pattern_count: number;
  possibly_retired: string[];
}
export interface Inventory {
  schema_version: "1.0.0";
  tool: "jarvis-crm-inventory";
  source_id: string;
  limits: { max_depth: number; max_files: number; max_file_bytes: number; max_total_bytes: number; max_candidates: number; max_findings: number };
  truncated: boolean;
  truncation: { reason: TruncationReason; count: number }[];
  totals: { files: number; bytes: number; bytes_read: number; symlinks: number; pruned_dirs: number; special_files: number; unreadable: number; unscanned: number; findings: number };
  categories: Record<Category, number>;
  files: InventoryFile[];
  symlinks: { path: string; class: SymlinkClass; module: string }[];
  pruned_dirs: { path: string; kind: PruneKind; module: string }[];
  special_files: { path: string; kind: SpecialKind }[];
  unreadable: { path: string; kind: UnreadableKind; error: string }[];
  secret_findings: { path: string; line: number; kind: string }[];
  modules: InventoryModule[];
  not_analysed: NotAnalysed[];
  content_hash: string;
}
export interface ContentResult {
  content: ContentClass;
  text: string | null;
  utf16: boolean;
  invalidUtf8: boolean;
  empty: boolean;
}
export interface StatLike {
  size: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
  isBlockDevice(): boolean;
  isCharacterDevice(): boolean;
}
export interface FsDeps {
  lstatSync: (path: Uint8Array) => StatLike;
  readdirSync: (path: Uint8Array, options: { encoding: "buffer" }) => Uint8Array[];
  openSync: (path: Uint8Array, flags: number) => number;
  fstatSync: (fd: number) => StatLike;
  readSync: (fd: number, buffer: Uint8Array, offset: number, length: number, position: null) => number;
  closeSync: (fd: number) => void;
  realpathSync: (path: Uint8Array, options: { encoding: "buffer" }) => Uint8Array;
}

export declare const COPYLEFT_LICENCE_IDS: readonly string[];
export declare function linesAt(text: string, offsets: readonly number[]): number[];
export declare function extOf(baseLower: string): string;
export declare function classifyEntry(input: { segs: readonly string[]; size?: number; content?: ContentClass }): Category;
export declare function pruneKindOf(nameLower: string): PruneKind | null;
export declare function classifyContent(buf: Uint8Array, ext: string): ContentResult;
export declare function resolveLimits(partial?: Partial<Limits>): Limits;
export declare function buildInventory(opts: { sourceReal: string; limits?: Partial<Limits> }, deps?: { scanner?: Scanner | null; fs?: Partial<FsDeps> }): Inventory;
export declare class InventoryError extends ToolError {
  constructor(message: string);
}
export declare function validateInventory(inv: unknown): Inventory;

export declare const USAGE: string;
export declare function main(argv: readonly string[], io?: Io, deps?: { scanner?: Scanner | null; repoRoot?: string; fs?: Partial<FsDeps> }): Promise<number>;
