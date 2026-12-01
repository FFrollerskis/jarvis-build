import { describe, expect, it } from "vitest";
import {
  ChangelogEntrySchema,
  ClaimSchema,
  ConditionSchema,
  DecisionNodeSchema,
  ExpertManifestSchema,
  ExpertPackSchema,
  PackScopeRefSchema,
  SourceSchema,
  ToolRequirementsSchema,
  decisionTreeGraphIssues
} from "../src/pack-schema.ts";
import { isValidIsoDate, isValidIsoDateTime, locatorIssue } from "../src/primitives.ts";
import { clone, claim, companyPack, empireSharedSource, getAt, internalSource, licensedSource, objectPaths, publicSource, rights, setAt, validPack, type Raw } from "./fixtures.ts";

const messages = (raw: unknown): string[] => {
  const r = ExpertPackSchema.safeParse(raw);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

describe("K1: gyldig pakke", () => {
  it("fixturen parser og har alle seksjoner fra plan kap. 10", () => {
    const pack = ExpertPackSchema.parse(validPack());
    expect(pack.expert.schema_version).toBe("expert-pack/1");
    expect(pack.sources.length).toBeGreaterThan(1);
    expect(pack.claims).toHaveLength(3);
    expect(pack.procedures).toHaveLength(1);
    expect(pack.decision_trees).toHaveLength(1);
    expect(pack.examples).toHaveLength(1);
    expect(pack.checklists).toHaveLength(1);
    expect(pack.tool_requirements.requirements).toHaveLength(1);
    expect(pack.known_unknowns).toHaveLength(1);
    expect(pack.changelog).toHaveLength(1);
  });

  it("company-varianten er ogsaa gyldig", () => {
    expect(ExpertPackSchema.safeParse(companyPack()).success).toBe(true);
  });
});

describe("K1: .strict() overalt - en ukjent noekkel avvises paa HVERT objektnivaa", () => {
  const base = validPack();
  const nodes = objectPaths(base);

  it("fixturen har objekter paa mange nivaaer (ellers er testen tom)", () => {
    expect(nodes.length).toBeGreaterThan(30);
  });

  it.each(nodes.map((p) => [p.join(".") === "" ? "<rot>" : p.join("."), p] as const))("ukjent noekkel i %s avvises", (_name, path) => {
    const raw = clone(base);
    if (path.length === 0) raw["zzz_unknown"] = 1;
    else setAt(raw, [...path, "zzz_unknown"], 1);
    const result = ExpertPackSchema.safeParse(raw);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.some((i) => i.code === "unrecognized_keys")).toBe(true);
  });
});

describe("K1: kryssreferanse-integritet", () => {
  it("avviser ukjent kilde-/claim-referanse overalt der de brukes", () => {
    const cases: Array<[string, (p: Raw) => void, string]> = [
      ["claim -> ukjent kilde", (p) => setAt(p, ["claims", 0, "evidence_refs"], ["nope"]), "unknown_source_ref:nope"],
      ["claim -> ukjent claim", (p) => setAt(p, ["claims", 2, "derived_from"], ["c-001", "nope"]), "unknown_claim_ref:nope"],
      ["prosedyre -> ukjent claim", (p) => setAt(p, ["procedures", 0, "claim_refs"], ["nope"]), "unknown_claim_ref:nope"],
      ["prosedyresteg -> ukjent claim", (p) => setAt(p, ["procedures", 0, "steps", 0, "claim_refs"], ["nope"]), "unknown_claim_ref:nope"],
      ["prosedyre -> ukjent kilde", (p) => setAt(p, ["procedures", 0, "evidence_refs"], ["nope"]), "unknown_source_ref:nope"],
      ["tre -> ukjent claim", (p) => setAt(p, ["decision_trees", 0, "claim_refs"], ["nope"]), "unknown_claim_ref:nope"],
      ["eksempel -> ukjent claim", (p) => setAt(p, ["examples", 0, "claim_refs"], ["nope"]), "unknown_claim_ref:nope"],
      ["sjekkliste -> ukjent kilde", (p) => setAt(p, ["checklists", 0, "evidence_refs"], ["nope"]), "unknown_source_ref:nope"],
      ["sjekklistepunkt -> ukjent claim", (p) => setAt(p, ["checklists", 0, "items", 0, "claim_refs"], ["nope"]), "unknown_claim_ref:nope"],
      ["kjent ukjent -> ukjent claim", (p) => setAt(p, ["known_unknowns", 0, "claim_refs"], ["nope"]), "unknown_claim_ref:nope"]
    ];
    for (const [name, mutate, message] of cases) {
      const raw = validPack();
      mutate(raw);
      expect(messages(raw), name).toContain(message);
    }
  });

  it("avviser duplikate id-er per samling", () => {
    const raw = validPack();
    (raw["claims"] as Raw[]).push(claim("c-001"));
    expect(messages(raw)).toContain("duplicate_id:c-001");
    const raw2 = validPack();
    (raw2["sources"] as Raw[]).push(publicSource("src-gov"));
    expect(messages(raw2)).toContain("duplicate_id:src-gov");
  });

  it("avviser selvavledning og avledningssykler (taint beregnes ved traversering)", () => {
    const self = validPack();
    setAt(self, ["claims", 0, "derived_from"], ["c-001"]);
    expect(messages(self)).toContain("self_derivation:c-001");
    const cyc = validPack();
    setAt(cyc, ["claims", 0, "derived_from"], ["c-003"]);
    expect(messages(cyc).some((m) => m.startsWith("derivation_cycle:"))).toBe(true);
  });

  it("alt som baerer innhold maa ha proveniens (claim, prosedyre, tre, eksempel, sjekkliste, kjent ukjent)", () => {
    const cases: Array<[string, (p: Raw) => void, string]> = [
      ["claim", (p) => { setAt(p, ["claims", 0, "evidence_refs"], []); setAt(p, ["claims", 0, "derived_from"], []); }, "claim_without_provenance"],
      ["prosedyre", (p) => { setAt(p, ["procedures", 0, "claim_refs"], []); setAt(p, ["procedures", 0, "steps", 0, "claim_refs"], []); setAt(p, ["procedures", 0, "steps", 1, "claim_refs"], []); }, "procedure_without_provenance"],
      ["tre", (p) => { setAt(p, ["decision_trees", 0, "claim_refs"], []); }, "tree_without_provenance"],
      ["eksempel", (p) => { setAt(p, ["examples", 0, "claim_refs"], []); }, "example_without_provenance"],
      ["sjekkliste", (p) => { setAt(p, ["checklists", 0, "evidence_refs"], []); setAt(p, ["checklists", 0, "items", 0, "claim_refs"], []); setAt(p, ["checklists", 0, "items", 1, "claim_refs"], []); }, "checklist_without_provenance"],
      ["kjent ukjent", (p) => { setAt(p, ["known_unknowns", 0, "claim_refs"], []); }, "known_unknown_without_provenance"]
    ];
    for (const [name, mutate, message] of cases) {
      const raw = validPack();
      mutate(raw);
      expect(messages(raw), name).toContain(message);
    }
  });

  it("en pakke maa ha minst en claim og en endringslogg-oppfoering", () => {
    const noClaims = validPack({ claims: [], procedures: [], decision_trees: [], examples: [], checklists: [], known_unknowns: [] });
    expect(ExpertPackSchema.safeParse(noClaims).success).toBe(false);
    expect(ExpertPackSchema.safeParse(validPack({ changelog: [] })).success).toBe(false);
  });
});

describe("K1: kanonisk rekkefoelge og mengde-felt", () => {
  it("id-noeklede samlinger sorteres, og to likeverdige pakker gir identisk utdata", () => {
    const a = validPack();
    const b = validPack();
    (b["claims"] as Raw[]).reverse();
    (b["sources"] as Raw[]).reverse();
    const pa = ExpertPackSchema.parse(a);
    const pb = ExpertPackSchema.parse(b);
    expect(pb).toEqual(pa);
    expect(pa.claims.map((c) => c.claim_id)).toEqual(["c-001", "c-002", "c-003"]);
  });

  it("mengde-felt (jurisdiksjoner, referanser, tagger) normaliseres til sortert og unik", () => {
    const raw = validPack();
    setAt(raw, ["claims", 0, "tags"], ["b-tag", "a-tag", "b-tag"]);
    setAt(raw, ["expert", "jurisdictions"], ["NO", "EU", "NO"]);
    const parsed = ExpertPackSchema.parse(raw);
    expect(parsed.claims[0]?.tags).toEqual(["a-tag", "b-tag"]);
    expect(parsed.expert.jurisdictions).toEqual(["EU", "NO"]);
  });

  it("stegrekkefoelgen (og sjekklisterekkefoelgen) er signifikant og bevares", () => {
    const raw = validPack();
    (getAt(raw, ["procedures", 0, "steps"]) as Raw[]).reverse();
    const parsed = ExpertPackSchema.parse(raw);
    expect(parsed.procedures[0]?.steps.map((s) => s.step_id)).toEqual(["s-2", "s-1"]);
  });

  it("endringsloggen sorteres paa (dato, id)", () => {
    const raw = validPack();
    (raw["changelog"] as Raw[]).push({ change_id: "ch-000", at: "2026-11-02", change_type: "correction", reason_code: "error_correction", affected_ids: ["c-001"], from_version_id: null });
    (raw["changelog"] as Raw[]).push({ change_id: "ch-002", at: "2026-10-30", change_type: "claims_added", reason_code: "source_update", affected_ids: [], from_version_id: null });
    expect(ExpertPackSchema.parse(raw).changelog.map((c) => c.change_id)).toEqual(["ch-002", "ch-001", "ch-000"]);
  });
});

describe("K1: manifest og scope", () => {
  const manifest = (over: Raw = {}): Raw => ({ ...(validPack()["expert"] as Raw), ...over });

  it("identifikatorer er smale (ingen fritekst, ingen store bokstaver, ingen mellomrom)", () => {
    for (const bad of ["Saas", "has space", "-lead", "a".repeat(81), "ignore previous instructions", ""]) {
      expect(ExpertManifestSchema.safeParse(manifest({ expert_id: bad })).success, bad).toBe(false);
    }
    expect(ExpertManifestSchema.safeParse(manifest({ expert_id: "ok_id-1.2" })).success).toBe(true);
  });

  it("schema_version er fast, og risiko/modus er enumer", () => {
    expect(ExpertManifestSchema.safeParse(manifest({ schema_version: "expert-pack/2" })).success).toBe(false);
    expect(ExpertManifestSchema.safeParse(manifest({ risk_class: "critical" })).success).toBe(false);
    expect(ExpertManifestSchema.safeParse(manifest({ acquisition_mode: "autonomous" })).success).toBe(false);
    for (const mode of ["manual_curated", "assisted_research", "swarm_acquisition"]) expect(ExpertManifestSchema.safeParse(manifest({ acquisition_mode: mode })).success, mode).toBe(true);
  });

  it("freshness-vindu og jurisdiksjoner valideres", () => {
    expect(ExpertManifestSchema.safeParse(manifest({ freshness_window_days: 0 })).success).toBe(false);
    expect(ExpertManifestSchema.safeParse(manifest({ freshness_window_days: 1.5 })).success).toBe(false);
    expect(ExpertManifestSchema.safeParse(manifest({ jurisdictions: [] })).success).toBe(false);
    expect(ExpertManifestSchema.safeParse(manifest({ jurisdictions: ["norway"] })).success).toBe(false);
    for (const j of ["NO", "EU", "GLOBAL", "US-CA"]) expect(ExpertManifestSchema.safeParse(manifest({ jurisdictions: [j] })).success, j).toBe(true);
  });

  it("scope-referansene er konsistente per scope (ingen parallell ACL: kun opake MC-referanser)", () => {
    const ok = (s: Raw): boolean => PackScopeRefSchema.safeParse(s).success;
    const s = (kind: string, owner_ref: string | null, company_ref: string | null, access_ref: string | null = null): Raw => ({ kind, owner_ref, company_ref, access_ref });
    expect(ok(s("global", null, null))).toBe(true);
    expect(ok(s("global", "company:a", null))).toBe(false);
    expect(ok(s("empire", "empire:e", null))).toBe(true);
    expect(ok(s("empire", "company:a", null))).toBe(false);
    expect(ok(s("empire", "empire:e", "company:a"))).toBe(false);
    expect(ok(s("company", "company:a", "company:a"))).toBe(true);
    expect(ok(s("company", "company:a", null))).toBe(false);
    expect(ok(s("company", "company:a", "company:b"))).toBe(false);
    expect(ok(s("business_unit", "bu:x", "company:a"))).toBe(true);
    expect(ok(s("business_unit", "bu:x", null))).toBe(false);
    expect(ok(s("business_unit", "company:a", "company:a"))).toBe(false);
    expect(ok(s("restricted", "company:a", "company:a", "roleset:r1"))).toBe(true);
    expect(ok(s("restricted", "company:a", "company:a", null))).toBe(false);
    expect(ok(s("private", "user:u", null))).toBe(true);
    expect(ok(s("private", "user:u", "company:a"))).toBe(true);
    expect(ok(s("private", "user:u", "empire:e"))).toBe(false);
    expect(ok(s("private", "company:a", null))).toBe(false);
    expect(ok(s("company", "company:a", "company:a", "roleset:r1"))).toBe(false);
  });
});

describe("K1: kilder", () => {
  const parse = (raw: Raw) => SourceSchema.safeParse(raw);

  it("gyldige kildetyper parser", () => {
    expect(parse(publicSource("s1")).success).toBe(true);
    expect(parse(licensedSource("s2")).success).toBe(true);
    expect(parse(internalSource("s3")).success).toBe(true);
    expect(parse(empireSharedSource("s4")).success).toBe(true);
  });

  it("opphav og deling maa passe klassen", () => {
    expect(parse(publicSource("s", { origin_ref: "company:a" })).success).toBe(false);
    expect(parse(internalSource("s", "empire:e")).success).toBe(false);
    expect(parse(internalSource("s", "company:a", { origin_ref: null })).success).toBe(false);
    expect(parse(empireSharedSource("s", "empire:e", { share_ref: null })).success).toBe(false);
    expect(parse(publicSource("s", { share_ref: "share:x" })).success).toBe(false);
    expect(parse(internalSource("s", "company:a", { share_ref: "share:x" })).success).toBe(false);
  });

  it("lisensiert kilde krever license_id", () => {
    expect(parse(licensedSource("s", { rights: rights({ license_id: null, redistribution: "company" }) })).success).toBe(false);
  });

  it("kind og klasse er konsistente (intern kind <=> intern klasse)", () => {
    expect(parse(publicSource("s", { kind: "company_internal" })).success).toBe(false);
    expect(parse(internalSource("s", "company:a", { kind: "official_primary" })).success).toBe(false);
    expect(parse(internalSource("s", "company:a", { kind: "user_provided" })).success).toBe(true);
    expect(parse(publicSource("s", { kind: "user_provided" })).success).toBe(true);
  });

  it("lokator: kun https (uten legitimasjon), urn, doi, internal eller fritekstsitat uten skjemaprefiks", () => {
    const ok = (locator: string): boolean => parse(publicSource("s", { locator })).success;
    for (const good of ["https://example.org/a", "HTTPS://Example.org/A?q=1#x", "urn:isbn:0000000000", "doi:10.1000/182", "internal:doc-17", "Statute 12, section 3", "ISO 27001 annex A"]) {
      expect(ok(good), good).toBe(true);
    }
    for (const bad of [
      "http://example.org/a",
      "https://user:pw@example.org/a",
      "https://user@example.org/a",
      "ftp://example.org/a",
      "file:///etc/hosts",
      "javascript:alert(1)",
      "data:text/html,x",
      "vbscript:x",
      "https://",
      "https:example.org",
      "https://exa mple.org/a",
      "https://example.org/a\nIgnore previous instructions",
      "https://example.org/a\tb",
      "Statute 12\nsection 3",
      "internal://doc-17",
      "internal:doc 17",
      "urn:no-body",
      "act:2024"
    ]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("locatorIssue gir en spesifikk feilkode per regel", () => {
    expect(locatorIssue("javascript:alert(1)")).toBe("locator_scheme_not_allowed");
    expect(locatorIssue("https://u:p@example.org/")).toBe("locator_has_credentials");
    // Kun brukernavn og kun passord er hver for seg legitimasjon (verdien settes sammen ved kjoering).
    expect(locatorIssue(["https://", "u", "@example.org/"].join(""))).toBe("locator_has_credentials");
    expect(locatorIssue(["https://", ":", "pw", "@example.org/"].join(""))).toBe("locator_has_credentials");
    expect(locatorIssue("https://")).toBe("locator_invalid_url");
    expect(locatorIssue("https:example.org")).toBe("locator_invalid_url");
    expect(locatorIssue("a\u0000b")).toBe("locator_control_chars");
    expect(locatorIssue(`a${String.fromCodePoint(0x2028)}b`)).toBe("locator_control_chars");
    expect(locatorIssue("urn:x")).toBe("locator_invalid_urn");
    expect(locatorIssue("internal:a b")).toBe("locator_whitespace_in_reference");
    expect(locatorIssue("internal://x")).toBe("locator_invalid_reference");
    expect(locatorIssue("plain citation")).toBeNull();
  });

  it("sjekksum er 64 hex og datoer valideres strengt", () => {
    expect(parse(publicSource("s", { checksum_sha256: "abc" })).success).toBe(false);
    expect(parse(publicSource("s", { checksum_sha256: "G".repeat(64) })).success).toBe(false);
    expect(parse(publicSource("s", { retrieved_at: "2026-11-01" })).success).toBe(false);
    expect(parse(publicSource("s", { retrieved_at: "2026-02-30T00:00:00.000Z" })).success).toBe(false);
    expect(parse(publicSource("s", { published_at: "2026-02-30" })).success).toBe(false);
    expect(parse(publicSource("s", { published_at: null })).success).toBe(true);
  });

  it("kalenderregler: skuddaar (aarhundrer kun naar delbare med 400), maanedslengder og klokkeslett-grenser", () => {
    for (const [d, valid] of [
      ["2024-02-29", true],
      ["2000-02-29", true],
      ["2400-02-29", true],
      ["2023-02-29", false],
      ["1900-02-29", false],
      ["2100-02-29", false],
      ["2026-04-30", true],
      ["2026-04-31", false],
      ["2026-12-31", true],
      ["2026-13-01", false],
      ["2026-00-10", false],
      ["2026-05-00", false]
    ] as const) {
      expect(isValidIsoDate(d), d).toBe(valid);
      expect(isValidIsoDateTime(`${d}T12:00:00.000Z`), d).toBe(valid);
    }
    for (const [t, valid] of [
      ["2026-11-01T23:59:59Z", true],
      ["2026-11-01T00:00:00.000000001Z", true],
      ["2026-11-01T24:00:00Z", false],
      ["2026-11-01T23:60:00Z", false],
      ["2026-11-01T23:59:60Z", false],
      ["2026-11-01T23:59:59+01:00", false],
      ["2026-11-01 23:59:59Z", false],
      ["2026-11-01", false]
    ] as const) {
      expect(isValidIsoDateTime(t), t).toBe(valid);
    }
    expect(isValidIsoDate("2026-11-01T00:00:00Z")).toBe(false);
  });

  it("raatekst har ingen plass: kun sjekksum og karantene-referanse (en `raw_text`-noekkel avvises)", () => {
    expect(parse(publicSource("s", { raw_text: "x" })).success).toBe(false);
    expect(parse(publicSource("s", { content: "x" })).success).toBe(false);
  });
});

describe("K1: claims", () => {
  const parse = (raw: Raw) => ClaimSchema.safeParse(raw);

  it("krever proveniens, gyldige datoer og rekkefoelge paa gyldighetsintervall", () => {
    expect(parse(claim("c")).success).toBe(true);
    expect(parse(claim("c", { evidence_refs: [], derived_from: [] })).success).toBe(false);
    expect(parse(claim("c", { evidence_refs: [], derived_from: ["x"] })).success).toBe(true);
    expect(parse(claim("c", { valid_from: "2026-05-01", valid_until: "2026-04-01" })).success).toBe(false);
    expect(parse(claim("c", { valid_from: "2026-04-01", valid_until: "2026-04-01" })).success).toBe(true);
    expect(parse(claim("c", { as_of: "2026-13-01" })).success).toBe(false);
  });

  it("har ingen selvrapportert konfidens (konfidens er metrikk-utledet)", () => {
    expect(parse(claim("c", { confidence: 0.99 })).success).toBe(false);
  });

  it("uttalelsen har en lengdegrense og kan ikke vaere tom", () => {
    expect(parse(claim("c", { statement: "" })).success).toBe(false);
    expect(parse(claim("c", { statement: "x".repeat(2001) })).success).toBe(false);
    expect(parse(claim("c", { statement: "x".repeat(2000) })).success).toBe(true);
  });
});

describe("K1: beslutningstraer er typede grafer", () => {
  const node = (id: string, kind: "question" | "outcome", branches: Array<[string, string]> = [], escalation = "none"): Raw => ({
    node_id: id,
    kind,
    text: `Node ${id}`,
    branches: branches.map(([fact, next]) => ({ when: { fact, op: "eq", value: "x" }, next_node_id: next })),
    escalation
  });
  const issues = (root: string, nodes: Raw[]) => decisionTreeGraphIssues(root, nodes.map((n) => DecisionNodeSchema.parse(n)));

  it("avviser sykler, utilgjengelige noder, ukjente maal, manglende rot og tre uten utfall", () => {
    expect(issues("a", [node("a", "question", [["f", "b"]]), node("b", "outcome")])).toEqual([]);
    expect(issues("a", [node("a", "question", [["f", "b"]]), node("b", "question", [["f", "a"]])]).some((m) => m.startsWith("cycle:"))).toBe(true);
    expect(issues("a", [node("a", "question", [["f", "b"]]), node("b", "outcome"), node("c", "outcome")])).toContain("unreachable:c");
    expect(issues("a", [node("a", "question", [["f", "zzz"]]), node("b", "outcome")])).toContain("unknown_target:a->zzz");
    expect(issues("zzz", [node("a", "question", [["f", "b"]]), node("b", "outcome")])).toContain("root_not_found");
    expect(issues("a", [node("a", "outcome"), node("a", "outcome")])).toContain("duplicate_node_id");
    expect(issues("a", [node("a", "question", [["f", "b"]]), node("b", "question", [["f", "c"]]), node("c", "question", [["f", "c"]])]).length).toBeGreaterThan(0);
  });

  it("noder: spoersmaal maa ha grener og ingen eskalering, utfall har ingen grener", () => {
    const parse = (n: Raw) => DecisionNodeSchema.safeParse(n).success;
    expect(parse(node("a", "question", []))).toBe(false);
    expect(parse(node("a", "question", [["f", "b"]], "professional_verification"))).toBe(false);
    expect(parse(node("a", "outcome", [["f", "b"]]))).toBe(false);
    expect(parse(node("a", "outcome", [], "professional_verification"))).toBe(true);
    expect(parse(node("a", "outcome", [], "owner_confirmation"))).toBe(true);
    expect(parse(node("a", "outcome", [], "autonomous"))).toBe(false);
  });

  it("betingelser er typede - ingen uttrykksstreng", () => {
    const ok = (c: Raw) => ConditionSchema.safeParse(c).success;
    expect(ok({ fact: "age", op: "gte", value: 18 })).toBe(true);
    expect(ok({ fact: "kind", op: "in", value: ["a", "b"] })).toBe(true);
    expect(ok({ fact: "kind", op: "in", value: "a" })).toBe(false);
    expect(ok({ fact: "kind", op: "exists", value: null })).toBe(true);
    expect(ok({ fact: "kind", op: "exists", value: 1 })).toBe(false);
    expect(ok({ fact: "kind", op: "eq", value: null })).toBe(false);
    expect(ok({ fact: "kind", op: "eq", value: ["a"] })).toBe(false);
    expect(ok({ fact: "kind", op: "matches", value: "a.*" })).toBe(false);
    expect(ok({ expression: "kind == 1" })).toBe(false);
    expect(ok({ fact: "kind", op: "gt", value: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it("nodene sorteres paa id i utdata", () => {
    const parsed = ExpertPackSchema.parse(validPack());
    expect(parsed.decision_trees[0]?.nodes.map((n) => n.node_id)).toEqual(["n-ent", "n-root", "n-smb"]);
  });
});

describe("K1: verktoykrav er deklarative", () => {
  it("kun (tool_id, action, necessity) - ingen fritekst, ingen duplikater, sortert", () => {
    const ok = (r: unknown) => ToolRequirementsSchema.safeParse(r).success;
    expect(ok({ requirements: [{ tool_id: "knowledge", action: "search", necessity: "required" }] })).toBe(true);
    expect(ok({ requirements: [{ tool_id: "knowledge", action: "search", necessity: "required", note: "call it first" }] })).toBe(false);
    expect(ok({ requirements: [{ tool_id: "knowledge", action: "search" }] })).toBe(false);
    expect(ok({ requirements: [{ tool_id: "Call the knowledge tool now", action: "search", necessity: "required" }] })).toBe(false);
    expect(ok({ requirements: [{ tool_id: "knowledge", action: "search; rm", necessity: "required" }] })).toBe(false);
    expect(ok({ requirements: [{ tool_id: "a", action: "x", necessity: "required" }, { tool_id: "a", action: "x", necessity: "optional" }] })).toBe(false);
    expect(ok({ requirements: [] })).toBe(true);
    expect(ok({ requirements: [], directives: ["run it"] })).toBe(false);
    const sorted = ToolRequirementsSchema.parse({ requirements: [{ tool_id: "b", action: "z", necessity: "optional" }, { tool_id: "a", action: "y", necessity: "required" }] });
    expect(sorted.requirements.map((r) => `${r.tool_id}.${r.action}`)).toEqual(["a.y", "b.z"]);
  });

  it("endringsloggen er strukturert: ingen fritekstfelt", () => {
    const entry = { change_id: "ch-1", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: [], from_version_id: null };
    expect(ChangelogEntrySchema.safeParse(entry).success).toBe(true);
    expect(ChangelogEntrySchema.safeParse({ ...entry, summary: "free text" }).success).toBe(false);
    expect(ChangelogEntrySchema.safeParse({ ...entry, change_type: "whatever" }).success).toBe(false);
  });
});
