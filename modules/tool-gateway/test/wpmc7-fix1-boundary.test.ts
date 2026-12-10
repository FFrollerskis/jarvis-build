import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTHORITY_CLIENT_REASONS, CONTAINMENT_ACTIONS, DIRECT_ROUTE_BRAKES, KILL_SWITCH_ACTIONS, SAFETY_SWITCH_ACTIONS, isSafetySwitchAction, type JsonValue } from "@jarvis/contracts";
import { isSelfRecoveryAction } from "@jarvis/policy";
import {
  CLASS_D_EXEMPT_ACTIONS,
  ToolGateway,
  explainToolFailure,
  isClassDExempt,
  type ClassDNotification,
  type ClassDNotifier,
  type ToolDefinition,
  type ToolTransport
} from "@jarvis/tool-gateway";
import { ACTORS, PAYMENT, RECIPIENT, TENANT_B, makeWorld, paymentParams, type Actor, type World } from "../../policy/test/support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 1. (A) B-M2: `CLASS_D_EXEMPT_ACTIONS` AVLEDES av den delte, kode-eide listen i kontraktene, og (unntatt-eller-selvgjenoppretting) er NØYAKTIG det authority v2 kaller en sikkerhetsbryter (paritet mot drift). (B) B-M1 nivå 2: `ToolResult.reason`
 * (det som når klient og modell) er en av de fem grove kodene for et authority v2-avslag, mens policy-journalen har den fulle koden, også når avslaget kommer fra `commit()`. (C) `explainToolFailure` gir modellen veiledning for hver av de fem kodene (ingen intern årsak).
 */

const SOURCE = readFileSync(fileURLToPath(new URL("../src/class-d-pipeline.ts", import.meta.url)), "utf8");
const FIVE: readonly string[] = AUTHORITY_CLIENT_REASONS;

describe("A. paritet: den delte listen er kilden (B-M2)", () => {
  it("`CLASS_D_EXEMPT_ACTIONS` er nøyaktig de åtte kill-switch-handlingene i kontraktene, og `class-d-pipeline.ts` AVLEDER den (ingen egen kopi av nøklene)", () => {
    expect(new Set(CLASS_D_EXEMPT_ACTIONS)).toEqual(new Set(KILL_SWITCH_ACTIONS));
    expect(CLASS_D_EXEMPT_ACTIONS.size).toBe(8);
    expect(SOURCE).toContain("export const CLASS_D_EXEMPT_ACTIONS: ReadonlySet<string> = new Set(KILL_SWITCH_ACTIONS);");
    for (const key of KILL_SWITCH_ACTIONS) expect(SOURCE, key).not.toContain(`"${key}"`);
  });

  it("(unntatt fra klasse D-pipelinen ELLER selvgjenoppretting ELLER en direkte bremserute ELLER containment) er IDENTISK med `isSafetySwitchAction` for hvert (verktøy, handling) i universet (begge retninger); paritetene mot `CLASS_D_EXEMPT_ACTIONS` og `isSelfRecoveryAction` gjelder KUN de to første listene (fiks-runde 2, dB-L2)", () => {
    const tools = ["owner_controls", "executive", "situations", "finance", "finance_wallester", "infra", "incidents", "gmail", "notes", "home-assistant"];
    const actions = new Set<string>([
      ...SAFETY_SWITCH_ACTIONS.map((key) => key.split(":")[1] as string),
      "freeze_connector", "unfreeze_connector", "revoke_credential", "pause", "resume", "degrade", "transition", "attempt_recovery", "send_email", "create_note", "submit_payment_intent", "unlock_front_door", "set_connector_credential", "test_connector", "cancel_task"
    ]);
    let safety = 0;
    for (const tool of tools) {
      for (const action of actions) {
        const key = `${tool}:${action}`;
        const named = isClassDExempt({ tool_id: tool, action }) || isSelfRecoveryAction(tool, action) || DIRECT_ROUTE_BRAKES.includes(key) || CONTAINMENT_ACTIONS.includes(key);
        expect(isSafetySwitchAction(tool, action), key).toBe(named);
        if (named) safety += 1;
      }
    }
    expect(safety).toBe(SAFETY_SWITCH_ACTIONS.length);
    expect(SAFETY_SWITCH_ACTIONS).toHaveLength(36);
  });

  it("de direkte bremserutene og containment-familien er IKKE unntatt fra klasse D-pipelinen og er ikke selvgjenoppretting (unntaket er kun v2-klasseregler; legacy-pipelinen, step-up og Tool Gateway gjelder som før)", () => {
    for (const key of [...DIRECT_ROUTE_BRAKES, ...CONTAINMENT_ACTIONS]) {
      const [tool, action] = key.split(":") as [string, string];
      expect(isClassDExempt({ tool_id: tool, action }), key).toBe(false);
      expect(isSelfRecoveryAction(tool, action), key).toBe(false);
      expect(CLASS_D_EXEMPT_ACTIONS.has(key), key).toBe(false);
    }
    // og kill-switch-listen og selvgjenopprettingslisten er fortsatt nøyaktig paritetene
    for (const key of KILL_SWITCH_ACTIONS) expect(CLASS_D_EXEMPT_ACTIONS.has(key), key).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// B. ToolResult.reason (nivå 2)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

class Noop implements ToolTransport {
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> {
    return { external_id: "ext-1", data: { ok: true } };
  }
}
class FakeNotifier implements ClassDNotifier {
  sent: ClassDNotification[] = [];
  ready(): boolean { return true; }
  async notify(n: ClassDNotification): Promise<void> { this.sent.push(n); }
}
/** Ingen database: `deny()` forsøker en revisjonsskriving, og feilen er fanget og logget (en revisjonsfeil endrer aldri svaret). */
const noDb = { connect: async () => { throw new Error("ingen database i denne testen"); }, query: async () => { throw new Error("ingen database i denne testen"); } } as never;
const secrets = { name: "t", get: async () => "x" };

function definition(tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D"): ToolDefinition {
  return {
    tool_id, action, description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
    capability_class, scopes: [], reversible: true, rollback_procedure: "rull tilbake manuelt", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "",
    output_trust: "internal", transport: new Noop(), preflight_action: "preflight", preflight_requires_target: true, postcondition_predicate: () => true
  } as unknown as ToolDefinition;
}

describe("B. ToolResult.reason: et authority v2-avslag når klient og modell som en av de fem grove kodene (B-M1 nivå 2)", () => {
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { errors = vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { errors.mockRestore(); });

  function setup(world: World) {
    const policy = world.policyGateway("enforce");
    const gateway = new ToolGateway(noDb, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier: new FakeNotifier() } });
    gateway.register(definition("finance", PAYMENT.action, "D"));
    gateway.register(definition("notes", "write", "B"));
    let n = 0;
    const exec = async (actor: Actor, tool: string, action: string, parameters: Record<string, JsonValue>, approval?: unknown) => {
      n += 1;
      return (await gateway.execute({ identity: world.identity(actor), tool_id: tool, action, parameters, idempotency_key: `k-${n}-${Math.random().toString(36).slice(2)}`, ...(approval !== undefined ? { approval } : {}) } as never)) as { ok: boolean; reason?: string };
    };
    return { policy, gateway, exec };
  }

  it("godkjenning kreves / enhet limited / grense overskredet / ingen policy: fire ulike interne koder i journalen, men kun de grove kodene i `ToolResult.reason` (L1 snudd)", async () => {
    const world = makeWorld();
    const { policy, exec } = setup(world);
    const sign = (approver: Actor, amount: number) =>
      world.sign(approver, { tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(amount), requester: ACTORS.bOwner, policy_version: 1, amount, currency: "NOK", target: RECIPIENT });
    const missing = await exec(ACTORS.bOwner, "finance", PAYMENT.action, paymentParams(12_500));
    world.registry.setTrust(TENANT_B, ACTORS.bFin.device, { state: "limited", device_kind_source: "enrollment_ticket", evidence: [] });
    const limited = await exec(ACTORS.bOwner, "finance", PAYMENT.action, paymentParams(12_500), sign(ACTORS.bFin, 12_500));
    world.registry.setTrust(TENANT_B, ACTORS.bFin.device, { state: "trusted", device_kind_source: "enrollment_ticket", evidence: [] });
    const exceeded = await exec(ACTORS.bOwner, "finance", PAYMENT.action, paymentParams(25_000), sign(ACTORS.bFin, 25_000));
    const bare = makeWorld({ policyB: null });
    const noPolicy = await setup(bare).exec(ACTORS.bOwner, "notes", "write", {});
    expect([missing, limited, exceeded, noPolicy].map((r) => r.ok)).toEqual([false, false, false, false]);
    expect([missing.reason, limited.reason, exceeded.reason, noPolicy.reason]).toEqual(["approval_required", "approval_not_authorized", "approval_not_authorized", "action_not_permitted"]);
    for (const result of [missing, limited, exceeded, noPolicy]) {
      expect(FIVE).toContain(result.reason);
      expect(result.reason).not.toMatch(/authority_v2_|class_d_v2_/);
    }
    // journalen (policy-laget) har de fulle kodene, i samme rekkefølge
    const full = policy.auditLog.filter((event) => event.decision === "DENY").map((event) => event.reason);
    expect(full).toEqual(["authority_v2_policy_approval_only", "class_d_v2_approver_device_limited", "class_d_v2_approver_limit_exceeded"]);
    expect(bare.audit.entries.map((entry) => entry.reason)).toEqual(["authority_v2_no_policy_external_tenant"]);
  });

  it("et avslag fra `commit()` (engangs-ID brukt FØR forbruket) er også grovt i `ToolResult.reason`; den fulle koden står i journalen under commit-avgjørelsens ID", async () => {
    const world = makeWorld();
    const { policy, exec } = setup(world);
    const approval = world.sign(ACTORS.bFin, { tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(12_500), requester: ACTORS.bOwner, policy_version: 1, amount: 12_500, currency: "NOK", target: RECIPIENT });
    // engangs-ID-en er allerede brukt når forbruket skjer (en annen forespørsel kom først): verifiseringen er ok, `commit()` avslår
    world.consumer.used.add(approval.nonce);
    const result = await exec(ACTORS.bOwner, "finance", PAYMENT.action, paymentParams(12_500), approval);
    expect(result).toMatchObject({ ok: false, reason: "approval_invalid" });
    const denied = policy.auditLog.filter((event) => event.decision === "DENY");
    expect(denied.map((event) => event.reason)).toEqual(["class_d_v2_nonce_already_used"]);
    // commit-avgjørelsen er en EGEN avgjørelse i journalen (ikke den foreløpige ALLOW-en), og den foreløpige ALLOW-en står der også
    expect(policy.auditLog.map((event) => `${event.decision} ${event.reason}`)).toEqual(["ALLOW class_d_v2_valid_signed_approval_pending_commit", "DENY class_d_v2_nonce_already_used"]);
  });

  it("legacy-avslag er uendret også her (`class_d_missing_approval` i en gateway uten authority v2), og en tillatt handling er ok", async () => {
    const world = makeWorld();
    const policy = world.policyGateway("off");
    const gateway = new ToolGateway(noDb, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier: new FakeNotifier() } });
    gateway.register(definition("finance", PAYMENT.action, "D"));
    const denied = await gateway.execute({ identity: world.identity(ACTORS.bFin), tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(12_500), idempotency_key: "k-legacy-1" } as never);
    expect(denied).toMatchObject({ ok: false, reason: "class_d_missing_approval" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C. veiledning til modellen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("C. explainToolFailure: hver av de fem grove kodene har egen veiledning (ikke fallbacken), og den røper ingen intern årsak", () => {
  it("alle fem gir `retry: never` og en melding som nevner koden men aldri en intern v2-kode; ukjente koder faller fortsatt til fallbacken", () => {
    const messages = new Set<string>();
    for (const code of AUTHORITY_CLIENT_REASONS) {
      const explained = explainToolFailure(code, { tool_id: "finance", action: "submit_payment_intent" });
      expect(explained.retry, code).toBe("never");
      expect(explained.message, code).toContain(code);
      expect(explained.message, code).not.toMatch(/authority_v2_|class_d_v2_|approver_|policy_unreadable|no_policy/);
      expect(explained.message, code).not.toContain("prøv ikke samme kall på nytt i denne turen");
      messages.add(explained.message);
    }
    expect(messages.size).toBe(AUTHORITY_CLIENT_REASONS.length);
    // godkjenning kreves/ugyldig/ikke autorisert: eieren må signere; re-autorisering og policy har hver sin veiledning
    for (const code of ["approval_required", "approval_invalid", "approval_not_authorized"]) expect(explainToolFailure(code).message, code).toContain("signert godkjenning");
    expect(explainToolFailure("reauthorization_required").message).toContain("bekrefter på nytt");
    expect(explainToolFailure("action_not_permitted").message).toContain("Sikkerhetspolicyen");
    // fiks-runde 1 (N11): HVOR eieren retter det (fix_location) er en del av veiledningen: godkjenning -> eierens kontrollsenter, re-autorisering -> en melding til eieren, policyen -> ingen handling modellen kan gjøre
    for (const code of ["approval_required", "approval_invalid", "approval_not_authorized"]) expect(explainToolFailure(code).fix_location, code).toBe("owner_controls");
    expect(explainToolFailure("reauthorization_required").fix_location).toBe("owner_message");
    expect(explainToolFailure("action_not_permitted").fix_location).toBeUndefined();
    // en kode uten egen veiledning faller fortsatt til den generelle forklaringen
    expect(explainToolFailure("a_code_nobody_has_seen").message).toContain("feilet");
  });
});
