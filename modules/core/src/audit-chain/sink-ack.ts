import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { checkpointsMissingFromSink } from "./checkpoints.ts";
import { enumerateAuditTenants, errorCode } from "./cycle.ts";
import type { CheckpointRecord, CheckpointSigner, CheckpointSink } from "./types.ts";
import { verifyAuditTenant } from "./verify.ts";

/**
 * WP-MC13b: EIERENS KVITTERING for en ny eller tapt sjekkpunktsink. Alle tenanter verifiseres først (database mot sink). Uten `apply` gjøres ingenting. Har en tenant brudd, eller sinken en advarsel (`sink_...`),
 * skrives ingenting med mindre eieren eksplisitt godtar det (`acceptViolations`); en tenant som ikke kan verifiseres stopper alltid. Ved skriving tilføyes manglende sjekkpunkter, hver berørt tenant får en
 * revisjonsrad, og sinken kvitteres til slutt (en avbrutt kjøring kan kjøres på nytt). Poster sinken alt har overskrives aldri: en sink som motsier databasen må flyttes til side (den er bevis), ikke «rettes».
 */
export interface SinkAcknowledgement {
  readonly tenants: number;
  /** Brudd pr. tenant (kun koder). */
  readonly violations: readonly { tenant_id: string; codes: readonly string[] }[];
  /** Sinkadvarsler pr. tenant (kun koder). `tenant_id` null = gjelder mappen (et filnavn Jarvis ikke kan ha skrevet). */
  readonly warnings: readonly { tenant_id: string | null; codes: readonly string[] }[];
  /** Tenanter/oppslag som feilet (kun koder): da skrives ingenting. */
  readonly errors: readonly { tenant_id: string | null; code: string }[];
  /** Sjekkpunkter databasen har og sinken manglet før kjøringen. */
  readonly missing: number;
  readonly written: number;
  readonly was_acknowledged: boolean;
  readonly acknowledged: boolean;
  /** Stoppet: en feil, eller brudd/sinkadvarsler som ikke er godtatt. */
  readonly blocked: boolean;
  /** Noe ble faktisk skrevet eller kvittert i denne kjøringen (kvitteringsmerket, sjekkpunkter eller et spor). */
  readonly applied: boolean;
}

export interface AcknowledgeOptions {
  readonly apply: boolean;
  readonly acceptViolations?: boolean;
  readonly signer?: CheckpointSigner;
  /** Personen kvitteringen merkes med (eieren). */
  readonly personId?: string;
}

export async function acknowledgeCheckpointSink(pool: pg.Pool, sink: CheckpointSink, options: AcknowledgeOptions): Promise<SinkAcknowledgement> {
  const wasAcknowledged = await sink.isAcknowledged();
  const listed = await enumerateAuditTenants(pool, sink);
  const errors: { tenant_id: string | null; code: string }[] = [...listed.errors];
  if (listed.truncated) errors.push({ tenant_id: null, code: "tenant_list_truncated" });
  const violations: { tenant_id: string; codes: string[] }[] = [];
  const warnings: { tenant_id: string | null; codes: string[] }[] = listed.rejected > 0 ? [{ tenant_id: null, codes: ["sink_unreadable"] }] : [];
  const missing = new Map<string, readonly CheckpointRecord[]>();
  for (const tenantId of listed.tenants) {
    try {
      const verified = await verifyAuditTenant(pool, tenantId, { sink, ...(options.signer ? { signer: options.signer } : {}) });
      if (verified.violation_count > 0) violations.push({ tenant_id: tenantId, codes: [...new Set(verified.violations.map((v) => v.code))].sort() });
      const sinkCodes = [...new Set(verified.warnings.map((w) => w.code).filter((code) => code.startsWith("sink_")))].sort();
      if (sinkCodes.length > 0) warnings.push({ tenant_id: tenantId, codes: sinkCodes });
      missing.set(tenantId, await checkpointsMissingFromSink(pool, tenantId, sink));
    } catch (err) {
      errors.push({ tenant_id: tenantId, code: errorCode(err) });
    }
  }
  const missingCount = [...missing.values()].reduce((sum, records) => sum + records.length, 0);
  const blocked = errors.length > 0 || ((violations.length > 0 || warnings.length > 0) && options.acceptViolations !== true);
  const summary = { tenants: listed.tenants.length, violations, warnings, errors, missing: missingCount, was_acknowledged: wasAcknowledged, blocked };
  if (!options.apply || blocked) return { ...summary, written: 0, acknowledged: wasAcknowledged, applied: false };

  let written = 0;
  let traces = 0;
  for (const [tenantId, records] of missing) {
    const accepted = violations.find((v) => v.tenant_id === tenantId);
    const warned = warnings.find((w) => w.tenant_id === tenantId);
    if (records.length === 0 && !accepted && !warned) continue;
    const count = await sink.append(records);
    written += count;
    await withTenantTransaction(pool, tenantId, (client) => writeAudit(client, { tenant_id: tenantId, person_id: options.personId ?? "system" }, {
      type: "security.audit_sink_acknowledged",
      reason: "audit_sink_acknowledged",
      payload: { checkpoints_written: count, ...(accepted ? { accepted_violation_codes: accepted.codes } : {}), ...(warned ? { accepted_warning_codes: warned.codes } : {}) }
    }));
    traces += 1;
  }
  // Kvitteringsmerket skrives SIST: feiler eller avbrytes en tilføying, er sinken fortsatt ukvittert, og neste kjøring trenger ikke --accept-violations for det som mangler.
  if (!wasAcknowledged) await sink.acknowledge();
  return { ...summary, written, acknowledged: true, applied: !wasAcknowledged || written > 0 || traces > 0 };
}

/** Meldingene til eieren etter en kjøring. «Kvittert og komplett» sies bare når det verken er noe å skrive eller en sinkadvarsel. */
export function acknowledgementNotices(result: Pick<SinkAcknowledgement, "blocked" | "applied" | "warnings">, apply: boolean): string[] {
  const notices: string[] = [];
  if (!apply) notices.push("Ingenting er skrevet. Kjør igjen med --confirm for å kvittere og fylle sinken.");
  else if (!result.blocked && !result.applied) {
    notices.push(result.warnings.length > 0 ? "Ingenting å skrive, men sinken har advarsler (se warnings): undersøk dem." : "Ingenting å gjøre: sinken er alt kvittert og komplett.");
  }
  if (result.blocked) notices.push("Stoppet: se violations/warnings/errors. Brudd og sinkadvarsler godtas kun eksplisitt med --accept-violations (etter at de er undersøkt).");
  return notices;
}
