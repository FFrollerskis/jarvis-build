import type pg from "pg";
import {
  DENY_ALL_CROSS_SPACE,
  OUTCOME_LEARNABLE_SPACES,
  OUTCOME_NON_LEARNABLE_SPACES,
  isOutcomeLearnableSpace,
  type CrossSpaceLearningPolicyPort,
  type OutcomeCrossSpacePurpose,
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
const looksSecret = (value: string): boolean => scanStructuredForSecrets({ v: value }).findings.length > 0;
const auditSafe = (value: string): string => (looksSecret(value) ? REDACTED : value);

/**
 * Formålene revisjonen kjenner (typen `OutcomeCrossSpacePurpose`). Forespørselen kommer fra kalleren og er bare typet, ikke validert ved kjøring: alt som ikke er et av disse lagres som `unknown` (L3), aldri ordrett, og
 * den lagrede verdien er alltid en av konstantene her (aldri kallerens streng).
 */
const KNOWN_PURPOSES = ["read", "aggregate", "learn"] as const satisfies readonly OutcomeCrossSpacePurpose[];
const purposeOf = (value: unknown): (typeof KNOWN_PURPOSES)[number] | "unknown" => KNOWN_PURPOSES.find((known) => known === value) ?? "unknown";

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
    // Typen sier synkront svar, men en kaller kan gi en `async` policy: et AVVIST løfte uten behandler er et ubehandlet avvik (Node avslutter prosessen), og å vente på løftet lar en policy som aldri svarer henge vakten (L3).
    // Derfor festes en tom behandler uten å vente; også en fiendtlig `then` som kaster havner i den.
    try {
      const answer: unknown = this.policy.evaluate(request);
      void Promise.resolve(answer).then(undefined, () => undefined);
    } catch {
      /* ignorert med vilje */
    }
    await this.auditDenied(request, actor);
    return { ok: false, reason: "cross_space_denied" };
  }

  private async auditDenied(request: OutcomeCrossSpaceRequest, actor: CrossSpaceActor): Promise<void> {
    // tenant_id kommer fra kallerens forespørsel: en token-formet verdi revideres ikke i det hele tatt (som i skriveporten), så den heller aldri havner som tenant i `audit_events` (L3)
    if (looksSecret(request.tenant_id)) return;
    const purpose = purposeOf(request.purpose);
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
            action: `read:${purpose}`,
            payload: { source_space: request.source_space, target_space: request.target_space, purpose }
          }
        )
      );
    } catch (error) {
      console.error(JSON.stringify({ msg: "outcome_ledger_cross_space_audit_failed", error: error instanceof Error ? error.name : "non_error" }));
    }
  }
}
