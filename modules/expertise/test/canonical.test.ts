import { createHash } from "node:crypto";
import { ZodError } from "zod";
import { describe, expect, it } from "vitest";
import { CanonicalizationError, PACK_HASH_DOMAIN, canonicalJson, canonicalPackJson, sha256Hex, versionIdOf, versionIdOfPack } from "../src/canonical.ts";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { VERSION_ID_PATTERN } from "../src/primitives.ts";
import { clone, claim, getAt, leafPaths, setAt, validPack, type Raw } from "./fixtures.ts";

/** Minimal, bokstavelig pakke (uavhengig av fixtures.ts) som gyldig vektor: endres KUN naar pakkeformatet bevisst faar en ny hash-versjon (exv2_). */
const goldenPack = (): Raw => ({
  expert: {
    schema_version: "expert-pack/1",
    expert_id: "golden-pack",
    title: "Golden vector",
    domain: "golden",
    jurisdictions: ["GLOBAL"],
    risk_class: "low",
    acquisition_mode: "manual_curated",
    scope: { kind: "global", owner_ref: null, company_ref: null, access_ref: null },
    language: "en",
    freshness_window_days: 90,
    previous_version_id: null
  },
  sources: [
    {
      source_id: "s-1",
      title: "Golden source",
      kind: "official_primary",
      primacy: "primary",
      locator: "https://example.org/golden",
      publisher: null,
      published_at: "2025-01-01",
      retrieved_at: "2026-01-01T00:00:00.000Z",
      checksum_sha256: createHash("sha256").update("golden-source").digest("hex"),
      quarantine_ref: null,
      evidence_class: "public_shareable",
      origin_ref: null,
      share_ref: null,
      rights: { access: "granted", retention: "granted", retention_days: null, derivative: "granted", redistribution: "unrestricted", export: "granted", license_id: null, license_expires_at: null, review_due_at: null }
    }
  ],
  claims: [
    {
      claim_id: "c-1",
      kind: "fact",
      statement: "A golden statement.",
      jurisdictions: ["GLOBAL"],
      as_of: "2026-01-01",
      valid_from: null,
      valid_until: null,
      evidence_refs: ["s-1"],
      derived_from: [],
      taint: { evidence_class: "public_shareable", origin_ref: null },
      evidence_scope: "global",
      tags: []
    }
  ],
  procedures: [],
  decision_trees: [],
  examples: [],
  checklists: [],
  tool_requirements: { requirements: [] },
  known_unknowns: [],
  evals: { suites: [] },
  changelog: [{ change_id: "ch-1", at: "2026-01-01", change_type: "created", reason_code: "initial", affected_ids: ["c-1"], from_version_id: null }]
});

/** Tegn bygges ALLTID fra kodepunkter: kilden skal aldri inneholde usynlige/tvetydige tegn (og verktoeyet som skriver filene kan dekode escapes). */
const cp = (code: number): string => String.fromCodePoint(code);

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof CanonicalizationError) return e.code;
    throw e;
  }
  return "no_error";
};

describe("K2: kanonisk JSON", () => {
  it("noekkelrekkefoelge spiller ingen rolle (rekursivt)", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ y: 1, x: 2 }] } })).toBe(canonicalJson({ a: { c: [{ x: 2, y: 1 }], d: 2 }, b: 1 }));
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it("listerekkefoelgen er signifikant", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("Unicode: sammensatt og oppløst tegn er samme innhold (NFC), baade i verdier og noekler", () => {
    const composed = `caf${cp(0x00e9)}`;
    const decomposed = `cafe${cp(0x0301)}`;
    expect(composed).not.toBe(decomposed);
    expect(canonicalJson({ t: composed })).toBe(canonicalJson({ t: decomposed }));
    expect(canonicalJson({ [composed]: 1 })).toBe(canonicalJson({ [decomposed]: 1 }));
    // Kompatibilitetstegn (NFKC) er IKKE det samme innholdet: ligatur og fullbredde beholdes (NFC, ikke NFKC).
    expect(canonicalJson({ t: cp(0xfb01) })).not.toBe(canonicalJson({ t: "fi" }));
    expect(canonicalJson({ t: cp(0xff21) })).not.toBe(canonicalJson({ t: "A" }));
  });

  it("tall: -0 blir 0, 1.0 og 1 er like, endelige desimaler bevares", () => {
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
    expect(canonicalJson({ n: 1.0 })).toBe(canonicalJson({ n: 1 }));
    expect(canonicalJson({ n: 0.5 })).toBe('{"n":0.5}');
    expect(canonicalJson({ n: 1.5e-7 })).toBe('{"n":1.5e-7}');
    expect(canonicalJson({ n: 0.1 })).not.toBe(canonicalJson({ n: 0.2 }));
  });

  it("tall som ikke har en entydig kanonisk form avvises (NaN, Infinity, usikre heltall)", () => {
    expect(codeOf(() => canonicalJson({ n: Number.NaN }))).toBe("non_finite_number");
    expect(codeOf(() => canonicalJson({ n: Number.POSITIVE_INFINITY }))).toBe("non_finite_number");
    expect(codeOf(() => canonicalJson({ n: Number.NEGATIVE_INFINITY }))).toBe("non_finite_number");
    expect(codeOf(() => canonicalJson({ n: 2 ** 53 }))).toBe("unsafe_integer");
    expect(codeOf(() => canonicalJson({ n: 1e21 }))).toBe("unsafe_integer");
    expect(codeOf(() => canonicalJson({ n: Number.MAX_SAFE_INTEGER }))).toBe("no_error");
  });

  it("undefined: fravaerende egenskap = ikke-egenskap, men undefined i liste avvises", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(codeOf(() => canonicalJson([1, undefined]))).toBe("undefined_in_array");
    expect(codeOf(() => canonicalJson(undefined))).toBe("unsupported_type");
  });

  it("typer uten JSON-form avvises (funksjon, symbol, bigint, Date, Map, Set, klasseinstans)", () => {
    class Box {
      x = 1;
    }
    for (const bad of [() => 1, Symbol("s"), 10n, new Date(0), new Map(), new Set(), new Box()]) expect(codeOf(() => canonicalJson({ v: bad })), String(bad)).toBe("unsupported_type");
    // Objekter uten prototype er greit (de er rene data).
    expect(canonicalJson(Object.assign(Object.create(null) as object, { a: 1 }))).toBe('{"a":1}');
  });

  it("loese surrogater (ugyldig Unicode) avvises, gyldige par og emoji er greit", () => {
    expect(codeOf(() => canonicalJson({ t: "a\ud800b" }))).toBe("lone_surrogate");
    expect(codeOf(() => canonicalJson({ t: "a\udc00b" }))).toBe("lone_surrogate");
    expect(codeOf(() => canonicalJson({ ["k\ud800"]: 1 }))).toBe("lone_surrogate");
    expect(codeOf(() => canonicalJson({ t: cp(0x1f600) }))).toBe("no_error");
  });

  it("to noekler som blir like etter normalisering er tvetydige og avvises", () => {
    expect(codeOf(() => canonicalJson({ [`caf${cp(0x00e9)}`]: 1, [`cafe${cp(0x0301)}`]: 2 }))).toBe("key_collision");
  });

  it("sykler og for stor dybde avvises", () => {
    const cyc: Record<string, unknown> = {};
    cyc["self"] = cyc;
    expect(codeOf(() => canonicalJson(cyc))).toBe("cycle");
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = [deep];
    expect(codeOf(() => canonicalJson(deep))).toBe("too_deep");
    const shared = { k: 1 };
    expect(codeOf(() => canonicalJson({ a: shared, b: shared }))).toBe("no_error");
  });

  it("feilen peker paa stien", () => {
    try {
      canonicalJson({ a: [{ b: Number.NaN }] });
      expect.unreachable("skulle kastet");
    } catch (e) {
      expect(e).toBeInstanceOf(CanonicalizationError);
      expect((e as CanonicalizationError).path).toBe("a.0.b");
    }
  });

  it("__proto__ som nokkel behandles som vanlig data (ingen prototypeforurensning)", () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":1},"a":1}') as unknown;
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"polluted":1},"a":1}');
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("K2: uforanderlig versjons-ID", () => {
  const base = (): Raw => validPack();
  const id = (raw: unknown): string => versionIdOf(raw);

  it("har formatet exv1_ + 64 hex og er domeneseparert SHA-256 over den kanoniske pakken", () => {
    const value = id(base());
    expect(value).toMatch(VERSION_ID_PATTERN);
    const parsed = ExpertPackSchema.parse(base());
    const independent = createHash("sha256")
      .update("jarvis.expertise.pack-content/v1\n" + canonicalJson(parsed), "utf8")
      .digest("hex");
    expect(value).toBe(`exv1_${independent}`);
    expect(PACK_HASH_DOMAIN).toBe("jarvis.expertise.pack-content/v1\n");
    // Uten domeneprefiks ville hashen vaert en annen: domeneseparasjon er faktisk i bruk.
    expect(value).not.toBe(`exv1_${sha256Hex(canonicalJson(parsed))}`);
  });

  it("gyldig vektor: ID-en for en fast, bokstavelig pakke endres aldri (en refaktorering skal aldri flytte lagrede ID-er)", () => {
    expect(id(goldenPack())).toBe("exv1_cb0b8984e13b0165f56d27c2d090c8f3934c2fe4ff2ef0b715e461b05c9e1e2f");
    // Kanonisk tekst er ogsaa fastlaast (det er DEN som hashes): ingen mellomrom, sorterte noekler, domenefritt innhold.
    expect(canonicalPackJson(goldenPack()).startsWith('{"changelog":[{"affected_ids":["c-1"],"at":"2026-01-01"')).toBe(true);
  });

  it("samme innhold gir samme ID: noekkelrekkefoelge, samlingsrekkefoelge, duplikater i mengder og re-parsing", () => {
    const a = base();
    const b = base();
    for (const key of ["claims", "sources", "procedures", "decision_trees", "examples", "checklists", "known_unknowns", "changelog"]) (b[key] as unknown[]).reverse();
    // Etter reverseringen er claims[1] fortsatt c-002 (tags: pricing, tiers): samme mengde med duplikat og annen rekkefoelge.
    setAt(b, ["claims", 1, "tags"], ["tiers", "pricing", "tiers"]);
    setAt(b, ["expert", "jurisdictions"], ["GLOBAL", "GLOBAL"]);
    const reorderedKeys = Object.fromEntries(Object.entries(b).reverse());
    expect(id(reorderedKeys)).toBe(id(a));
    const parsed = ExpertPackSchema.parse(a);
    expect(versionIdOfPack(parsed)).toBe(id(a));
    expect(versionIdOf(JSON.parse(JSON.stringify(parsed)))).toBe(id(a));
    expect(canonicalPackJson(b)).toBe(canonicalPackJson(a));
  });

  it("Unicode-normalisering paa pakkenivaa: sammensatt og oppløst tekst gir samme ID", () => {
    const a = base();
    const b = base();
    setAt(a, ["claims", 0, "statement"], `Pricing in caf${cp(0x00e9)} menus.`);
    setAt(b, ["claims", 0, "statement"], `Pricing in cafe${cp(0x0301)} menus.`);
    expect(id(a)).toBe(id(b));
  });

  it("steg- og sjekklisterekkefoelge er signifikant: omstokking gir NY ID", () => {
    const a = base();
    const b = base();
    (getAt(b, ["procedures", 0, "steps"]) as unknown[]).reverse();
    expect(id(b)).not.toBe(id(a));
    const c = base();
    (getAt(c, ["checklists", 0, "items"]) as unknown[]).reverse();
    expect(id(c)).not.toBe(id(a));
  });

  it("ENHVER innholdsendring gir ny ID (hvert loevblad i referansepakken muteres)", () => {
    const original = id(base());
    const raw = base();
    let accepted = 0;
    let rejected = 0;
    for (const path of leafPaths(raw)) {
      const current = getAt(raw, path);
      const candidates: unknown[] =
        typeof current === "string" ? [`${current}x`, current.length > 1 ? current.slice(0, -1) : `${current}y`] : typeof current === "number" ? [current + 1, current + 2] : typeof current === "boolean" ? [!current] : ["2026-01-02", "x", 7];
      let took = false;
      for (const candidate of candidates) {
        const mutated = clone(raw);
        setAt(mutated, path, candidate);
        if (!ExpertPackSchema.safeParse(mutated).success) continue;
        expect(id(mutated), `${path.join(".")} -> ${JSON.stringify(candidate)}`).not.toBe(original);
        accepted += 1;
        took = true;
        break;
      }
      if (!took) rejected += 1;
    }
    // Testen er ikke tom: et stort antall loevblader lot seg endre til en gyldig pakke, og hver av dem ga en ny ID.
    expect(accepted).toBeGreaterThan(60);
    expect(accepted + rejected).toBe(leafPaths(raw).length);
  });

  it("legge til, fjerne eller bytte et element gir ny ID", () => {
    const original = id(base());
    const added = base();
    (added["claims"] as Raw[]).push(claim("c-004"));
    expect(id(added)).not.toBe(original);
    const removed = base();
    (removed["known_unknowns"] as unknown[]).pop();
    expect(id(removed)).not.toBe(original);
    const swapped = base();
    setAt(swapped, ["claims", 0, "evidence_refs"], ["src-std"]);
    expect(id(swapped)).not.toBe(original);
  });

  it("lenking: previous_version_id er en del av innholdet, og en pakke har aldri sin egen ID inni seg", () => {
    const a = base();
    const first = id(a);
    const b = base();
    setAt(b, ["expert", "previous_version_id"], first);
    expect(id(b)).not.toBe(first);
    // Kjede: neste versjon peker paa forrige ID; endres forrige, endres hele kjeden.
    const c = base();
    setAt(c, ["claims", 0, "statement"], "Changed statement.");
    const changedFirst = id(c);
    const d = base();
    setAt(d, ["expert", "previous_version_id"], changedFirst);
    expect(id(d)).not.toBe(id(b));
  });

  it("en ugyldig pakke faar aldri en ID (kaster ZodError)", () => {
    const bad = base();
    setAt(bad, ["claims", 0, "evidence_refs"], ["nope"]);
    expect(() => id(bad)).toThrow(ZodError);
    expect(() => id({})).toThrow(ZodError);
    expect(() => id(null)).toThrow(ZodError);
    expect(() => versionIdOfPack({ ...ExpertPackSchema.parse(base()), claims: [] })).toThrow(ZodError);
  });

  it("versionIdOfPack re-validerer: en usortert pakke castet til ExpertPack gir samme ID som den sorterte", () => {
    const parsed = ExpertPackSchema.parse(base());
    const shuffled = { ...parsed, claims: [...parsed.claims].reverse(), sources: [...parsed.sources].reverse() };
    expect(versionIdOfPack(shuffled)).toBe(versionIdOfPack(parsed));
  });
});
