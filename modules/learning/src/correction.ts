// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { withTenantTransaction } from "@jarvis/core";
import { isLearningSpace } from "./classify.ts";
import { lockExperienceLedger, setLearningSpaces } from "./db.ts";
import { OUTCOME_OBSERVED_SQL, outcomeVersion, ownerCorrectionKey } from "./ids.ts";
import type { ExperiencePorts, LearningClient, LearningPool, LearningSpace } from "./types.ts";

/**
 * Eierens rettelse «dette stemmer ikke» (WP-CI1b). Selve rettelsen er en hendelse (`CorrectionReceived`) som kalleren skriver i SAMME transaksjon gjennom `append` (produsenten bor i apps/api: ingen hendelsesskriving i `ci.*`-kode).
 * Her ligger bare vernet rundt den: slettevernet, registerlåsen og en radlås på erfaringen, så en samtidig «glem» aldri kan få rettelsen skrevet for en glemt erfaring. Erfaringsraden og utfallet ENDRES ALDRI: prosjektoren gjør hendelsen
 * til et `ci_session_deltas`-rad. Rettelsen gjelder utfallet slik det står når den gjøres, og kan gjøres én gang per utfall (angre = glem).
 */
export interface CorrectionTarget {
  readonly experience_id: string;
  readonly memory_space_id: LearningSpace;
  readonly task_id: string | null;
  /** Idempotensnøkkelen: erfaringen og utfallet slik det står nå (`ownerCorrectionKey`). */
  readonly dedupe_key: string;
}

export type CorrectionAppendResult =
  | { readonly status: "appended"; readonly event_id: string; readonly trace_id: string }
  /** Hendelsen for erfaringen finnes allerede (samme idempotensnøkkel). */
  | { readonly status: "already" };

export type CorrectionAppend = (client: LearningClient, target: CorrectionTarget) => Promise<CorrectionAppendResult>;

export type CorrectResult =
  | { readonly status: "corrected"; readonly experience_id: string }
  | { readonly status: "already_corrected" }
  | { readonly status: "not_found" };

export interface CorrectDeps {
  pool: LearningPool;
  tenantId: string;
  ports: Pick<ExperiencePorts, "fence" | "audit">;
  append: CorrectionAppend;
}

export interface CorrectActor {
  readonly person_id: string;
  readonly session_id: string;
}

export async function correctExperience(deps: CorrectDeps, experienceId: string, actor: CorrectActor): Promise<CorrectResult> {
  return withTenantTransaction(deps.pool, deps.tenantId, async (client) => {
    await deps.ports.fence(client, deps.tenantId);
    await setLearningSpaces(client);
    await lockExperienceLedger(client, deps.tenantId);
    const found = await client.query<{ memory_space_id: string; task_id: string | null; outcome_status: string; outcome_basis: string; observed: string }>(
      `SELECT memory_space_id, task_id, outcome_status, outcome_basis, ${OUTCOME_OBSERVED_SQL} AS observed FROM ci_experiences WHERE tenant_id = $1 AND experience_id = $2 FOR UPDATE`,
      [deps.tenantId, experienceId]
    );
    const row = found.rows[0];
    if (row === undefined || !isLearningSpace(row.memory_space_id)) return { status: "not_found" };
    const dedupeKey = ownerCorrectionKey(experienceId, outcomeVersion(row.outcome_status, row.outcome_basis, row.observed));
    const appended = await deps.append(client, { experience_id: experienceId, memory_space_id: row.memory_space_id, task_id: row.task_id, dedupe_key: dedupeKey });
    if (appended.status === "already") return { status: "already_corrected" };
    await deps.ports.audit(client, deps.tenantId, {
      type: "ci.experience_corrected",
      counts: { corrections: 1 },
      experience_id: experienceId,
      event_id: appended.event_id,
      trace_id: appended.trace_id,
      session_id: actor.session_id,
      ...(row.task_id === null ? {} : { task_id: row.task_id }),
      actor_person_id: actor.person_id
    });
    return { status: "corrected", experience_id: experienceId };
  });
}
