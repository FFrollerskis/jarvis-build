import { describe, expect, it } from "vitest";
import { holdsRestrictedContent, type JobContentRow } from "../src/job-content.ts";

/** WP-SECFIX13/15: én avgjørelse for chattens jobbverktøy, leveringene og dagsbriefen. Alle tekstene er syntetiske. */
const HEALTH = "Jeg fikk diagnosen migrene i går.";
type Contract = NonNullable<JobContentRow["contract"]>;
const contract = (prompt: string, goal = "Ukerapport", spaces: string[] = ["personal"]): Contract =>
  ({ goal, allowed_memory_spaces: spaces, input: { data: { prompt }, trust_level: "internal", provenance: "test" } }) as unknown as Contract;
const row = (overrides: Partial<JobContentRow> = {}): JobContentRow => ({ restricted_origin: null, result: null, last_error: null, contract: contract("Lag en rapport om uken"), ...overrides });

describe("holdsRestrictedContent", () => {
  it("en vanlig jobb er ikke begrenset (heller ikke med en vanlig feil eller et vanlig resultat)", () => {
    expect(holdsRestrictedContent(row())).toBe(false);
    expect(holdsRestrictedContent(row({ last_error: "tidsavbrudd mot kalenderen", result: { text: "Rapporten er klar." } }))).toBe(false);
    expect(holdsRestrictedContent(row({ result: { restricted: false }, restricted_origin: "false" }))).toBe(false);
  });

  it.each([
    ["startet fra en begrenset tur", { restricted_origin: "true" }],
    ["merket av executive", { result: { restricted: true } }],
    ["merket av executive (tekstform)", { result: { restricted: "true" } }],
    ["kontrakten (prompten) er særlig sensitiv", { contract: contract(HEALTH) }],
    ["kontrakten gir helse-rommet", { contract: contract("Lag en rapport", "Ukerapport", ["health"]) }],
    ["feilen er særlig sensitiv", { last_error: HEALTH }],
    ["resultatet er særlig sensitivt", { result: { text: HEALTH } }]
  ] as Array<[string, Partial<JobContentRow>]>)("%s", (_name, overrides) => {
    expect(holdsRestrictedContent(row(overrides))).toBe(true);
  });

  it("en rad som ikke kan klassifiseres, kaster (leveringen frigir den da, dagsbriefen holder den tilbake)", () => {
    expect(() => holdsRestrictedContent(row({ contract: { goal: "x", allowed_memory_spaces: ["personal"] } as unknown as Contract }))).toThrow();
  });
});
