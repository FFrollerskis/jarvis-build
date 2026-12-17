// Typer for ops/crm/crm-import-gate.mjs (WP-JX4a). Verktøyet er ren node; filen finnes for lesbarhet og typekontroll, ikke for kjøretidsimport.
import type { GateFailCode, GateWarnCode, Io, Scanner } from "./crm-common.mjs";

export declare const GATE_TOOL: "jarvis-crm-import-gate";
export declare const GATE_FILE: "gate.json";
export declare const GATE_SCHEMA_VERSION: "1.0.0";
export declare const VERDICTS: readonly ["PASS", "WARN", "FAIL"];
export declare const EXIT_BY_VERDICT: Readonly<{ PASS: 0; FAIL: 1; WARN: 3 }>;
export declare const GATE_REASON_TEXT: Readonly<Record<GateFailCode | GateWarnCode, string>>;

export type Verdict = (typeof VERDICTS)[number];
export interface GateOptions {
  intended?: readonly string[] | null;
  licenceDecided?: readonly string[] | null;
  historyAccepted?: boolean;
  dataDumpsAccepted?: boolean;
}
export interface NormalisedGateOptions {
  intended: string[] | null;
  licenceDecided: string[];
  historyAccepted: boolean;
  dataDumpsAccepted: boolean;
}
export interface GateReason {
  code: GateFailCode | GateWarnCode;
  severity: "FAIL" | "WARN";
  count: number;
  examples: string[];
}
export interface GateVerdict {
  schema_version: "1.0.0";
  tool: "jarvis-crm-import-gate";
  inventory_content_hash: string | null;
  verdict: Verdict;
  scope: { intended: string[] | null; files_in_scope: number; modules_in_scope: number };
  decisions_applied: { licence_decided: string[]; history_accepted: boolean; data_dumps_accepted: boolean };
  reasons: GateReason[];
}

export declare function normaliseOptions(options?: GateOptions): NormalisedGateOptions;
export declare function evaluateGate(inventory: unknown, options?: GateOptions): GateVerdict;
export declare function renderVerdictText(verdict: GateVerdict, redact?: (s: string) => string): string;

export declare const USAGE: string;
export declare function main(argv: readonly string[], io?: Io, deps?: { scanner?: Scanner | null; repoRoot?: string }): Promise<number>;
