export interface BackupStatusFile {
  schema: number;
  created_at: string | null;
  updated_at: string | null;
  last_tick_at: string | null;
  backup: { last_attempt_at: string | null; last_success_at: string | null; last_set: string | null; duration_s: number | null; size_bytes: number | null; consecutive_failures: number; retry_after: string | null; last_error_code: string | null; last_error: string | null };
  retention: { last_pruned_at: string | null; last_pruned_count: number; last_skipped_reason: string | null; hold_until: string | null; /** Når statusfilen var borte/ubrukelig (retensjonen pauses til et bevis er registrert på nytt). */ status_reset_at: string | null };
  offsite: { state: string; adapter: string | null; last_attempt_at: string | null; last_success_at: string | null; last_verified_at: string | null; last_set: string | null; verification: string | null; consecutive_failures: number; retry_after: string | null; last_error_code: string | null; last_error: string | null };
  restore_verify: { state: string; last_attempt_at: string | null; last_success_at: string | null; last_set: string | null; last_success_set: string | null; duration_s: number | null; fetch_duration_s: number | null; tables: number | null; rows: number | null; source: string | null; reported_by: string | null; consecutive_failures: number; retry_after: string | null; last_error_code: string | null; last_error: string | null };
  heartbeat: { configured: boolean; last_ping_at: string | null; last_ping_kind: string | null; last_ping_ok: boolean | null; last_error_code: string | null };
  /** OPS2b A1: hodet i backup-katalogen (kun med katalogen i bruk). */
  catalog_head?: { seq: number; hash: string };
  /** OPS2b A2: off-site-oppbevaring (kun når den er konfigurert og har kjørt). */
  offsite_retention?: { state: string; code: string | null; mode: string | null; last_run_at: string | null; candidates: number; removed: number; last_pruned_at: string | null };
}
export declare const STATUS_SCHEMA: number;
export declare const STATUS_FILE: string;
export declare const EXPORT_FILE: string;
export declare const VERIFY_REPORT_FILE: string;
export declare const ERROR_CODES: readonly string[];
export declare function emptyStatus(): BackupStatusFile;
export declare function readStatusFile(file: string): { status: BackupStatusFile; problem: string | null; existed: boolean };
export declare function writeJsonAtomic(file: string, data: unknown, options?: { mode?: number; dirMode?: number }): void;
export declare const OFFSITE_RETENTION_STATES: readonly string[];
export declare const OFFSITE_RETENTION_CODES: readonly string[];
export declare function buildExport(status: BackupStatusFile, ctx: { now: Date; intervalMs: number; verifyIntervalMs: number; newest: { name: string; createdAt: string; sizeBytes: number } | null; setsOnDisk: number; catalog?: Record<string, unknown>; offsiteRetention?: Record<string, unknown> }): Record<string, unknown>;
