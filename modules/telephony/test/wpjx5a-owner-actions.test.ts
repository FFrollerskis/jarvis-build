import { describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { TELEPHONY_KNOWN_ACTIONS, TELEPHONY_STEP_UP_EXEMPT, executeTelephonyOwnerAction, type TelephonyOwnerActionDeps } from "../src/owner-actions.ts";

/**
 * WP-JX5a: eierflaten er fail-closed: uten eierport eller med feil identitet/rom når ingenting gatewayen; ringing og innleggelse krever idempotensnøkkel; køens `request_id` er eierens skopede nøkkel; step-up kan
 * bare hoppes over for lesing (å avbryte fjerner innringerens nummer, så også det krever step-up).
 */
const identity = (space = "business", person = "owner"): IdentityContext => ({ tenant_id: "t-1", memory_space_id: space, person_id: person, session_id: "s-1", auth_level: "strong", channel: "test" } as unknown as IdentityContext);

const OWNER_GATE: NonNullable<TelephonyOwnerActionDeps["ownerGate"]> = (i) => i.person_id === "owner";

/** `null` = ingen eierport koblet inn (en `undefined` ville ha gitt standardverdien). */
function harness(gate: TelephonyOwnerActionDeps["ownerGate"] | null = OWNER_GATE, known: (action: string) => boolean = () => true) {
  const execute = vi.fn(async (_request: unknown) => ({ ok: true, data: { fine: true }, output_trust: "internal", deduplicated: false }));
  const gateway = { execute, get: (_tool: string, action: string) => (known(action) ? {} : undefined) } as unknown as Pick<ToolGateway, "execute" | "get">;
  const run = (action: string, parameters: Record<string, JsonValue> = {}, key?: string, who = identity()) =>
    executeTelephonyOwnerAction({ gateway, ownerGate: gate ?? undefined }, who, { action, parameters, ...(key !== undefined ? { idempotency_key: key } : {}) });
  return { execute, run };
}

describe("eierens telefonihandlinger", () => {
  it("uten eierport, med feil person, kastende port eller fremmed rom: ingen kall til gatewayen", async () => {
    const none = harness(null);
    expect(await none.run("list_calls")).toMatchObject({ ok: false, reason: "owner_required" });
    const throwing = harness(() => {
      throw new Error("boom");
    });
    expect(await throwing.run("list_calls")).toMatchObject({ ok: false, reason: "owner_required" });
    const owned = harness();
    expect(await owned.run("list_calls", {}, undefined, identity("business", "someone-else"))).toMatchObject({ ok: false, reason: "owner_required" });
    expect(await owned.run("list_calls", {}, undefined, identity("health"))).toMatchObject({ ok: false, reason: "telephony_space_not_allowed" });
    for (const h of [none, throwing, owned]) expect(h.execute).not.toHaveBeenCalled();
  });

  it("ukjent eller uregistrert handling avvises uten gatewaykall", async () => {
    const { execute, run } = harness();
    expect(await run("drop_everything")).toMatchObject({ ok: false, reason: "telephony_unknown_action" });
    const partial = harness(OWNER_GATE, (action) => action !== "place_call");
    expect(await partial.run("place_call", { call_id: "tcl_x" }, "nokkel-0001")).toMatchObject({ ok: false, reason: "telephony_unknown_action" });
    expect(await partial.run("drop_everything", {}, "nokkel-0001")).toMatchObject({ ok: false, reason: "telephony_unknown_action" });
    expect(partial.execute).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("innleggelse og ringing krever en gyldig idempotensnøkkel", async () => {
    const { execute, run } = harness();
    for (const action of ["enqueue_call", "place_call"]) {
      expect(await run(action)).toMatchObject({ ok: false, reason: "idempotency_key_required" });
      expect(await run(action, {}, "kort")).toMatchObject({ ok: false, reason: "idempotency_key_required" });
      expect(await run(action, {}, "x".repeat(200))).toMatchObject({ ok: false, reason: "idempotency_key_too_long" });
    }
    expect(await run("cancel_call", {}, "kort")).toMatchObject({ ok: false, reason: "idempotency_key_invalid" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("køens request_id settes til eierens skopede nøkkel; et annet oppgitt request_id avvises", async () => {
    const { execute, run } = harness();
    expect(await run("enqueue_call", { request_id: "annet-id-0001" }, "nokkel-0001")).toMatchObject({ ok: false, reason: "telephony_request_id_mismatch" });
    expect(execute).not.toHaveBeenCalled();
    expect(await run("enqueue_call", { request_id: "nokkel-0001", number_id: "tnm_x" }, "nokkel-0001")).toMatchObject({ ok: true });
    const call = execute.mock.calls[0]![0] as unknown as { parameters: Record<string, string>; idempotency_key: string };
    expect(call.parameters["request_id"]).not.toBe("nokkel-0001");
    expect(call.parameters["request_id"]).toContain("enqueue_call");
    expect(call.idempotency_key).toContain("enqueue_call");
    expect(call.idempotency_key).not.toBe(call.parameters["request_id"]);
  });

  it("step-up kan bare hoppes over for lesing", () => {
    expect([...TELEPHONY_STEP_UP_EXEMPT].sort()).toEqual(["check_queued_call", "get_call", "list_calls", "list_numbers"]);
    for (const action of ["place_call", "enqueue_call", "configure_number", "revoke_number", "cancel_call", "close_call", "correct_caller_match"]) {
      expect(TELEPHONY_STEP_UP_EXEMPT.has(action), action).toBe(false);
      expect(TELEPHONY_KNOWN_ACTIONS).toContain(action);
    }
  });
});
