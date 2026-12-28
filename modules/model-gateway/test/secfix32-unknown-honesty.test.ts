import { describe, expect, it } from "vitest";
import type { ToolExchange, ToolResultMessage } from "@jarvis/provider-adapters";
import { allFailedText, mustReplaceWithFailureText, partialFailureNote, summarizeToolOutcomes } from "../src/tool-honesty.ts";

/**
 * WP-SECFIX32: den faste teksten sier aldri «jeg fikk ikke utført dette» om en skriving med ukjent utfall. Et ukjent utfall er «jeg vet ikke om det ble gjort», en akseptert men ubekreftet handling er «utført, men ikke
 * bekreftet», og et avvik etter kontrollen er «endringen ble ikke slik den skulle» - aldri «utført». Merket settes av den deterministiske forklaringen (`output.outcome`), aldri av modellen.
 */
const result = (name: string, success: boolean, category?: string, outcome?: "unknown" | "unverified" | "mismatch"): ToolResultMessage =>
  ({
    tool_call_id: name, tool_name: name, execution_id: "e", success, at: new Date().toISOString(), trust: "internal",
    output: success ? { ok: true } : { message: "til modellen", retry: "never", ...(outcome !== undefined ? { outcome } : {}) },
    ...(category !== undefined ? { error_category: category } : {})
  }) as ToolResultMessage;
const summary = (...results: ToolResultMessage[]) => summarizeToolOutcomes([{ calls: [], results } as unknown as ToolExchange]);

describe("ukjent utfall i den faste teksten", () => {
  it("alt feilet, ett kall ukjent: «jeg vet ikke om det ble gjort», aldri «jeg fikk ikke utført»", () => {
    const s = summary(result("email__send", false, "tool_failed:tool_timeout", "unknown"));
    expect(mustReplaceWithFailureText(s)).toBe(true);
    const text = allFailedText(s);
    expect(text).toContain("Jeg vet ikke om dette ble gjort");
    expect(text).toContain("email.send: tjenesten svarte ikke");
    expect(text).toContain("sjekk i tjenesten før du prøver igjen");
    expect(text).not.toContain("Jeg fikk ikke utført");
    expect(text).toContain("jeg gjetter ikke");
  });

  it("blandet: den ukjente og den sikre feilen står i hver sin del", () => {
    const text = allFailedText(summary(result("email__send", false, "tool_failed:tool_timeout", "unknown"), result("notion__create_page", false, "tool_failed:notion_http_401")));
    const [unknown, failed] = text.split("\n\n");
    expect(unknown).toContain("Jeg vet ikke om dette ble gjort");
    expect(unknown).toContain("email.send");
    expect(unknown).not.toContain("notion");
    expect(failed).toContain("Dette fikk jeg ikke utført");
    expect(failed).toContain("notion.create_page: tjenesten svarte med feil (kode 401)");
  });

  it("akseptert men ubekreftet: «utført, men ikke bekreftet», aldri «ikke utført»", () => {
    const text = allFailedText(summary(result("docker__restart", false, "postcondition_unverified:readback_failed", "unverified")));
    expect(text).toContain("Dette ble utført, men jeg fikk ikke bekreftet resultatet");
    expect(text).toContain("docker.restart");
    expect(text).not.toContain("Jeg fikk ikke utført");
  });

  it("avvik etter kontrollen: aldri «utført», og sjekk i tjenesten", () => {
    const text = allFailedText(summary(result("docker__restart", false, "postcondition_mismatch", "mismatch")));
    expect(text).toContain("Kontrollen viser at endringen ikke ble slik den skulle - sjekk i tjenesten");
    expect(text).toContain("docker.restart: kontrollen viste et annet resultat");
    expect(text).not.toContain("ble utført");
    expect(text).not.toContain("Jeg fikk ikke utført");
    expect(partialFailureNote(summary(result("calendar__read", true), result("x__y", false, "postcondition_mismatch", "mismatch")))).toContain("Merk: Kontrollen viser at endringen ikke ble slik den skulle");
  });

  it.each(["unknown", "unverified", "mismatch"] as const)("usikkert utfall (%s) peker til «Uavklarte handlinger» én gang", (outcome) => {
    const text = allFailedText(summary(result("email__send", false, "tool_failed:tool_timeout", outcome)));
    expect(text.split("«Uavklarte handlinger»")).toHaveLength(2);
    expect(text).toContain("kan være sperret");
  });

  it("noen lyktes: merknaden skiller ukjent fra feilet", () => {
    const note = partialFailureNote(summary(result("calendar__read", true), result("email__send", false, "tool_failed:outcome_unknown:transport_reset", "unknown"), result("x__y", false, "tool_failed:boom")));
    expect(note).toContain("Jeg vet ikke om dette ble gjort");
    expect(note).toContain("email.send");
    expect(note).toContain("dette feilet og er ikke med i svaret");
    expect(note).toContain("x.y");
    expect(note.indexOf("email.send")).toBeLessThan(note.indexOf("x.y"));
  });

  it("venter på bekreftelse og ett kall ukjent: modellens tekst beholdes, men ukjentmerknaden legges til", () => {
    const s = summary(result("email__send", false, "tool_failed:tool_timeout", "unknown"), { ...result("tasks__create", false), output: { confirmation_required: true } } as ToolResultMessage);
    expect(mustReplaceWithFailureText(s)).toBe(false);
    expect(partialFailureNote(s)).toContain("Jeg vet ikke om dette ble gjort");
  });

  it("uten merke er tekstene uendret", () => {
    const s = summary(result("finance__list", false, "tool_failed:neonomics_http_401"));
    expect(allFailedText(s)).toBe("Jeg fikk ikke utført dette, så jeg har ingen data å svare med - og jeg gjetter ikke:\n- finance.list: tjenesten svarte med feil (kode 401)");
    expect(partialFailureNote(summary(result("calendar__read", true), result("x__y", false, "tool_failed:boom")))).toBe("\n\nMerk: dette feilet og er ikke med i svaret:\n- x.y: feilet (tool_failed:boom)");
    expect(partialFailureNote(summary(result("x__y", false, "tool_failed:boom"), { ...result("t__c", false), output: { confirmation_required: true } } as ToolResultMessage))).toBe("");
  });
});
