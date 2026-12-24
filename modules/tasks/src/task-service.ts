import { randomUUID } from "node:crypto";
import type pg from "pg";
import { JobContractSchema, type IdentityContext, type JobContract, type MemorySpace } from "@jarvis/contracts";
import { scanForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { PolicyGateway } from "@jarvis/policy";
import { GitPolicyError, assertRepoAllowed, assertTestCommand } from "./git-policy.ts";
import type { TaskView, WorkflowAdapter } from "./workflow-adapter.ts";

export type TaskServiceResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** WP-SECFIX6 (R9): avvisningsårsaken for en delegert identitet (lukket kode som også står i revisjonssporet). */
const DELEGATED_SUBMIT_DENIED = "delegated_submit_denied";

/**
 * Task Service (fase 3): opprette/følge/avbryte jobber. Skriveoperasjoner går
 * gjennom Policy Gateway (klasse B) før de når køen - sikkerhetsflyt:
 * IdentityContext → policy → DB-transaksjon → skriv → audit.
 */
export interface TaskServiceOptions {
  /**
   * Remediering del 2 (JARVIS-064): når satt, avvises en kodejobb (agent_profile "coding") ved innsending hvis
   * `repo_url` ikke er eksakt `https://github.com/<owner>/<repo>` i denne allowlisten (tom liste = alt avvises).
   * Uten verdien håndheves allowlisten kun av kodejobb-handleren ved kjøring (fail closed når git-credential er konfigurert).
   */
  readonly codingRepoAllowlist?: readonly string[];
  /**
   * WP-SECFIX6 (R10): hvem som leser ALLE jobber i egen tenant via `get` (den suverene eieren: SAMME predikat som kontrollsentrene, `ownerPredicate(authority)`, kablet i `main.ts`). Uten porten (eller når den
   * svarer noe annet enn `true`, eller kaster) leser en identitet KUN jobber der den selv er kontraktens eier. En jobb som tilhører en annen gir samme svar som en jobb som ikke finnes.
   */
  readonly mayReadAllTasks?: (identity: IdentityContext) => boolean;
}

export class TaskService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly queue: WorkflowAdapter,
    private readonly policy: PolicyGateway,
    private readonly options: TaskServiceOptions = {}
  ) {}

  /**
   * WP-SECFIX6 (R9): en jobb blir utført som kontraktens `owner_person_id` (eierens autoritet i workeren). En DELEGERT identitet (`delegation_id` satt) handler på vegne av noen andre og kan derfor aldri
   * opprette eller sende inn en jobb; avvisningen kommer FØR policyen spørres og FØR noe køes, og står i revisjonssporet.
   */
  private async denyDelegated(identity: IdentityContext, taskId?: string): Promise<TaskServiceResult<never>> {
    await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
      writeAudit(client, identity, { type: "task.rejected", reason: DELEGATED_SUBMIT_DENIED, ...(taskId !== undefined ? { payload: { task_id: taskId } } : {}) })
    );
    return { ok: false, reason: DELEGATED_SUBMIT_DENIED };
  }

  async create(identity: IdentityContext, rawGoal: string): Promise<TaskServiceResult<{ task_id: string }>> {
    if (identity.delegation_id !== undefined) return this.denyDelegated(identity);
    // Del 3 (JARVIS-013): målet lagres i kontrakten OG audit i klartekst - hemmeligheter fjernes først.
    const goal = scanForSecrets(rawGoal).text;
    const decision = await this.policy.authorize({
      identity,
      toolCall: { tool_id: "tasks", action: "create_task", capability_class: "B", parameters: { goal } }
    });
    if (decision.decision !== "ALLOW") {
      return { ok: false, reason: decision.reason };
    }
    const contract: JobContract = {
      task_id: `task-${randomUUID()}`,
      owner_person_id: identity.person_id,
      tenant_id: identity.tenant_id,
      goal,
      acceptance_criteria: ["jobben fullfører med et resultat"],
      input: { data: {}, trust_level: "internal", provenance: `chat:${identity.session_id}` },
      allowed_tools: [],
      allowed_memory_spaces: [identity.memory_space_id],
      allowed_network_targets: [],
      agent_profile: "executive",
      model_budget_ore: 0,
      retry_policy: { max_attempts: 1, backoff_seconds: 0 },
      max_steps: 1
    };
    await this.queue.enqueue(identity.tenant_id, contract);
    await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
      writeAudit(client, identity, { type: "task.created", payload: { task_id: contract.task_id, goal } })
    );
    return { ok: true, value: { task_id: contract.task_id } };
  }

  /** `ownedOnly`: bare kallerens egne jobber (`owner_person_id`), ellers hele tenanten som før. */
  async get(identity: IdentityContext, taskId: string, opts: { ownedOnly?: boolean } = {}): Promise<TaskServiceResult<TaskView>> {
    const decision = await this.policy.authorize({
      identity,
      toolCall: { tool_id: "tasks", action: "read_task", capability_class: "A", parameters: { task_id: taskId } }
    });
    if (decision.decision !== "ALLOW") {
      return { ok: false, reason: decision.reason };
    }
    const task = await this.queue.get(identity.tenant_id, taskId, opts.ownedOnly === true ? identity.person_id : undefined);
    if (!task) return { ok: false, reason: "task_not_found" };
    // WP-SECFIX6 (R10): kun egne jobber (eieren: alle i egen tenant). Samme svar som for en jobb som ikke finnes, så det går ikke an å spørre om en annens jobb-id.
    if (!(await this.mayRead(identity, taskId))) return { ok: false, reason: "task_not_found" };
    return { ok: true, value: task };
  }

  private async mayRead(identity: IdentityContext, taskId: string): Promise<boolean> {
    try {
      if (this.options.mayReadAllTasks?.(identity) === true) return true;
    } catch {
      // en port som kaster teller som «ikke eier» (fail-closed)
    }
    if (typeof this.queue.ownerOf !== "function") return false;
    return (await this.queue.ownerOf(identity.tenant_id, taskId)) === identity.person_id;
  }

  /**
   * Avbryter en jobb (EKSISTERENDE kanselleringsvei: chatens «avbryt jobb <id>» og, fra WP-H0, kontrollsenterets avbryt-handling via `executive.cancel_task`). `outcome` (additivt) sier hva som skjedde:
   * `cancelled` = ikke startet og avbrutt med en gang, `requested` = kjører og stopper ved neste trygge punkt, `not_cancellable` = ferdig/pauset/finnes ikke.
   */
  async cancel(identity: IdentityContext, taskId: string, opts: { ownedOnly?: boolean } = {}): Promise<TaskServiceResult<{ cancelled: boolean; outcome: "cancelled" | "requested" | "not_cancellable" }>> {
    const decision = await this.policy.authorize({
      identity,
      toolCall: { tool_id: "tasks", action: "cancel_task", capability_class: "B", parameters: { task_id: taskId } }
    });
    if (decision.decision !== "ALLOW") {
      return { ok: false, reason: decision.reason };
    }
    const outcome = await this.queue.requestCancel(identity.tenant_id, taskId, opts.ownedOnly === true ? identity.person_id : undefined);
    await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
      writeAudit(client, identity, { type: "task.cancelled", payload: { task_id: taskId, outcome } })
    );
    return { ok: true, value: { cancelled: outcome !== "not_cancellable", outcome } };
  }

  /**
   * Delegeringskontrakt (fase 6): ekstern/full kontrakt valideres og håndheves
   * FØR kø. Strukturell sikkerhetsregel (SECURITY_MODEL §2-invarianten):
   * en untrusted jobb får ALDRI både private minneområder og utgående nettverk.
   */
  async submit(identity: IdentityContext, contractInput: unknown): Promise<TaskServiceResult<{ task_id: string }>> {
    if (identity.delegation_id !== undefined) {
      const submittedId = (contractInput as { task_id?: unknown } | null | undefined)?.task_id;
      return this.denyDelegated(identity, typeof submittedId === "string" ? submittedId.slice(0, 120) : undefined);
    }
    const parsed = JobContractSchema.safeParse(contractInput);
    if (!parsed.success) {
      await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
        writeAudit(client, identity, { type: "task.rejected", reason: "invalid_contract" })
      );
      return { ok: false, reason: "invalid_contract" };
    }
    const contract = parsed.data;
    if (contract.tenant_id !== identity.tenant_id) {
      return { ok: false, reason: "tenant_mismatch" };
    }
    // Arkitekt-review av #219 (P1): kontraktens `owner_person_id` blir kodejobbens identitet i workeren (og eier ⇒ SOVEREIGN
    // i policy). Den MÅ derfor være nøyaktig den verifiserte grant-personen - aldri en verdi klienten selv har satt.
    if (contract.owner_person_id !== identity.person_id) {
      await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
        writeAudit(client, identity, { type: "task.rejected", reason: "owner_mismatch", payload: { task_id: contract.task_id } })
      );
      return { ok: false, reason: "owner_mismatch" };
    }
    // Remediering del 1 (JARVIS-001/010): executive-`command`-jobber (vilkårlig
    // kommandokjøring i worker-containeren) er deaktivert - avvises FØR kø/policy.
    const submittedData = contract.input.data as Record<string, unknown>;
    if (contract.agent_profile === "executive" && submittedData["command"] !== undefined && submittedData["command"] !== null) {
      await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
        writeAudit(client, identity, {
          type: "task.rejected",
          reason: "executive_command_disabled",
          payload: { task_id: contract.task_id }
        })
      );
      return { ok: false, reason: "executive_command_disabled" };
    }
    // Del 3 (JARVIS-005/012): `tools:true` krever en EKSPLISITT, ikke-tom `allowed_tools` og en ikke-ubetrodd kontrakt.
    // WP-SECFIX6 (R4): `tools` leses som sannhetsverdi, likt kjøretiden (`apps/api/src/executive.ts`) og porten på `/tasks/submit` (`task-effect.ts`): enhver sann verdi er en verktøyjobb.
    if (submittedData["tools"]) {
      const toolsReason =
        contract.allowed_tools.length === 0 ? "job_tools_require_allowlist"
        : contract.input.trust_level === "untrusted" ? "job_tools_untrusted_contract"
        : undefined;
      if (toolsReason) {
        await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
          writeAudit(client, identity, { type: "task.rejected", reason: toolsReason, payload: { task_id: contract.task_id } })
        );
        return { ok: false, reason: toolsReason };
      }
    }
    // Remediering del 2 (JARVIS-009/064): kodejobb-input valideres deterministisk FØR kø - repo må være allowlistet,
    // testkommando må være en kjent testløper (aldri en vilkårlig kommando fra en task contract).
    if (contract.agent_profile === "coding") {
      try {
        const testCommand = submittedData["test_command"];
        if (Array.isArray(testCommand) && testCommand.length > 0) assertTestCommand(testCommand);
        else if (testCommand !== undefined && testCommand !== null && !Array.isArray(testCommand)) throw new GitPolicyError("test_command_invalid");
        if (this.options.codingRepoAllowlist !== undefined) assertRepoAllowed(submittedData["repo_url"], this.options.codingRepoAllowlist);
      } catch (err) {
        if (!(err instanceof GitPolicyError)) throw err;
        await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
          writeAudit(client, identity, { type: "task.rejected", reason: `coding_input_rejected:${err.reason}`, payload: { task_id: contract.task_id } })
        );
        return { ok: false, reason: `coding_input_rejected:${err.reason}` };
      }
    }
    const privateSpaces = ["personal", "health", "business", "project", "home"];
    if (
      contract.input.trust_level === "untrusted" &&
      contract.allowed_network_targets.length > 0 &&
      contract.allowed_memory_spaces.some((space) => privateSpaces.includes(space))
    ) {
      await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
        writeAudit(client, identity, {
          type: "task.rejected",
          reason: "untrusted_with_private_memory_and_network",
          payload: { task_id: contract.task_id }
        })
      );
      return { ok: false, reason: "untrusted_with_private_memory_and_network" };
    }
    const decision = await this.policy.authorize({
      identity,
      toolCall: { tool_id: "tasks", action: "submit_task", capability_class: "B", parameters: { task_id: contract.task_id } }
    });
    if (decision.decision !== "ALLOW") {
      return { ok: false, reason: decision.reason };
    }
    await this.queue.enqueue(identity.tenant_id, contract);
    await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
      writeAudit(client, identity, { type: "task.submitted", payload: { task_id: contract.task_id } })
    );
    return { ok: true, value: { task_id: contract.task_id } };
  }
}

/**
 * Minnetilgang for delegerte jobber: KUN kontraktens tillatte spaces.
 * Ingen agent får «hele Jarvis» - forespørsel utenfor mandatet avvises.
 */
export class JobMemoryAccessor {
  constructor(
    private readonly retriever: { search(identity: IdentityContext, opts: { spaces: MemorySpace[]; query: string }): Promise<unknown[]> },
    private readonly allowedSpaces: readonly string[]
  ) {}

  async search(identity: IdentityContext, spaces: MemorySpace[], query: string): Promise<unknown[]> {
    for (const space of spaces) {
      if (!this.allowedSpaces.includes(space)) {
        throw new Error(`memory_space_not_in_contract:${space}`);
      }
    }
    return this.retriever.search(identity, { spaces, query });
  }
}
