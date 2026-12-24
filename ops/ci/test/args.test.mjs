import { describe, expect, it } from "vitest";
import { UsageError, USAGE, parseArgs } from "../lib/args.mjs";

/** WP-OPS2b del B: den strenge argument-parseren. Skrivefeil og tvetydighet er bruksfeil (exit 2), aldri en grønn kjøring av ingenting. */
describe("parseArgs", () => {
  it("standardverdier uten argumenter", () => {
    expect(parseArgs([])).toEqual({ only: [], job: null, evidenceDir: null, event: null, manifest: null, root: null, list: false, json: false, noEvidence: false, help: false });
  });

  it("alle flagg", () => {
    const a = parseArgs(["--only", "a-b,c-d", "--only", "e-f", "--job", "build-test", "--evidence-dir", "x", "--event", "pull_request", "--manifest", "m.json", "--root", "r", "--list", "--json", "--no-evidence", "--help"]);
    expect(a).toEqual({ only: ["a-b", "c-d", "e-f"], job: "build-test", evidenceDir: "x", event: "pull_request", manifest: "m.json", root: "r", list: true, json: true, noEvidence: true, help: true });
  });

  it("--only dedupliserer og bevarer første rekkefølge", () => {
    expect(parseArgs(["--only", "a-b,a-b", "--only", "a-b"]).only).toEqual(["a-b"]);
  });

  it.each([
    [["--onyl", "x"], "ukjent flagg"],
    [["lint"], "uventet argument"],
    [["--only"], "krever en verdi"],
    [["--only", "--json"], "krever en verdi"],
    [["--only", ""], "krever en verdi"],
    [["--only", "a-b,"], "tom port-id"],
    [["--job", "a", "--job", "b"], "to ganger"],
    [["--event", "schedule"], "--event må være"],
    [["--root"], "krever en verdi"]
  ])("%j er en bruksfeil (%s)", (argv, fragment) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(fragment);
  });

  it("USAGE dokumenterer exit-kodene og at uoppfylte forutsetninger aldri gir exit 0", () => {
    for (const code of ["0 =", "1 =", "2 =", "3 ="]) expect(USAGE).toContain(code);
    expect(USAGE).toContain("SKIPPED_UNMET");
    expect(USAGE).toContain("aldri exit 0");
  });
});
