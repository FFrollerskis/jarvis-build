import { describe, expect, it } from "vitest";
import { requestDigest } from "@jarvis/contracts";
import { MAX_TELEGRAM_MESSAGE_CHARS, buildInformMessage, buildNotifyMessage } from "../src/service.ts";

/** Velformet UTF-16 (ingen ensomme surrogater); `String.prototype.isWellFormed` finnes ikke i prosjektets TS-lib. */
const isWellFormed = (text: string): boolean => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

/**
 * WP-HARD1 (T1b DA-1, `modules/situations/src/service.ts` `sanitizeAndCap`): teksten som FRYSES i `situations.inform_message` (og sendes som `telegram.notify`) ble kuttet på UTF-16-enheter. En emoji nøyaktig ved kuttgrensen ga et ensomt
 * surrogat og `request_digest_invalid:lone_surrogate` i `enforce`. Her: for HVER posisjon rundt grensen er meldingen velformet, innenfor takket, og en `telegram.notify`-forespørsel med den gir en gyldig digest.
 */
const EMOJI = String.fromCodePoint(0x1f600);
const digestOk = (message: string): boolean => {
  try { requestDigest({ tool_id: "telegram", action: "notify", parameters: { message }, tenant_id: "t", person_id: "p" }); return true; } catch { return false; }
};

describe("sanitizeAndCap kutter aldri midt i et surrogatpar", () => {
  it("buildInformMessage: emoji ved HVER posisjon rundt kuttgrensen gir velformet tekst under taket og en gyldig digest", () => {
    const head = buildInformMessage("finance", "high" as never, "inform" as never, "").length;
    const room = MAX_TELEGRAM_MESSAGE_CHARS - head;
    let atBoundary = 0;
    for (let k = room - 6; k <= room + 2; k += 1) {
      const reason = "x".repeat(Math.max(0, k)) + EMOJI + "y".repeat(100);
      const msg = buildInformMessage("finance", "high" as never, "inform" as never, reason);
      expect(isWellFormed(msg), `k=${k}`).toBe(true);
      expect(msg.length).toBeLessThanOrEqual(MAX_TELEGRAM_MESSAGE_CHARS);
      expect(digestOk(msg), `k=${k}`).toBe(true);
      if (msg.endsWith("…") && !msg.slice(0, -1).endsWith("x")) atBoundary += 1;
    }
    expect(atBoundary, "minst én posisjon traff paret nøyaktig ved grensen (ellers tester testen ingenting)").toBeGreaterThan(0);
  });

  it("buildNotifyMessage: samme egenskap (lang tekst med emoji-rekke)", () => {
    for (const extra of [0, 1, 2, 3, 7]) {
      const msg = buildNotifyMessage("x".repeat(MAX_TELEGRAM_MESSAGE_CHARS - 150 + extra) + EMOJI.repeat(80), "finance", "submit_payment_intent");
      expect(isWellFormed(msg), `extra=${extra}`).toBe(true);
      expect(msg.length).toBeLessThanOrEqual(MAX_TELEGRAM_MESSAGE_CHARS);
      expect(digestOk(msg)).toBe(true);
    }
  });

  it("kort tekst er uendret (ingen kutt, ingen «…»)", () => {
    expect(buildInformMessage("finance", "high" as never, "inform" as never, `kort ${EMOJI} tekst`)).toContain(`kort ${EMOJI} tekst`);
  });
});
