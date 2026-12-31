import type { z } from "zod";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { connectorIdsForCredentialRef, policyValidator } from "@jarvis/comms";
import type { JsonValue } from "@jarvis/contracts";
import type { ToolDefinition, ToolInvocationContext, ToolTransport } from "@jarvis/tool-gateway";
import type { TelephonyContext } from "./context.ts";
import { CallRefSchema, CloseCallSchema, ConfigureNumberSchema, CorrectCallerSchema, EnqueueCallSchema, ListCallsSchema, ListNumbersSchema, RevokeNumberSchema } from "./params.ts";
import { telephonyContextOf } from "./transport.ts";

/**
 * WP-JX5a: verktøydefinisjonene for `telephony.*`. Registreres KUN med `JARVIS_TELEPHONY=on`; de utgående (`check_queued_call`, `enqueue_call`, `place_call`) krever i tillegg at kommunikasjonens utgående samtaler er slått på.
 * Alle er eier-eksklusive og står på INGEN modellflate (`OWNER_ONLY_NAMESPACES` + `FORBIDDEN_MODEL_TOOL_IDS`).
 *
 * Risikoklasser: ringe = D (utgående til tredjepart, ikke reverserbar, samme klasse som `comms.start_call`; step-up håndheves også i gatewayen), legge i kø og administrere numre = C, avbryte/avklare/rette = B, lesing = A.
 */
const cast = <T extends z.ZodTypeAny>(schema: T) => schema as unknown as z.ZodType<Record<string, JsonValue>>;

const CALL_RECOVERY = "Ikke reverserbar: samtalen er satt i gang hos leverandøren. Avslutt eller ring tilbake manuelt. Køen (telephony_call_sessions) og kommunikasjonsjournalen har tilstand, innholds-hash, maskert mottaker og leverandørens samtale-id. Opptak er aldri på.";

export interface TelephonyToolDeps {
  readonly transport: ToolTransport;
  /** Utgående verktøy finnes bare når utgående samtaler er slått på; resolveren gir leverandør-credentialen for det køede anropets avsendernummer (`null` = fail-closed). */
  readonly outbound?: { readonly credentialRefFor: (ctx: TelephonyContext, callId: string) => Promise<string | null> };
  readonly rateLimitPerMinute?: number;
}

/** Kort, redigert oppsummering til det umiddelbare eier-varselet (klasse D): maskert mottaker og formål - aldri manuset. */
function notificationSummary(state: JsonValue | null): string | null {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return null;
  const recipient = state["recipient"];
  const hint = recipient !== null && typeof recipient === "object" && !Array.isArray(recipient) && typeof recipient["hint"] === "string" ? recipient["hint"] : "ukjent";
  return `utgående samtale til ${hint} (formål: ${typeof state["purpose"] === "string" ? state["purpose"] : "ukjent"})`;
}

export function telephonyToolDefinitions(deps: TelephonyToolDeps): ToolDefinition[] {
  const { transport, outbound } = deps;
  const perMinute = deps.rateLimitPerMinute ?? 10;
  const common = { tool_id: "telephony", owner_only: true as const, transport };
  const read = (action: string, description: string, input: z.ZodType<Record<string, JsonValue>>): ToolDefinition => ({
    ...common, action, description, input_schema: input, capability_class: "A", scopes: ["telephony.read"], reversible: true, rollback_procedure: "ingen (lesing)",
    idempotent_external: true, timeout_ms: 10_000, rate_limit_per_minute: 60, credential_ref: BUSINESS_INTERNAL_CREDENTIAL_REF, output_trust: "internal"
  });
  const write = (action: string, cls: "B" | "C", description: string, input: z.ZodType<Record<string, JsonValue>>, rollback: string, idempotent: boolean, scope = "telephony.admin"): ToolDefinition => ({
    ...common, action, description, input_schema: input, capability_class: cls, scopes: [scope], reversible: false, rollback_procedure: rollback,
    idempotent_external: idempotent, timeout_ms: 15_000, rate_limit_per_minute: 30, credential_ref: BUSINESS_INTERNAL_CREDENTIAL_REF, output_trust: "internal"
  });
  const definitions: ToolDefinition[] = [
    read("list_numbers", "List tjenestenumrene Jarvis svarer på, med overføringsnummer og kapasitet", cast(ListNumbersSchema)),
    read("list_calls", "List samtaler (kø, pågående, tilbakeringinger) med tilstand og maskert nummer", cast(ListCallsSchema)),
    read("get_call", "Én samtale med hendelseshistorikk; hele nummeret vises kun når en tilbakeringing venter", cast(CallRefSchema)),
    write("configure_number", "C", "Registrer eller endre et tjenestenummer: overføringsnummer og antall samtidige innkommende samtaler", cast(ConfigureNumberSchema), "tilbakekall nummeret med telephony.revoke_number eller konfigurer det på nytt", true),
    write("revoke_number", "C", "Slutt å svare på et tjenestenummer (kan registreres på nytt)", cast(RevokeNumberSchema), "registrer nummeret på nytt med telephony.configure_number", true),
    // Step-up også i gatewayen: begge avslutter en rad og sletter nummeret (innringerens ved en ventende tilbakeringing) og manuset, og ingen av delene kan angres.
    { ...write("cancel_call", "B", "Avbryt et køet anrop eller en ventende tilbakeringing (ringer ingen)", cast(CallRefSchema), "legg anropet i kø på nytt med telephony.enqueue_call", true, "telephony.call"), step_up_required: true },
    { ...write("close_call", "B", "Avklar et anrop med ukjent utfall, eller merk en tilbakeringing som utført", cast(CloseCallSchema), "historikken er varig; en feil avklaring rettes med en ny samtale", true, "telephony.call"), step_up_required: true },
    write("correct_caller_match", "B", "Rett hvem en innringer var (eller «ingen»); gir aldri tilgang til data", cast(CorrectCallerSchema), "rett koblingen på nytt", true)
  ];
  if (outbound === undefined) return definitions;
  const credentialResolver = async (parameters: Record<string, JsonValue>, context: ToolInvocationContext): Promise<string | null> => {
    const callId = parameters["call_id"];
    if (typeof callId !== "string") return null;
    return outbound.credentialRefFor(telephonyContextOf(context), callId);
  };
  return [
    ...definitions,
    read("check_queued_call", "Tørrkjør utsendelsen av et køet anrop (ingen ringing): policy, brems, nummer og markedsføringsbevis. Preflight for telephony.place_call", cast(CallRefSchema)),
    write("enqueue_call", "C", "Legg ett utgående anrop i kø (ringer ikke); mottaker, formål, grunnlag, manus og samtykke kontrolleres deterministisk", cast(EnqueueCallSchema), "avbryt anropet med telephony.cancel_call før det ringes", false, "telephony.call"),
    {
      ...common, action: "place_call", description: "Ring ETT køet anrop med AI-opplysning først: alt kontrolleres på nytt; et uavklart utfall ringes aldri automatisk på nytt", input_schema: cast(CallRefSchema),
      capability_class: "D", scopes: ["telephony.call"], reversible: false, rollback_procedure: CALL_RECOVERY, idempotent_external: false, timeout_ms: 30_000, rate_limit_per_minute: perMinute,
      credential_ref: "JARVIS_COMMS_OWNER_BINDING", output_trust: "internal", step_up_required: true,
      class_d_profile: "outbound_message", preflight_action: "check_queued_call", preflight_validator: policyValidator(false), notification_summary: notificationSummary,
      credential_ref_resolver: credentialResolver, connector_ids_for: connectorIdsForCredentialRef
    }
  ];
}
