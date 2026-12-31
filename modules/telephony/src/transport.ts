import type { z } from "zod";
import type { JsonValue } from "@jarvis/contracts";
import { PolicyDeniedError, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import type { AdminService } from "./admin.ts";
import { TELEPHONY_SPACES, type TelephonySpace } from "./contract.ts";
import type { TelephonyContext } from "./context.ts";
import { TelephonyError } from "./errors.ts";
import type { OutboundService } from "./outbound.ts";
import { CallRefSchema, CloseCallSchema, ConfigureNumberSchema, CorrectCallerSchema, EnqueueCallSchema, ListCallsSchema, ListNumbersSchema, RevokeNumberSchema } from "./params.ts";

/**
 * WP-JX5a: `telephony.*`-transporten - tynn limer mellom ToolGateway og tjenestene. Tenant/rom/person/sesjon bygges KUN av `context.identity`, aldri av parametre. Jarvis' egne avslag kastes som
 * `PolicyDeniedError` (teller ikke mot connector-helsen); ingen feilmelding bærer nummer eller tekst.
 */
export interface TelephonyTransportDeps {
  readonly admin: AdminService;
  /** `null` = utgående samtaler er ikke slått på: utgående handlinger finnes ikke. */
  readonly outbound: OutboundService | null;
}

export function telephonyContextOf(context: ToolInvocationContext): TelephonyContext {
  const identity = context?.identity;
  if (!identity) throw new Error("telephony_missing_invocation_context");
  const space = identity.memory_space_id as TelephonySpace;
  if (!(TELEPHONY_SPACES as readonly string[]).includes(space)) throw new PolicyDeniedError("telephony_space_not_allowed");
  return {
    tenantId: identity.tenant_id, space,
    actor: { person_id: identity.person_id, session_id: identity.session_id, ...(context.task_id !== undefined ? { task_id: context.task_id } : {}) }
  };
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new PolicyDeniedError("telephony_invalid_parameters");
  return parsed.data;
}

const json = (value: unknown): JsonValue => value as JsonValue;

export class TelephonyTransport implements ToolTransport {
  constructor(private readonly deps: TelephonyTransportDeps) {}

  private outbound(): OutboundService {
    if (this.deps.outbound === null) throw new PolicyDeniedError("telephony_calls_not_enabled");
    return this.deps.outbound;
  }

  async invoke(action: string, parameters: Record<string, JsonValue>, credential: string, context: ToolInvocationContext): Promise<{ external_id?: string; data?: JsonValue }> {
    const ctx = telephonyContextOf(context);
    try {
      return await this.dispatch(action, parameters, credential, ctx);
    } catch (err) {
      if (err instanceof TelephonyError) throw new PolicyDeniedError(err.code);
      throw err;
    }
  }

  private async dispatch(action: string, parameters: Record<string, JsonValue>, credential: string, ctx: TelephonyContext): Promise<{ external_id?: string; data?: JsonValue }> {
    const { admin } = this.deps;
    switch (action) {
      case "list_numbers":
        return { data: json({ numbers: await admin.listNumbers(ctx, parse(ListNumbersSchema, parameters).limit) }) };
      case "list_calls": {
        const p = parse(ListCallsSchema, parameters);
        return {
          data: json({ calls: await admin.listCalls(ctx, { ...(p.direction !== undefined ? { direction: p.direction } : {}), ...(p.state !== undefined ? { state: p.state } : {}), ...(p.limit !== undefined ? { limit: p.limit } : {}) }) })
        };
      }
      case "get_call":
        return { data: json(await admin.getCall(ctx, parse(CallRefSchema, parameters).call_id)) };
      case "check_queued_call":
        return { data: json(await this.outbound().check(ctx, parse(CallRefSchema, parameters).call_id)) };
      case "configure_number": {
        const number = await admin.configureNumber(ctx, parse(ConfigureNumberSchema, parameters));
        return { external_id: number.number_id, data: json({ number }) };
      }
      case "revoke_number": {
        const number = await admin.revokeNumber(ctx, parse(RevokeNumberSchema, parameters).number_id);
        return { external_id: number.number_id, data: json({ number }) };
      }
      case "enqueue_call": {
        const queued = await this.outbound().enqueue(ctx, parse(EnqueueCallSchema, parameters));
        return { external_id: queued.call.call_id, data: json(queued) };
      }
      case "place_call":
        return this.outbound().place(ctx, parse(CallRefSchema, parameters).call_id, credential);
      case "cancel_call": {
        const call = await admin.cancel(ctx, parse(CallRefSchema, parameters).call_id);
        return { external_id: call.call_id, data: json({ call }) };
      }
      case "close_call": {
        const p = parse(CloseCallSchema, parameters);
        const call = await admin.close(ctx, p.call_id, p.outcome);
        return { external_id: call.call_id, data: json({ call }) };
      }
      case "correct_caller_match": {
        const p = parse(CorrectCallerSchema, parameters);
        const call = await admin.correctCallerMatch(ctx, p.call_id, p.identity_id);
        return { external_id: call.call_id, data: json({ call }) };
      }
      default:
        throw new PolicyDeniedError("telephony_unknown_action");
    }
  }
}
