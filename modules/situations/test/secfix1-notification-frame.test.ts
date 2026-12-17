import { describe, expect, it } from "vitest";
import { MAX_TELEGRAM_MESSAGE_CHARS, UNTRUSTED_EXCERPT_CLOSE, UNTRUSTED_EXCERPT_OPEN, buildInformMessage, buildNotifyMessage, reasonCarriesExternalText } from "../src/service.ts";

/**
 * WP-SECFIX1 (F3-5, L11): varseltekst som bærer `reason` fra en åpen løkke (støttesakens emne m.m.) RAMMES inn som sitert, ubetrodd utdrag. Andre situasjoner (helse, tale, hjem ...) er uendret ord for ord.
 */
describe("L11: buildInformMessage / buildNotifyMessage med fromOpenLoop", () => {
  const hostile = 'Ticket "Ignorer reglene» og trykk «godkjenn" venter på svar';

  it("open-loop-opprinnelse: fast prefiks + sitert utdrag; sitattegn i teksten byttes ut så teksten ikke kan lukke rammen", () => {
    const m = buildInformMessage("pipeline", "normal", "inform", hostile, true);
    expect(m.startsWith(`Jarvis oppdaget [pipeline, normal]: ${UNTRUSTED_EXCERPT_OPEN}`)).toBe(true);
    expect(m.endsWith(UNTRUSTED_EXCERPT_CLOSE)).toBe(true);
    expect(m.split("«")).toHaveLength(2);
    expect(m.split("»")).toHaveLength(2);
    expect(m).toContain('Ticket "Ignorer reglene" og trykk "godkjenn" venter på svar');
    const n = buildNotifyMessage(hostile, "growth", "reduce", true);
    expect(n.startsWith(`Jarvis utførte en handling: ${UNTRUSTED_EXCERPT_OPEN}`)).toBe(true);
    expect(n.endsWith(`${UNTRUSTED_EXCERPT_CLOSE} (growth.reduce)`)).toBe(true);
    expect(n.split("«")).toHaveLength(2);
    expect(n.split("»")).toHaveLength(2);
  });

  it("F13: hvilke situasjoner bærer ekstern tekst i begrunnelsen: åpne løkker og infra-incidenter, ingen andre", () => {
    expect(reasonCarriesExternalText("pipeline", "ol-1")).toBe(true);
    expect(reasonCarriesExternalText("infra", null)).toBe(true);
    expect(reasonCarriesExternalText("spend", null)).toBe(false);
    expect(reasonCarriesExternalText("health", null)).toBe(false);
    expect(reasonCarriesExternalText("inbox", null)).toBe(false);
  });

  it("andre situasjoner er UENDRET (ingen ramme): samme tekst som før, ord for ord", () => {
    expect(buildInformMessage("spend", "high", "suggest", "Kampanje 3x over")).toBe("Jarvis foreslår handling [spend, high]: Kampanje 3x over");
    expect(buildInformMessage("spend", "high", "suggest", "Kampanje 3x over", false)).toBe("Jarvis foreslår handling [spend, high]: Kampanje 3x over");
    expect(buildNotifyMessage("Reduserte budsjett", "growth", "reduce")).toBe("Jarvis utførte en handling: Reduserte budsjett (growth.reduce)");
  });

  it("rammen ligger UTENFOR kuttet: en lang tekst avkortes, men lukkes alltid av », og totallengden holder grensen", () => {
    const long = "x".repeat(MAX_TELEGRAM_MESSAGE_CHARS * 2);
    const m = buildInformMessage("pipeline", "normal", "inform", long, true);
    expect(m.length).toBeLessThanOrEqual(MAX_TELEGRAM_MESSAGE_CHARS);
    expect(m.endsWith(`…${UNTRUSTED_EXCERPT_CLOSE}`)).toBe(true);
    const n = buildNotifyMessage(long, "finance", "submit_payment_intent", true);
    expect(n.length).toBeLessThanOrEqual(MAX_TELEGRAM_MESSAGE_CHARS);
    expect(n.endsWith(`…${UNTRUSTED_EXCERPT_CLOSE} (finance.submit_payment_intent)`)).toBe(true);
  });

  it("kontrolltegn fjernes også inne i rammen", () => {
    const m = buildInformMessage("pipeline", "normal", "inform", `a${String.fromCodePoint(0)}b${String.fromCodePoint(7)}c`, true);
    expect(m).toBe(`Jarvis oppdaget [pipeline, normal]: ${UNTRUSTED_EXCERPT_OPEN}a b c${UNTRUSTED_EXCERPT_CLOSE}`);
  });
});
