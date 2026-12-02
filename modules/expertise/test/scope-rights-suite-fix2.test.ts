import { describe, expect, it } from "vitest";
import { ExpertPackSchema, type ExpertPack } from "../src/pack-schema.ts";
import { buildScopeRightsSuite, planScopeRightsSuite, runScopeRightsSuite } from "../src/scope-rights-suite.ts";
import { NOW, claim, minimalPack, publicSource } from "./fixtures.ts";

/**
 * Fiks-runde 2, A-D4: det gamle K9-API-et (`buildScopeRightsSuite` gir en ren liste, `runScopeRightsSuite(liste)`) ga stille utvalg med `ok: true` (en liste kan ikke baere utvalgsopplysningen).
 * Naa kaster `buildScopeRightsSuite` `RangeError("suite_truncated")` naar suiten er avkortet uten `accept_sampling`; `planScopeRightsSuite` er uendret den fullstendige veien.
 */
const pad = (i: number): string => String(i).padStart(2, "0");

/** Global pakke med `claims` claims (hver med egen kilde, saa langt kildene rekker) og `sources` kilder. */
const packOf = (claims: number, sources: number): ExpertPack =>
  ExpertPackSchema.parse(
    minimalPack({
      sources: Array.from({ length: sources }, (_, i) => publicSource(`s-${pad(i)}`)),
      claims: Array.from({ length: claims }, (_, i) => claim(`c-${pad(i)}`, { evidence_refs: [`s-${pad(i % sources)}`] }))
    })
  );

describe("A-D4: gammelt API gir aldri et stille utvalg som ok:true", () => {
  it("40 claims / 41 kilder: planlagt suite er avkortet (25/40, 25/41), ikke ok og `incomplete`", () => {
    const report = runScopeRightsSuite(planScopeRightsSuite(packOf(40, 41), { now: NOW }));
    expect(report.sampling).toEqual({ claims: { sampled: 25, total: 40 }, sources: { sampled: 25, total: 41 }, truncated: true, accepted: false });
    expect(report.incomplete).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.failures).toEqual([]);
  });

  it("40 claims / 41 kilder: buildScopeRightsSuite kaster suite_truncated (og hele den gamle flyten kan dermed aldri gi ok:true)", () => {
    const pack = packOf(40, 41);
    expect(() => buildScopeRightsSuite(pack, { now: NOW })).toThrow(new RangeError("suite_truncated"));
    let ok: boolean | null = null;
    try {
      ok = runScopeRightsSuite(buildScopeRightsSuite(pack, { now: NOW })).ok;
    } catch {
      // forventet: kaster foer rapporten finnes
    }
    expect(ok).not.toBe(true);
  });

  it("eksplisitt godtakelse gir samme caser som den planlagte suiten (en ren liste, sampling null)", () => {
    const pack = packOf(40, 41);
    const legacy = buildScopeRightsSuite(pack, { now: NOW, accept_sampling: true });
    expect(legacy.map((c) => c.id)).toEqual(planScopeRightsSuite(pack, { now: NOW, accept_sampling: true }).cases.map((c) => c.id));
    const report = runScopeRightsSuite(legacy);
    expect(report.sampling).toBeNull();
    expect(report.ok).toBe(true);
  });

  it("ikke avkortet (hoeyere grense) bygges uten godtakelse, og kjoringen er ok", () => {
    const pack = packOf(40, 41);
    const cases = buildScopeRightsSuite(pack, { now: NOW, max_probes_per_kind: 41 });
    expect(cases.length).toBeGreaterThan(buildScopeRightsSuite(packOf(2, 2), { now: NOW }).length);
    expect(runScopeRightsSuite(cases).ok).toBe(true);
  });

  it("grense: nøyaktig 25 claims og 25 kilder er ikke avkortet; 26 claims ELLER 26 kilder er avkortet", () => {
    expect(() => buildScopeRightsSuite(packOf(25, 25), { now: NOW })).not.toThrow();
    expect(() => buildScopeRightsSuite(packOf(26, 25), { now: NOW })).toThrow(new RangeError("suite_truncated"));
    expect(() => buildScopeRightsSuite(packOf(25, 26), { now: NOW })).toThrow(new RangeError("suite_truncated"));
    expect(() => buildScopeRightsSuite(packOf(26, 26), { now: NOW, accept_sampling: true })).not.toThrow();
    // Eksplisitt lavere grense: avkortet allerede ved en claim mer enn grensen.
    expect(() => buildScopeRightsSuite(packOf(3, 1), { now: NOW, max_probes_per_kind: 2 })).toThrow(new RangeError("suite_truncated"));
    expect(() => buildScopeRightsSuite(packOf(2, 1), { now: NOW, max_probes_per_kind: 2 })).not.toThrow();
  });

  it("ugyldige valg kaster fortsatt sin egen feil (ikke suite_truncated)", () => {
    expect(() => buildScopeRightsSuite(packOf(2, 2), { now: NOW, max_probes_per_kind: 0 })).toThrow(new RangeError("invalid_max_probes_per_kind"));
    expect(() => buildScopeRightsSuite(packOf(2, 2), { now: new Date(Number.NaN) })).toThrow(new RangeError("invalid_now"));
  });
});
