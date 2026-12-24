import type { JobContract, JsonValue } from "@jarvis/contracts";

export interface TaskView {
  task_id: string;
  goal: string;
  status: "created" | "running" | "paused" | "completed" | "failed" | "cancelled";
  result: Record<string, unknown> | null;
  cancel_requested: boolean;
  attempts: number;
  last_error: string | null;
}

export interface ClaimedTask {
  task_id: string;
  tenant_id: string;
  contract: JobContract;
  attempts: number;
  checkpoint: Record<string, JsonValue> | null;
}

/**
 * Internt adapterlag for durable workflows (D-13/D-31): all kø-teknologi bak
 * dette grensesnittet. Fase 6-implementasjonen er Postgres (lease/reclaim,
 * checkpoints, retries). complete/fail/checkpoint er worker-guardet: en stale
 * worker (mistet lease) kan aldri overskrive en annen workers resultat.
 */
export interface WorkflowAdapter {
  enqueue(tenantId: string, contract: JobContract): Promise<void>;
  /**
   * D-103 (Blokker A): `agentProfiles` er PÅKREVD, ikke valgfri - claimet MÅ
   * filtreres atomisk til jobbtyper anropende worker faktisk har en
   * registrert handler for (aldri agent-profil-blindt claim). En jobb hvis
   * agent_profile ikke finnes i listen forblir 'created' (aldri feilet) til
   * en kompatibel worker henter den - se 035_worker_claim_profile_filter.sql.
   */
  claimNext(workerId: string, leaseSeconds: number, agentProfiles: string[]): Promise<ClaimedTask | null>;
  saveCheckpoint(tenantId: string, taskId: string, workerId: string, checkpoint: Record<string, JsonValue>): Promise<boolean>;
  complete(tenantId: string, taskId: string, workerId: string, result: Record<string, unknown>): Promise<boolean>;
  /** Requeuer hvis attempts < max_attempts, ellers failed. Returnerer ny status. */
  fail(tenantId: string, taskId: string, workerId: string, error: string): Promise<"created" | "failed" | "stale">;
  markCancelled(tenantId: string, taskId: string, workerId: string): Promise<boolean>;
  /**
   * D-393 (JARVIS-040): forlenger leasen for en KJØRENDE jobb (heartbeat). `false` = leasen er tapt (en annen worker har/kan overta, eller jobben er
   * ferdig/kansellert) - kalleren skal da slutte å tro at den eier jobben.
   */
  renewLease(tenantId: string, taskId: string, workerId: string, leaseSeconds: number): Promise<boolean>;
  /** `ownerPersonId` satt: bare jobber eid av den personen (ellers hele tenanten). */
  get(tenantId: string, taskId: string, ownerPersonId?: string): Promise<TaskView | null>;
  /**
   * WP-SECFIX6 (R10): kontraktens eier (`owner_person_id`) for en jobb i tenanten, `null` hvis jobben ikke finnes. VALGFRI: en adapter som ikke kan oppgi eieren gjør at `TaskService.get` feiler lukket
   * for alle som ikke er den suverene eieren.
   */
  ownerOf?(tenantId: string, taskId: string): Promise<string | null>;
  /** Kansellering: created→cancelled direkte; running→cancel_requested; ferdig→false. `ownerPersonId` som i `get`. */
  requestCancel(tenantId: string, taskId: string, ownerPersonId?: string): Promise<"cancelled" | "requested" | "not_cancellable">;
  isCancelRequested(tenantId: string, taskId: string): Promise<boolean>;
}
