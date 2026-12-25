import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { scanForSecrets } from "../src/services/secret-scan.ts";

/**
 * WP-SECFIX14: en privat nøkkel uten avslutning, der overskriften har mellomrom mellom tegnene, redigeres også blant søskenfelt. Overskriften og innholdet er satt sammen ved kjøring og er ingen ekte nøkkel.
 */
const J = (...parts: string[]): string => parts.join("");
const spread = (text: string): string => [...text].join(" ");
const DASHES = "-----";
const LABEL = J("PRIVATE ", "KEY");
const BODY = J("MIIB", "Q".repeat(24));
const HEADERS: ReadonlyArray<[string, string]> = [
  ["mellom bokstavene i BEGIN", J(DASHES, " B E G I N ", LABEL, DASHES)],
  ["mellom strekene", J(spread(DASHES), " B E G I N ", LABEL, " ", spread(DASHES))],
  ["bare mellom strekene foran", J(spread(DASHES), "BEGIN ", LABEL, DASHES)],
  ["linjeskift i BEGIN", J(DASHES, "BE\nGIN ", LABEL, DASHES)],
  ["nullbredde og mellomrom i BEGIN", J(DASHES, "B E", String.fromCodePoint(0x200b), " G I N ", LABEL, DASHES)],
  ["faste mellomrom", J(DASHES, ["B", "E", "G", "I", "N"].join(String.fromCodePoint(0xa0)), " ", LABEL, DASHES)],
  ["hele overskriften spredt", spread(J(DASHES, "BEGIN", LABEL, DASHES))]
];

describe.each(HEADERS)("overskrift med %s", (_name, header) => {
  it("alene", () => {
    const r = scanForSecrets(`${header}\n${BODY}`);
    expect(r.findings).toEqual([{ kind: "private_key", count: 1 }]);
    expect(r.text).not.toContain("QQQQ");
  });

  it("blant søskenfelt: nøkkelen redigeres, de andre feltene står", () => {
    const r = scanStructuredForSecrets({ a: "x", b: `${header}\n${BODY}`, c: "y" });
    expect(JSON.stringify(r.value)).not.toContain("QQQQ");
    expect(r.value).toMatchObject({ a: "x", c: "y" });
    expect(r.findings).toEqual([{ kind: "private_key", count: 1 }]);
  });

  it("i en liste og nøstet", () => {
    const r = scanStructuredForSecrets({ items: ["hei", `${header}\n${BODY}`, { deep: `${header}\n${BODY}`, ok: "ok" }] });
    expect(JSON.stringify(r.value)).not.toContain("QQQQ");
    expect(JSON.stringify(r.value)).toContain('"hei"');
    expect(JSON.stringify(r.value)).toContain('"ok":"ok"');
  });
});

describe("tekst som bare nevner BEGIN er uendret", () => {
  it.each([
    "B E G I N er et ord vi staver",
    "- - - - -\nB E G I N",
    "-- BEGIN transaction; --",
    "----- BEGIN NEW SECTION -----",
    "BEGIN; SELECT 1; COMMIT;"
  ])("%s", (text) => {
    expect(scanForSecrets(text).text).toBe(text);
    expect(scanStructuredForSecrets({ a: "x", b: text }).value).toEqual({ a: "x", b: text });
  });
});
