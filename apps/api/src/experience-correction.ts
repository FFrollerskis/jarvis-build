// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomUUID } from "node:crypto";
import { CORRELATION_ID_FORMAT, newSpanId, newTraceId } from "@jarvis/contracts";
import { appendEventV2 } from "@jarvis/core";
import type { CorrectActor, CorrectionAppend } from "@jarvis/learning";

/**
 * WP-CI1b: PRODUSENTEN av `CorrectionReceived` - eierens «dette stemmer ikke» om ÉN erfaring. Hendelsen bærer kun referanser og lukkede felt (ingen fritekst, ingen forklaring, ingen modell): hvilken erfaring,
 * omfang (alltid minneområdet, aldri hele tenanten), at eieren har bekreftet den, og når. Den skrives i SAMME transaksjon som slettevernet og radlåsen i `correctExperience`.
 * Én rettelse per erfaring: idempotensnøkkelen er erfaringen, og en ny forsøk (nytt tidsstempel, annet innhold) er «allerede rettet», aldri en feil.
 * Produsenten ligger her og ikke i `modules/learning`: `ci.*`-kode får ikke skrive hendelser (CI0s importvakt), og all SQL mot `ci_` bor i modulen.
 */
export const CORRECTION_EVENT_TYPE = "CorrectionReceived";
export const CORRECTION_SOURCE_SYSTEM = "ci.experience-ledger";
export const correctionDedupeKey = (experienceId: string): string => `ci-correction:${experienceId}`;

export function correctionAppender(tenantId: string, actor: CorrectActor, now: () => Date = () => new Date()): CorrectionAppend {
  return async (client, target) => {
    const at = now().toISOString();
    const traceId = newTraceId();
    const result = await appendEventV2(client, {
      event_id: randomUUID(),
      event_type: CORRECTION_EVENT_TYPE,
      payload_schema_version: "1.0.0",
      trace_id: traceId,
      span_id: newSpanId(),
      tenant_id: tenantId,
      memory_space_id: target.memory_space_id,
      actor_ref: `user:${actor.person_id}`,
      source_system: CORRECTION_SOURCE_SYSTEM,
      // Jobb- og økt-id merkes (regel 4) når de har en gyldig korrelasjonsform; en som ikke har det utelates heller enn å stoppe rettelsen.
      ...(target.task_id !== null && CORRELATION_ID_FORMAT.test(target.task_id) ? { task_id: target.task_id } : {}),
      ...(CORRELATION_ID_FORMAT.test(actor.session_id) ? { session_id: actor.session_id } : {}),
      occurred_at: at,
      dedupe_key: correctionDedupeKey(target.experience_id),
      trust_level: "trusted",
      payload: { experience_ref: { kind: "experience", id: target.experience_id }, correction_scope: "memory_space", confirmation: "confirmed", corrected_at: at }
    });
    if (result.status === "inserted") return { status: "appended", event_id: result.event_id, trace_id: traceId };
    if (result.status === "duplicate" || result.reason === "content_differs") return { status: "already" };
    throw new Error(`experience_correction_event_conflict: ${result.reason ?? "unknown"}`);
  };
}
