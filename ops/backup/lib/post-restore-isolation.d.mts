import type { PgRunner } from "./runner.mjs";

export declare class IsolationConfigError extends Error {}
export declare const SCHEMA_MANIFEST_PATH: string;
export declare const MIGRATIONS_DIR: string;
export declare const ISOLATION_SQL_PATH: string;
export declare const REPORT_MARKER: string;
export declare const JARVIS_MARKER_TABLES: string[];
export declare const MAX_REPORTED_VIOLATIONS: number;

export interface IsolationClasses {
  classes: Record<"ORG_OWNED" | "USER_OWNED" | "PLATFORM" | "GLOBAL", string[]>;
  /** Baseline-unntak fra MC8a-manifestet som `regel|tabell|detalj`. */
  exceptions: Set<string>;
  parentAllowlist: string[];
  /** SECURITY DEFINER-signaturer (`navn(type,type)`) fra MC8a `definer_allowlist` (SAMME liste som MC8a-reglene bruker). */
  definerAllowlist?: string[];
  tables: number;
}
export interface IsolationViolation {
  rule: string;
  table: string | null;
  detail: string;
}
export interface IsolationResult {
  ok: boolean;
  /** Kun når beviset ikke kunne settes opp, kjøres eller leses. */
  error?: string;
  /** Satt når skriptet avbrøt FØR noe ble lest (egen rød stage), f.eks. `event_trigger`. */
  stage?: string;
  runtime_role?: string;
  roles_checked?: string[];
  tables_present?: number;
  /** Et UTVALG (maks 5 per regel, maks `MAX_REPORTED_VIOLATIONS`) av funnene utenfor baseline-unntakene. */
  violations?: IsolationViolation[];
  /** Antall funn utenfor baseline-unntakene (alle, ikke bare utvalget), totalt og per regel. */
  violations_total?: number;
  by_rule?: Record<string, number>;
  known_exceptions?: number;
  counts?: Record<string, number>;
}

export declare function isJarvisDatabase(entry: { tables?: Array<{ table: string }> } | undefined): boolean;
export declare function loadIsolationClasses(opts?: { manifestPath?: string; migrationsDir?: string }): IsolationClasses;
export declare const EVENT_TRIGGER_BASELINE: readonly string[];
export declare const PRIVILEGED_LOGIN_BASELINE: readonly string[];
/** Rollene beviset stoler på (samme som MC8a `trustedPolicyRoles`). */
export declare const TRUSTED_ROLES: readonly string[];
/** Append-only bevistabeller unntatt `tenant_fk_missing` så lenge runtime-rollen ikke kan endre/slette/tømme dem (samme som MC8a `appendOnlyEvidenceTables`). */
export declare const APPEND_ONLY_EVIDENCE_TABLES: readonly string[];
export declare function buildIsolationPreamble(opts: {
  classes: IsolationClasses["classes"];
  runtimeRole?: string;
  parentAllowlist?: string[];
  definerAllowlist?: string[];
  eventTriggerBaseline?: readonly string[];
  privilegedLoginBaseline?: readonly string[];
  /** Minst én rolle; standard `TRUSTED_ROLES`. */
  trustedRoles?: readonly string[];
  /** Standard `APPEND_ONLY_EVIDENCE_TABLES`. */
  appendOnlyEvidence?: readonly string[];
}): string;
export declare function parseIsolationReport(stdout: string): Record<string, unknown> | null;
export declare function runPostRestoreIsolation(
  scratchRunner: PgRunner,
  database: string,
  opts?: { runtimeRole?: string; config?: IsolationClasses; sqlPath?: string; load?: { manifestPath?: string; migrationsDir?: string } }
): Promise<IsolationResult>;
