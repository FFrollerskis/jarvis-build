import { z } from "zod";
import { PURPOSE_BASES } from "@jarvis/comms";
import { CALL_DIRECTIONS, CALL_ID_PATTERN, CALL_STATES, NUMBER_ID_PATTERN } from "./contract.ts";

/**
 * WP-JX5a: strenge parameterformer for `telephony.*`. Tenant, rom og person kommer ALDRI fra parametrene. `enqueue_call` krever NØYAKTIG én av `recipient`/`callback_of` (håndheves i tjenesten).
 */
const CallId = z.string().regex(CALL_ID_PATTERN);
const NumberId = z.string().regex(NUMBER_ID_PATTERN);
const RequestId = z.string().min(8).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const PhoneInput = z.string().min(1).max(40);
const Limit = z.number().int().min(1).max(200);

export const EmptySchema = z.object({}).strict();
export const ListCallsSchema = z.object({ direction: z.enum(CALL_DIRECTIONS).optional(), state: z.enum(CALL_STATES).optional(), limit: Limit.optional() }).strict();
export const ListNumbersSchema = z.object({ limit: Limit.optional() }).strict();
export const CallRefSchema = z.object({ call_id: CallId }).strict();
export const ConfigureNumberSchema = z.object({ number_id: NumberId.optional(), e164: PhoneInput.optional(), transfer_e164: PhoneInput.nullable().optional(), max_active_inbound: z.number().int().min(1).max(50).optional() }).strict();
export const RevokeNumberSchema = z.object({ number_id: NumberId }).strict();
export const EnqueueCallSchema = z.object({
  request_id: RequestId,
  number_id: NumberId,
  recipient: PhoneInput.optional(),
  callback_of: CallId.optional(),
  purpose: z.enum(["transactional", "agreed", "marketing"]),
  purpose_basis: z.enum(PURPOSE_BASES).optional(),
  purpose_basis_note: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(2000)
}).strict();
export const CloseCallSchema = z.object({ call_id: CallId, outcome: z.enum(["completed", "failed"]) }).strict();
export const CorrectCallerSchema = z.object({ call_id: CallId, identity_id: z.string().min(1).max(200).nullable() }).strict();

export type EnqueueCallInput = z.infer<typeof EnqueueCallSchema>;
export type ConfigureNumberInput = z.infer<typeof ConfigureNumberSchema>;
