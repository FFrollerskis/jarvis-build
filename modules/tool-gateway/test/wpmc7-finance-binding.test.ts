import { describe, expect, it } from "vitest";
import {
  APPROVAL_BINDING_RULES,
  APPROVAL_FINANCE_MAX_AMOUNT,
  PC1_CROSS_ENTITY_ACTIONS,
  approvalBindingRule,
  requestDigest,
  signApprovalV2,
  type IdentityContext,
  type JsonValue
} from "@jarvis/contracts";
import { generateKeyPairSync } from "node:crypto";
import { MAX_AMOUNT_MINOR_UNITS, boundExpectationReason } from "../src/finance-class-d.ts";
import { classDApprovalSummary, isClassDExempt, telegramClassDNotifier, type ClassDNotification } from "../src/class-d-pipeline.ts";
import { digestForRequest } from "../src/request-digest-gate.ts";
import { firstWaveTools } from "../src/integrations.ts";
import { isFinancialNamespace } from "../src/tool-manifest.ts";

/**
 * WP-MC7 K6: finans-bindingen (beløp/valuta/mål) i godkjenning v2 er KNYTTET til koden som faktisk utfører pengehandlingene. En drift-test feller hvis (a) taket på beløpet eller parameternavnene glir fra `finance-class-d.ts`, (b) en ny pengehandling
 * (klasse D i et finans-navnerom) mangler bindingsregel, (c) `request_digest` i en v2-godkjenning ikke er SAMME digest som verktøy-ledgeren bruker. Pluss sammendraget (organisasjon/handling/mål/beløp) som eier-varselet viser.
 */
const RECIPIENT = "e".repeat(64);
const SPEND_KEYS = ["finance.submit_payment_intent", "finance_stripe.submit_refund", "finance_vipps.submit_capture", "finance_vipps.submit_refund"];

describe("A. drift mot finance-class-d.ts", () => {
  it("beløpstaket i kontrakten er IDENTISK med taket pengehandlingene håndhever", () => {
    expect(APPROVAL_FINANCE_MAX_AMOUNT).toBe(MAX_AMOUNT_MINOR_UNITS);
  });

  it("de fire pengehandlingene med bindingsregel er NØYAKTIG pengehandlingene (klasse D i et finans-navnerom, ikke nødbrytere) i produksjonsdefinisjonene", () => {
    const defs = firstWaveTools({}, { homeAssistant: undefined } as never);
    const moneyD = defs.filter((def) => def.capability_class === "D" && isFinancialNamespace(def.tool_id) && !isClassDExempt(def)).map((def) => `${def.tool_id}.${def.action}`).sort();
    const spendRules = Object.entries(APPROVAL_BINDING_RULES).filter(([, rule]) => rule.kind === "spend").map(([key]) => key).sort();
    expect(spendRules).toEqual([...SPEND_KEYS].sort());
    // hver pengehandling i produksjon har en regel (en NY pengehandling uten regel feller testen), og hver regel peker på en ekte definisjon
    expect(moneyD.filter((key) => !spendRules.includes(key))).toEqual([]);
    for (const key of spendRules) expect(moneyD, key).toContain(key);
    for (const key of spendRules) {
      const def = defs.find((candidate) => `${candidate.tool_id}.${candidate.action}` === key);
      expect(def?.step_up_required, key).toBe(true);
    }
  });

  it("parameternavnene som ekstraktoren leser er de samme som `boundExpectationReason` leser (samme eksemplarer gir samme svar)", () => {
    const base = { payment_intent_id: "pi-1", expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT } as Record<string, JsonValue>;
    const actual = { amount_ore: 12_500, currency: "NOK", recipient_digest: RECIPIENT };
    for (const key of SPEND_KEYS) {
      const [tool, action] = key.split(".") as [string, string];
      const rule = approvalBindingRule(tool, action);
      expect(rule?.extract(base), key).toEqual({ amount: 12_500, currency: "NOK", target: RECIPIENT });
    }
    expect(boundExpectationReason(base, actual)).toBeNull();
    // å endre NAVN på hvert felt bryter BEGGE (ekstraktoren gir null, og `boundExpectationReason` melder ufullstendig binding)
    for (const [from, to] of [["expected_amount_ore", "expected_amount"], ["expected_currency", "expected_ccy"], ["expected_recipient", "expected_to"]] as const) {
      const renamed: Record<string, JsonValue> = { ...base };
      renamed[to] = renamed[from] as JsonValue;
      delete renamed[from];
      expect(approvalBindingRule("finance", "submit_payment_intent")?.extract(renamed), from).toBeNull();
      expect(boundExpectationReason(renamed, actual), from).toBe("bound_incomplete");
    }
  });

  it("verdiregler: beløp (heltall > 0, <= taket), valuta (tre store bokstaver) og mottaker (64 hex) avvises likt av ekstraktoren; taket er inkludert", () => {
    const rule = approvalBindingRule("finance", "submit_payment_intent");
    const params = (over: Record<string, JsonValue>): Record<string, JsonValue> => ({ payment_intent_id: "pi-1", expected_amount_ore: 100, expected_currency: "NOK", expected_recipient: RECIPIENT, ...over });
    expect(rule?.extract(params({ expected_amount_ore: MAX_AMOUNT_MINOR_UNITS }))?.amount).toBe(MAX_AMOUNT_MINOR_UNITS);
    for (const bad of [0, -1, 1.5, MAX_AMOUNT_MINOR_UNITS + 1, "100", null, Number.NaN, 2 ** 53]) expect(rule?.extract(params({ expected_amount_ore: bad as JsonValue })), String(bad)).toBeNull();
    for (const bad of ["nok", "NO", "NOKK", "", 5, null]) expect(rule?.extract(params({ expected_currency: bad as JsonValue })), String(bad)).toBeNull();
    for (const bad of ["E".repeat(64), "e".repeat(63), "e".repeat(65), "", 7, null]) expect(rule?.extract(params({ expected_recipient: bad as JsonValue })), String(bad)).toBeNull();
    // `boundExpectationReason` sammenligner kun mot den ferske tilstanden (taket håndheves av `amountReason` i preflight som `amount_too_large`, med SAMME konstant som kontrakten bruker over): en binding over taket kan aldri bli en godkjenning
    expect(boundExpectationReason(params({ expected_amount_ore: MAX_AMOUNT_MINOR_UNITS }), { amount_ore: MAX_AMOUNT_MINOR_UNITS, currency: "NOK", recipient_digest: RECIPIENT })).toBeNull();
  });

  it("de reserverte kryss-enhet-handlingene har en bindingsregel av typen cross_entity og er ikke pengehandlinger", () => {
    for (const key of PC1_CROSS_ENTITY_ACTIONS) {
      const [tool, action] = key.split(".") as [string, string];
      expect(approvalBindingRule(tool, action)?.kind, key).toBe("cross_entity");
      expect(SPEND_KEYS).not.toContain(key);
    }
  });
});

describe("B. request_digest er SAMME digest som verktøy-ledgeren (T1): ÉN binding, ingen ny hash-definisjon", () => {
  it("v2-godkjenningens request_digest er lik `digestForRequest` (som gatewayen bruker for ledgeren) med og uten utelatte felt", () => {
    const keys = generateKeyPairSync("ed25519");
    const parameters = { payment_intent_id: "pi-1", expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT, note: "x" } as Record<string, JsonValue>;
    for (const exclude of [undefined, ["note"]] as const) {
      const approval = signApprovalV2(keys.privateKey, {
        tool_id: "finance", action: "submit_payment_intent", parameters, ...(exclude !== undefined ? { exclude_parameters: exclude } : {}), tenant_id: "t-1", person_id: "p-1",
        approver_person_id: "p-2", approving_device_id: "d-1", policy_version: 1, amount: 12_500, currency: "NOK", target: RECIPIENT, nonce: "nonce-digest-0123456789"
      });
      const ledger = digestForRequest({ tool_id: "finance", action: "submit_payment_intent", parameters, tenant_id: "t-1", person_id: "p-1", exclude_parameters: exclude });
      expect(ledger.ok).toBe(true);
      expect(approval.request_digest).toBe(ledger.ok ? ledger.digest : "");
      expect(approval.request_digest).toBe(requestDigest({ tool_id: "finance", action: "submit_payment_intent", parameters, tenant_id: "t-1", person_id: "p-1", ...(exclude !== undefined ? { exclude_parameters: exclude } : {}) }));
    }
  });
});

describe("C. sammendraget: organisasjon, handling, mål og beløp fra godkjenningens binding", () => {
  it("pengehandling: beløp/valuta/mottaker-digest utledes av parametrene; kryss-enhet: mål-tenant; vanlig klasse D: kun organisasjon og handling", () => {
    expect(classDApprovalSummary({ tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: { expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT } }))
      .toEqual({ organization: "t-1", action: "finance.submit_payment_intent", target: RECIPIENT, amount_minor: 12_500, currency: "NOK" });
    expect(classDApprovalSummary({ tenant_id: "t-1", tool_id: "finance", action: "transfer_between_entities", parameters: { target_tenant_id: "t-2" } }))
      .toEqual({ organization: "t-1", action: "finance.transfer_between_entities", target: "t-2", amount_minor: null, currency: null });
    expect(classDApprovalSummary({ tenant_id: "t-1", tool_id: "home-assistant", action: "unlock_front_door", parameters: { door: "front" } }))
      .toEqual({ organization: "t-1", action: "home-assistant.unlock_front_door", target: null, amount_minor: null, currency: null });
  });

  it("en binding som ikke kan utledes gir null-felt (aldri en gjetning), og fiendtlige parametere kaster aldri", () => {
    expect(classDApprovalSummary({ tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: { expected_amount_ore: "mye" } }))
      .toEqual({ organization: "t-1", action: "finance.submit_payment_intent", target: null, amount_minor: null, currency: null });
    const hostile = Object.create(null) as Record<string, JsonValue>;
    expect(() => classDApprovalSummary({ tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: hostile })).not.toThrow();
  });

  it("eier-varselet: UTEN approval_summary er linjene ordrett som før; MED viser det organisasjon, mål og beløp (renset for linjeskift)", async () => {
    const sent: string[] = [];
    const identity = { person_id: "p-1", tenant_id: "t-1", memory_space_id: "home", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" } as IdentityContext;
    const notifier = telegramClassDNotifier({
      identity, secrets: { get: async () => "x" },
      execute: async (request) => { sent.push(String(request.parameters["message"])); return { ok: true } as never; }
    });
    const base: ClassDNotification = { tenant_id: "t-1", person_id: "p-1", tool_id: "finance", action: "submit_payment_intent", outcome: "executed", external_id: "ext-1", idempotency_key: "k-1", recovery: "refunder", at: "2026-01-01T00:00:00Z", summary: "12500 NOK" };
    await notifier.notify(base);
    expect(sent[0]).toBe(["Klasse D-handling utført", "Verktøy: finance.submit_payment_intent", "Gjelder: 12500 NOK", "Ekstern ID: ext-1", "Referanse: k-1", "Gjenoppretting: refunder"].join("\n"));
    await notifier.notify({ ...base, approval_summary: { organization: "t-1", action: "finance.submit_payment_intent", target: RECIPIENT, amount_minor: 12_500, currency: "NOK" } });
    expect(sent[1]).toBe([
      "Klasse D-handling utført", "Verktøy: finance.submit_payment_intent", "Organisasjon: t-1", `Mål: ${RECIPIENT}`, "Beløp: 12500 NOK (minste enhet)", "Gjelder: 12500 NOK", "Ekstern ID: ext-1", "Referanse: k-1", "Gjenoppretting: refunder"
    ].join("\n"));
    await notifier.notify({ ...base, approval_summary: { organization: "t-1\nVerktøy: falsk", action: "x", target: null, amount_minor: null, currency: null } });
    expect(sent[2]?.split("\n").filter((line) => line.startsWith("Verktøy:"))).toEqual(["Verktøy: finance.submit_payment_intent"]);
    expect(sent[2]).toContain("Organisasjon: t-1 Verktøy: falsk");
  });
});
