import type pg from "pg";
import {
  DENY_ALL_CROSS_SPACE,
  OUTCOME_LEARNABLE_SPACES,
  OUTCOME_NON_LEARNABLE_SPACES,
  isOutcomeLearnableSpace,
  type CrossSpaceLearningPolicyPort,
  type OutcomeCrossSpaceRequest,
  type OutcomeLearnableSpace
} from "@jarvis/contracts";
import { scanStructuredForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import { OutcomeLedgerError } from "./errors.ts";

/**
 * WP-EV11 punkt 6 (d): PERSONVERNARV I LAGERET. (1) `health` og `guest` er aldri lærbare: en skriving avvises med `space_not_learnable` (migrasjonens CHECK er siste skanse). (2) Tverr-rom er DENY-ALL: en lesing eller aggregering der kilderom og målrom er
 * ulike avvises med `cross_space_denied` og revideres; det finnes INGEN tillatende implementasjon (porten er typet til alltid å avslå, og vakten under avslår uansett hva en injisert policy svarer). Hver lesing i modulen tar nøyaktig ett (tenant, rom),
 * så en tverr-rom-forespørsel kan bare komme som en eksplisitt forespørsel hit.
 */

export const LEARNABLE_SPACES: readonly OutcomeLearnableSpace[] = OUTCOME_LEARNABLE_SPACES;
export const NON_LEARNABLE_SPACES: readonly string[] = OUTCOME_NON_LEARNABLE_SPACES;

export function assertLearnableSpace(space: unknown): asserts space is OutcomeLearnableSpace {
  if (typeof space !== "string" || !isOutcomeLearnableSpace(space)) throw new OutcomeLedgerError("space_not_learnable");
}

export type CrossSpaceVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "cross_space_denied" | "space_not_learnable" };

export interface CrossSpaceActor {
  readonly person_id: string;
  readonly session_id?: string | undefined;
}

const REDACTED = "redacted";
const auditSafe = (value: string): string => (scanStructuredForSecrets({ v: value }).findings.length > 0 ? REDACTED : value);

export interface CrossSpaceGuardDeps {
  readonly pool: pg.Pool;
  readonly policy?: CrossSpaceLearningPolicyPort;
}

/**
 * Vakten for tverr-rom. Samme rom på begge sider er ikke tverr-rom (men må være lærbart). Ulike rom avslås ALLTID og revideres (`outcome_ledger.cross_space_denied`, kun enum-verdier og faste koder; kallerens person og økt skannes først).
 * Policyen som sendes inn brukes bare for å lese ut en begrunnelse: den kan aldri åpne for tverr-rom (`DENY_ALL_CROSS_SPACE` er den eneste implementasjonen, og vakten avslår også når en policy svarer noe annet).
 */
export class CrossSpaceGuard {
  private readonly pool: pg.Pool;
  private readonly policy: CrossSpaceLearningPolicyPort;

  constructor(deps: CrossSpaceGuardDeps) {
    this.pool = deps.pool;
    this.policy = deps.policy ?? DENY_ALL_CROSS_SPACE;
  }

  async check(request: OutcomeCrossSpaceRequest, actor: CrossSpaceActor): Promise<CrossSpaceVerdict> {
    if (!isOutcomeLearnableSpace(request.source_space) || !isOutcomeLearnableSpace(request.target_space)) return { ok: false, reason: "space_not_learnable" };
    if (request.source_space === request.target_space) return { ok: true };
    // Svaret leses, men ignoreres som tillatelse: det finnes ingen vei til `ok: true` for ulike rom, og en policy som kaster endrer heller ikke svaret (avslag er det eneste utfallet).
    try {
      void this.policy.evaluate(request);
    } catch {
      /* ignorert med vilje */
    }
    await this.auditDenied(request, actor);
    return { ok: false, reason: "cross_space_denied" };
  }

  private async auditDenied(request: OutcomeCrossSpaceRequest, actor: CrossSpaceActor): Promise<void> {
    try {
      await withTenantTransaction(this.pool, request.tenant_id, (client) =>
        writeAudit(
          client,
          { tenant_id: request.tenant_id, person_id: auditSafe(actor.person_id), ...(actor.session_id !== undefined ? { session_id: auditSafe(actor.session_id) } : {}) },
          {
            type: "outcome_ledger.cross_space_denied",
            decision: "denied",
            reason: "cross_space_denied",
            tool_id: "outcome_ledger",
            action: `read:${request.purpose}`,
            payload: { source_space: request.source_space, target_space: request.target_space, purpose: request.purpose }
          }
        )
      );
    } catch (error) {
      console.error(JSON.stringify({ msg: "outcome_ledger_cross_space_audit_failed", error: error instanceof Error ? error.name : "non_error" }));
    }
  }
}
