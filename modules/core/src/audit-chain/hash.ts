import { createHash } from "node:crypto";

/**
 * WP-MC13b: TS-speilet av hash-formelen i migrasjon 180 (`jarvis_audit_event_hash`). Verifiseringen regner hashen HER, ikke med databasefunksjonen, så den stoler ikke på funksjonen den skal etterprøve.
 * Endres formelen, endres versjonsmerket og begge sider; differansetesten (`wpmc13b-chain.test.ts`) sammenligner de to.
 */
export const AUDIT_HASH_VERSION = "jarvis-audit-chain-v1";
export const AUDIT_GENESIS_PREV_HASH = "0".repeat(64);

export type AuditDomain = "tenant" | "platform" | "security";
export const AUDIT_DOMAINS: readonly AuditDomain[] = Object.freeze(["tenant", "platform", "security"] as const);

/** Kolonnene i `audit_events` som inngår i hashen, i rekkefølge. Kolonnevakt-testen krever at listen er nøyaktig tabellens kolonner. */
export const AUDIT_HASHED_COLUMNS: readonly string[] = Object.freeze([
  "audit_id", "at", "tenant_id", "person_id", "session_id", "device_id", "type", "decision", "reason", "tool_id", "action", "capability_class", "payload", "task_id", "trace_id", "actor_kind", "process"
]);

/** Feltverdiene slik databasen gir dem som tekst (`at` og `payload` er allerede kanonisk formatert av spørringen). */
export interface AuditHashFields {
  readonly audit_id: string;
  readonly at_text: string;
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id: string | null;
  readonly device_id: string | null;
  readonly type: string;
  readonly decision: string | null;
  readonly reason: string | null;
  readonly tool_id: string | null;
  readonly action: string | null;
  readonly capability_class: string | null;
  readonly payload_text: string;
  readonly task_id: string | null;
  readonly trace_id: string | null;
  readonly actor_kind: string;
  readonly process: string | null;
}

/** Kanonisk feltkoding: lengde i UTF-8-byte, kolon, verdi (NULL = `-1:`). */
export function chainField(value: string | null): string {
  return value === null ? "-1:" : `${Buffer.byteLength(value, "utf8")}:${value}`;
}

export function auditEventHash(prevHash: string, chainSeq: string, domain: string, row: AuditHashFields): string {
  const parts = [
    prevHash, chainSeq, domain, row.audit_id, row.at_text, row.tenant_id, row.person_id, row.session_id, row.device_id, row.type, row.decision, row.reason, row.tool_id, row.action, row.capability_class,
    row.payload_text, row.task_id, row.trace_id, row.actor_kind, row.process
  ];
  const hash = createHash("sha256").update(AUDIT_HASH_VERSION, "utf8");
  for (const part of parts) hash.update(chainField(part), "utf8");
  return hash.digest("hex");
}

/** SQL-uttrykket som formaterer `at` likt som `jarvis_audit_at_text` (brukt av verifiseringen, uavhengig av databasefunksjonen). `alias` er tabellaliaset. Æraen (AD/BC) er med: år f.Kr. og e.Kr. gir ulik tekst. */
export function auditAtTextSql(alias: string): string {
  return `CASE WHEN isfinite(${alias}.at) THEN to_char(${alias}.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z" AD') ELSE ${alias}.at::text END`;
}
