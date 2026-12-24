import { describe, expect, it } from "vitest";
import { credentialLiterals, guardTransport, redactFreeText } from "../src/credential-redaction.ts";

/**
 * WP-SECFIX12: det leverandøren sender (e-post, saker, kommentarer, vedlegg) skrives av utenforstående og kan være stort, så filtreringen må ta lineær tid og tåle stort innhold. Tidsgrensen er romslig (den skal tåle en belastet
 * maskin), men skiller klart mellom lineær og kvadratisk tid ved disse størrelsene.
 */
const BUDGET_MS = 2_000;
const redact = (text: string): string => (redactFreeText({ body: text }) as { body: string }).body;

function timed(text: string): { out: string; took: number } {
  const started = performance.now();
  const out = redact(text);
  return { out, took: performance.now() - started };
}

describe("lange verdier i fritekst behandles i lineær tid", () => {
  const n = 80_000;

  it.each([
    ["mange skilletegn og så et tegn", `token: ${".".repeat(n)}x`, "token: [REDACTED:named_secret]"],
    ["en lang verdi med krøllalfa som ikke er en e-postadresse", `password: a1@${".".repeat(n)}@`, "password: [REDACTED:named_secret]"]
  ])("%s", (_name, text, expected) => {
    const { out, took } = timed(text);
    expect(out).toBe(expected);
    expect(took).toBeLessThan(BUDGET_MS);
  });
});

describe("stort innhold i base64 (et vedlegg)", () => {
  const credential = ["sf12", "kanari", "q7x9k2m4p8z1"].join("-");
  const guarded = async (content: string): Promise<unknown> =>
    (await guardTransport({ invoke: async () => ({ data: { content } }) }, credentialLiterals("SF12_TOKEN", credential)).invoke("a", {}, "c", {} as never)).data;

  it("går uendret gjennom vakten", async () => {
    const content = Buffer.alloc(6_000_000, 7).toString("base64");
    const out = await guarded(content);
    expect(out).toMatchObject({ content: expect.any(String) });
    // Sammenlignet som sannhetsverdi: en feil skal ikke skrive ut millioner av tegn.
    expect((out as { content: string }).content === content).toBe(true);
  });
});
