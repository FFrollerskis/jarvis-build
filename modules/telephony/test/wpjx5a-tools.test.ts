import { describe, expect, it } from "vitest";
import { FORBIDDEN_MODEL_TOOL_IDS, OWNER_ONLY_NAMESPACES, decideIdempotency, type ToolTransport } from "@jarvis/tool-gateway";
import { telephonyToolDefinitions } from "../src/tools.ts";

/**
 * WP-JX5a L5: risikoklassene låses. Ringing er klasse D med step-up (samme klasse som `comms.start_call`), preflight og credential-resolver; innleggelse og nummeradministrasjon er C; avbryte/avklare/rette er B; lesing er A.
 * Alt er eier-eksklusivt. Uten utgående samtaler finnes ingen vei til å ringe.
 */
const transport = { execute: async () => ({ data: {} }) } as unknown as ToolTransport;
const withOutbound = telephonyToolDefinitions({ transport, outbound: { credentialRefFor: async () => null } });
const inboundOnly = telephonyToolDefinitions({ transport });
const byAction = new Map(withOutbound.map((d) => [d.action, d]));

describe("telefoniverktøyene", () => {
  it("risikoklassene: ringe D med step-up, innleggelse og numre C, avklaring B, lesing A; alt eier-eksklusivt", () => {
    const classes = Object.fromEntries(withOutbound.map((d) => [d.action, d.capability_class]));
    expect(classes).toEqual({
      list_numbers: "A", list_calls: "A", get_call: "A", check_queued_call: "A",
      configure_number: "C", revoke_number: "C", enqueue_call: "C",
      cancel_call: "B", close_call: "B", correct_caller_match: "B",
      place_call: "D"
    });
    for (const d of withOutbound) expect(d.owner_only, d.action).toBe(true);
    // Eierens stopp skal aldri kunne blokkeres av et nøkkelkrav: en gjentatt tilbakekalling gir samme tilstand.
    expect(byAction.get("revoke_number")?.idempotent_external).toBe(true);
    expect(decideIdempotency(byAction.get("revoke_number")!).mode).toBe("optional");
    expect(decideIdempotency(byAction.get("enqueue_call")!).mode).toBe("required");
  });

  it("navnerommet er eier-eksklusivt og aldri en modellflate", () => {
    expect(OWNER_ONLY_NAMESPACES.has("telephony")).toBe(true);
    expect(FORBIDDEN_MODEL_TOOL_IDS).toContain("telephony");
  });

  it("cancel_call og close_call: step-up også i gatewayen (begge sletter nummeret, og ingen av delene kan angres)", () => {
    for (const action of ["cancel_call", "close_call"]) expect(byAction.get(action), action).toMatchObject({ capability_class: "B", step_up_required: true });
  });

  it("place_call: step-up, ikke-idempotent hos leverandøren, preflight mot den ferske tørrkjøringen og credential per anrop", () => {
    const place = byAction.get("place_call")!;
    expect(place).toMatchObject({ capability_class: "D", step_up_required: true, idempotent_external: false, reversible: false, preflight_action: "check_queued_call", class_d_profile: "outbound_message" });
    expect(place.credential_ref_resolver).toBeDefined();
    expect(place.connector_ids_for).toBeDefined();
    expect(place.preflight_validator).toBeDefined();
  });

  it("uten utgående samtaler finnes verken innleggelse, tørrkjøring eller ringing", () => {
    expect(inboundOnly.map((d) => d.action).sort()).toEqual(["cancel_call", "close_call", "configure_number", "correct_caller_match", "get_call", "list_calls", "list_numbers", "revoke_number"]);
  });
});
