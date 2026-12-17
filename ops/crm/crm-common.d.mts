// Typer for ops/crm/crm-common.mjs (WP-JX4a). Verktøyet er ren node; filen finnes for lesbarhet og typekontroll, ikke for kjøretidsimport.
export declare const SCHEMA_VERSION: "1.0.0";
export declare const INVENTORY_TOOL: "jarvis-crm-inventory";
export declare const INVENTORY_FILE: "inventory.json";

export declare const CATEGORIES: readonly ["source", "migration", "api_definition", "ui", "test", "config", "doc", "licence", "build_output", "dependency_cache", "binary", "data_dump", "secret_candidate", "unknown"];
export declare const PRUNE_KINDS: readonly ["dependency_cache", "build_output", "vcs_metadata"];
export declare const CONTENT_CLASSES: readonly ["text", "binary_allowed", "binary_unknown", "binary_mismatch", "binary_disguised", "unread"];
export declare const FILE_FLAGS: readonly ["sha256_withheld", "oversize_not_read", "total_cap_not_read", "read_error", "invalid_utf8", "utf16_text", "name_invalid_utf8", "name_escaped", "name_redacted", "empty"];
export declare const TRUNCATION_REASONS: readonly ["file_count_cap", "depth_cap", "file_size_cap", "total_bytes_cap", "findings_cap", "candidates_cap"];
export declare const SYMLINK_CLASSES: readonly ["inside_root", "outside_root", "unresolved"];
export declare const SPECIAL_KINDS: readonly ["fifo", "socket", "block_device", "char_device", "unknown"];
export declare const UNREADABLE_KINDS: readonly ["file", "directory"];
export declare const LICENCE_STATUSES: readonly ["declared_known", "declared_unknown", "file_only", "missing"];
export declare const LANGUAGES: readonly ["javascript", "typescript", "python", "ruby", "php", "java", "kotlin", "go", "rust", "csharp", "swift", "c_cpp", "shell", "sql"];
export declare const FRAMEWORKS: readonly ["express", "fastify", "koa", "nestjs", "nextjs", "nuxt", "react", "vue", "angular", "svelte", "prisma", "typeorm", "sequelize", "knex", "mongoose", "graphql", "django", "flask", "fastapi", "sqlalchemy", "rails", "sinatra", "laravel", "symfony", "spring_boot", "dotnet_aspnet"];
export declare const NOT_ANALYSED: readonly ["git_history", "binary_contents", "archives_not_opened", "runtime_behaviour", "semantic_meaning", "external_services", "database_contents", "symlink_targets_not_followed", "pruned_directories_not_entered"];
export declare const GATE_FAIL_CODES: readonly ["secret_finding", "build_output", "dependency_cache", "unknown_binary", "symlink_out_of_root", "unreadable_file", "inventory_truncated", "empty_inventory", "inventory_invalid", "intended_path_unmatched"];
export declare const GATE_WARN_CODES: readonly ["unknown_licence", "vcs_history_unscanned", "copyleft_declared", "data_dump_present"];
export declare const DECISIONS: readonly ["reuse", "extract", "rewrite", "reject", "undecided"];
export declare const REASON_CODES: readonly ["domain_logic_reusable", "data_model_reusable", "api_contract_reusable", "duplicates_jarvis_component", "ui_only", "licence_unclear", "security_concern", "unmaintained", "framework_mismatch", "out_of_scope", "needs_owner_input"];
export declare const RISKS: readonly ["low", "medium", "high"];

export type Category = (typeof CATEGORIES)[number];
export type PruneKind = (typeof PRUNE_KINDS)[number];
export type ContentClass = (typeof CONTENT_CLASSES)[number];
export type FileFlag = (typeof FILE_FLAGS)[number];
export type TruncationReason = (typeof TRUNCATION_REASONS)[number];
export type SymlinkClass = (typeof SYMLINK_CLASSES)[number];
export type SpecialKind = (typeof SPECIAL_KINDS)[number];
export type UnreadableKind = (typeof UNREADABLE_KINDS)[number];
export type LicenceStatus = (typeof LICENCE_STATUSES)[number];
export type Language = (typeof LANGUAGES)[number];
export type Framework = (typeof FRAMEWORKS)[number];
export type NotAnalysed = (typeof NOT_ANALYSED)[number];
export type GateFailCode = (typeof GATE_FAIL_CODES)[number];
export type GateWarnCode = (typeof GATE_WARN_CODES)[number];
export type Decision = (typeof DECISIONS)[number];
export type ReasonCode = (typeof REASON_CODES)[number];
export type Risk = (typeof RISKS)[number];

/** Den delte hemmelighetsskanneren (modules/core/src/services/secret-scan.ts), sett fra verktøyene. */
export interface Scanner {
  scanForSecrets(text: string): { text: string; findings: readonly { kind: string; count: number }[] };
  scanSecretSpans(text: string): readonly { start: number; end: number; kind: string; order: number }[];
}
export interface Io {
  out(text: string): unknown;
  err(text: string): unknown;
}
export interface Limits {
  maxDepth: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxCandidates: number;
  maxFindings: number;
}
export declare const DEFAULT_LIMITS: Readonly<Limits>;
export declare const HARD_LIMITS: Readonly<Limits>;

export declare class ToolError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode?: number);
}
export declare function errCode(e: unknown): string;

export declare function escapeName(text: string): string;
export declare function escapeBytes(buf: Uint8Array): string;
export declare function decodeName(buf: Uint8Array): { text: string; valid: boolean };
export declare function isInsideOrEqual(child: string, parent: string): boolean;
export declare function isSafeDisplayPath(p: unknown): p is string;
export declare const isSafeModuleId: (id: unknown) => id is string;
export declare function isSafeText(s: unknown, max?: number): s is string;

export declare const sha256Hex: (data: string | Uint8Array) => string;
export declare function canonicalJson(value: unknown): string;

export declare function loadSharedScanner(specifier?: string): Promise<Scanner | null>;
export declare function requireScanner(scanner: unknown): Scanner;
export declare function secretKinds(scanner: Scanner, text: string): string[];
export declare function makeSafeText(scanner: Scanner, maxLen?: number): (value: unknown) => string;
export declare function assertNoSecrets(scanner: Scanner, text: string, what: string): void;

export declare const REPO_ROOT: string;
export declare function repoRootsOf(repoRoot?: string): string[];
export declare function planSource(sourceArg: unknown, repoRoot?: string): string;
export declare function planOutput(outArg: unknown, ctx?: { sourceReal?: string; sourceId?: string; repoRoot?: string }): string;
export declare function replanOutput(outArg: unknown, ctx: { sourceReal?: string; sourceId?: string; repoRoot?: string } | undefined, planned: string): void;
export declare function ensureOutputDir(dir: string): void;
export declare function writeNewFile(dir: string, name: string, text: string): void;

export declare function parseFlags(argv: readonly string[], spec: { values: Record<string, "once" | "many">; bools: readonly string[] }): Map<string, string | string[] | true>;
export declare function parseLimit(name: string, text: unknown, hard: number): number;
export declare function findDuplicateKey(text: unknown): number | null;
export declare function readJsonFile(path: string, maxBytes: number, what: string): unknown;
export declare function isEntrypoint(metaUrl: string): boolean;
export declare const defaultIo: () => Io;
