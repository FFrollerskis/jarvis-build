import { describe, expect, it } from "vitest";
import { compileRefusalOf } from "../src/verify-gate.ts";
import { compiled } from "./support/compile.ts";
import { draftPack, NOW } from "./support/fixtures.ts";

/** WP-EX4: kontrollen av at kompileringen ikke fjernet noe stenger når den ikke kan kjøres (aldri «ingen innvending»). */
describe("compileRefusalOf", () => {
  const { canonical } = compiled(draftPack());

  it.each([
    ["teksten er ikke JSON", "{"],
    ["teksten er tom", ""]
  ])("%s -> utilgjengelig, aldri godkjent", (_name, canonical_json) => {
    expect(compileRefusalOf({ canonical_json, compile_report_digest: "x" }, NOW)).toEqual({ code: "verification_unavailable", detail: "error", extra: {} });
  });

  it("en lagret tekst uten tilsvarende kompileringsrapport avvises som endret", () => {
    expect(compileRefusalOf({ canonical_json: canonical, compile_report_digest: "x" }, NOW)).toMatchObject({ code: "verification_rejected", detail: "compile_changed" });
  });
});
