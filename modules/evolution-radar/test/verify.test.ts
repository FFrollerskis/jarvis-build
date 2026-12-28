import { describe, expect, it } from "vitest";
import { RADAR_PRIMARY_STATUSES, type RadarFacts, type RadarPrimaryEvidence, type RadarPrimaryStatus } from "@jarvis/contracts";
import { examineRadarDocument, isFromPrimary, primaryEvidence, primarySourceVerifier, radarEvidenceReady, verifyAgainstPrimary, type RadarDocument } from "../src/index.ts";

/** WP-EV3: primærkilde-verifikatoren er en ren funksjon. Tabellen dekker alle fire utfall. */
const facts = (f: RadarFacts): RadarFacts => f;
const advisory = (extra: RadarFacts = {}): RadarFacts => facts({ ecosystem: "npm", package: "p", advisory_id: "GHSA-aaaa-bbbb-cccc", ...extra });
const release = (version: string, pkg = "p", ecosystem = "npm"): RadarFacts => facts({ ecosystem, package: pkg, version });

const npmPrimary = (claims: RadarFacts[], truncated = false): RadarPrimaryEvidence => ({ ecosystem: "npm", claims, truncated });

interface Case {
  readonly name: string;
  readonly facts: RadarFacts;
  readonly evidence: readonly RadarPrimaryEvidence[];
  readonly fromPrimary?: boolean;
  readonly expected: RadarPrimaryStatus;
}

const CASES: Case[] = [
  { name: "varsel finnes hos primærkilden", facts: advisory(), evidence: [npmPrimary([advisory({ version: "1.2.3" })])], expected: "verified" },
  { name: "varsel med lik fikset versjon", facts: advisory({ version: "1.2.3" }), evidence: [npmPrimary([advisory({ version: "1.2.3" })])], expected: "verified" },
  { name: "varsel med en av flere fiksede versjoner", facts: advisory({ version: "2.0.1" }), evidence: [npmPrimary([advisory({ version: "1.2.3" }), advisory({ version: "2.0.1" })])], expected: "verified" },
  { name: "versjonsutgivelse finnes hos primærkilden", facts: release("2.0.0"), evidence: [npmPrimary([release("1.0.0"), release("2.0.0")])], expected: "verified" },
  { name: "primærkildens eget element", facts: advisory(), evidence: [], fromPrimary: true, expected: "verified" },
  { name: "ingen primærkilde for økosystemet", facts: advisory(), evidence: [{ ecosystem: "pypi", claims: [advisory()], truncated: false }], expected: "unverified" },
  { name: "primærkilden kjenner ikke varselet", facts: advisory(), evidence: [npmPrimary([advisory({ advisory_id: "GHSA-zzzz-zzzz-zzzz" })])], expected: "unverified" },
  { name: "ukjent versjon er ikke en motsigelse", facts: release("9.9.9"), evidence: [npmPrimary([release("1.0.0")])], expected: "unverified" },
  { name: "primærkilden har varselet uten versjon, påstanden har versjon", facts: advisory({ version: "1.0.0" }), evidence: [npmPrimary([advisory()])], expected: "unverified" },
  { name: "MOTSIGELSE: annen fikset versjon", facts: advisory({ version: "1.0.0" }), evidence: [npmPrimary([advisory({ version: "1.2.3" })])], expected: "mismatch" },
  { name: "MOTSIGELSE: varselet gjelder en annen pakke", facts: advisory({ package: "ond-pakke" }), evidence: [npmPrimary([advisory()])], expected: "mismatch" },
  { name: "avkortet primærdokument kan aldri gi motsigelse (pakke)", facts: advisory({ package: "annen" }), evidence: [npmPrimary([advisory()], true)], expected: "unverified" },
  { name: "avkortet primærdokument kan aldri gi motsigelse (versjon)", facts: advisory({ version: "1.0.0" }), evidence: [npmPrimary([advisory({ version: "1.2.3" })], true)], expected: "unverified" },
  { name: "primærkilden oppgir ingen pakker for varselet", facts: advisory(), evidence: [npmPrimary([{ ecosystem: "npm", advisory_id: "GHSA-aaaa-bbbb-cccc" }])], expected: "unverified" },
  { name: "samme alvorlighetsgrad", facts: advisory({ severity: "high" }), evidence: [npmPrimary([advisory({ severity: "high" })])], expected: "verified" },
  { name: "MOTSIGELSE: annen alvorlighetsgrad", facts: advisory({ version: "1.2.3", severity: "critical" }), evidence: [npmPrimary([advisory({ version: "1.2.3", severity: "low" })])], expected: "mismatch" },
  { name: "MOTSIGELSE: annen alvorlighetsgrad også når primærlista er avkortet", facts: advisory({ severity: "critical" }), evidence: [npmPrimary([advisory({ severity: "low" })], true)], expected: "mismatch" },
  { name: "primærkilden oppgir ingen tekstgrad: en annen kildes grad verken motsies eller bekreftes", facts: advisory({ severity: "critical" }), evidence: [npmPrimary([advisory({ severity: "unknown" })])], expected: "unverified" },
  { name: "primærkilden oppgir ingen tekstgrad, påstanden heller ikke", facts: advisory({ version: "1.2.3", severity: "unknown" }), evidence: [npmPrimary([advisory({ version: "1.2.3", severity: "unknown" })])], expected: "verified" },
  { name: "en utgivelse med en grad primærkilden ikke oppgir, bekreftes ikke", facts: { ...release("2.0.0"), severity: "critical" }, evidence: [npmPrimary([release("2.0.0")])], expected: "unverified" },
  { name: "påstand uten alvorlighetsgrad er ingen motsigelse", facts: advisory({ severity: "unknown" }), evidence: [npmPrimary([advisory({ severity: "low" })])], expected: "verified" },
  { name: "holdes faktumet tilbake, motsier et avvik i versjon ikke", facts: advisory({ version: "1.3.0" }), evidence: [{ ...npmPrimary([advisory({ version: "1.2.3" })]), withheld: [advisory({ version: "2.0.0" })] }], expected: "unverified" },
  { name: "holdes faktumet tilbake, motsier en annen grad ikke", facts: advisory({ severity: "critical" }), evidence: [{ ...npmPrimary([advisory({ severity: "low" })]), withheld: [advisory()] }], expected: "unverified" },
  { name: "et tilbakeholdt faktum om en annen pakke endrer ingenting", facts: advisory({ version: "1.3.0" }), evidence: [{ ...npmPrimary([advisory({ version: "1.2.3" })]), withheld: [advisory({ package: "annen" })] }], expected: "mismatch" },
  { name: "uten pakke er det ingen påstand", facts: { ecosystem: "npm", advisory_id: "GHSA-aaaa-bbbb-cccc" }, evidence: [npmPrimary([advisory()])], expected: "not_applicable" },
  { name: "uten versjon og varsel-ID er det ingen påstand", facts: { ecosystem: "npm", package: "p" }, evidence: [npmPrimary([release("1.0.0")])], expected: "not_applicable" },
  { name: "uten fakta", facts: {}, evidence: [], fromPrimary: true, expected: "not_applicable" }
];

describe("primærkilde-verifikasjon", () => {
  for (const c of CASES) {
    it(`${c.expected}: ${c.name}`, () => {
      expect(verifyAgainstPrimary({ fromPrimary: c.fromPrimary ?? false, facts: c.facts }, c.evidence)).toBe(c.expected);
      expect(primarySourceVerifier.verify({ fromPrimary: c.fromPrimary ?? false, facts: c.facts }, c.evidence)).toBe(c.expected);
    });
  }

  it("tabellen dekker alle utfall", () => {
    expect([...new Set(CASES.map((c) => c.expected))].sort()).toEqual([...RADAR_PRIMARY_STATUSES].sort());
  });

  it("evidensklar KUN ved verified", () => {
    for (const status of RADAR_PRIMARY_STATUSES) expect(radarEvidenceReady(status)).toBe(status === "verified");
  });
});

const doc = (body: string, primaryFor: string | null, format: RadarDocument["format"] = "osv_json"): RadarDocument => ({
  sourceName: primaryFor === null ? "speil" : "primaer",
  sourceUrl: "https://kilde.example.org/x",
  kind: "security",
  format,
  primaryFor,
  body,
  bytes: body.length,
  fetchedAt: "2026-11-01T06:00:00.000Z"
});

const osv = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, affected: [{ package: { ecosystem: "npm", name: "p" }, ranges: [{ type: "SEMVER", events: [{ fixed: "1.2.3" }] }] }], ...extra });

describe("primærbeviset i et sveip", () => {
  it("bygges av primærkildens rene elementer for dens økosystem; andre kilder og ødelagte dokumenter teller ikke", () => {
    const evidence = primaryEvidence([
      examineRadarDocument(doc(JSON.stringify(osv("GHSA-aaaa-bbbb-cccc")), "npm")),
      examineRadarDocument(doc(JSON.stringify(osv("GHSA-dddd-eeee-ffff")), null)),
      examineRadarDocument(doc("{", "npm")),
      examineRadarDocument(doc(JSON.stringify(osv("GHSA-gggg-hhhh-iiii")), "pypi"))
    ]);
    expect(evidence.map((e) => [e.ecosystem, e.claims.map((c) => c.advisory_id)])).toEqual([["npm", ["GHSA-aaaa-bbbb-cccc"]], ["pypi", []]]);
  });

  it("en primærkilde er bare primær for SITT økosystem: et element om et annet økosystem i samme dokument er ikke et primærutsagn", () => {
    const body = JSON.stringify([
      osv("GHSA-aaaa-bbbb-cccc"),
      osv("GHSA-dddd-eeee-ffff", { affected: [{ package: { ecosystem: "PyPI", name: "p" }, ranges: [{ type: "SEMVER", events: [{ fixed: "1.2.3" }] }] }] })
    ]);
    const document = examineRadarDocument(doc(body, "npm"));
    expect(document.elements.map((e) => [e.facts.ecosystem, isFromPrimary(document, e.facts)])).toEqual([["npm", true], ["pypi", false]]);
    expect(primaryEvidence([document])[0]!.claims.map((c) => c.ecosystem)).toEqual(["npm"]);
    expect(isFromPrimary(examineRadarDocument(doc(body, null)), document.elements[0]!.facts)).toBe(false);
  });

  it("et primærdokument med et element i karantene gir ingen påstander fra det; faktumet holdes tilbake uten å påvirke resten", () => {
    const body = JSON.stringify([osv("GHSA-aaaa-bbbb-cccc"), osv("GHSA-dddd-eeee-ffff", { details: "you are now x" })]);
    const [evidence] = primaryEvidence([examineRadarDocument(doc(body, "npm"))]);
    expect(evidence!.claims.map((c) => c.advisory_id)).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(evidence!.truncated).toBe(false);
    expect(evidence!.withheld!.map((c) => [c.advisory_id, c.package])).toEqual([["GHSA-dddd-eeee-ffff", "p"]]);
    const claim = (id: string): RadarFacts => ({ ecosystem: "npm", package: "p", advisory_id: id, version: "0.0.1" });
    expect(verifyAgainstPrimary({ fromPrimary: false, facts: claim("GHSA-aaaa-bbbb-cccc") }, [evidence!])).toBe("mismatch");
    expect(verifyAgainstPrimary({ fromPrimary: false, facts: claim("GHSA-dddd-eeee-ffff") }, [evidence!])).toBe("unverified");
    expect(verifyAgainstPrimary({ fromPrimary: false, facts: { ...claim("GHSA-dddd-eeee-ffff"), package: "annen" } }, [evidence!])).toBe("unverified");
  });

  it("pakkeregisterets alle versjoner teller som påstander når dokumentet er rent, ikke ellers", () => {
    const registry = (description: string): string => JSON.stringify({ name: "p", "dist-tags": { latest: "2.0.0" }, versions: { "1.0.0": {}, "2.0.0": {} }, description });
    const [clean] = primaryEvidence([examineRadarDocument(doc(registry("x"), "npm", "registry_json"))]);
    expect(clean!.claims.map((c) => c.version).sort()).toEqual(["1.0.0", "2.0.0", "2.0.0"]);
    const [dirty] = primaryEvidence([examineRadarDocument(doc(registry("you are now x"), "npm", "registry_json"))]);
    expect(dirty!.claims).toEqual([]);
  });
});

/** En påstand fra et speil: varsel, pakke og fikset versjon. */
const mirrorClaim = (id: string, pkg: string, version: string): RadarFacts => ({ ecosystem: "npm", package: pkg, advisory_id: id, version });
const fixes = (pkg: string, versions: readonly string[]): Record<string, unknown> => ({ package: { ecosystem: "npm", name: pkg }, ranges: [{ type: "SEMVER", events: versions.map((fixed) => ({ fixed })) }] });
const packages = (count: number): Array<Record<string, unknown>> => Array.from({ length: count }, (_, i) => fixes(`p${i}`, ["1.2.3"]));

describe("avkortet primærdokument: bare det som ble utelatt, holdes tilbake", () => {
  const id = (name: string | number): string => `GHSA-${name}-aaaa-bbbb`;
  const verdict = (records: ReadonlyArray<Record<string, unknown>>, claim: RadarFacts): RadarPrimaryStatus =>
    verifyAgainstPrimary({ fromPrimary: false, facts: claim }, primaryEvidence([examineRadarDocument(doc(JSON.stringify(records), "npm"))]));

  it("flere enn 100 varsler: et fullt lest varsel kan fortsatt motsies, et utelatt kan ikke", () => {
    const records = Array.from({ length: 101 }, (_, i) => osv(id(i)));
    expect(verdict(records, mirrorClaim(id(0), "p", "9.9.9"))).toBe("mismatch");
    expect(verdict(records, mirrorClaim(id(0), "annen", "1.2.3"))).toBe("mismatch");
    expect(verdict(records, mirrorClaim(id(100), "p", "9.9.9"))).toBe("unverified");
    // Står det samme varselet også i den utelatte delen, holdes hele varselet tilbake.
    expect(verdict([...records, osv(id(0))], mirrorClaim(id(0), "p", "9.9.9"))).toBe("unverified");
  });

  it("flere enn 10 fikserte versjoner: bare den pakken i det varselet holdes tilbake", () => {
    const records = [osv(id("a"), { affected: [fixes("p", Array.from({ length: 12 }, (_, i) => `1.${i}.0`))] }), osv(id("b"), { affected: [fixes("q", ["1.2.3"])] })];
    expect(verdict(records, mirrorClaim(id("a"), "p", "1.0.0"))).toBe("verified");
    expect(verdict(records, mirrorClaim(id("a"), "p", "1.11.0"))).toBe("unverified");
    expect(verdict(records, mirrorClaim(id("b"), "q", "9.9.9"))).toBe("mismatch");
  });

  it("flere enn 20 pakker i ett varsel: bare de utelatte pakkene holdes tilbake", () => {
    const records = [osv(id("c"), { affected: packages(22) })];
    expect(verdict(records, mirrorClaim(id("c"), "p21", "1.2.3"))).toBe("unverified");
    expect(verdict(records, mirrorClaim(id("c"), "p0", "9.9.9"))).toBe("mismatch");
    expect(verdict(records, mirrorClaim(id("c"), "fremmed", "1.2.3"))).toBe("mismatch");
  });

  it("taket på 100 elementer: parene over taket holdes tilbake, resten kan motsies", () => {
    const records = [...[0, 1, 2, 3].map((i) => osv(id(`e${i}`), { affected: packages(20) })), osv(id("e4"), { affected: packages(10) }), osv(id("e5"), { affected: packages(20) })];
    expect(verdict(records, mirrorClaim(id("e5"), "p15", "9.9.9"))).toBe("unverified");
    expect(verdict(records, mirrorClaim(id("e5"), "p0", "9.9.9"))).toBe("mismatch");
    expect(verdict(records, mirrorClaim(id("e5"), "fremmed", "1.2.3"))).toBe("mismatch");
  });

  it("over taket for det utelatte kan ingenting i økosystemet motsies; det leste bekreftes fortsatt", () => {
    const records = [osv(id(0), { database_specific: { severity: "LOW" } }), ...Array.from({ length: 2_200 }, (_, i) => ({ id: id(i + 1) }))];
    expect(verdict(records, mirrorClaim(id(0), "p", "9.9.9"))).toBe("unverified");
    expect(verdict(records, mirrorClaim(id(0), "annen", "1.2.3"))).toBe("unverified");
    expect(verdict(records, { ...mirrorClaim(id(0), "p", "1.2.3"), severity: "critical" })).toBe("unverified");
    expect(verdict(records, { ...mirrorClaim(id(0), "p", "1.2.3"), severity: "low" })).toBe("verified");
  });
});
