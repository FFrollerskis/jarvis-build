import { CONNECTION_CLIENT_DENIAL_REASON, type CapabilityClass } from "@jarvis/contracts";
import type { ConnectionGate, ConnectionGateRequest } from "@jarvis/core";

export type { ConnectionGate } from "@jarvis/core";

/**
 * WP-MC6a (K4; HF3 §8.1 pkt. 6, D-MC-15): brokoblingen mellom Tool Gateway og tilkoblingsregisteret. Selve avgjørelsen tas av `ConnectionGate` (`@jarvis/core`, den rene `decideConnectionAccess`); denne funksjonen bygger forespørselen fra den AUTENTISERTE identiteten og den LØSTE
 * credential-referansen (aldri fra parametere), og oversetter svaret til gatewayens avslagskode. Den kaster aldri: porten er fail-closed i `enforce` (en feil fra porten er `connection_unavailable`) og stille i `observe`.
 *
 * `null` = kallet går videre (legacy, tillatt, eller `observe`); `connection_unavailable` = den ENE klientsikre koden (ingen orakel for om det var status, delegasjon eller verifisering; de interne kodene står kun i revisjonsraden `connection.denied`).
 */
export interface ConnectionDenialInput {
  readonly identity: { readonly tenant_id: string; readonly person_id: string; readonly session_id?: string | undefined; readonly device_id?: string | undefined };
  readonly tool_id: string;
  readonly action: string;
  readonly capability_class: CapabilityClass;
  /** Den LØSTE credential-referansen (etter `credential_ref_resolver`). */
  readonly credential_ref: string;
  readonly correlation: { readonly task_id?: string | undefined; readonly trace_id?: string | undefined; readonly policy_decision_id?: string | undefined };
}

export async function connectionDenial(gate: ConnectionGate, input: ConnectionDenialInput): Promise<typeof CONNECTION_CLIENT_DENIAL_REASON | null> {
  const { identity, correlation } = input;
  const request: ConnectionGateRequest = {
    tenant_id: identity.tenant_id,
    person_id: identity.person_id,
    ...(identity.session_id !== undefined ? { session_id: identity.session_id } : {}),
    ...(identity.device_id !== undefined ? { device_id: identity.device_id } : {}),
    tool_id: input.tool_id,
    action: input.action,
    action_class: input.capability_class,
    credential_ref: input.credential_ref,
    correlation: {
      ...(correlation.task_id !== undefined ? { task_id: correlation.task_id } : {}),
      ...(correlation.trace_id !== undefined ? { trace_id: correlation.trace_id } : {}),
      ...(correlation.policy_decision_id !== undefined ? { policy_decision_id: correlation.policy_decision_id } : {})
    }
  };
  try {
    const outcome = await gate.evaluate(request);
    return outcome.kind === "deny" && gate.mode === "enforce" ? CONNECTION_CLIENT_DENIAL_REASON : null;
  } catch {
    // En port som bryter kontrakten (kaster) er utilgjengelig: nektet i `enforce`, uten virkning i `observe`.
    return gate.mode === "enforce" ? CONNECTION_CLIENT_DENIAL_REASON : null;
  }
}
