// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { Features } from "./features.ts";
import type { ExperienceSourceId, LearningClient, LearningSpace, MarkDisposition, Outcome, SourceId } from "./types.ts";

/**
 * Skrivestedene. ALLE verdier i en erfaringsrad kommer hit ferdig lukket (features.ts) og databasen håndhever det samme. Idempotent: samme kilderad gir aldri to erfaringer (`ON CONFLICT`), og utfallet følger
 * kilden: UNKNOWN kan verifiseres, et verifisert utfall erstattes kun av et strengt nyere skriv (samme regel som triggeren i migrasjon 255).
 */
export interface ExperienceRow {
  readonly tenantId: string;
  readonly experienceId: string;
  readonly space: LearningSpace;
  readonly personId: string | null;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly sourceId: ExperienceSourceId;
  readonly sourceDigest: string;
  readonly sourceRef: string;
  readonly situationDigest: string | null;
  readonly traceRef: string | null;
  readonly experienceType: "tool_outcome" | "task_outcome" | "situation_observed";
  readonly taskFamily: string;
  readonly familyReason: string;
  readonly riskCeiling: string | null;
  readonly dataSensitivity: string | null;
  readonly learningBlocks: readonly string[];
  readonly missingFacts: readonly string[];
  readonly features: Features;
  readonly outcome: Outcome;
  /** Tidene sendes som tekst slik databasen ga dem (mikrosekunder beholdes). */
  readonly outcomeObservedAt: string;
  readonly occurredAt: string;
  readonly observedAt: string;
  readonly retentionDays: number;
}

export type WriteResult = "inserted" | "upgraded" | "unchanged";

export async function writeExperience(client: LearningClient, row: ExperienceRow): Promise<WriteResult> {
  const inserted = await client.query(
    `INSERT INTO ci_experiences (tenant_id, experience_id, memory_space_id, person_id, task_id, session_id, source_id, source_digest, source_ref, situation_digest, trace_ref, experience_type,
        task_family, family_reason, risk_ceiling, data_sensitivity, learning_eligible, learning_blocks, missing_facts, features, outcome_status, outcome_basis, outcome_observed_at, occurred_at, observed_at, retain_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::text[], $19::text[], $20::jsonb, $21, $22, $23::timestamptz, $24::timestamptz, $25::timestamptz,
             $25::timestamptz + make_interval(days => $26))
     ON CONFLICT (tenant_id, source_id, source_digest) DO NOTHING`,
    [
      row.tenantId, row.experienceId, row.space, row.personId, row.taskId, row.sessionId, row.sourceId, row.sourceDigest, row.sourceRef, row.situationDigest, row.traceRef, row.experienceType,
      row.taskFamily, row.familyReason, row.riskCeiling, row.dataSensitivity, row.learningBlocks.length === 0, row.learningBlocks, row.missingFacts, JSON.stringify(row.features),
      row.outcome.status, row.outcome.basis, row.outcomeObservedAt, row.occurredAt, row.observedAt, row.retentionDays
    ]
  );
  if ((inserted.rowCount ?? 0) > 0) return "inserted";
  const existing = await updateOutcome(client, row, row.outcome, row.outcomeObservedAt);
  return existing === "missing" ? "unchanged" : existing;
}

export interface ExperienceKey {
  readonly tenantId: string;
  readonly sourceId: ExperienceSourceId;
  readonly sourceDigest: string;
}

/**
 * Utfallet til en ALLEREDE fanget erfaring (`missing` når den ikke finnes): UNKNOWN kan verifiseres, et verifisert utfall erstattes kun av et strengt nyere skriv i kilden. Et strengt nyere skriv med SAMME
 * status og grunnlag (en ny utførelse som ender likt) flytter observasjonstiden: det er et nytt utfall, og eieren kan rette det på nytt.
 */
export async function updateOutcome(client: LearningClient, key: ExperienceKey, outcome: Outcome, observedAt: string): Promise<"upgraded" | "unchanged" | "missing"> {
  const where = [key.tenantId, key.sourceId, key.sourceDigest];
  const upgraded = await client.query(
    `UPDATE ci_experiences SET outcome_status = $4::text, outcome_basis = $5::text, outcome_observed_at = $6::timestamptz
      WHERE tenant_id = $1 AND source_id = $2 AND source_digest = $3
        AND (outcome_observed_at < $6::timestamptz OR (outcome_status = 'UNKNOWN' AND outcome_observed_at = $6::timestamptz AND (outcome_status, outcome_basis) IS DISTINCT FROM ($4::text, $5::text)))`,
    [...where, outcome.status, outcome.basis, observedAt]
  );
  if ((upgraded.rowCount ?? 0) > 0) return "upgraded";
  const found = await client.query("SELECT 1 FROM ci_experiences WHERE tenant_id = $1 AND source_id = $2 AND source_digest = $3", where);
  return (found.rowCount ?? 0) > 0 ? "unchanged" : "missing";
}

export interface Mark {
  readonly sourceId: SourceId;
  readonly sourceDigest: string;
  readonly disposition: MarkDisposition;
  readonly state: string;
  readonly anchorAt: string;
}

/** Kildene bak tilbaketrukne erfaringer merkes utelatt (aldri et `suppressed` merke). */
export async function markExcludedRestricted(client: LearningClient, tenantId: string, sources: ReadonlyArray<{ readonly source_id: string; readonly source_digest: string }>): Promise<void> {
  await client.query(
    `UPDATE ci_capture_marks SET disposition = 'excluded_restricted', marked_at = now()
      WHERE tenant_id = $1 AND disposition <> 'suppressed' AND (source_id, source_digest) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
    [tenantId, sources.map((s) => s.source_id), sources.map((s) => s.source_digest)]
  );
}

/** Setter merket for en kilderad. Et `suppressed` merke endres aldri. */
export async function setMark(client: LearningClient, tenantId: string, mark: Mark): Promise<void> {
  await client.query(
    `INSERT INTO ci_capture_marks AS m (tenant_id, source_id, source_digest, disposition, source_state, anchor_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
     ON CONFLICT (tenant_id, source_id, source_digest) DO UPDATE SET disposition = EXCLUDED.disposition, source_state = EXCLUDED.source_state, anchor_at = EXCLUDED.anchor_at, marked_at = now()
     WHERE m.disposition <> 'suppressed'`,
    [tenantId, mark.sourceId, mark.sourceDigest, mark.disposition, mark.state, mark.anchorAt]
  );
}
