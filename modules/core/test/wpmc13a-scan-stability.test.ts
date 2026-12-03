import { describe, expect, it } from "vitest";
import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_ACTOR_KINDS, SECURITY_ALERT_REASON_CODES, SECURITY_DETAIL_CHANNELS, SECURITY_DETAIL_TARGET_KINDS, SECURITY_EVENT_ACTIONS, SECURITY_EVENT_REASONS, SECURITY_EVENT_SOURCES,
  SECURITY_RATE_LIMIT_CLASSES, SECURITY_RISK_LEVELS, SECURITY_RULE_IDS, SecurityEventSchema, securityRefRunLengthOk, type SecurityEvent
} from "@jarvis/contracts";
import { clipRedacted, scanForSecrets, scanStructuredForSecrets } from "../src/index.ts";

/**
 * WP-MC13a K2/K5: alle lukkede verdier og gyldige formelle verdier i hendelsen er STABILE under den sentrale hemmelighetsskanneren (`scanForSecrets`/`scanStructuredForSecrets`/`clipRedacted` endrer dem ikke og finner ingenting). Det er kravet «`clipRedacted`-
 * kompatibelt»: en gyldig hendelse blir aldri avvist eller redigert av skanneren (en falsk positiv ville vært et stille tap av et sikkerhetssignal), mens et ekte token i et referansefelt fanges (`secret_detected` i recorderen, bevist i `wpmc13a-recorder`).
 */
const stable = (value: string): void => {
  expect(scanForSecrets(value).findings, `scanForSecrets: ${value}`).toEqual([]);
  expect(scanForSecrets(value).text, value).toBe(value);
  expect(clipRedacted(value, 1_000), value).toBe(value);
};

describe("lukkede vokabularer er skanner-stabile", () => {
  for (const [name, values] of [
    ["action", SECURITY_EVENT_ACTIONS], ["risk", SECURITY_RISK_LEVELS], ["reason", SECURITY_EVENT_REASONS], ["source", SECURITY_EVENT_SOURCES], ["actor_kind", SECURITY_ACTOR_KINDS],
    ["rate_limit_class", SECURITY_RATE_LIMIT_CLASSES], ["intent", MINIMUM_RESPONSE_INTENTS], ["rule_id", SECURITY_RULE_IDS], ["alert_reason", SECURITY_ALERT_REASON_CODES],
    ["channel", SECURITY_DETAIL_CHANNELS], ["target_kind", SECURITY_DETAIL_TARGET_KINDS]
  ] as const) {
    it(`${name}: ingen verdi endres eller flagges`, () => {
      for (const v of values) stable(v);
    });
  }
});

describe("gyldige referanser, tider og detalj er skanner-stabile", () => {
  const refs = ["p-0001", "d-0001", "t-org-a", "service_x", "tenant.a:b", "9f8e7d6c-1111-4222-8333-444455556666", "0af7651916cd43dd8448eb211c80319c", "task:abc.1", "corr-0001", "p-secretresolutionanomaly", "audit-verifier"];
  it("referanser og korrelasjons-id-er", () => {
    for (const r of refs) {
      stable(r);
      expect(securityRefRunLengthOk(r), r).toBe(true); // og kontrakten godtar dem (kjørelengde-regelen)
    }
    // lange rekker: skanneren tar dem ikke (ingen falsk positiv), men kontrakten avviser dem (kjørelengde-regelen er en egen, uavhengig sperre)
    for (const r of ["a".repeat(100), "a".repeat(128), `${"b".repeat(60)}-${"c".repeat(60)}`]) {
      stable(r);
      expect(securityRefRunLengthOk(r), r.slice(0, 8)).toBe(false);
    }
  });

  it("tidspunkt, UUID og valuta", () => {
    for (const v of ["2026-12-03T06:00:00.000Z", "11111111-1111-4111-8111-111111111111", "00000000-0000-0000-0000-000000000000", "NOK", "EUR", "phone", "pc"]) stable(v);
  });

  it("en full gyldig hendelse (alle valgfrie felt) gir ingen funn i den strukturerte skanneren, og er uendret", () => {
    const event: SecurityEvent = {
      schema_version: 1, event_id: "11111111-1111-4111-8111-111111111111", scope: { kind: "org", tenant_id: "t-org-a" }, actor: { kind: "person", ref: "p-0001" }, device_ref: "d-0001",
      action: "finance.threshold", risk: "high", reason: "threshold_exceeded", source: "finance_gateway", occurred_at: "2026-12-03T06:00:00.000Z", correlation_id: "0af7651916cd43dd8448eb211c80319c",
      detail: { attempts: 3, window_seconds: 600, limit_class: "class_d", channel: "web", target_kind: "payee", target_ref: "x-1", suppressed_count: 2, amount_minor: 1_500_000, currency: "NOK", device_kind: "phone" }
    };
    expect(SecurityEventSchema.parse(event)).toEqual(event);
    const scanned = scanStructuredForSecrets(event);
    expect(scanned.findings).toEqual([]);
    expect(scanned.value).toBe(event); // uendret (samme referanse når det ikke er funn)
  });

  it("hver handling i en full hendelse er skanner-stabil (ingen handling gir et falskt treff)", () => {
    for (const action of SECURITY_EVENT_ACTIONS) {
      const event = { schema_version: 1, event_id: "11111111-1111-4111-8111-111111111111", scope: { kind: "platform" }, actor: { kind: "service", ref: `svc-${action.replace(/[^a-z]/g, "")}` }, action, risk: "medium", reason: "other", source: "watchdog", occurred_at: "2026-12-03T06:00:00.000Z", correlation_id: "c-1" };
      expect(scanStructuredForSecrets(event).findings, action).toEqual([]);
    }
  });
});

describe("kontroll: ekte token-former i et referansefelt fanges (skanneren er virksom her)", () => {
  const tokens = [["ghp", "_", "A1b2C3d4E5".repeat(4)].join(""), ["AKIA", "IOSFODNN7EXAMPLE"].join(""), ["xoxb", "-", "1234567890", "-", "abcdefghijklmnop"].join("")];
  it("hvert token gir et funn både som ren tekst og i en hendelse", () => {
    for (const token of tokens) {
      expect(scanForSecrets(token).findings.length, token.slice(0, 6)).toBeGreaterThan(0);
      const event = { schema_version: 1, event_id: "11111111-1111-4111-8111-111111111111", scope: { kind: "org", tenant_id: "t" }, actor: { kind: "person", ref: token }, action: "class_d.deny", risk: "low", reason: "other", source: "policy_gateway", occurred_at: "2026-12-03T06:00:00.000Z", correlation_id: "c" };
      // to uavhengige stopp: kjørelengde-regelen i kontrakten (lange rekker avvises) og skanneren (kjente token-former). Et kort token (AKIA..., xoxb-...) har gyldig form, og det er skanneren som stopper det.
      expect(SecurityEventSchema.safeParse(event).success, `form ${token.slice(0, 6)}`).toBe(securityRefRunLengthOk(token));
      expect(scanStructuredForSecrets(event).findings.length, token.slice(0, 6)).toBeGreaterThan(0);
    }
  });
});
