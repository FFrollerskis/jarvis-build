import { ownerPayloadFingerprint, scopedIdempotencyKey } from "@jarvis/comms";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { TELEPHONY_SPACES } from "./contract.ts";

/**
 * WP-JX5a: eierens HTTP-flate (`POST /telephony/action`) - logikken bor her (testbar uten HTTP), ruten gjør autentisering (grant -> KUN eieren -> step-up) og kaller hit. Alt går via `ToolGateway.execute()`; flaten har ingen
 * egen ringevei. Nøkler skopes som i kommunikasjonen (`scopedIdempotencyKey`): samme nøkkel til en annen handling, nyttelast eller et annet rom gir aldri en stille «deduplisert» uten virkning.
 */
export const TELEPHONY_READ_ACTIONS: readonly string[] = ["list_numbers", "list_calls", "get_call", "check_queued_call"];
export const TELEPHONY_ADMIN_ACTIONS: readonly string[] = ["configure_number", "revoke_number"];
export const TELEPHONY_CALL_ACTIONS: readonly string[] = ["enqueue_call", "place_call", "cancel_call", "close_call", "correct_caller_match"];
export const TELEPHONY_KNOWN_ACTIONS: readonly string[] = [...TELEPHONY_READ_ACTIONS, ...TELEPHONY_ADMIN_ACTIONS, ...TELEPHONY_CALL_ACTIONS];
/** Uten step-up: KUN lesing. Avbrytelse krever step-up: en avbrutt tilbakeringing mister innringerens nummer (også etter en nødsamtale) og kan ikke angres, så en stjålet passiv økt skal ikke kunne gjøre det. */
export const TELEPHONY_STEP_UP_EXEMPT: ReadonlySet<string> = new Set(TELEPHONY_READ_ACTIONS);
const KEY_REQUIRED: ReadonlySet<string> = new Set(["enqueue_call", "place_call"]);
const KEY_MAX = 160;
const KEY = new RegExp(`^[A-Za-z0-9._:-]{8,${KEY_MAX}}$`);

export interface TelephonyOwnerActionDeps {
  readonly gateway: Pick<ToolGateway, "execute" | "get">;
  /** Samme eier-predikat som resten av eierflatene; FAIL-CLOSED uten den. Gatewayen håndhever i tillegg `owner_only`. */
  readonly ownerGate: ((identity: IdentityContext) => boolean) | undefined;
}

export type TelephonyOwnerActionResult =
  | { readonly ok: true; readonly external_id?: string; readonly data: JsonValue; readonly output_trust: string; readonly deduplicated: boolean }
  | { readonly ok: false; readonly status: "rejected" | "failed"; readonly reason: string };

function isOwner(deps: TelephonyOwnerActionDeps, identity: IdentityContext): boolean {
  try {
    return deps.ownerGate !== undefined && deps.ownerGate(identity) === true;
  } catch {
    return false;
  }
}

const rejected = (reason: string): TelephonyOwnerActionResult => ({ ok: false, status: "rejected", reason });

export async function executeTelephonyOwnerAction(
  deps: TelephonyOwnerActionDeps, identity: IdentityContext, input: { action: string; parameters: Record<string, JsonValue>; idempotency_key?: string }
): Promise<TelephonyOwnerActionResult> {
  const { action } = input;
  if (!isOwner(deps, identity)) return rejected("owner_required");
  if (!(TELEPHONY_SPACES as readonly string[]).includes(identity.memory_space_id)) return rejected("telephony_space_not_allowed");
  if (!TELEPHONY_KNOWN_ACTIONS.includes(action) || deps.gateway.get("telephony", action) === undefined) return rejected("telephony_unknown_action");
  const userKey = input.idempotency_key;
  if (userKey !== undefined && userKey.length > KEY_MAX) return rejected("idempotency_key_too_long");
  if (userKey !== undefined && !KEY.test(userKey)) return rejected(KEY_REQUIRED.has(action) ? "idempotency_key_required" : "idempotency_key_invalid");
  if (userKey === undefined && KEY_REQUIRED.has(action)) return rejected("idempotency_key_required");

  let parameters = input.parameters;
  let idempotencyKey: string | undefined;
  if (userKey !== undefined) {
    try {
      idempotencyKey = scopedIdempotencyKey(identity.tenant_id, action, userKey, ownerPayloadFingerprint(identity.tenant_id, identity.memory_space_id, parameters));
    } catch {
      return rejected("invalid_parameters");
    }
  }
  if (action === "enqueue_call") {
    // Køens `request_id` ER eierens (skopede) nøkkel: samme nøkkel med annet innhold avvises av køen som kollisjon.
    if (parameters["request_id"] !== undefined && parameters["request_id"] !== userKey) return rejected("telephony_request_id_mismatch");
    parameters = { ...parameters, request_id: scopedIdempotencyKey(identity.tenant_id, action, userKey as string) };
  }
  const result = await deps.gateway.execute({ identity, tool_id: "telephony", action, parameters, ...(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {}) });
  if (!result.ok) return { ok: false, status: "failed", reason: result.reason.slice(0, 160) };
  return { ok: true, ...(result.external_id !== undefined ? { external_id: result.external_id } : {}), data: result.data ?? null, output_trust: result.output_trust, deduplicated: result.deduplicated };
}
