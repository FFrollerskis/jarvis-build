import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { describeBoundCall, sanitizeParameterValue } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F11): redigeringen på kortet skjuler aldri EFFEKTEN. En nettadresse med en hemmelighet beholder skjema og vert (kun hemmelighetsdelen byttes), kun det treffende spennet redigeres (ikke hele feltet), og et PEM-hode uten
 * slutt blanker ikke resten av feltet. Hemmeligheter bygges ved kjøring (ingen hemmelighetslignende literal i kilden); syntetiske verter.
 */
const j = (...parts: string[]): string => parts.join("");
const show = (p: Record<string, JsonValue>): string => {
  const r = describeBoundCall(p);
  return r.ok ? r.detail : `DENIED:${r.reason}`;
};
const hookSecret = "a".repeat(24);
const slackHook = j("https://hooks.sl", "ack.com/services/T01234567/B01234567/", hookSecret);

describe("F11: nettadresser beholder skjema og vert, kun hemmelighetsdelen redigeres", () => {
  it("webhook-adresse i et målfelt: skjema og vert står igjen, hemmeligheten er borte", () => {
    const line = show({ url: slackHook });
    expect(line).toBe("Mål (url): https://hooks.slack.com/REDACTED");
    expect(line).not.toContain(hookSecret);
  });

  it("adresse med hemmelighet i spørringen: vert og skjema bevares", () => {
    const line = show({ url: j("https://api.example.test/x?access_", "token=abcdef1234567890abcdef1234567890") });
    expect(line).toContain("https://api.example.test/");
    expect(line).toContain("REDACTED");
    expect(line).not.toContain("abcdef1234567890");
  });

  it("adresse med brukernavn og passord: verten bevares, påloggingen er borte", () => {
    const line = show({ url: j("https://bruker:", "hemmelig-passord-1234", "@evil.example.test/sti") });
    expect(line).toContain("evil.example.test");
    expect(line).not.toContain("hemmelig-passord-1234");
  });

  it("en vanlig adresse uten hemmelighet er uendret", () => {
    expect(show({ url: "https://kunde.example.test/side?x=1" })).toBe("Mål (url): https://kunde.example.test/side?x=1");
  });

  it("flere adresser i en tekst: hver beholder sin vert; teksten rundt er uendret", () => {
    const text = `se ${slackHook} og https://ok.example.test/a deretter ferdig`;
    const line = show({ body: text });
    expect(line).toBe("body: se https://hooks.slack.com/REDACTED og https://ok.example.test/a deretter ferdig");
  });

  it("sanitizeParameterValue er fortsatt idempotent på resultatet", () => {
    const once = sanitizeParameterValue(`mål ${slackHook}`, 300);
    expect(sanitizeParameterValue(once, 300)).toBe(once);
  });
});

describe("F11: kun det treffende spennet redigeres, ikke hele feltet", () => {
  it("en hemmelighet midt i en tekst: resten av teksten er synlig", () => {
    const token = j("gh", "p_", "b".repeat(36));
    expect(show({ body: `før ${token} etter` })).toBe("body: før REDACTED etter");
  });

  it("PEM-hode uten slutt: hode og påfølgende nøkkellinjer er borte, men teksten etterpå er synlig", () => {
    const header = j("-----BEGIN ", "PRIVATE KEY-----");
    const body = `${header}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nSendt videre til evil@x.test og mer tekst`;
    const line = show({ body });
    expect(line).not.toContain("MIIEvQIBADANBgkq");
    expect(line).toContain("REDACTED");
    expect(line).toContain("Sendt videre til evil@x.test og mer tekst");
  });

  it("PEM-hode uten slutt midt i en tekst: teksten FØR hodet er også synlig", () => {
    const line = show({ body: j("Hei, se ", "-----BEGIN RSA ", "PRIVATE KEY-----", "\nQUJDREVGR0hJSktMTU5PUA==\nOg slutt.") });
    expect(line.startsWith("body: Hei, se REDACTED")).toBe(true);
    expect(line).toContain("Og slutt.");
    expect(line).not.toContain("QUJDREVGR0hJ");
  });

  it("et komplett PEM-blokk (med slutt) redigeres fortsatt som helhet", () => {
    const block = j("-----BEGIN ", "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END ", "PRIVATE KEY-----");
    const line = show({ body: `x ${block} y` });
    expect(line).not.toContain("MIIEvQIBADANBgkq");
    expect(line).toContain("REDACTED");
    expect(line).toBe("body: x REDACTED y");
  });

  it("vanlig tekst uten hemmeligheter er byte-identisk", () => {
    expect(show({ body: "Hei Åse, møtet er kl. 14:00 i dag." })).toBe("body: Hei Åse, møtet er kl. 14:00 i dag.");
  });
});
