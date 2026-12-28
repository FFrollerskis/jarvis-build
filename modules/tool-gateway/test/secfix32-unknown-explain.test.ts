import { describe, expect, it } from "vitest";
import type { ToolCallRequest } from "@jarvis/provider-adapters";
import { MeshToolExecutor, explainToolFailure, isUnconfirmedOutcomeReason, type ToolGateway } from "../src/index.ts";

/** WP-SECFIX32: forklaringen til modellen og den faste chat-teksten får et merke (`outcome`) når utfallet er ukjent eller ubekreftet - aldri for et avslag eller en feil før kallet, og aldri for en ren lesing. */
const UNKNOWN = [
  "tool_failed:tool_timeout",
  "tool_failed:outcome_unknown:transport_reset",
  "tool_failed:outcome_unknown:http_503",
  "tool_failed:outcome_unknown:nested_call",
  "postcondition_unverified:tool_timeout_outcome_unknown",
  "postcondition_unverified:ledger_finalize_failed",
  "execution_in_flight_or_outcome_unknown",
  // Innpakket av et ytre verktøy (transportene kaster `...: <reason>`):
  "tool_failed:support_reply_not_sent: tool_failed:tool_timeout",
  "tool_failed:x: postcondition_unverified:tool_timeout_outcome_unknown"
];
const UNVERIFIED = ["postcondition_mismatch", "postcondition_unverified:readback_failed", "postcondition_unverified:no_provider_id"];
const DEFINITE = ["tool_failed:vendor_error_422", "tool_failed:fetch failed", "preflight_failed:tool_timeout", "kill_switch_active", "rate_limited", "tool_failed:tool_timeout_extra"];

describe("isUnconfirmedOutcomeReason", () => {
  it.each([...UNKNOWN, ...UNVERIFIED])("%s er ubekreftet", (reason) => {
    expect(isUnconfirmedOutcomeReason(reason)).toBe(true);
  });
  it.each(DEFINITE)("%s er ikke ubekreftet", (reason) => {
    expect(isUnconfirmedOutcomeReason(reason)).toBe(false);
  });
});

describe("forklaringens merke", () => {
  const ctx = { tool_id: "email", action: "send" };
  it.each(UNKNOWN)("ukjent (%s)", (reason) => {
    expect(explainToolFailure(reason, ctx)).toMatchObject({ outcome: "unknown", retry: "never" });
  });
  it.each(UNVERIFIED)("ubekreftet (%s)", (reason) => {
    expect(explainToolFailure(reason, ctx)).toMatchObject({ outcome: "unverified", retry: "never" });
  });
  it.each(DEFINITE)("sikker feil (%s): ingen merke", (reason) => {
    expect(explainToolFailure(reason, ctx)).not.toHaveProperty("outcome");
  });
  it.each(["execution_in_flight_or_outcome_unknown", "postcondition_unverified:tool_timeout_outcome_unknown"])("et sperret gjentak sier hvor det avklares (%s)", (reason) => {
    expect(explainToolFailure(reason, ctx)?.message).toContain("verktøykøen (/tool-ledger)");
  });
  it("et første tidsavbrudd nevner ikke køen", () => {
    expect(explainToolFailure("tool_failed:tool_timeout", ctx)?.message).not.toContain("verktøykøen");
  });

  it("en ren lesing får aldri merket", () => {
    expect(explainToolFailure("tool_failed:tool_timeout", { ...ctx, read_only: true })).not.toHaveProperty("outcome");
  });

  it("gjennom MeshToolExecutor: en tidsavbrutt skriving bærer merket i det modellen (og chat-teksten) får", async () => {
    const gateway = {
      execute: async () => ({ ok: false, reason: "tool_failed:tool_timeout" }),
      get: () => ({ capability_class: "C" })
    } as unknown as ToolGateway;
    const executor = new MeshToolExecutor(gateway, {}, 20_000, [{ def: { name: "email__send", description: "x", input_schema: {} }, tool_id: "email", action: "send" }]);
    const request: ToolCallRequest = { tool_call_id: "c1", tool_name: "email__send", arguments: {}, provider: "test", model: "m" };
    const answer = await executor.execute(request, { tenant_id: "t-s32", idempotency_key: "idem-s32" });
    expect(answer.output).toMatchObject({ outcome: "unknown" });
  });
});
