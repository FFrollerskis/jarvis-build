import { createHash } from "node:crypto";

/**
 * WP-EX0b: TypeScript-speilet av hash-kjeden i migrasjon 190 (`expert_registry_entry_hash`) og tilstandsutledningen. Formelen og feltrekkefølgen er IDENTISKE med SQL (domeneprefiks, US 0x1f som skille, fravær som STX 0x02); en paritetstest kjører begge mot samme rader.
 * Tilstanden til en versjon er aldri lagret: den utledes av overgangene (`registered` < `published` < `recalled`; `freshness_checked` endrer ikke tilstanden).
 */
export const TRANSITION_CHAIN_DOMAIN = "jarvis.expertise.transition-chain/v1";
export const GENESIS_HASH = "0".repeat(64);
const US = String.fromCharCode(0x1f);
const STX = String.fromCharCode(0x02);

export const TRANSITION_KINDS = ["registered", "published", "recalled", "freshness_checked"] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];
export const FRESHNESS_OUTCOMES = ["verified", "failed", "source_changed"] as const;
export type FreshnessOutcome = (typeof FRESHNESS_OUTCOMES)[number];

/** Raden slik hash-funksjonen ser den. `seq` er tekst (bigint fra databasen), `at_text` er teksten fra `expert_registry_at_text` (aldri en egen formatering). */
export interface ChainRow {
  readonly prev_hash: string;
  readonly tenant_id: string;
  readonly expert_id: string;
  readonly memory_space_id: string;
  readonly seq: string;
  readonly version_id: string;
  readonly kind: TransitionKind;
  readonly freshness_outcome: FreshnessOutcome | null;
  readonly recall_reason: string | null;
  readonly recall_id: string | null;
  readonly approval_nonce: string | null;
  readonly request_digest: string | null;
  readonly approver_device_id: string | null;
  readonly policy_version: number | null;
  readonly dossier_digest: string | null;
  readonly constitution_version: number | null;
  readonly constitution_digest: string | null;
  readonly target_scope: string | null;
  readonly actor_ref: string;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly idempotency_key: string;
  readonly at_text: string;
}

export type StoredChainRow = ChainRow & { readonly entry_hash: string };

const opt = (value: string | number | null): string => (value === null ? STX : String(value));

export function transitionEntryHash(row: ChainRow): string {
  const text = [
    TRANSITION_CHAIN_DOMAIN, row.prev_hash, row.tenant_id, row.expert_id, row.memory_space_id, row.seq, row.version_id, row.kind,
    opt(row.freshness_outcome), opt(row.recall_reason), opt(row.recall_id), opt(row.approval_nonce), opt(row.request_digest), opt(row.approver_device_id), opt(row.policy_version),
    opt(row.dossier_digest), opt(row.constitution_version), opt(row.constitution_digest), opt(row.target_scope),
    row.actor_ref, row.source, opt(row.task_id), opt(row.session_id), row.idempotency_key, row.at_text
  ].join(US);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Første ødelagte `seq` (tekst) i en kjede sortert på `seq`, ellers null. Samme regler som `expert_version_transitions_verify` (uten versjonsteksten, som leseren kontrollerer separat). */
export function firstBrokenSeq(rows: readonly StoredChainRow[]): string | null {
  let expectedPrev = GENESIS_HASH;
  let expectedSeq = 1n;
  for (const row of rows) {
    if (!/^[1-9][0-9]{0,17}$/.test(row.seq) || BigInt(row.seq) !== expectedSeq || row.prev_hash !== expectedPrev || row.entry_hash !== transitionEntryHash(row)) return row.seq;
    expectedPrev = row.entry_hash;
    expectedSeq += 1n;
  }
  return null;
}

export type VersionState = "registered" | "published" | "recalled";

/** Tilstanden utledet av overgangene til EN versjon: `recalled` er endelig og vinner over `published`, som vinner over `registered`. Ingen overgang = ukjent versjon (null). */
export function stateOf(kinds: readonly TransitionKind[]): VersionState | null {
  if (kinds.includes("recalled")) return "recalled";
  if (kinds.includes("published")) return "published";
  if (kinds.includes("registered")) return "registered";
  return null;
}
