export const STATUS_ORDER: readonly string[];
export const PLAN_COVERAGE: Readonly<Record<string, "dekket" | "delvis" | "mangler" | "utgår">>;
export const PHASE_ORDER: readonly string[];
export const PINNED_COUNTS: Readonly<Record<string, number>>;
export function assertPinnedMatrix(phases: Record<string, Array<{ id: string }>>): void;
export function isLocked(status: string): boolean;
export class MatrixError extends Error {}
export function loadMatrixDir(dir: string): Record<string, Array<Record<string, unknown> & { id: string; status: string }>>;
export interface PhaseSummary {
  total: number;
  by_status: Record<string, number>;
  plan: { dekket: number; delvis: number; mangler: number; utgår: number };
  locked: number;
}
export interface MatrixSummary {
  total: number;
  by_phase: Record<string, PhaseSummary>;
  by_status: Record<string, number>;
  plan: { dekket: number; delvis: number; mangler: number; utgår: number };
  by_wp: Record<string, { total: number; locked: number; by_status: Record<string, number> }>;
  locked_count: number;
  locked: Array<{ id: string; status: string; wp: string | null; label_no: string }>;
  owner_gaps: Array<{ id: string; gap: string }>;
  absence_terms: number;
}
export function summarize(phases: Record<string, Array<Record<string, unknown> & { id: string; status: string }>>): MatrixSummary;
export function formatReport(summary: MatrixSummary): string;
