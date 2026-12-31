import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalPackJson, compileDraftPack, parseExpertPack, type ExpertPack, type SupportEvaluator } from "../src/expertise-adapter.ts";
import { verificationAtUse, type UseVersion } from "../src/lookup.ts";
import { compileReportDigest } from "../src/projections.ts";
import { claim, draftPack, NOW, type Raw } from "./support/fixtures.ts";

/**
 * WP-EX1: verifikasjonen ved bruk husker utfallet av kompileringskontrollen per innhold (den avhenger ikke av tidspunktet), mens kontrollen av claims (utløp) kjøres ved hvert oppslag.
 */
const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock("../src/verify-gate.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/verify-gate.ts")>();
  return {
    ...actual,
    compileRefusalOf: (...args: Parameters<typeof actual.compileRefusalOf>): ReturnType<typeof actual.compileRefusalOf> => {
      calls.n += 1;
      return actual.compileRefusalOf(...args);
    }
  };
});
beforeEach(() => {
  calls.n = 0;
});

const met: SupportEvaluator = () => ({ met: true, reason: "ok" });

function stored(statement: string): { pack: ExpertPack; version: UseVersion } {
  const draft = draftPack();
  (draft["claims"] as Raw[])[0] = claim("c-001", { statement, valid_until: "2026-12-01" });
  const c = compileDraftPack(draft, { now: NOW });
  if (!c.ok) throw new Error("compile failed");
  const parsed = parseExpertPack(c.pack);
  if (!parsed.ok) throw new Error("parse failed");
  return { pack: parsed.pack, version: { expert_id: "saas-pricing", version_id: "exv1_test", canonical_json: canonicalPackJson(parsed.pack), compile_report_digest: compileReportDigest(c.report) } };
}
const later = new Date("2027-01-05T12:00:00.000Z");
const blocked = { pack_blocked: true, sources: [], items: [] };

describe("verificationAtUse: hva som huskes mellom oppslag", () => {
  it("en avklart kompileringskontroll huskes per innhold; kontrollen av claims kjøres hver gang", () => {
    const gate = verificationAtUse(met);
    const { pack, version } = stored("A fee applies.");
    expect(gate(pack, NOW, version)).toMatchObject({ pack_blocked: false, items: [] });
    expect(gate(pack, later, version).items.map((i) => i.id)).toContain("c-001");
    expect(gate(pack, NOW, version)).toMatchObject({ pack_blocked: false, items: [] });
    expect(calls.n).toBe(1);
  });

  it("annet innhold og annet avtrykk kontrolleres på nytt, og et avslag huskes også", () => {
    const gate = verificationAtUse(met);
    const first = stored("A fee applies.");
    const second = stored("A lower fee applies.");
    gate(first.pack, NOW, first.version);
    expect(gate(second.pack, NOW, second.version).pack_blocked).toBe(false);
    const changed = { ...first.version, compile_report_digest: "x" };
    expect(gate(first.pack, NOW, changed)).toEqual(blocked);
    expect(gate(first.pack, NOW, changed)).toEqual(blocked);
    expect(calls.n).toBe(3);
  });

  it("en kontroll som ikke kunne kjøres, huskes ikke (og slipper aldri gjennom)", () => {
    const gate = verificationAtUse(met);
    const { pack, version } = stored("A fee applies.");
    const broken = { ...version, canonical_json: "{" };
    expect(gate(pack, NOW, broken)).toEqual(blocked);
    expect(gate(pack, NOW, broken)).toEqual(blocked);
    expect(calls.n).toBe(2);
  });

  it("hver port har sin egen hukommelse", () => {
    const { pack, version } = stored("A fee applies.");
    verificationAtUse(met)(pack, NOW, version);
    verificationAtUse(met)(pack, NOW, version);
    expect(calls.n).toBe(2);
  });
});
